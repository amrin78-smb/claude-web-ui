/* Chat view: a session's conversation as messages, not terminal cells.
 *
 * The CLI already keeps the whole conversation as a JSONL transcript
 * (~/.claude/projects/<slug>/<conversation>.jsonl), one row per prompt,
 * response block, tool result and notice, appended as they happen. The bridge
 * mod tells us which file (classic SessionStart carries `transcript_path`), and
 * a ChatLog tails it, turning rows into a short list of items the page draws.
 *
 * Reading the file rather than shipping every row through the mod buys two
 * things: history for free (resume a session and its earlier conversation is
 * there), and nothing heavy crossing the bridge. The one thing a file can't
 * give is text while it streams; that comes from the mod as `partial` events.
 *
 * Items (all carry `id`, `kind`, `ts`):
 *   user       { text, images }        what the person typed
 *   assistant  { text }                Claude's reply (markdown)
 *   tool       { name, input, status, output, images, patch, bg }
 *   command    { text, output }        a slash command / local command
 *   queued     { text }                typed while Claude was busy
 *   notice     { text, level }         compaction, recaps, errors, timings
 * `bg` marks a call that started something in the background (an async
 * Agent, a backgrounded Bash, a Monitor): { id, kind, label, state, summary,
 * endTs }. It's `running` until the task-notification naming it arrives.
 * Tool output and inputs are clipped: this is a view, the transcript keeps
 * the whole thing.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const KEEP_ITEMS = 300;
const TAIL_BYTES = 8 * 1024 * 1024;   // how far back a fresh load reads
const OUTPUT_CLIP = 2400;
const STRING_CLIP = 2000;
const PATCH_LINES = 400;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

// Where the CLI keeps transcripts. A path the mod reports must be inside one,
// or we'd be tailing whatever file a Bash child that inherited the token named.
function transcriptRoots(env = process.env) {
  const roots = [path.join(os.homedir(), '.claude', 'projects')];
  if (env.CLAUDE_CONFIG_DIR) roots.push(path.join(env.CLAUDE_CONFIG_DIR, 'projects'));
  return roots;
}

function validTranscriptPath(p, roots = transcriptRoots()) {
  if (typeof p !== 'string' || !path.isAbsolute(p) || !p.endsWith('.jsonl')) return null;
  const resolved = path.resolve(p);
  for (const root of roots) {
    const rel = path.relative(path.resolve(root), resolved);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return resolved;
  }
  return null;
}

function clip(s, max = STRING_CLIP) {
  s = String(s ?? '');
  return s.length > max ? s.slice(0, max) + `… [${s.length - max} more]` : s;
}

// Long output keeps its head and tail: the error is usually at the end.
function clipOutput(s) {
  s = String(s ?? '');
  if (s.length <= OUTPUT_CLIP) return s;
  const half = OUTPUT_CLIP / 2;
  return s.slice(0, half) + `\n… [${s.length - OUTPUT_CLIP} characters hidden] …\n` + s.slice(-half);
}

// Tool inputs, every string clipped, nesting bounded.
function clipInput(v, depth = 0) {
  if (typeof v === 'string') return clip(v);
  if (!v || typeof v !== 'object' || depth > 4) return v;
  if (Array.isArray(v)) return v.slice(0, 50).map(x => clipInput(x, depth + 1));
  const out = {};
  for (const k of Object.keys(v).slice(0, 40)) out[k] = clipInput(v[k], depth + 1);
  return out;
}

const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

function tagText(text, tag) {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text);
  return m ? m[1].trim() : null;
}

function sniffImage(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.length > 4 && buf.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  if (buf.length > 12 && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// An image content block -> { mediaType, bytes }, or null.
function imageBlock(b) {
  if (!b || b.type !== 'image') return null;
  const src = b.source || b.file || b;
  const data = src.data ?? src.base64;
  if (typeof data !== 'string' || !data || data.length > 16 * 1024 * 1024) return null;
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length) return null;
  const declared = [src.media_type, src.type, src.mimeType].find(t => typeof t === 'string' && t.startsWith('image/'));
  const mediaType = IMAGE_TYPES.has(declared) ? declared : sniffImage(bytes);
  return mediaType && IMAGE_TYPES.has(mediaType) ? { mediaType, bytes } : null;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(b => b && b.type === 'text').map(b => b.text || '').join('\n');
}

// A queued prompt's text as its user row will show it (no "[Image #N]"
// markers), so the two can be matched up.
function queuedText(content) {
  return textOf(content).replace(/\[Image #\d+\]\s?/g, '').trim();
}

// Edit/Write results carry a structured patch: hunks of ' '/'+'/'-' lines.
function patchOf(r) {
  const hunks = r && Array.isArray(r.structuredPatch) ? r.structuredPatch : null;
  if (!hunks) return null;
  const out = [];
  let lines = 0;
  for (const h of hunks) {
    if (lines >= PATCH_LINES) break;
    const ls = Array.isArray(h.lines) ? h.lines.slice(0, PATCH_LINES - lines).map(l => clip(l, 400)) : [];
    lines += ls.length;
    out.push({ oldStart: h.oldStart, newStart: h.newStart, lines: ls });
  }
  return out;
}

// What a tool result says it started in the background, from its
// toolUseResult: an async Agent ({isAsync, agentId}), a backgrounded Bash
// ({backgroundTaskId}) or a Monitor ({taskId}). Null for anything else.
function backgroundOf(name, input, r) {
  if (!r || typeof r !== 'object') return null;
  const i = input || {};
  let id = null;
  let kind = null;
  if (r.isAsync && r.agentId) { id = r.agentId; kind = 'agent'; }
  else if (r.backgroundTaskId) { id = r.backgroundTaskId; kind = 'shell'; }
  else if (name === 'Monitor' && r.taskId) { id = r.taskId; kind = 'monitor'; }
  if (!id) return null;
  const label = String(r.description || i.description || i.command || i.prompt || kind).split('\n')[0];
  return { id: String(id), kind, label: clip(label, 160), state: 'running' };
}

// A finished background task reports with a <task-notification>: which task,
// how it ended. A Monitor's interim events carry no <status> (still running).
const ENDED = new Set(['completed', 'failed', 'killed', 'stopped', 'error', 'cancelled']);
function parseTaskNote(text) {
  if (!/^\s*<task-notification>/.test(text)) return null;
  return {
    taskId: tagText(text, 'task-id'),
    toolUseId: tagText(text, 'tool-use-id'),
    status: tagText(text, 'status'),
    summary: tagText(text, 'summary'),
  };
}

/* Turns transcript rows into items. Holds the items and the tool-call index,
 * and reports what changed per batch of rows. `addImage(img, tool)` stores a
 * picture and returns its id (sessionManager's store, shared with the Images
 * panel, which dedupes by content). */
