/* SessionManager — persistent, multi-session PTY manager.
 *
 * Holds a Map<id, {pty, cwd, title, status, buffer}>. PTYs live HERE, not tied
 * to any WebSocket, so they survive page reloads. Subscribers (WebSockets) listen
 * on an EventEmitter for 'data' | 'session' | 'closed' and replay scrollback on
 * attach.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { spawnClaude, hasClaudeHistory } = require('./claude');
const kimi = require('./kimi');

// Which CLI a session runs. 'claude' unless asked otherwise.
const AGENTS = new Set(['claude', 'kimi']);
const agentOf = a => (AGENTS.has(a) ? a : 'claude');
function hasHistory(agent, cwd) {
  return agent === 'kimi' ? kimi.hasKimiHistory(cwd) : hasClaudeHistory(cwd);
}
function validLogPath(agent, p) {
  return agent === 'kimi' ? kimi.validWirePath(p) : validTranscriptPath(p);
}
const { readUsage } = require('./usage');
const wakeLock = require('./wakeLock');
const { ChatLog, validTranscriptPath } = require('./chat');
const checkpoints = require('./checkpoints');

// How often live sessions' transcripts are checked for new rows. Bridge
// events (a turn ending, a stream finishing) also trigger a read at once.
const CHAT_POLL_MS = 400;
// How long the CLI gets to load a pasted picture before the next keystrokes.
const IMAGE_PASTE_MS = 800;

// Scrollback cap per session (~256 KB). On overflow we trim from the front so
// the most recent output is always retained.
const BUFFER_CAP = 256 * 1024;

// How long pty output must be quiet before we consider a session idle again.
const IDLE_MS = 1500;

// Strip ANSI escapes and return the last non-empty line of a buffer, for the
// "finished" notification preview.
function lastLine(buffer) {
  // CSI codes, and OSC ones (titles, hyperlinks: ESC ] … BEL or ESC \\).
  const clean = String(buffer || '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?<>=]*[A-Za-z]/g, '');
  const lines = clean.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const line = lines[lines.length - 1] || '';
  return line.length > 120 ? line.slice(0, 120) + '…' : line;
}

// Collapse an answer to one short line for the notification preview.
function oneLine(text) {
  const line = String(text || '').replace(/\s+/g, ' ').trim();
  return line.length > 120 ? line.slice(0, 120) + '…' : line;
}

// Bridge-reported state, reset whenever the pty is replaced or exits: it
// describes one Claude process, and the next one reports afresh (or never, on
// a CLI without mods — which leaves the output timer in charge, as before).
function blankBridge() {
  return { bridged: false, activity: null, waiting: null, context: null, cost: null, partial: '', _partialSeq: 0, model: null, effort: null };
}

// Pictures tool calls handed Claude (screenshots, mostly), newest last. Kept in
// memory only, and not reset on respawn: they are what the person looks back
// through, and a restart shouldn't wipe the screenshot they were studying.
const IMAGE_KEEP = 20;
const IMAGE_BYTES_CAP = 40 * 1024 * 1024;

function imageHash(bytes) {
  return crypto.createHash('sha1').update(bytes).digest('hex');
}

function imageMeta(img) {
  return { id: img.id, ts: img.ts, tool: img.tool, mediaType: img.mediaType, size: img.bytes.length };
}

// Where the open-session list is persisted so it survives a SERVER restart (not
// just a page reload). We store only metadata (id/cwd/title) — never the live
// pty — and rehydrate them as 'stopped' ghosts the user can resume.
const SESSIONS_PATH = path.join(require('./paths').STATE_DIR, 'sessions.json');

class SessionManager extends EventEmitter {
  constructor() {
    super();
    /** @type {Map<string, {pty:any, cwd:string, title:string, status:string, buffer:string}>} */
    this.sessions = new Map();
    // Count of sessions currently busy, across ALL sessions — the wake lock is
    // held while this is > 0 and released the moment it drops back to 0, so one
    // session going idle doesn't cut the lock while another is still running.
    this._busyCount = 0;
  }

  // Single choke point for every session.busy transition, so the wake lock stays
  // correct no matter which code path flips it (normal idle-out, pty exit, or a
  // session getting closed mid-run).
  _setBusy(session, busy) {
    if (session.busy === busy) return;
    session.busy = busy;
    this._busyCount += busy ? 1 : -1;
    if (busy && this._busyCount === 1) wakeLock.acquire();
    else if (!busy && this._busyCount <= 0) {
      this._busyCount = 0;
      wakeLock.release();
    }
  }

  // Serialize a session for the wire (no pty/buffer). `resumable` tells the UI a
  // prior Claude conversation exists for this folder that `--continue` can reopen.
  // `busy` is true while output is actively streaming since the user's last
  // prompt; `usage`/`preview` are refreshed each time a session goes idle.
  //
  // The rest comes from the bridge mod (see bridge.js) and is null until it
  // reports: `activity` is 'working' | 'waiting' | 'idle', `waiting` says what
  // Claude is waiting on ({kind: 'question'|'plan', text}), `context` is the
  // window's fill and `cost` the session's estimated spend in USD.
  _wire(s) {
    return {
      id: s.id, cwd: s.cwd, title: s.title, status: s.status, resumable: !!s.resumable,
      busy: !!s.busy, usage: s.usage || null, preview: s.preview || '',
      bridged: !!s.bridged, activity: s.activity || null, waiting: s.waiting || null,
      context: s.context || null, cost: s.cost ?? null,
      images: (s.images || []).map(imageMeta),
      chat: !!s.transcript,
      agent: s.agent || 'claude',
      model: s.model || null, effort: s.effort || null,
      // When this process started: background tasks launched before it died
      // with the previous one, whatever the transcript last said about them.
      startedAt: s.startedAt || null,
    };
  }

  // Store a picture for a session, once: the bridge forwards a screenshot as
  // the tool returns it, and the transcript records the same bytes a moment
  // later. Returns the image id either way.
  _addImage(s, img, tool) {
    if (!s.images) s.images = [];
    const hash = imageHash(img.bytes);
    const known = s.images.find(i => i.hash === hash);
    if (known) return known.id;
    // Random, not a counter: the URL is cached as immutable, and a counter
    // restarts with the server while the session id carries on.
    const entry = { id: crypto.randomUUID(), hash, ts: Date.now(), tool: tool || '', mediaType: img.mediaType, bytes: img.bytes };
    s.images.push(entry);
    let total = s.images.reduce((n, i) => n + i.bytes.length, 0);
    while (s.images.length > IMAGE_KEEP || (s.images.length > 1 && total > IMAGE_BYTES_CAP)) {
      total -= s.images.shift().bytes.length;
    }
    s._imagesChanged = true;
    return entry.id;
  }

  // ---- chat view (see chat.js) ----

  // Point a session's chat at a transcript file. A new conversation (/clear,
  // a resume that forks) gets a new file, and the chat starts over with it.
  setTranscript(s, file) {
    const valid = validLogPath(s.agent, file);
    if (!valid) return false;
    if (s.transcript === valid && s.chat) {
      // Same conversation (a resume): keep the log, but this is a new
      // process, so the poller may have stopped when the last one exited.
      this._ensureChatTimer();
      return true;
    }
    s.transcript = valid;
    s.chat = this._newLog(s, valid);
    s.partial = '';
    this._persist();
    this._pollChat(s);
    this._ensureChatTimer();
    return true;
  }

  _newLog(s, file) {
    return new ChatLog(file, (img, tool) => this._addImage(s, img, tool), s.agent === 'kimi' ? kimi.KimiModel : undefined);
  }

  // Kimi sessions: find this pty's log by folder (see kimi.js). A resumed
  // session takes the folder's newest log at once; a fresh one waits for a
  // log written since it started. Settled once a log newer than the spawn
  // is bound.
  _locateKimi(s) {
    if (s.agent !== 'kimi' || s._kimiLocked || !s.pty) return;
    const now = Date.now();
    if (s._kimiNextLook && now < s._kimiNextLook) return;
    s._kimiNextLook = now + 1500;
    const since = s._kimiSince || 0;
    const found = kimi.sessionsFor(s.cwd).find(x => !since || x.mtime >= since - 2000);
    if (!found) return;
    if (found.mtime >= (s._kimiSpawned || 0)) s._kimiLocked = true;
    if (s.transcript !== found.wire) {
      // A fresh session's log is created by its first message, so everything
      // in it is this run's: its first read is live, not history to skip.
      s._liveFromStart = !!s._kimiSince;
      this.setTranscript(s, found.wire);
    }
  }

  // Kimi's first start in a folder asks "Trust this project?" before anything
  // else, in the terminal only. Surface it as a waiting card, or a chat-view
  // user just sees a session that never answers. Only looked for until the
  // first key is sent: the dialog only ever comes first.
  _kimiTrust(s, d) {
    s._kimiTail = (s._kimiTail + String(d).replace(/\x1b\[[0-9;?<>=]*[a-zA-Z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')).slice(-4000);
    if (!s.waiting && /Trust this project\?/.test(s._kimiTail) && /Trust and continue/.test(s._kimiTail)) {
      s.waiting = { kind: 'trust', text: 'Trust this folder?' };
      s.activity = 'waiting';
      this._setBusy(s, false);
      this._emitSession(s);
    }
  }

  // Read whatever the CLI appended and tell the pages.
  _pollChat(s) {
    if (!s.chat || s._polling) return;
    let delta;
    s._polling = true;
    try { delta = s.chat.poll(); } catch { return; } finally { s._polling = false; }
    if (s._imagesChanged) { s._imagesChanged = false; this._emitSession(s); }
    if (!delta) return;
    if (delta.items.length && s.partial) {
      // The streamed text has landed as a row: the stand-in goes.
      if (delta.items.some(i => i.kind === 'assistant' || i.kind === 'tool')) {
        s.partial = '';
        this.emit('chatpartial', { id: s.id, text: '' });
      }
    }
    // A permission dialog has no "answered" event of its own: the next row of
    // the conversation (the tool's result, or a refusal) means it was answered.
    if (s.waiting && s.waiting.kind === 'permission' && delta.items.length && !delta.reset) {
      s.waiting = null;
      s.activity = 'working';
      this._setBusy(s, true);
      this._emitSession(s);
    }
    if (delta.items.length || delta.removed.length || delta.reset) {
      this.emit('chat', { id: s.id, reset: delta.reset, items: delta.reset ? s.chat.snapshot() : delta.items, removed: delta.removed });
    }
    // Status from the log itself (Kimi): only for rows read live — replaying
    // a loaded history's turn endings would announce long-finished turns.
    const live = !delta.reset || s._liveFromStart;
    if (delta.reset) s._liveFromStart = false;
    if (live && delta.events && delta.events.length && s.pty && s.status !== 'stopped') {
      for (const ev of delta.events) this.bridgeEvent(s.id, ev);
    }
  }

  _ensureChatTimer() {
    if (this._chatTimer) return;
    this._chatTimer = setInterval(() => {
      let any = false;
      for (const s of this.sessions.values()) {
        if (!s.pty || s.status === 'stopped') continue;
        if (s.agent === 'kimi' && !s._kimiLocked) { any = true; this._locateKimi(s); }
        if (!s.chat) continue;
        any = true;
        this._pollChat(s);
      }
      if (!any) { clearInterval(this._chatTimer); this._chatTimer = null; }
    }, CHAT_POLL_MS);
    if (this._chatTimer.unref) this._chatTimer.unref();
  }

  // ---- checkpoints (checkpoints.js) ----

  // Snapshot the session's folder as a turn starts. Resolves when it is
  // safely written (the bridge holds Claude's turn until then); never rejects.
  // Not labelled with the message that started the turn: the CLI can write
  // that message to its transcript only after the turn has begun, so "the
  // latest message" here is often the previous one. The page matches
  // checkpoints to messages by time instead.
  checkpoint(id) {
    const s = this.sessions.get(id);
    if (!s || process.env.CLAUDE_WEB_UI_NO_CHECKPOINTS === '1') return Promise.resolve(null);
    return checkpoints.snapshot(s.cwd, s.id, { kind: 'turn' })
      .then(r => {
        if (r) this.emit('checkpoint', { id: s.id });
        return r;
      })
      .catch(err => { console.error(`  checkpoint failed for ${s.cwd}: ${err.message}`); return null; });
  }

  listCheckpoints(id) {
    const s = this.sessions.get(id);
    return s ? checkpoints.list(s.cwd, s.id) : Promise.resolve([]);
  }

  previewRewind(id, seq) {
    const s = this.sessions.get(id);
    if (!s) return Promise.reject(new Error('No such session.'));
    return checkpoints.preview(s.cwd, s.id, seq);
  }

  // Refused while Claude is working or waiting: the files are moving under us,
  // and the turn would carry on from a state that no longer exists.
  async rewind(id, seq) {
    const s = this.sessions.get(id);
    if (!s) throw new Error('No such session.');
    if (s.busy || s.activity === 'working' || s.activity === 'waiting') {
      throw new Error('Claude is working in this session. Stop it (or wait for it to finish) first.');
    }
    const r = await checkpoints.rewind(s.cwd, s.id, seq);
    this.emit('checkpoint', { id: s.id });
    return r;
  }

  // The slash commands the session's CLI offers (from the mod), for the
  // chat's "/" list. Empty until the CLI has reported.
  commands(id) {
    const s = this.sessions.get(id);
    return (s && s.commands) || [];
  }

  // Everything a page needs to draw a session's chat from scratch. A stopped
  // session still has its transcript, so its history shows too.
  chatSnapshot(id) {
    const s = this.sessions.get(id);
    if (!s) return null;
    if (!s.chat && s.transcript) s.chat = this._newLog(s, s.transcript);
    if (!s.chat) return { id, items: [], partial: '', available: false };
    if (!s.chat.loaded) { try { s.chat.poll(); } catch {} }
    if (s._imagesChanged) { s._imagesChanged = false; this._emitSession(s); }
    return { id, items: s.chat.snapshot(), partial: s.partial || '', available: true };
  }

  // One stored picture's bytes, for GET /api/sessions/:id/images/:img.
  image(id, imageId) {
    const s = this.sessions.get(id);
    return (s && s.images && s.images.find(i => i.id === imageId)) || null;
  }

  // List all sessions as wire objects.
  list() {
    return [...this.sessions.values()].map(s => this._wire(s));
  }

  // Sessions a server restart would disrupt, split by what it actually costs.
  // 'busy' ones are mid-turn — killing the pty can truncate the reply Claude is
  // still streaming. 'idle' ones only lose their live pty and scrollback, and
  // come back as resumable ghosts. Used to warn before a self-update restart.
  activeSessions() {
    const busy = [];
    const idle = [];
    for (const s of this.sessions.values()) {
      // Keyed off status, not `pty`: a session that exited on its own keeps the
      // reference to its dead pty (onExit only flips status), so `pty` would
      // still be truthy for a ghost. This also matches what the client filters on.
      if (s.status === 'stopped') continue;
      // Waiting on the person is mid-turn too: a restart throws away the
      // question and the turn it belongs to, not just scrollback.
      (s.busy || s.activity === 'waiting' ? busy : idle).push({ id: s.id, title: s.title });
    }
    return { busy, idle };
  }

  // Re-read sessions.json, replacing the in-memory list. A restore rewrites
  // that file behind our back, and without this the next _persist() would
  // clobber the restored list with our stale in-memory copy. Refuses while
  // anything is live: this swaps out the whole list, and a running pty would be
  // left with no entry to belong to.
  reloadFromDisk() {
    for (const s of this.sessions.values()) {
      if (s.status !== 'stopped') return { ok: false, reason: 'a session is still running' };
    }
    this.sessions.clear();
    const count = this.restore();
    this.emit('reloaded', { sessions: this.list() });
    return { ok: true, count };
  }

  // Persist the current open-session list (metadata only) to disk.
  _persist() {
    try {
      const data = [...this.sessions.values()].map(s => ({ id: s.id, cwd: s.cwd, title: s.title, agent: s.agent && s.agent !== 'claude' ? s.agent : undefined, transcript: s.transcript || undefined }));
      fs.writeFileSync(SESSIONS_PATH, JSON.stringify(data, null, 2));
    } catch {}
  }

  // Rehydrate persisted sessions as 'stopped' ghosts (no pty spawned). Marks each
  // resumable when Claude actually has saved history for that folder. Called once
  // at server startup; safe to call when sessions.json is missing/corrupt.
  restore() {
    let data = [];
    try { data = JSON.parse(fs.readFileSync(SESSIONS_PATH, 'utf8')); } catch { data = []; }
    if (!Array.isArray(data)) return 0;
    for (const r of data) {
      if (!r || !r.id || !r.cwd) continue;
      if (this.sessions.has(r.id)) continue;
      if (!fs.existsSync(r.cwd)) continue; // folder is gone — drop it
      const agent = agentOf(r.agent);
      this.sessions.set(r.id, {
        id: r.id,
        cwd: r.cwd,
        agent,
        title: r.title || path.basename(r.cwd) || r.cwd,
        status: 'stopped',
        buffer: '',
        pty: null,
        resumable: hasHistory(agent, r.cwd),
        transcript: validLogPath(agent, r.transcript) || undefined,
        busy: false,
        usage: null,
        preview: '',
        ...blankBridge(),
        _idleTimer: null,
        _sawInput: false,
      });
    }
    return this.sessions.size;
  }

  // Append output to a session's bounded buffer and broadcast it live. Also
  // drives busy/idle tracking: any output marks the session busy immediately;
  // once output has been quiet for IDLE_MS, it flips back to idle, refreshes
  // usage, and — if the user actually prompted it this round — emits 'idle'
  // for the completion-notification feature.
  _emitData(session, data) {
    session.buffer += data;
    if (session.buffer.length > BUFFER_CAP) {
      session.buffer = session.buffer.slice(session.buffer.length - BUFFER_CAP);
    }
    this.emit('data', { id: session.id, data });

    // Once the mod reports, busy follows its turn events instead: output
    // stops during a long quiet tool call, and a question is not "done".
    if (session.bridged) return;
    if (!session.busy) {
      this._setBusy(session, true);
      this._emitSession(session);
    }
    clearTimeout(session._idleTimer);
    session._idleTimer = setTimeout(() => this._goIdle(session), IDLE_MS);
  }

  // Transition a session from busy back to idle: refresh usage/preview and,
  // only if the user prompted it since the last idle, announce completion.
  _goIdle(session) {
    if (session.bridged) return;
    this._setBusy(session, false);
    session.usage = readUsage(session.cwd);
    session.preview = lastLine(session.buffer);
    this._emitSession(session);
    if (session._sawInput) {
      session._sawInput = false;
      this.emit('idle', { id: session.id, title: session.title, preview: session.preview });
    }
  }

  // Apply one event from the session's bridge mod (already parsed by
  // bridge.parseEvent). Returns false for a session we don't have, or one with
  // no live pty — a late post from a process we already replaced.
  bridgeEvent(id, ev) {
    const s = this.sessions.get(id);
    if (!s || !s.pty || s.status === 'stopped') return false;
    if (!s.bridged) {
      // The output timer may still be counting down from startup output;
      // from here on the mod decides, so stop it flipping busy behind us.
      s.bridged = true;
      clearTimeout(s._idleTimer);
      this._setBusy(s, false);
      s.activity = 'idle';
    }
    switch (ev.type) {
      case 'turn.start':
        // Claude's turn.start arrives through /api/bridge, which takes the
        // checkpoint itself (and holds the turn for it). Kimi's is read from
        // its log a moment after the fact, so it's taken here, best-effort.
        if (s.agent === 'kimi') this.checkpoint(s.id);
        // falls through
      case 'answered':
        s.activity = 'working';
        s.waiting = null;
        this._setBusy(s, true);
        break;
      case 'ask': {
        // Read first: the rows up to the question are not its answer.
        this._pollChat(s);
        s.activity = 'waiting';
        const w = { kind: ev.kind, text: ev.text };
        if (ev.questions) w.questions = ev.questions;
        if (ev.plan) w.plan = ev.plan;
        if (ev.tool) w.tool = ev.tool;
        if (ev.detail) w.detail = ev.detail;
        s.waiting = w;
        // Nothing runs while it waits, so don't hold the machine awake.
        this._setBusy(s, false);
        this.emit('attention', { id: s.id, title: s.title, kind: ev.kind, text: ev.text });
        break;
      }
      case 'transcript':
        this.setTranscript(s, ev.path);
        break;
      case 'commands':
        // Kept across a respawn: the same folder offers the same commands,
        // and the new process sends its own list soon enough.
        s.commands = ev.commands;
        return true;
      case 'model':
        s.model = ev.model;
        if (ev.effort) s.effort = ev.effort;
        break;
      case 'partial':
        if (ev.done) {
          // The finished message is (about to be) in the transcript.
          this._pollChat(s);
          // The streamed text stays up until its row arrives and replaces it
          // (in _pollChat), or the turn ends: clearing it here would blank
          // the reply for the moment before the CLI has written it.
          s._partialSeq = Math.max(s._partialSeq || 0, ev.seq);
        } else if (ev.seq >= (s._partialSeq || 0)) {
          s._partialSeq = ev.seq;
          s.partial = ev.text;
          this.emit('chatpartial', { id: s.id, text: ev.text });
        }
        return true;
      case 'turn.complete': {
        this._pollChat(s);
        if (s.partial) { s.partial = ''; this.emit('chatpartial', { id: s.id, text: '' }); }
        s.activity = 'idle';
        s.waiting = null;
        this._setBusy(s, false);
        s.usage = readUsage(s.cwd);
        s.preview = oneLine(ev.answer) || lastLine(s.buffer);
        s._sawInput = false;
        // Esc means the person is right there; anything else (an answer, an
        // API error) is worth telling them about.
        if (ev.reason !== 'aborted') {
          this.emit('idle', { id: s.id, title: s.title, preview: s.preview });
        }
        break;
      }
      case 'image':
        this._addImage(s, { mediaType: ev.mediaType, bytes: ev.bytes }, ev.tool);
        s._imagesChanged = false;
        break;
      case 'measure':
        // Kimi reports a token count but no window size.
        if (ev.context && (ev.context.window || ev.context.tokens)) s.context = ev.context;
        if (ev.cost != null) s.cost = ev.cost;
        // Account-wide, not per session: whoever reported last is current.
        if (ev.rateLimits && ev.rateLimits.length) this.emit('ratelimits', ev.rateLimits);
        break;
      default:
        break;
    }
    this._emitSession(s);
    return true;
  }

  // Broadcast a session metadata change (status/cwd/title).
  _emitSession(session) {
    this.emit('session', { session: this._wire(session) });
  }

  // Wire up a freshly-spawned pty to a session. Captures `thisPty` locally so the
  // OLD pty's async onExit can't clobber a NEWER one after respawn (identity guard).
  _wirePty(session, thisPty) {
    session.pty = thisPty;
    session.status = 'running';

    thisPty.onData(d => {
      // Ignore late data from a pty that has since been replaced.
      if (session.pty !== thisPty) return;
      this._emitData(session, d);
      if (session.agent === 'kimi' && !session._kimiTrustDone) this._kimiTrust(session, d);
    });

    thisPty.onExit(({ exitCode }) => {
      // CRITICAL: a newer pty replaced this one (setcwd/restart) — ignore the
      // dead pty's exit so we don't clobber the live session.
      if (session.pty !== thisPty) return;
      this._pollChat(session);
      const who = session.agent === 'kimi' ? 'Kimi' : 'Claude';
      const notice = `\r\n\x1b[33m[${who} exited (code ${exitCode}). Click "Restart" to start again.]\x1b[0m\r\n`;
      this._emitData(session, notice);
      clearTimeout(session._idleTimer);
      this._setBusy(session, false);
      Object.assign(session, blankBridge());
      session.status = 'stopped';
      // Recheck now that Claude has actually run — a transcript may exist even
      // though _spawn() unconditionally set resumable=false at launch time.
      session.resumable = hasHistory(session.agent, session.cwd);
      // Do NOT delete the session — the user can restart it.
      this._emitSession(session);
    });
  }

  // Spawn (or respawn) Claude for a session in its current cwd. When `resume` is
  // set, launches with `--continue` to reopen the folder's last conversation.
  // Once a session has been spawned this run it's no longer a resumable ghost.
  _spawn(session, cols, rows, resume = false) {
    // Kill any existing pty first; its async onExit is harmless thanks to the guard.
    if (session.pty) { try { session.pty.kill(); } catch {} }
    if (!fs.existsSync(session.cwd)) session.cwd = os.homedir();

    clearTimeout(session._idleTimer);
    this._setBusy(session, false);
    session._sawInput = false;
    Object.assign(session, blankBridge());
    session.resumable = false;
    session.status = 'starting';
    session.startedAt = Date.now();
    this._emitSession(session);

    let thisPty;
    try {
      if (session.agent === 'kimi') {
        // Kimi's log is found by folder (see _locateKimi).
        session._kimiSpawned = Date.now();
        session._kimiSince = resume ? 0 : session._kimiSpawned;
        session._kimiLocked = false;
        session._kimiNextLook = 0;
        session._kimiTrustDone = false;
        session._kimiTail = '';
        if (!resume) { session.transcript = undefined; session.chat = null; }
        thisPty = kimi.spawnKimi(session.cwd, cols, rows, { resume });
      } else {
        thisPty = spawnClaude(session.cwd, cols, rows, { resume, sessionId: session.id });
      }
    } catch (err) {
      const notice = `\r\n\x1b[31m[failed to launch Claude: ${err.message}]\x1b[0m\r\n`;
      this._emitData(session, notice);
      session.status = 'stopped';
      this._emitSession(session);
      return;
    }
    this._wirePty(session, thisPty);
    if (session.agent === 'kimi') this._ensureChatTimer();
    // 'starting' -> 'running' right after spawn.
    this._emitSession(session);
  }

  // Create a new session, broadcast it. If Claude already has saved history for
  // this folder (e.g. transcripts copied over from another machine, not just a
  // ghost from THIS app's own sessions.json), stop short of spawning and let the
  // existing "resume last conversation" overlay offer it, instead of silently
  // starting a fresh conversation over top of it.
  create(cwd, cols = 120, rows = 30, agent = 'claude') {
    if (!cwd || !fs.existsSync(cwd)) cwd = os.homedir();
    agent = agentOf(agent);
    const id = crypto.randomUUID();
    const priorHistory = hasHistory(agent, cwd);
    const session = {
      id,
      cwd,
      agent,
      title: path.basename(cwd) || cwd,
      status: priorHistory ? 'stopped' : 'starting',
      buffer: '',
      pty: null,
      resumable: priorHistory,
      busy: false,
      usage: null,
      preview: '',
      ...blankBridge(),
      _idleTimer: null,
      _sawInput: false,
    };
    this.sessions.set(id, session);
    if (!priorHistory) this._spawn(session, cols, rows);
    this._persist();
    // Announce the new session to EVERY subscriber, not just the socket that
    // asked for it — otherwise a session opened in one browser tab never shows
    // up in the others. ('closed' was already broadcast, so the asymmetry meant
    // a second tab could watch sessions disappear but never appear.) Harmless
    // when _spawn already emitted: the client upserts by id.
    this._emitSession(session);
    return this._wire(session);
  }

  // Attach a subscriber to a session: resize the pty to its viewport, then replay
  // the scrollback buffer to ONLY the requesting subscriber via `replay`.
  attach(id, cols, rows, replay) {
    const session = this.sessions.get(id);
    if (!session) return;
    if (session.pty && cols && rows) {
      try { session.pty.resize(cols, rows); } catch {}
    }
    if (typeof replay === 'function' && session.buffer) {
      replay(session.buffer);
    }
  }

  // Write keystrokes to a session's pty. A carriage return means the user
  // actually submitted a prompt, which is what gates the 'idle' (completion)
  // event — plain navigation/typing keystrokes should never trigger it.
  input(id, data) {
    const session = this.sessions.get(id);
    if (session && session.pty) {
      if (String(data).includes('\r')) session._sawInput = true;
      // Enter (trust) or a bare Esc (exit). Not any escape sequence: the
      // page's xterm answers Kimi's terminal queries with them on attach.
      if (session.agent === 'kimi' && !session._kimiTrustDone && (String(data).includes('\r') || data === '\x1b')) {
        // Answered, or a message sent without it ever asking: stop looking.
        session._kimiTrustDone = true;
        session._kimiTail = '';
        if (session.waiting && session.waiting.kind === 'trust') {
          session.waiting = null;
          session.activity = 'idle';
          this._emitSession(session);
        }
      }
      try { session.pty.write(data); } catch {}
    }
  }

  // Type a prompt into the session as if at its keyboard, then submit. Text
  // goes in as a bracketed paste, so newlines stay in the message instead of
  // each one submitting, and a leading `?` or `#` is text rather than a key
  // the prompt box acts on. Slash commands and `!` shell lines are typed, so
  // the CLI treats them as the commands they are. Enter follows a beat later:
  // straight after a paste the CLI may still be taking it in.
  //
  // Pictures go first, each pasted on its own as a quoted path: that is what
  // a file dropped on a terminal looks like, and the CLI attaches it as a
  // real image ("[Image #1]") for the model to see. Inside a longer paste the
  // same path is only text, which Claude then has to open with Read. The CLI
  // takes a moment to load each one ("Pasting…"), hence the gap. Other files
  // are named by path in the message, for Claude to read.
  sendPrompt(id, text, { images = [], files = [] } = {}) {
    const session = this.sessions.get(id);
    if (!session || !session.pty) return false;
    const body = [...files.map(f => `"${f}"`), text].filter(t => t && t.trim()).join(' ');
    if (!body.trim() && !images.length) return false;
    const steps = images.map(f => ['\x1b[200~"' + f + '"\x1b[201~', IMAGE_PASTE_MS]);
    const typed = !images.length && !files.length && /^[\/!]/.test(body) && !body.includes('\n');
    if (body.trim()) {
      steps.push([typed ? body : '\x1b[200~' + body.replace(/\x1b/g, '') + '\x1b[201~', typed ? 60 : 150]);
    }
    steps.push(['\r', 0]);
    const run = (i) => {
      if (i >= steps.length || session.pty == null) return;
      const [data, wait] = steps[i];
      this.input(id, data);
      if (i + 1 < steps.length) setTimeout(() => run(i + 1), wait);
    };
    run(0);
    return true;
  }

  // A picture pasted into the terminal view: attach it as an image, as above,
  // without submitting.
  pasteImage(id, file) {
    this.input(id, '\x1b[200~"' + file + '"\x1b[201~');
  }

  // Resize a session's pty.
  resize(id, cols, rows) {
    const session = this.sessions.get(id);
    if (session && session.pty && cols && rows) {
      try { session.pty.resize(cols, rows); } catch {}
    }
  }

  // Change a session's folder and respawn Claude there.
  setCwd(id, cwd, cols, rows) {
    const session = this.sessions.get(id);
    if (!session) return;
    if (!cwd || !fs.existsSync(cwd)) return; // ignore bad folders
    session.cwd = cwd;
    session.title = path.basename(cwd) || cwd;
    this._spawn(session, cols, rows);
    this._persist();
  }

  // Respawn Claude in the same folder (fresh conversation).
  restart(id, cols, rows) {
    const session = this.sessions.get(id);
    if (!session) return;
    this._spawn(session, cols, rows);
  }

  // Resume the folder's most recent Claude conversation (`--continue`). Used to
  // bring a restored ghost session back with its prior context intact.
  resume(id, cols, rows) {
    const session = this.sessions.get(id);
    if (!session) return;
    this._spawn(session, cols, rows, true);
  }

  // Kill the pty, drop the session, broadcast its removal.
  close(id) {
    const session = this.sessions.get(id);
    if (!session) return;
    clearTimeout(session._idleTimer);
    this._setBusy(session, false);
    if (session.pty) {
      // Detach first so the dying pty's onExit guard short-circuits.
      const dying = session.pty;
      session.pty = null;
      try { dying.kill(); } catch {}
    }
    this.sessions.delete(id);
    this._persist();
    this.emit('closed', { id });
  }

  // Kill every pty (used on shutdown). Does not broadcast.
  killAll() {
    for (const session of this.sessions.values()) {
      clearTimeout(session._idleTimer);
      if (session.pty) { try { session.pty.kill(); } catch {} }
    }
    this._busyCount = 0;
    wakeLock.release();
  }
}

// Export a singleton instance.
module.exports = new SessionManager();
