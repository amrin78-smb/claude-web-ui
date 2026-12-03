/* Checkpoints: a snapshot of a session's folder at the start of every turn,
 * and "rewind": put the files back the way they were before a message.
 *
 * Snapshots live in a *shadow* git repository per folder, under STATE_DIR,
 * driven with GIT_DIR + GIT_WORK_TREE. The user's own repository is never
 * touched — no commits, refs, stash or index changes there — and folders that
 * aren't repositories at all get checkpoints too. The shadow repo honours the
 * folder's .gitignore files, plus a default exclude list (dependency and build
 * folders), so `node_modules` and friends are neither copied nor ever deleted.
 *
 * A snapshot is `add -A` into the shadow index, `write-tree`, `commit-tree`
 * with a one-line JSON message ({kind, ts, prompt, item}), and a ref per
 * checkpoint (refs/cp/<session>/<seq>) so nothing is garbage-collected while
 * listed; only the newest KEEP per session are kept. Unchanged files cost
 * nothing (git stores each content once), so a turn that changed one file
 * costs one blob.
 *
 * Two things are kept out of a snapshot on purpose:
 *  - nested repositories (a project folder inside the session's folder): git
 *    would record them as a bare pointer, and one with no commits makes
 *    `git add` fail outright. `ls-files -o` reports them with a trailing "/".
 *  - files over BIG_FILE: a video or dataset would bloat the shadow repo on
 *    every change. They are left as they are by a rewind.
 *
 * Rewind first snapshots the present (kind "rewind", so it can be undone),
 * then compares trees: files changed or deleted since the checkpoint are
 * written back from it (through a throwaway index, never the shadow's own),
 * and files *added* since are deleted — regular files and symlinks only,
 * never a directory or a nested repository. Commits Claude made in the
 * user's repo in between are not undone: the files go back, HEAD stays.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const KEEP = 60;
const BIG_FILE = 25 * 1024 * 1024;
const DEFAULT_EXCLUDES = [
  'node_modules/', '.venv/', 'venv/', '__pycache__/', '.next/', '.nuxt/', '.svelte-kit/',
  '.turbo/', '.cache/', '.parcel-cache/', 'dist-pkg/', 'target/', '.gradle/', '.idea/',
  '.claude-web-images/', '.claude-web-files/', '*.log',
];
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'claude-web-ui', GIT_AUTHOR_EMAIL: 'checkpoints@localhost',
  GIT_COMMITTER_NAME: 'claude-web-ui', GIT_COMMITTER_EMAIL: 'checkpoints@localhost',
  GIT_TERMINAL_PROMPT: '0',
};

let root = path.join(require('./paths').STATE_DIR, 'checkpoints');

function shadowDir(cwd) {
  return path.join(root, crypto.createHash('sha1').update(path.resolve(cwd)).digest('hex').slice(0, 16));
}

// Folders too broad to snapshot: a home directory or a drive root would mean
// copying everything the person owns.
function eligible(cwd) {
  const r = path.resolve(cwd);
  return !!cwd && fs.existsSync(r) && r !== os.homedir() && r !== path.parse(r).root;
}

function git(cwd, args, { input, timeout = 60000, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, {
      cwd,
      env: { ...process.env, ...GIT_ENV, GIT_DIR: shadowDir(cwd), GIT_WORK_TREE: path.resolve(cwd), ...env },
      windowsHide: true,
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      encoding: 'buffer',
    }, (err, stdout, stderr) => {
      if (err) {
        err.message = `git ${args[0]}: ${String(stderr || err.message).trim().split('\n').pop()}`;
        return reject(err);
      }
      resolve(stdout.toString('utf8'));
    });
    if (input != null) child.stdin.end(input);
  });
}

// One git operation at a time per folder: two sessions in the same folder
// share its shadow repo and index.
const locks = new Map();
function locked(cwd, fn) {
  const key = shadowDir(cwd);
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  locks.set(key, run.catch(() => {}));
  return run;
}

async function ensureRepo(cwd) {
  const dir = shadowDir(cwd);
  if (fs.existsSync(path.join(dir, 'HEAD'))) return;
  fs.mkdirSync(dir, { recursive: true });
  await git(cwd, ['init', '-q']);
  fs.mkdirSync(path.join(dir, 'info'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'info', 'exclude'), DEFAULT_EXCLUDES.join('\n') + '\n');
  // So someone browsing STATE_DIR knows what this is.
  fs.writeFileSync(path.join(dir, 'description'), `Claude Web UI checkpoints for ${path.resolve(cwd)}\n`);
}

// Stage the folder as it is now into the shadow index; returns the tree id.
async function stageNow(cwd) {
  const untracked = (await git(cwd, ['ls-files', '-o', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
  const skip = [];
  for (const p of untracked) {
    if (p.endsWith('/')) { skip.push(p); continue; }           // a nested repository
    try { if (fs.statSync(path.join(cwd, p)).size > BIG_FILE) skip.push(p); } catch {}
  }
  const pathspec = ['.', ...skip.map(p => `:(exclude,literal)${p}`)];
  await git(cwd, ['add', '-A', '--', ...pathspec]);
  return (await git(cwd, ['write-tree'])).trim();
}

async function refsFor(cwd, sessionId) {
  const out = await git(cwd, ['for-each-ref', '--sort=refname', '--format=%(refname)%00%(objectname)%00%(contents:subject)', `refs/cp/${sessionId}/`]);
  return out.split('\n').filter(Boolean).map(line => {
    const [ref, sha, subject] = line.split('\0');
    let meta = {};
    try { meta = JSON.parse(subject); } catch {}
    return { ref, seq: Number(ref.split('/').pop()), sha, ...meta };
  });
}

const safeId = id => /^[\w-]{1,80}$/.test(String(id));

// Take a checkpoint. meta: { kind: 'turn'|'rewind', prompt, item, target }.
function snapshot(cwd, sessionId, meta = {}) {
  if (!eligible(cwd) || !safeId(sessionId)) return Promise.resolve(null);
  return locked(cwd, async () => {
    await ensureRepo(cwd);
    const tree = await stageNow(cwd);
    const list = await refsFor(cwd, sessionId);
    const last = list[list.length - 1];
    const body = JSON.stringify({ kind: meta.kind || 'turn', ts: Date.now(), prompt: String(meta.prompt || '').slice(0, 200), item: meta.item || undefined, target: meta.target || undefined });
    const args = ['commit-tree', tree, '-m', body];
    if (last) args.push('-p', last.sha);
    const sha = (await git(cwd, args)).trim();
    const seq = (last ? last.seq : 0) + 1;
    await git(cwd, ['update-ref', `refs/cp/${sessionId}/${String(seq).padStart(6, '0')}`, sha]);
    // Keep the newest KEEP; the rest become garbage git collects in time.
    const drop = list.length + 1 - KEEP;
    for (let i = 0; i < drop; i++) await git(cwd, ['update-ref', '-d', list[i].ref]);
    if (drop > 0) git(cwd, ['gc', '--auto', '--quiet']).catch(() => {});
    return { seq, sha, tree };
  });
}

async function list(cwd, sessionId) {
  if (!eligible(cwd) || !safeId(sessionId) || !fs.existsSync(path.join(shadowDir(cwd), 'HEAD'))) return [];
  try {
    return (await locked(cwd, () => refsFor(cwd, sessionId))).map(({ seq, ts, kind, prompt, item, target }) => ({ seq, ts, kind, prompt, item, target }));
  } catch { return []; }
}

// "-z" raw diff-tree output: ":<mode> <mode> <sha> <sha> <status>\0<path>\0".
function parseRaw(out) {
  const parts = out.split('\0');
  const changes = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const m = /^:(\d+) (\d+) \S+ \S+ (\w)/.exec(parts[i]);
    if (m) changes.push({ oldMode: m[1], newMode: m[2], status: m[3], path: parts[i + 1] });
  }
  return changes;
}

async function findCheckpoint(cwd, sessionId, seq) {
  const cp = (await refsFor(cwd, sessionId)).find(c => c.seq === Number(seq));
  if (!cp) throw new Error('That checkpoint is gone (only the newest ' + KEEP + ' are kept).');
  return cp;
}

// What a rewind to `seq` would change: [{path, status}] where status is what
// happens to the file: 'restore' (changed since), 'recreate' (deleted since),
// 'delete' (added since).
function preview(cwd, sessionId, seq) {
  if (!eligible(cwd) || !safeId(sessionId)) return Promise.resolve({ files: [] });
  return locked(cwd, async () => {
    const cp = await findCheckpoint(cwd, sessionId, seq);
    const now = await stageNow(cwd);
    const changes = parseRaw(await git(cwd, ['diff-tree', '-r', '--no-renames', '-z', `${cp.sha}^{tree}`, now]));
    return { files: changes.map(c => ({ path: c.path, status: c.status === 'A' ? 'delete' : c.status === 'D' ? 'recreate' : 'restore' })) };
  });
}

// Put the folder back as it was at checkpoint `seq`.
async function rewind(cwd, sessionId, seq) {
  if (!eligible(cwd) || !safeId(sessionId)) throw new Error('Checkpoints are not kept for this folder.');
  const cpBefore = await locked(cwd, () => findCheckpoint(cwd, sessionId, seq));
  // The undo point: the folder as it is right now.
  const undo = await snapshot(cwd, sessionId, { kind: 'rewind', target: Number(seq), prompt: cpBefore.prompt });
  return locked(cwd, async () => {
    const cp = await findCheckpoint(cwd, sessionId, seq);
    const changes = parseRaw(await git(cwd, ['diff-tree', '-r', '--no-renames', '-z', `${cp.sha}^{tree}`, undo.tree]));
    const base = path.resolve(cwd);
    const inside = p => { const abs = path.resolve(base, p); return abs.startsWith(base + path.sep) ? abs : null; };

    // Back from the checkpoint: everything changed or deleted since.
    const back = changes.filter(c => c.status !== 'A' && /^(100|120)/.test(c.oldMode)).map(c => c.path);
    if (back.length) {
      const tmpIndex = path.join(shadowDir(cwd), `rewind-index-${process.pid}-${Date.now()}`);
      try {
        await git(cwd, ['read-tree', `${cp.sha}^{tree}`], { env: { GIT_INDEX_FILE: tmpIndex } });
        // A type change (file <-> symlink) needs the old one out of the way.
        for (const c of changes) if (c.status === 'T') { const abs = inside(c.path); if (abs) try { fs.unlinkSync(abs); } catch {} }
        await git(cwd, ['checkout-index', '-f', '-z', '--stdin'], { env: { GIT_INDEX_FILE: tmpIndex }, input: back.join('\0') });
      } finally {
        try { fs.unlinkSync(tmpIndex); } catch {}
      }
    }

    // Gone again: files added since. Regular files and symlinks only.
    let deleted = 0;
    for (const c of changes) {
      if (c.status !== 'A' || !/^(100|120)/.test(c.newMode)) continue;
      const abs = inside(c.path);
      if (!abs) continue;
      try {
        const st = fs.lstatSync(abs);
        if (st.isFile() || st.isSymbolicLink()) { fs.unlinkSync(abs); deleted++; }
      } catch {}
      // Tidy folders this left empty, up to (not including) the session folder.
      let dir = path.dirname(abs);
      while (dir.startsWith(base + path.sep)) {
        try { fs.rmdirSync(dir); } catch { break; }
        dir = path.dirname(dir);
      }
    }
    return { restored: back.length, deleted, undoSeq: undo.seq, files: changes.length };
  });
}

function _setRoot(dir) { root = dir; }

module.exports = { snapshot, list, preview, rewind, eligible, shadowDir, DEFAULT_EXCLUDES, _setRoot };