class ChatModel {
  constructor(addImage = () => null) {
    this.addImage = addImage;
    this.items = [];
    this.byId = new Map();
    this.changed = new Map();
    this.removed = new Set();
  }

  _put(item) {
    if (!this.byId.has(item.id)) this.items.push(item);
    else this.items[this.items.indexOf(this.byId.get(item.id))] = item;
    this.byId.set(item.id, item);
    this.changed.set(item.id, item);
    this.removed.delete(item.id);
  }

  _remove(id) {
    const item = this.byId.get(id);
    if (!item) return;
    this.items.splice(this.items.indexOf(item), 1);
    this.byId.delete(id);
    this.changed.delete(id);
    this.removed.add(id);
  }

  _images(blocks, tool) {
    const ids = [];
    for (const b of Array.isArray(blocks) ? blocks : []) {
      const img = imageBlock(b);
      if (img) {
        const id = this.addImage(img, tool);
        if (id) ids.push(id);
      }
    }
    return ids;
  }

  // Apply one parsed transcript row.
  apply(row) {
    if (!row || typeof row !== 'object' || row.isSidechain) return;
    const ts = Date.parse(row.timestamp) || Date.now();
    switch (row.type) {
      case 'user': return this._user(row, ts);
      case 'assistant': return this._assistant(row, ts);
      case 'system': return this._system(row, ts);
      case 'queue-operation': return this._queue(row, ts);
      case 'attachment': return this._attachment(row, ts);
      default: return;
    }
  }

