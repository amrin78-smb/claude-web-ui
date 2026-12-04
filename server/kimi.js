/* Kimi Code as a second agent: find and spawn the `kimi` CLI, and read its
 * session log for the chat view and live status.
 *
 * Stage 1 is the terminal: a Kimi session is the same pty as a Claude one,
 * started with `kimi` (`--continue` to resume the folder's last session).
 * `--yolo` is Kimi's "Ask When Needed" mode: routine edits and commands run,
 * risky actions, questions and plans still ask — the closest match to how
 * Claude sessions run here, without handing over everything.
 *
 * Stage 2 is everything the Claude mod gives, from Kimi's own files instead.
 * Each Kimi session writes ~/.kimi-code/sessions/wd_<folder>_<hash>/
 * session_<id>/agents/main/wire.jsonl: an append-only event log (protocol
 * 1.5) with the prompts, each step's text/thinking parts, tool calls and
 * results, turn start/end, approval requests, model and token counts.
 * KimiModel turns those rows into the same chat items as chat.js's ChatModel,
 * plus *events* (turn.start / turn.complete / ask / answered / model /
 * measure) that sessionManager feeds to bridgeEvent(), so live status,
 * "needs you" and "finished" notifications, and checkpoints all work as they
 * do for Claude. Events are only acted on for rows read live, never for
 * history loaded at startup.
 *
 * There's no hook into Kimi telling us which log is this pty's, so it's found
 * by folder: state.json in each session directory carries the `cwd`. A fresh
 * session's log appears once Kimi creates it, so until a log written since
 * the spawn shows up, sessionManager keeps looking.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
const pty = require('@lydell/node-pty');
const { ChatModel } = require('./chat');

function kimiHome(env = process.env) {
  return env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
}

function findKimi() {
  const exe = process.platform === 'win32' ? 'kimi.exe' : 'kimi';
  const own = path.join(kimiHome(), 'bin', exe);
  if (fs.existsSync(own)) return own;
  try {
    const out = execSync(process.platform === 'win32' ? 'where kimi' : 'command -v kimi', {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, shell: process.platform === 'win32' ? undefined : '/bin/sh',
    });
    const line = out.split(/\r?\n/).map(s => s.trim()).find(l => l && (process.platform !== 'win32' || /\.(exe|cmd|bat)$/i.test(l)));
    if (line && fs.existsSync(line)) return line;
  } catch {}
  return null;
}

let KIMI = findKimi();
function resolveKimi() {
  if (!KIMI || !fs.existsSync(KIMI)) KIMI = findKimi();
  return KIMI;
}

function kimiStatus() {
  const file = resolveKimi();
  return { found: !!file, path: file };
}

function spawnKimi(cwd, cols = 120, rows = 30, opts = {}) {
  const file = resolveKimi();
  if (!file) {
    const msg = '\r\n  \x1b[1;31mKimi Code CLI not found.\x1b[0m\r\n\r\n  Install it, run `kimi` once to sign in, then start this session again.\r\n';
    return pty.spawn('/bin/sh', ['-c', 'printf "%s" "$0"; exit 127', msg], { name: 'xterm-256color', cols, rows, cwd });
  }
  const args = ['--yolo'];
  if (opts.resume) args.unshift('--continue');
  return pty.spawn(file, args, {
    name: 'xterm-256color', cols, rows, cwd,
    env: { ...process.env, FORCE_COLOR: '3' },
  });
}

// Kimi session directories whose state.json says they ran in `cwd`, newest
// log first: [{ dir, wire, mtime }].
function sessionsFor(cwd, home = kimiHome()) {
  const want = path.resolve(cwd);
  const root = path.join(home, 'sessions');
  const out = [];
  let wds = [];
  try { wds = fs.readdirSync(root); } catch { return out; }
  const base = path.basename(want).toLowerCase();
  for (const wd of wds) {
    // wd_<folder name>_<hash>: skip the other folders without opening them
    // (the name part may be sanitized, so this is only a cheap pre-filter).
    if (!wd.toLowerCase().replace(/[^a-z0-9]/g, '').includes(base.replace(/[^a-z0-9]/g, '').slice(0, 6))) continue;
    let ss = [];
    try { ss = fs.readdirSync(path.join(root, wd)); } catch { continue; }
    for (const s of ss) {
      const dir = path.join(root, wd, s);
      let state;
      try { state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); } catch { continue; }
      if (!state || path.resolve(String(state.cwd || '')) !== want || state.archived) continue;
      const wire = path.join(dir, 'agents', 'main', 'wire.jsonl');
      let mtime = 0;
      try { mtime = fs.statSync(wire).mtimeMs; } catch { continue; }
      out.push({ dir, wire, mtime });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

function hasKimiHistory(cwd) {
  return sessionsFor(cwd).length > 0;
}

// A wire.jsonl path we're willing to tail: inside Kimi's sessions folder.
function validWirePath(p, home = kimiHome()) {
  if (typeof p !== 'string' || !path.isAbsolute(p) || path.basename(p) !== 'wire.jsonl') return null;
  const rel = path.relative(path.join(home, 'sessions'), path.resolve(p));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? path.resolve(p) : null;
}

const textOfParts = (parts) => (Array.isArray(parts) ? parts : []).filter(p => p && p.type === 'text').map(p => p.text || '').join('\n');

/* Kimi's wire rows -> chat items (same shapes as ChatModel's) + events. */
class KimiModel extends ChatModel {
  constructor(addImage) {
    super(addImage);
    this.events = [];
    this.seen = 0;
    this.lastText = '';
    this.lastModel = '';
    this.effort = '';
    this.inTurn = false;
  }

