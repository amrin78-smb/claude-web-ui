/* Downloading what a session made: list its folder and stream a file (or a
 * folder as a zip) to the browser — which, through the tunnel, is how a file
 * Claude wrote on this machine reaches a phone or another laptop.
 *
 * Only ever inside the session's own folder, checked on the *real* path, so a
 * symlink can't lead out of it. Hidden entries (any path segment starting
 * with ".") are never listed or served: that keeps .env, .git and, for a
 * session started in the home folder, ~/.ssh, ~/.config and ~/.claude out of
 * reach. Remote requests are behind Access like every other /api route.
 */
const fs = require('fs');
const path = require('path');
const yazl = require('yazl');

const MAX_FILE = 1024 * 1024 * 1024;       // 1 GB for one file
const MAX_ZIP = 1024 * 1024 * 1024;        // 1 GB of input for a folder zip
const MAX_ZIP_FILES = 20000;
const MAX_LIST = 1000;
// Too big and too regenerable to be what someone wants in a zip.
const ZIP_SKIP = new Set(['node_modules', '__pycache__', 'venv']);

class FileError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const hidden = (rel) => rel.split(/[\\/]/).some(seg => seg.startsWith('.'));

// `p` (relative to the folder, or absolute) -> { real, rel } inside `cwd`.
function resolveInside(cwd, p) {
  if (!cwd) throw new FileError(404, 'no folder');
  const want = String(p ?? '');
  if (want.includes('\0')) throw new FileError(400, 'bad path');
  let root;
  try { root = fs.realpathSync(cwd); } catch { throw new FileError(404, 'folder not found'); }
  const abs = path.isAbsolute(want) ? want : path.join(root, want);
  let real;
  try { real = fs.realpathSync(abs); } catch { throw new FileError(404, 'not found'); }
  const rel = path.relative(root, real);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new FileError(403, 'outside the session folder');
  // Checked on what was asked for too: a non-hidden link to a hidden target,
  // or the other way round, is refused either way.
  const asked = path.relative(root, path.resolve(root, want));
  if (hidden(rel) || (!asked.startsWith('..') && hidden(asked))) throw new FileError(403, 'hidden files are not shared');
  return { root, real, rel };
}

// One folder level: folders first, then files, by name.
function listFiles(cwd, dir = '') {
  const { root, real, rel } = resolveInside(cwd, dir || '.');
  if (!fs.statSync(real).isDirectory()) throw new FileError(400, 'not a folder');
  const names = fs.readdirSync(real).filter(n => !n.startsWith('.'));
  const entries = [];
  for (const name of names) {
    if (entries.length >= MAX_LIST) break;
    const full = path.join(real, name);
    let st;
    try { st = fs.statSync(full); } catch { continue; }       // dangling link
    if (fs.lstatSync(full).isSymbolicLink()) {
      // Only links that stay inside the folder (and out of hidden places).
      try { resolveInside(root, path.join(rel, name)); } catch { continue; }
    }
    if (!st.isDirectory() && !st.isFile()) continue;
    entries.push({ name, dir: st.isDirectory(), size: st.isFile() ? st.size : 0, mtime: Math.round(st.mtimeMs) });
  }
  entries.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  return { root, dir: rel.split(path.sep).join('/'), entries, truncated: names.length > entries.length && entries.length >= MAX_LIST };
}

// Files under `real` for a zip: visible ones, skipping symlinks (no way out)
// and the usual generated folders. Throws if it would be too big.
function zipEntries(real) {
  const out = [];
  let total = 0;
  const walk = (dir, prefix) => {
    let names;
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of names) {
      if (d.name.startsWith('.') || d.isSymbolicLink()) continue;
      const full = path.join(dir, d.name);
      const name = prefix ? `${prefix}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (!ZIP_SKIP.has(d.name)) walk(full, name);
      } else if (d.isFile()) {
        const st = fs.statSync(full);
        total += st.size;
        out.push({ full, name, mtime: st.mtime });
        if (total > MAX_ZIP || out.length > MAX_ZIP_FILES) throw new FileError(413, 'folder is too big to zip (over 1 GB or 20,000 files)');
      }
    }
  };
  walk(real, '');
  return out;
}

// Content-Disposition for any file name, ASCII fallback plus RFC 5987 UTF-8.
function disposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

// Stream `p` to `res`: a file as itself, a folder as <name>.zip.
function sendDownload(cwd, p, res) {
  const { root, real } = resolveInside(cwd, p);
  const st = fs.statSync(real);
  const common = { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
  if (st.isFile()) {
    if (st.size > MAX_FILE) throw new FileError(413, 'file is over 1 GB');
    res.set({ ...common, 'Content-Type': 'application/octet-stream', 'Content-Length': String(st.size), 'Content-Disposition': disposition(path.basename(real)) });
    const stream = fs.createReadStream(real);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    return;
  }
  if (!st.isDirectory()) throw new FileError(400, 'not a file');
  const files = zipEntries(real);
  const base = real === root ? path.basename(root) : path.basename(real);
  const zip = new yazl.ZipFile();
  for (const f of files) zip.addFile(f.full, `${base}/${f.name}`, { mtime: f.mtime });
  zip.end();
  res.set({ ...common, 'Content-Type': 'application/zip', 'Content-Disposition': disposition(`${base}.zip`) });
  zip.outputStream.on('error', () => res.destroy());
  zip.outputStream.pipe(res);
}

module.exports = { resolveInside, listFiles, sendDownload, FileError, MAX_FILE };