  _user(row, ts) {
    const content = row.message && row.message.content;
    // Tool results ride in user rows.
    if (Array.isArray(content) && content.some(b => b && b.type === 'tool_result')) {
      for (const b of content) {
        if (!b || b.type !== 'tool_result') continue;
        const prev = this.byId.get(b.tool_use_id);
        const tool = prev ? prev.name : '';
        const blocks = Array.isArray(b.content) ? b.content : null;
        const output = blocks ? textOf(blocks) : String(b.content ?? '');
        const item = {
          ...(prev || { id: b.tool_use_id, kind: 'tool', name: '', input: {}, ts }),
          status: b.is_error ? 'error' : 'ok',
          output: clipOutput(output),
          images: this._images(blocks, tool),
        };
        const patch = patchOf(row.toolUseResult);
        if (patch) item.patch = patch;
        // TaskCreate's result names the task's id, which later TaskUpdates use.
        const task = row.toolUseResult && row.toolUseResult.task;
        if (task && (typeof task.id === 'string' || typeof task.id === 'number')) item.taskId = String(task.id);
        const bg = !b.is_error && !item.bg && backgroundOf(tool, item.input, row.toolUseResult);
        if (bg) item.bg = bg;
        this._put(item);
        // Stopping a background task ends it, whether or not its own report follows.
        if (tool === 'TaskStop' && !b.is_error && item.input && item.input.task_id) {
          this._endTask({ taskId: String(item.input.task_id), status: 'killed' }, ts);
        }
      }
      return;
    }
    if (row.isMeta || row.isCompactSummary) {
      if (row.isCompactSummary) this._put({ id: row.uuid, kind: 'notice', level: 'info', text: 'Earlier conversation summarized', ts });
      return;
    }
    // "[Image #1]" is where the CLI noted a pasted picture; the picture itself
    // is shown, so the marker isn't.
    let text = textOf(content).replace(SYSTEM_REMINDER, '').replace(/\[Image #\d+\]\s?/g, '').trim();
    const images = Array.isArray(content) ? this._images(content, 'paste') : [];
    if (!text && !images.length) return;

    // Slash commands and the shell escape are recorded as tagged text.
    const cmd = tagText(text, 'command-name');
    if (cmd !== null) {
      const args = tagText(text, 'command-args');
      return this._put({ id: row.uuid, kind: 'command', text: `${cmd}${args ? ' ' + args : ''}`, output: '', ts });
    }
    const stdout = tagText(text, 'local-command-stdout');
    if (stdout !== null) return this._attachOutput(row.uuid, stdout, ts);
    const bash = tagText(text, 'bash-input');
    if (bash !== null) return this._put({ id: row.uuid, kind: 'command', text: `! ${bash}`, output: '', ts });
    const bashOut = tagText(text, 'bash-stdout');
    if (bashOut !== null) {
      const err = tagText(text, 'bash-stderr');
      return this._attachOutput(row.uuid, [bashOut, err].filter(Boolean).join('\n'), ts);
    }
    const note = parseTaskNote(text);
    if (note) {
      this._endTask(note, ts);
      const summary = note.summary || 'A background task finished';
      return this._put({ id: row.uuid, kind: 'notice', level: 'info', text: summary, ts });
    }
    // A queued prompt reaching the model replaces its "queued" placeholder.
    this._dropQueued(text);
    this._put({ id: row.uuid, kind: 'user', text: clip(text, 20000), images, ts });
  }

  // Command output belongs to the command just before it.
  _attachOutput(uuid, output, ts) {
    const last = this.items[this.items.length - 1];
    if (last && last.kind === 'command' && !last.output) {
      return this._put({ ...last, output: clipOutput(output) });
    }
    if (output.trim()) this._put({ id: uuid, kind: 'notice', level: 'info', text: clipOutput(output), ts });
  }

  _assistant(row, ts) {
    const content = row.message && row.message.content;
    if (!Array.isArray(content)) return;
    content.forEach((b, i) => {
      if (!b) return;
      if (b.type === 'text' && b.text && b.text.trim()) {
        // Assistant rows normally hold one block; the index keeps ids unique if not.
        this._put({ id: i ? `${row.uuid}:${i}` : row.uuid, kind: 'assistant', text: b.text, ts });
      } else if (b.type === 'tool_use' && b.id) {
        const prev = this.byId.get(b.id);
        this._put({ ...(prev || {}), id: b.id, kind: 'tool', name: String(b.name || ''), input: clipInput(b.input || {}), status: prev ? prev.status : 'running', ts });
      }
    });
    if (row.isApiErrorMessage || row.error) {
      this._put({ id: row.uuid + ':err', kind: 'notice', level: 'error', text: clip(textOf(content) || 'API error', 600), ts });
    }
  }

  _system(row, ts) {
    switch (row.subtype) {
      case 'compact_boundary':
        return this._put({ id: row.uuid, kind: 'notice', level: 'info', text: 'Conversation compacted', ts });
      case 'local_command': {
        const text = String(row.content || '');
        const cmd = tagText(text, 'command-name');
        if (cmd !== null) {
          const args = tagText(text, 'command-args');
          return this._put({ id: row.uuid, kind: 'command', text: `${cmd}${args ? ' ' + args : ''}`, output: '', ts });
        }
        const out = tagText(text, 'local-command-stdout') ?? tagText(text, 'local-command-stderr');
        if (out !== null) return this._attachOutput(row.uuid, out, ts);
        return;
      }
      case 'turn_duration': {
        const ms = Number(row.durationMs);
        if (!ms) return;
        return this._put({ id: row.uuid, kind: 'notice', level: 'meta', text: `Worked for ${formatDuration(ms)}`, ts });
      }
      case 'away_summary':
        return this._put({ id: row.uuid, kind: 'notice', level: 'recap', text: clip(row.content, 1200), ts });
      case 'api_error':
        return this._put({ id: row.uuid, kind: 'notice', level: 'error', text: clip(row.content || 'API error', 600), ts });
      case 'informational':
        if (row.content) this._put({ id: row.uuid, kind: 'notice', level: 'info', text: clip(row.content, 600), ts });
        return;
      default:
        return;
    }
  }

  // Prompts typed while Claude works wait in a queue; show them as pending
  // until they reach the model or are taken back. They reach it one of two
  // ways: 'dequeue' then an ordinary user row (sent after the turn), or —
  // the usual case mid-turn — 'remove' with reason "absorbed_mid_turn" and
  // then an `attachment` row of type queued_command carrying the prompt,
  // with *no* user row at all. Treating that 'remove' as "taken back" made
  // every message typed during a turn vanish from the chat.
  _queue(row, ts) {
    const text = queuedText(row.content);
    if (row.operation === 'enqueue' && text) {
      // A background task's report is queued too; it's shown when it lands,
      // but the task has ended now — it may sit in the queue for a whole turn.
      const note = parseTaskNote(text);
      if (note) return this._endTask(note, ts);
      const id = 'q:' + crypto.createHash('sha1').update(text + row.timestamp).digest('hex').slice(0, 16);
      this._put({ id, kind: 'queued', text: clip(text, 4000), ts });
    } else if (row.operation === 'remove' && row.reason === 'absorbed_mid_turn') {
      // Delivered into the running turn: the queued_command row that follows
      // replaces the placeholder with the message itself.
    } else if (row.operation === 'remove' || row.operation === 'popAll') {
      // Taken back into the prompt box or dropped.
      for (const it of this.items.filter(i => i.kind === 'queued')) {
        if (!text || it.text === text) { this._remove(it.id); if (text) break; }
      }
    }
    // 'dequeue' is the prompt being sent: its user row removes the placeholder.
  }

  // A queued prompt delivered mid-turn. `prompt` is the text, or content
  // blocks when it carried a picture; shown exactly as a user row would be.
  _attachment(row, ts) {
    const a = row.attachment;
    if (!a || a.type !== 'queued_command' || !row.uuid) return;
    if (typeof a.prompt !== 'string' && !Array.isArray(a.prompt)) return;
    this._user({ uuid: row.uuid, message: { role: 'user', content: a.prompt } }, ts);
  }

  // Mark the call that started a background task as ended.
  _endTask(note, ts) {
    if (!note || !ENDED.has(String(note.status || '').toLowerCase())) return;
    let item = note.toolUseId ? this.byId.get(note.toolUseId) : null;
    if (!item || !item.bg) item = this.items.find(i => i.bg && i.bg.id === note.taskId);
    if (!item || !item.bg || item.bg.state !== 'running') return;
    this._put({ ...item, bg: { ...item.bg, state: String(note.status).toLowerCase(), summary: note.summary ? clip(note.summary, 300) : undefined, endTs: ts } });
  }

  _dropQueued(text) {
    const q = this.items.find(i => i.kind === 'queued' && (i.text === text || text.includes(i.text)));
    if (q) this._remove(q.id);
  }

  // What changed since the last call, and trim to KEEP_ITEMS.
  flush() {
    while (this.items.length > KEEP_ITEMS) {
      const gone = this.items.shift();
      this.byId.delete(gone.id);
      this.changed.delete(gone.id);
    }
    const out = { items: [...this.changed.values()], removed: [...this.removed], events: [] };
    this.changed.clear();
    this.removed.clear();
    return out;
  }
}

function formatDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/* Tails one transcript file into a ChatModel. `poll()` reads whatever was
 * appended since last time; only complete lines are consumed, so a row the
 * CLI is halfway through writing waits for the next poll. */
class ChatLog {
  // `Model` turns rows into items: ChatModel for Claude's transcript,
  // kimi.js's KimiModel for Kimi's wire log.
  constructor(file, addImage, Model = ChatModel) {
    this.file = file;
    this.Model = Model;
    this.model = new Model(addImage);
    this.offset = 0;
    this.loaded = false;
  }

  _readRange(start, end) {
    const len = end - start;
    if (len <= 0) return '';
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(this.file, 'r');
    try { fs.readSync(fd, buf, 0, len, start); } finally { fs.closeSync(fd); }
    return buf;
  }

  _consume(buf, skipFirstLine) {
    let end = buf.lastIndexOf(0x0a);
    if (end < 0) return 0;
    let text = buf.toString('utf8', 0, end);
    if (skipFirstLine) {
      const nl = text.indexOf('\n');
      text = nl < 0 ? '' : text.slice(nl + 1);
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      this.model.apply(row);
    }
    return end + 1;
  }

  // Returns { reset, items, removed } or null when nothing changed.
  poll() {
    let size;
    try { size = fs.statSync(this.file).size; } catch { return null; }
    let reset = false;
    if (!this.loaded || size < this.offset) {
      // First read (or the file was rewritten): start from the tail.
      this.model = new this.Model(this.model.addImage);
      const start = Math.max(0, size - TAIL_BYTES);
      const buf = this._readRange(start, size);
      this.offset = start + (buf.length ? this._consume(buf, start > 0) : 0);
      this.loaded = true;
      reset = true;
    } else if (size > this.offset) {
      const buf = this._readRange(this.offset, size);
      this.offset += this._consume(buf, false);
    } else {
      return null;
    }
    const delta = this.model.flush();
    if (!reset && !delta.items.length && !delta.removed.length && !delta.events.length) return null;
    return { reset, ...delta };
  }

  snapshot() {
    return this.model.items;
  }
}

module.exports = { ChatModel, ChatLog, validTranscriptPath, transcriptRoots, imageBlock, formatDuration, KEEP_ITEMS };