  _id(prefix, row) {
    return `${prefix}:${row.time || 0}:${++this.seen}`;
  }

  apply(row) {
    if (!row || typeof row !== 'object') return;
    if (row.agentId && row.agentId !== 'main') return;     // a subagent's
    const ts = Number(row.time) || Date.now();
    switch (row.type) {
      case 'turn.prompt': {
        const text = textOfParts(row.input).trim();
        if (text) this._put({ id: this._id('p', row), kind: 'user', text: text.slice(0, 20000), images: [], ts });
        // Kimi 2.9 writes no turn-start row of its own: the prompt is it.
        this._start();
        return;
      }
      case 'context.append_loop_event':
        return this._loop(row.event || {}, ts);
      case 'agent.turn.started':        // older Kimi (protocol 1.5, 2.4)
        this._start();
        return;
      case 'agent.turn.ended':
        this._end(row.outcome && row.outcome !== 'done');
        return;
      case 'turn.ended':
        if (row.durationMs) this._put({ id: this._id('d', row), kind: 'notice', level: 'meta', text: `Worked for ${fmt(row.durationMs)}`, ts });
        // Kimi 2.9's turn end: reason "completed", or how it stopped.
        if (row.reason) this._end(!['completed', 'done'].includes(row.reason));
        return;
      case 'profile.bind':              // the session's model and thinking effort
        this._model(row.modelAlias || row.model, row.thinkingEffort);
        return;
      case 'usage.record':              // the model a step actually used
        this._model(row.model, this.effort);
        return;
      case 'interaction.request': {
        const r = row.request || {};
        const d = r.display || {};
        if (row.kind === 'approval') {
          this.events.push({ type: 'ask', kind: 'permission', text: `Allow ${r.toolName || 'this'}?`, tool: String(r.toolName || ''), detail: String(d.command || d.path || r.action || '').slice(0, 1200) });
        } else {
          this.events.push({ type: 'ask', kind: 'question', text: String(r.question || r.action || 'Kimi has a question').slice(0, 300) });
        }
        return;
      }
      case 'interaction.resolved':
        this.events.push({ type: 'answered' });
        return;
      case 'llm.request':               // older Kimi
        this._model(row.model || row.modelAlias, row.thinkingEffort);
        return;
      case 'token_counting.measured':
        if (row.tokens) this.events.push({ type: 'measure', context: { tokens: row.tokens } });
        return;
      case 'full_compaction.complete':
        this._put({ id: this._id('c', row), kind: 'notice', level: 'info', text: 'Conversation compacted', ts });
        return;
      case 'turn.step.interrupted':
        if (row.reason === 'error') this._put({ id: this._id('e', row), kind: 'notice', level: 'error', text: String(row.message || 'Error').slice(0, 600), ts });
        return;
      default:
        return;
    }
  }

