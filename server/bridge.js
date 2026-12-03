/* The bridge between a session's Claude process and this server.
 *
 * Every session is launched with the mod in `mod/` (`--plugin-dir`), which
 * posts what the CLI is doing — turn start/finish, a question waiting on the
 * person, context fill, cost — to POST /api/bridge. That replaces guessing from
 * terminal output, which can't tell "thinking quietly" from "done", or "done"
 * from "waiting for your answer".
 *
 * The token is minted per server run and handed to each pty via its env, so
 * only processes this server started can post. Sessions never outlive the
 * server (a restart kills every pty), so a fresh token each run costs nothing.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MOD_DIR = path.join(__dirname, '..', 'mod');
const TOKEN = crypto.randomBytes(24).toString('hex');

// Mods (a plugin's hooks module) arrived in Claude Code 2.1.287. An older CLI
// would read the mod's hooks.json as a broken settings-hooks file, so it is
// only passed to a CLI known to understand it — or one whose version we could
// not read, since the CLI auto-updates and a failed `--version` is far more
// likely a slow first run than a two-month-old install.
const MIN_VERSION = [2, 1, 287];

let port = null;
let cliVersion = null;

function configure(opts) {
  if (opts.port != null) port = opts.port;
}

function parseVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function atLeast(v, min) {
  for (let i = 0; i < 3; i++) {
    if (v[i] !== min[i]) return v[i] > min[i];
  }
  return true;
}

function setCliVersion(text) {
  cliVersion = parseVersion(text);
}

function enabled(env = process.env) {
  if (env.CLAUDE_WEB_UI_NO_MOD === '1') return false;
  if (port == null) return false;
  if (cliVersion && !atLeast(cliVersion, MIN_VERSION)) return false;
  return fs.existsSync(path.join(MOD_DIR, 'hooks', 'hooks.json'));
}

// What spawnClaude adds for one session: the flag and the env the mod reads.
// `enabled()` false means nothing at all — a plain session, as before.
function launchFor(sessionId, env = process.env) {
  if (!sessionId || !enabled(env)) return { args: [], env: {} };
  return {
    args: ['--plugin-dir', MOD_DIR],
    env: {
      CLAUDE_WEB_UI_BRIDGE: `http://127.0.0.1:${port}/api/bridge`,
      CLAUDE_WEB_UI_SESSION: sessionId,
      CLAUDE_WEB_UI_TOKEN: TOKEN,
    },
  };
}

const TYPES = new Set(['start', 'turn.start', 'turn.complete', 'measure', 'ask', 'answered', 'end', 'image', 'transcript', 'partial', 'commands', 'model']);
const COMMAND_SOURCES = new Set(['builtin', 'plugin', 'user', 'mcp']);
const ASK_KINDS = new Set(['question', 'plan', 'permission']);
const PARTIAL_MAX = 60000;

// AskUserQuestion's questions, as the chat view draws them for answering.
function parseQuestions(list) {
  if (!Array.isArray(list)) return undefined;
  const out = list.slice(0, 4).filter(q => q && typeof q === 'object').map(q => ({
    question: str(q.question, 400),
    header: str(q.header, 60),
    multiSelect: q.multiSelect === true,
    options: (Array.isArray(q.options) ? q.options : []).slice(0, 8).filter(o => o && typeof o === 'object')
      .map(o => ({ label: str(o.label, 120), description: str(o.description, 300) })),
  }));
  return out.length ? out : undefined;
}

// Pictures we will hold and serve back to the page: only types a browser draws
// as an <img>, never SVG (script), and a size cap well past any screenshot.
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_IMAGE_BASE64 = 12 * 1024 * 1024;

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

// Reduce a posted body to the fields we act on, or null if it isn't one of
// ours. The poster is a process we launched, but its Bash children inherit the
// token, so the body is still treated as input: known types, bounded strings.
function parseEvent(body) {
  if (!body || typeof body !== 'object') return null;
  const type = body.type;
  if (!TYPES.has(type)) return null;
  const session = str(body.session, 100);
  if (!session) return null;
  const ev = { type, session };
  if (type === 'turn.complete') {
    ev.reason = str(body.reason, 20) || 'answer';
    ev.answer = str(body.answer, 400);
  } else if (type === 'ask') {
    ev.kind = ASK_KINDS.has(body.kind) ? body.kind : 'question';
    ev.text = str(body.text, 300);
    const questions = ev.kind === 'question' ? parseQuestions(body.questions) : undefined;
    if (questions) ev.questions = questions;
    if (ev.kind === 'plan' && body.plan) ev.plan = str(body.plan, 40000);
    if (ev.kind === 'permission') {
      ev.tool = str(body.tool, 120);
      ev.detail = str(body.detail, 1200);
    }
  } else if (type === 'measure') {
    const c = body.context && typeof body.context === 'object' ? body.context : {};
    ev.context = { tokens: num(c.tokens), window: num(c.window), percent: num(c.percent) };
    ev.cost = num(body.cost);
    if (Array.isArray(body.rateLimits)) {
      ev.rateLimits = body.rateLimits.slice(0, 8)
        .filter(r => r && typeof r === 'object' && num(r.percentUsed) !== undefined)
        .map(r => ({ kind: str(r.kind, 40), percentUsed: num(r.percentUsed), resetsAt: str(r.resetsAt, 40) || null }));
    }
  } else if (type === 'commands') {
    if (!Array.isArray(body.commands)) return null;
    ev.commands = body.commands.slice(0, 600)
      .filter(c => c && typeof c.name === 'string' && /^[\w:.\-]{1,80}$/.test(c.name))
      .map(c => ({ name: c.name, description: str(c.description, 200), source: COMMAND_SOURCES.has(c.source) ? c.source : 'builtin' }));
  } else if (type === 'model') {
    ev.model = str(body.model, 80);
    ev.effort = str(body.effort, 20);
    if (!ev.model) return null;
  } else if (type === 'transcript') {
    // Validated again where it is used (chat.validTranscriptPath): a path
    // inside the CLI's own projects folder, ending .jsonl.
    ev.path = str(body.path, 4096);
    if (!ev.path) return null;
  } else if (type === 'partial') {
    ev.done = body.done === true;
    ev.seq = num(body.seq) ?? 0;
    const text = typeof body.text === 'string' ? body.text : '';
    // The newest text matters most: keep the tail of a very long reply.
    ev.text = text.length > PARTIAL_MAX ? text.slice(-PARTIAL_MAX) : text;
  } else if (type === 'end') {
    ev.conversation = str(body.conversation, 100);
  } else if (type === 'image') {
    if (!IMAGE_TYPES.has(body.mediaType)) return null;
    if (typeof body.data !== 'string' || !body.data || body.data.length > MAX_IMAGE_BASE64) return null;
    const bytes = Buffer.from(body.data, 'base64');
    if (!bytes.length) return null;
    ev.mediaType = body.mediaType;
    ev.bytes = bytes;
    ev.tool = str(body.tool, 100);
  }
  return ev;
}

function authorized(header) {
  const a = Buffer.from(String(header || ''));
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { MOD_DIR, MIN_VERSION, configure, setCliVersion, parseVersion, atLeast, enabled, launchFor, parseEvent, authorized, get TOKEN() { return TOKEN; } };
