/* Who used this server remotely (through the Cloudflare Tunnel), and what was
 * turned away.
 *
 * Local use is not logged: it is this machine's own user. A remote visit is
 * logged as a *connection* — the page's WebSocket, from open to close — with
 * the Access login's email and what Cloudflare tells us about the visitor
 * (`cf-connecting-ip`, `cf-ipcountry`). Logging every HTTP request instead
 * would be a page of asset fetches per visit.
 *
 * Refusals are logged too: anything that reached us without a valid Access
 * login. Cloudflare normally stops those at its edge, so one here means a
 * misconfiguration or someone probing the tunnel directly. Repeats of the same
 * refusal (same IP and reason) within 10 minutes only bump a counter.
 *
 * Kept in memory (the newest 200) and appended to STATE_DIR/access.log as
 * JSON lines, rotated to access.log.1 past 1 MB, so the history survives a
 * restart and a curious person can read the file. Cloudflare's own Access log
 * (Zero Trust -> Logs -> Access) has the attempts that never got this far.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEEP = 200;
const MAX_FILE = 1024 * 1024;
const REPEAT_MS = 10 * 60 * 1000;

let file = path.join(require('./paths').STATE_DIR, 'access.log');
let entries = [];
let loaded = false;

function clip(v, n) {
  return typeof v === 'string' ? v.slice(0, n) : '';
}

// What Cloudflare says about the visitor. These headers are only trustworthy
// because a remote request reached us through the tunnel; they're display
// data here, never used to decide anything.
function who(req) {
  const h = req.headers || {};
  return {
    ip: clip(h['cf-connecting-ip'], 64) || clip(req.socket && req.socket.remoteAddress, 64),
    country: clip(h['cf-ipcountry'], 8),
    ua: clip(h['user-agent'], 300),
  };
}

function load() {
  if (loaded) return;
  loaded = true;
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  const lines = text.split('\n').filter(Boolean).slice(-KEEP * 3);
  // The file holds each connection twice (open, then its close): later lines
  // update earlier ones by id.
  const byId = new Map();
  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || !e.id) continue;
    byId.set(e.id, { ...(byId.get(e.id) || {}), ...e });
  }
  entries = [...byId.values()].slice(-KEEP);
  // A connection with no close line was cut off by a restart.
  for (const e of entries) if (e.kind === 'connect' && !e.end) e.end = e.start, e.cut = true;
}

function write(e) {
  try {
    try {
      if (fs.statSync(file).size > MAX_FILE) fs.renameSync(file, file + '.1');
    } catch {}
    fs.appendFileSync(file, JSON.stringify(e) + '\n', { mode: 0o600 });
  } catch {}
}

function keep(e) {
  entries.push(e);
  if (entries.length > KEEP) entries.shift();
}

// A remote page connected. Returns the entry id, for disconnect().
function connect(req, email) {
  load();
  const e = { id: crypto.randomUUID(), kind: 'connect', start: Date.now(), email: clip(email, 200), ...who(req) };
  keep(e);
  write(e);
  return e.id;
}

function disconnect(id) {
  const e = entries.find(x => x.id === id);
  if (!e || e.end) return;
  e.end = Date.now();
  write({ id, end: e.end });
}

function refused(req, reason) {
  load();
  const w = who(req);
  const now = Date.now();
  const prev = [...entries].reverse().find(x => x.kind === 'refused' && x.ip === w.ip && x.reason === reason && now - x.last < REPEAT_MS);
  if (prev) {
    prev.count += 1;
    prev.last = now;
    return;
  }
  const e = { id: crypto.randomUUID(), kind: 'refused', start: now, last: now, count: 1, reason: clip(reason, 120), path: clip(req.url, 200), ...w };
  keep(e);
  write(e);
}

// Newest first.
function recent(n = 100) {
  load();
  return entries.slice(-n).reverse().map(e => ({ ...e }));
}

function _reset(f) {
  if (f) file = f;
  entries = [];
  loaded = false;
}

module.exports = { connect, disconnect, refused, recent, who, _reset };