  // One turn.start / turn.complete per turn, whichever rows this Kimi writes
  // (older ones wrote agent.turn.* as well as the prompt and turn.ended).
  _start() {
    if (this.inTurn) return;
    this.inTurn = true;
    this.lastText = '';
    this.events.push({ type: 'turn.start' });
  }
  _end(aborted) {
    if (!this.inTurn) return;
    this.inTurn = false;
    this.events.push({ type: 'turn.complete', reason: aborted ? 'aborted' : 'answer', answer: this.lastText.slice(0, 400) });
  }
  // "kimi-code/kimi-for-coding" -> "kimi-for-coding".
  _model(model, effort) {
    model = String(model || '').split('/').pop();
    if (!model) return;
    this.effort = effort ? String(effort) : (this.effort || '');
    if (model + '|' + this.effort === this.lastModel) return;
    this.lastModel = model + '|' + this.effort;
    this.events.push({ type: 'model', model, effort: this.effort });
  }

  _loop(e, ts) {
    switch (e.type) {
      case 'content.part': {
        const part = e.part || {};
        if (part.type === 'text' && part.text && part.text.trim()) {
          this.lastText = part.text;
          this._put({ id: e.uuid || this._id('t', { time: ts }), kind: 'assistant', text: part.text, ts });
        }
        return;
      }
      case 'tool.call': {
        if (!e.toolCallId) return;
        const prev = this.byId.get(e.toolCallId);
        this._put({ ...(prev || {}), id: e.toolCallId, kind: 'tool', name: String(e.name || ''), input: clipArgs(e.args || {}), status: prev ? prev.status : 'running', ts });
        return;
      }
      case 'tool.result': {
        const prev = this.byId.get(e.toolCallId);
        if (!prev) return;
        const r = e.result || {};
        const output = typeof r === 'string' ? r : String(r.output ?? '');
        const item = { ...prev, status: r.isError ? 'error' : 'ok', output: clip(output) };
        // Kimi doesn't record a structured patch; an Edit's own strings make one.
        if (prev.name === 'Edit' && prev.input && typeof prev.input.old_string === 'string') {
          item.patch = [{ oldStart: 0, newStart: 0, lines: [
            ...prev.input.old_string.split('\n').slice(0, 150).map(l => '-' + l),
            ...String(prev.input.new_string ?? '').split('\n').slice(0, 150).map(l => '+' + l),
          ] }];
        }
        this._put(item);
        return;
      }
      default:
        return;
    }
  }

  flush() {
    const out = super.flush();
    out.events = this.events;
    this.events = [];
    return out;
  }
}

function clip(s, max = 2400) {
  s = String(s ?? '');
  if (s.length <= max) return s;
  return s.slice(0, max / 2) + `\n… [${s.length - max} characters hidden] …\n` + s.slice(-max / 2);
}
function clipArgs(v, depth = 0) {
  if (typeof v === 'string') return v.length > 2000 ? v.slice(0, 2000) + '…' : v;
  if (!v || typeof v !== 'object' || depth > 4) return v;
  if (Array.isArray(v)) return v.slice(0, 50).map(x => clipArgs(x, depth + 1));
  const out = {};
  for (const k of Object.keys(v).slice(0, 40)) out[k] = clipArgs(v[k], depth + 1);
  return out;
}
function fmt(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

module.exports = { findKimi, kimiStatus, spawnKimi, sessionsFor, hasKimiHistory, validWirePath, KimiModel, kimiHome };
