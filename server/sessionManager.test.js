/* sessionManager.js is the core of the app: PTYs live here, independent of any
 * WebSocket, which is what makes sessions survive reloads. Tests mock
 * spawnClaude() with a fake pty (onData/onExit/kill/resize/write, matching the
 * @lydell/node-pty API surface sessionManager actually calls) so no real
 * process is spawned, and spy on fs so nothing touches the real sessions.json.
 */
// describe/it/expect/vi/beforeEach/afterEach come from Vitest's `globals: true`
// (see vitest.config.ts) — Vitest 4 doesn't allow `require('vitest')`.
const fs = require('fs');

// vi.mock() intercepts ESM import graphs, not plain CommonJS require() calls
// (this file is CJS), and sessionManager.js destructures
// spawnClaude/hasClaudeHistory/readUsage out of these modules the instant
// it's required. So instead of vi.mock(), stub './claude' and './usage'
// directly in Node's require cache before (re-)requiring './sessionManager'
// each test — this also keeps the real @lydell/node-pty spawn out of the
// test entirely.
const CLAUDE_PATH = require.resolve('./claude');
const USAGE_PATH = require.resolve('./usage');
const WAKELOCK_PATH = require.resolve('./wakeLock');
const SESSION_MANAGER_PATH = require.resolve('./sessionManager');

// title is derived with path.basename(), which is platform-specific: POSIX
// basename() doesn't split on '\', so a hard-coded 'C:\\proj' yields the
// whole string as the title on the Linux runner that builds the .deb in CI.
// Resolving '/proj' gives a path that is native either way -- 'C:\\proj' on
// Windows, '/proj' on Linux -- and basenames to 'proj' on both.
const PROJ = require('path').resolve('/proj');

function fakePty() {
  const handlers = {};
  return {
    onData: (cb) => { handlers.data = cb; },
    onExit: (cb) => { handlers.exit = cb; },
    kill: vi.fn(),
    resize: vi.fn(),
    write: vi.fn(),
    _emitData: (d) => handlers.data && handlers.data(d),
    _emitExit: (exitCode = 0) => handlers.exit && handlers.exit({ exitCode }),
  };
}

describe('SessionManager', () => {
  let sessions, claude;

  beforeEach(() => {
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {});

    claude = { spawnClaude: vi.fn(), hasClaudeHistory: vi.fn(() => false) };
    require.cache[CLAUDE_PATH] = { id: CLAUDE_PATH, filename: CLAUDE_PATH, loaded: true, exports: claude };
    require.cache[USAGE_PATH] = { id: USAGE_PATH, filename: USAGE_PATH, loaded: true, exports: { readUsage: vi.fn(() => null) } };
    // Stub wakeLock too — otherwise busy/idle transitions in these tests would
    // spawn a real PowerShell SetThreadExecutionState helper on Windows.
    require.cache[WAKELOCK_PATH] = { id: WAKELOCK_PATH, filename: WAKELOCK_PATH, loaded: true, exports: { acquire: vi.fn(), release: vi.fn() } };
    delete require.cache[SESSION_MANAGER_PATH];
    // Force a fresh SessionManager singleton each test WHILE fs.readFileSync
    // is still the real implementation — Node's own module loader uses
    // fs.readFileSync to read sessionManager.js's source off disk, so mocking
    // it to throw beforehand made every (re-)require of './sessionManager'
    // itself throw ENOENT. Only mock readFileSync afterward, for the app's
    // own reads (sessions.json inside restore()).
    sessions = require('./sessionManager');
    vi.spyOn(fs, 'readFileSync').mockImplementation(() => { throw new Error('ENOENT'); });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('create() spawns a pty, adds a running session, and persists to disk', () => {
    claude.spawnClaude.mockReturnValue(fakePty());
    const wire = sessions.create('C:\\proj', 80, 24);
    expect(wire.status).toBe('running');
    expect(wire.cwd).toBe('C:\\proj');
    expect(sessions.list()).toHaveLength(1);
    expect(fs.writeFileSync).toHaveBeenCalled();
  });

  it('create() does not spawn when the folder already has Claude history, and offers resume instead', () => {
    claude.hasClaudeHistory.mockReturnValue(true);
    const wire = sessions.create('C:\\proj', 80, 24);
    expect(wire.status).toBe('stopped');
    expect(wire.resumable).toBe(true);
    expect(claude.spawnClaude).not.toHaveBeenCalled();
  });

  it('falls back to the home dir when cwd does not exist', () => {
    fs.existsSync.mockReturnValue(false);
    claude.spawnClaude.mockReturnValue(fakePty());
    const wire = sessions.create('C:\\gone', 80, 24);
    expect(wire.cwd).not.toBe('C:\\gone');
  });

  it('streams pty output as "data" events', () => {
    const pty = fakePty();
    claude.spawnClaude.mockReturnValue(pty);
    const onData = vi.fn();
    sessions.on('data', onData);
    const wire = sessions.create('C:\\proj', 80, 24);
    pty._emitData('hello\r\n');
    expect(onData).toHaveBeenCalledWith({ id: wire.id, data: 'hello\r\n' });
  });

  it('shows Kimi\'s first-start "Trust this project?" dialog as a waiting card', () => {
    const pty = fakePty();
    const kimi = require('./kimi');
    vi.spyOn(kimi, 'spawnKimi').mockReturnValue(pty);
    vi.spyOn(kimi, 'sessionsFor').mockReturnValue([]);
    const wire = sessions.create(PROJ, 80, 24, 'kimi');
    // Split across chunks and wrapped in colour codes, as a real redraw is.
    pty._emitData('\x1b[1m  Trust this \x1b[0mproject?\r\n  /proj\r\n');
    pty._emitData('  \x1b[36m\u276f Trust and continue\x1b[0m\r\n    Exit\r\n');
    const s = sessions.sessions.get(wire.id);
    expect(s.waiting).toEqual({ kind: 'trust', text: 'Trust this folder?' });
    sessions.input(wire.id, '\x1b[?1;2c');      // xterm answering a query, not the user
    expect(s.waiting).toEqual({ kind: 'trust', text: 'Trust this folder?' });
    sessions.input(wire.id, '\r');
    expect(pty.write).toHaveBeenCalledWith('\r');
    expect(s.waiting).toBeNull();
    // Answered once: the same words later (say, in a reply) don't bring it back.
    pty._emitData('Trust this project? Trust and continue\r\n');
    expect(s.waiting).toBeNull();
  });

  it('marks the session stopped + resumable on pty exit, without deleting it', () => {
    const pty = fakePty();
    claude.spawnClaude.mockReturnValue(pty);
    claude.hasClaudeHistory.mockReturnValue(true);
    const wire = sessions.create('C:\\proj', 80, 24);
    pty._emitExit(0);
    const [s] = sessions.list();
    expect(s.status).toBe('stopped');
    expect(s.resumable).toBe(true);
  });

  it('ignores a stale pty exit after restart (identity guard)', () => {
    const oldPty = fakePty();
    const newPty = fakePty();
    claude.spawnClaude.mockReturnValueOnce(oldPty).mockReturnValueOnce(newPty);
    const wire = sessions.create('C:\\proj', 80, 24);
    sessions.restart(wire.id, 80, 24); // swaps in newPty, kills oldPty
    oldPty._emitExit(1); // late exit event from the now-dead pty
    const [s] = sessions.list();
    expect(s.status).toBe('running'); // must not be clobbered by the stale exit
  });

  it('resume() spawns with { resume: true } so spawnClaude adds --continue', () => {
    claude.spawnClaude.mockReturnValueOnce(fakePty()).mockReturnValueOnce(fakePty());
    const wire = sessions.create('C:\\proj', 80, 24);
    sessions.resume(wire.id, 80, 24);
    expect(claude.spawnClaude).toHaveBeenLastCalledWith('C:\\proj', 80, 24, { resume: true, sessionId: wire.id });
  });

  it('attach() replays the scrollback buffer and resizes the pty', () => {
    const pty = fakePty();
    claude.spawnClaude.mockReturnValue(pty);
    const wire = sessions.create('C:\\proj', 80, 24);
    pty._emitData('scrollback so far');
    const replay = vi.fn();
    sessions.attach(wire.id, 100, 40, replay);
    expect(pty.resize).toHaveBeenCalledWith(100, 40);
    expect(replay).toHaveBeenCalledWith('scrollback so far');
  });

  // The frontend relies on this: an inactive tab's terminal is display:none, so
  // it has never been fitted and only knows xterm's default 80x24. Rather than
  // report that bogus size, Terminal.svelte omits cols/rows from its attach —
  // which must leave a running session's pty at whatever size it already had,
  // instead of reflowing a background Claude's TUI to 80 columns on every reload.
  it('attach() without cols/rows replays but leaves the pty size alone', () => {
    const pty = fakePty();
    claude.spawnClaude.mockReturnValue(pty);
    const wire = sessions.create('C:\\proj', 120, 30);
    pty._emitData('scrollback so far');
    const replay = vi.fn();
    sessions.attach(wire.id, undefined, undefined, replay);
    expect(pty.resize).not.toHaveBeenCalled();
    expect(replay).toHaveBeenCalledWith('scrollback so far');
  });

  it('input() writes to the pty and marks sawInput only on a carriage return', () => {
    const pty = fakePty();
    claude.spawnClaude.mockReturnValue(pty);
    const wire = sessions.create('C:\\proj', 80, 24);
    sessions.input(wire.id, 'partial typing');
    expect(pty.write).toHaveBeenCalledWith('partial typing');
    sessions.input(wire.id, '\r');
    expect(pty.write).toHaveBeenCalledWith('\r');
  });

  it('close() kills the pty, drops the session, and emits "closed"', () => {
    const pty = fakePty();
    claude.spawnClaude.mockReturnValue(pty);
    const wire = sessions.create('C:\\proj', 80, 24);
    const onClosed = vi.fn();
    sessions.on('closed', onClosed);
    sessions.close(wire.id);
    expect(pty.kill).toHaveBeenCalled();
    expect(sessions.list()).toHaveLength(0);
    expect(onClosed).toHaveBeenCalledWith({ id: wire.id });
  });

  it('restore() rehydrates persisted sessions as stopped ghosts, dropping ones whose folder is gone', () => {
    fs.readFileSync.mockReturnValue(JSON.stringify([
      { id: 'a', cwd: 'C:\\exists', title: 'exists' },
      { id: 'b', cwd: 'C:\\gone', title: 'gone' },
    ]));
    fs.existsSync.mockImplementation((p) => p === 'C:\\exists');
    claude.hasClaudeHistory.mockReturnValue(true);
    const count = sessions.restore();
    expect(count).toBe(1);
    const [s] = sessions.list();
    expect(s).toMatchObject({ id: 'a', status: 'stopped', resumable: true });
  });

  it('emits "idle" only when the user actually submitted a prompt', () => {
    vi.useFakeTimers();
    const pty = fakePty();
    claude.spawnClaude.mockReturnValue(pty);
    const wire = sessions.create('C:\\proj', 80, 24);
    const onIdle = vi.fn();
    sessions.on('idle', onIdle);

    // Output with no prior user input (e.g. startup banner) -> idle, but silent.
    pty._emitData('startup banner\r\n');
    vi.advanceTimersByTime(1600);
    expect(onIdle).not.toHaveBeenCalled();

    // User submits a prompt, Claude replies, then goes idle -> notify.
    sessions.input(wire.id, 'hello\r');
    pty._emitData('reply\r\n');
    vi.advanceTimersByTime(1600);
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(onIdle).toHaveBeenCalledWith(expect.objectContaining({ id: wire.id }));
  });

  // activeSessions() backs the "don't update while a session is busy" warning,
  // so it has to split live sessions by cost: mid-turn (can lose a streaming
  // reply) vs live-but-idle (only loses scrollback). Ghosts count as neither.
  describe('activeSessions', () => {
    it('reports nothing when there are no sessions', () => {
      expect(sessions.activeSessions()).toEqual({ busy: [], idle: [] });
    });

    it('classifies a live session as idle until it produces output', () => {
      vi.useFakeTimers();
      const pty = fakePty();
      claude.spawnClaude.mockReturnValue(pty);
      const wire = sessions.create(PROJ, 80, 24);

      expect(sessions.activeSessions()).toEqual({
        busy: [],
        idle: [{ id: wire.id, title: 'proj' }],
      });

      // Streaming output flips it to busy...
      pty._emitData('working');
      expect(sessions.activeSessions()).toEqual({
        busy: [{ id: wire.id, title: 'proj' }],
        idle: [],
      });

      // ...and it drops back to idle once output stops.
      vi.advanceTimersByTime(1600);
      expect(sessions.activeSessions()).toEqual({
        busy: [],
        idle: [{ id: wire.id, title: 'proj' }],
      });
    });

    it('ignores stopped sessions, which have no pty to lose', () => {
      const pty = fakePty();
      claude.spawnClaude.mockReturnValue(pty);
      sessions.create('C:\\proj', 80, 24);

      pty._emitExit(0);

      expect(sessions.activeSessions()).toEqual({ busy: [], idle: [] });
    });
  });
  describe('bridge events', () => {
    function bridged() {
      const pty = fakePty();
      claude.spawnClaude.mockReturnValue(pty);
      const wire = sessions.create(PROJ, 80, 24);
      return { pty, id: wire.id };
    }

    it('passes the session id to spawnClaude so the mod can report under it', () => {
      const { id } = bridged();
      expect(claude.spawnClaude.mock.calls[0][3]).toMatchObject({ sessionId: id });
    });

    it('turn.start/complete drive busy instead of the output timer', () => {
      vi.useFakeTimers();
      const { pty, id } = bridged();
      sessions.bridgeEvent(id, { type: 'start' });
      sessions.bridgeEvent(id, { type: 'turn.start' });
      expect(sessions.list()[0]).toMatchObject({ bridged: true, activity: 'working', busy: true });

      // A long quiet tool call: output stops, but the turn isn't over.
      pty._emitData('running tests');
      vi.advanceTimersByTime(60000);
      expect(sessions.list()[0].busy).toBe(true);

      const onIdle = vi.fn();
      sessions.on('idle', onIdle);
      sessions.bridgeEvent(id, { type: 'turn.complete', reason: 'answer', answer: 'All 12 tests\npass.' });
      expect(sessions.list()[0]).toMatchObject({ activity: 'idle', busy: false, preview: 'All 12 tests pass.' });
      expect(onIdle).toHaveBeenCalledWith({ id, title: 'proj', preview: 'All 12 tests pass.' });
    });

    it('a startup idle timer still counting down cannot flip a bridged turn idle', () => {
      vi.useFakeTimers();
      const { pty, id } = bridged();
      pty._emitData('banner');            // starts the 1.5s idle timer
      sessions.bridgeEvent(id, { type: 'turn.start' });
      vi.advanceTimersByTime(5000);
      expect(sessions.list()[0].busy).toBe(true);
    });

    it('does not announce a turn the person interrupted with Esc', () => {
      const { id } = bridged();
      const onIdle = vi.fn();
      sessions.on('idle', onIdle);
      sessions.bridgeEvent(id, { type: 'turn.start' });
      sessions.bridgeEvent(id, { type: 'turn.complete', reason: 'aborted', answer: '' });
      expect(onIdle).not.toHaveBeenCalled();
    });

    it('a question marks the session waiting, raises attention, and counts as busy for a restart', () => {
      const { id } = bridged();
      const onAttention = vi.fn();
      sessions.on('attention', onAttention);
      sessions.bridgeEvent(id, { type: 'turn.start' });
      sessions.bridgeEvent(id, { type: 'ask', kind: 'question', text: 'Tea or coffee?' });

      expect(sessions.list()[0]).toMatchObject({ activity: 'waiting', busy: false, waiting: { kind: 'question', text: 'Tea or coffee?' } });
      expect(onAttention).toHaveBeenCalledWith({ id, title: 'proj', kind: 'question', text: 'Tea or coffee?' });
      expect(sessions.activeSessions().busy).toEqual([{ id, title: 'proj' }]);

      sessions.bridgeEvent(id, { type: 'answered' });
      expect(sessions.list()[0]).toMatchObject({ activity: 'working', busy: true, waiting: null });
    });

    it('measure records context and cost', () => {
      const { id } = bridged();
      sessions.bridgeEvent(id, { type: 'measure', context: { tokens: 300000, window: 1000000, percent: 30 }, cost: 1.25 });
      expect(sessions.list()[0]).toMatchObject({ context: { percent: 30, window: 1000000 }, cost: 1.25 });
    });

    it('a respawn forgets the previous process\'s bridge state', () => {
      const { id } = bridged();
      sessions.bridgeEvent(id, { type: 'turn.start' });
      sessions.bridgeEvent(id, { type: 'measure', context: { percent: 30, window: 1000 }, cost: 2 });
      claude.spawnClaude.mockReturnValue(fakePty());
      sessions.restart(id, 80, 24);
      expect(sessions.list()[0]).toMatchObject({ bridged: false, activity: null, context: null, cost: null, busy: false });
    });

    it('keeps the newest images, lists them without bytes, and serves them by id', () => {
      const { id } = bridged();
      for (let i = 0; i < 25; i++) {
        sessions.bridgeEvent(id, { type: 'image', tool: 'shot', mediaType: 'image/png', bytes: Buffer.from([i]) });
      }
      const wire = sessions.list()[0];
      expect(wire.images).toHaveLength(20);
      expect(wire.images[0]).not.toHaveProperty('bytes');
      const last = wire.images[19];
      expect(sessions.image(id, last.id).bytes).toEqual(Buffer.from([24]));
      expect(sessions.image(id, 'nope')).toBeNull();
    });

    it('keeps images across a respawn', () => {
      const { id } = bridged();
      sessions.bridgeEvent(id, { type: 'image', tool: 'shot', mediaType: 'image/png', bytes: Buffer.from([1]) });
      claude.spawnClaude.mockReturnValue(fakePty());
      sessions.restart(id, 80, 24);
      expect(sessions.list()[0].images).toHaveLength(1);
    });

    it('stores a picture once when the bridge and the transcript both bring it', () => {
      const { id } = bridged();
      sessions.bridgeEvent(id, { type: 'image', tool: 'shot', mediaType: 'image/png', bytes: Buffer.from([7, 7]) });
      const s = sessions.sessions.get(id);
      const again = sessions._addImage(s, { mediaType: 'image/png', bytes: Buffer.from([7, 7]) }, 'shot');
      expect(sessions.list()[0].images).toHaveLength(1);
      expect(again).toBe(sessions.list()[0].images[0].id);
    });

    it('streams partial text in order and drops posts that arrive late', () => {
      const { id } = bridged();
      const seen = [];
      sessions.on('chatpartial', (e) => seen.push(e.text));
      sessions.bridgeEvent(id, { type: 'partial', text: 'Hel', seq: 10 });
      sessions.bridgeEvent(id, { type: 'partial', text: 'Hello', seq: 20 });
      sessions.bridgeEvent(id, { type: 'partial', text: 'He', seq: 15 });       // out of order
      sessions.bridgeEvent(id, { type: 'partial', done: true, seq: 21 });
      sessions.bridgeEvent(id, { type: 'partial', text: 'Hello', seq: 20 });    // after done
      expect(seen).toEqual(['Hel', 'Hello']);
      // Cleared when the turn ends (or its row lands).
      sessions.bridgeEvent(id, { type: 'turn.complete', reason: 'answer', answer: 'Hello' });
      expect(seen).toEqual(['Hel', 'Hello', '']);
    });

    it('types a chat message as one paste and then submits it; commands are typed', () => {
      vi.useFakeTimers();
      const { pty, id } = bridged();
      sessions.sendPrompt(id, 'line one\nline two');
      expect(pty.write).toHaveBeenLastCalledWith('\x1b[200~line one\nline two\x1b[201~');
      vi.advanceTimersByTime(200);
      expect(pty.write).toHaveBeenLastCalledWith('\r');
      sessions.sendPrompt(id, '/compact');
      expect(pty.write).toHaveBeenLastCalledWith('/compact');
      expect(sessions.sendPrompt(id, '   ')).toBe(false);
    });

    it('pastes each picture on its own (so the CLI attaches it), then the message naming files, then Enter', () => {
      vi.useFakeTimers();
      const { pty, id } = bridged();
      sessions.sendPrompt(id, 'what is this?', { images: ['/p/a.png', '/p/b b.png'], files: ['/p/doc.pdf'] });
      vi.advanceTimersByTime(5000);
      expect(pty.write.mock.calls.map(c => c[0])).toEqual([
        '\x1b[200~"/p/a.png"\x1b[201~',
        '\x1b[200~"/p/b b.png"\x1b[201~',
        '\x1b[200~"/p/doc.pdf" what is this?\x1b[201~',
        '\r',
      ]);
      pty.write.mockClear();
      // A picture alone is a message too; a slash command with a file is pasted, not typed.
      sessions.sendPrompt(id, '', { images: ['/p/a.png'] });
      vi.advanceTimersByTime(5000);
      expect(pty.write.mock.calls.map(c => c[0])).toEqual(['\x1b[200~"/p/a.png"\x1b[201~', '\r']);
    });

    describe('chat transcript', () => {
      let dir, file, prevEnv;
      beforeEach(() => {
        fs.existsSync.mockRestore?.();
        prevEnv = process.env.CLAUDE_CONFIG_DIR;
        dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'cfg-'));
        process.env.CLAUDE_CONFIG_DIR = dir;
        require('fs').mkdirSync(require('path').join(dir, 'projects', '-p'), { recursive: true });
        file = require('path').join(dir, 'projects', '-p', 'conv.jsonl');
      });
      afterEach(() => {
        if (prevEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevEnv;
        require('fs').rmSync(dir, { recursive: true, force: true });
      });
      const row = (r) => JSON.stringify(r) + '\n';
      // Not appendFileSync: it goes through the writeFileSync these tests mock.
      const append = (text) => { const fd = fs.openSync(file, 'a'); fs.writeSync(fd, text); fs.closeSync(fd); };

      it('follows the transcript the mod names, refuses others, and persists it', () => {
        const { id } = bridged();
        append(row({ type: 'user', uuid: 'u1', message: { content: 'hi' } }));
        const events = [];
        sessions.on('chat', (e) => events.push(e));
        sessions.bridgeEvent(id, { type: 'transcript', path: '/etc/passwd.jsonl' });
        expect(sessions.list()[0].chat).toBe(false);
        sessions.bridgeEvent(id, { type: 'transcript', path: file });
        expect(sessions.list()[0].chat).toBe(true);
        expect(events[0]).toMatchObject({ id, reset: true, items: [{ kind: 'user', text: 'hi' }] });
        expect(sessions.chatSnapshot(id)).toMatchObject({ available: true, items: [{ text: 'hi' }] });
        const saved = JSON.parse(fs.writeFileSync.mock.calls.at(-1)[1]);
        expect(saved[0].transcript).toBe(file);
      });

      it('a permission dialog is answered once the conversation moves on', () => {
        const { id } = bridged();
        sessions.bridgeEvent(id, { type: 'transcript', path: file });
        sessions.bridgeEvent(id, { type: 'turn.start' });
        append(row({ type: 'assistant', uuid: 'a1', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'rm x' } }] } }));
        sessions.bridgeEvent(id, { type: 'ask', kind: 'permission', text: 'Allow Bash?', tool: 'Bash', detail: 'rm x' });
        // The tool_use row was read before the dialog, so it is not the answer.
        expect(sessions.list()[0]).toMatchObject({ activity: 'waiting', waiting: { kind: 'permission', tool: 'Bash' } });
        append(row({ type: 'user', uuid: 'u2', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }] } }));
        sessions._pollChat(sessions.sessions.get(id));
        expect(sessions.list()[0]).toMatchObject({ activity: 'working', waiting: null });
      });
    });

    it('reports the model and effort, and keeps the command list for the "/" menu', () => {
      const { id } = bridged();
      sessions.bridgeEvent(id, { type: 'model', model: 'claude-opus-5-5', effort: 'high' });
      sessions.bridgeEvent(id, { type: 'commands', commands: [{ name: 'compact', description: 'd', source: 'builtin' }] });
      expect(sessions.list()[0]).toMatchObject({ model: 'claude-opus-5-5', effort: 'high' });
      expect(sessions.commands(id)).toEqual([{ name: 'compact', description: 'd', source: 'builtin' }]);
      expect(sessions.commands('nope')).toEqual([]);
    });

    it('ignores events for unknown or stopped sessions', () => {
      const { pty, id } = bridged();
      expect(sessions.bridgeEvent('nope', { type: 'turn.start' })).toBe(false);
      pty._emitExit(0);
      expect(sessions.bridgeEvent(id, { type: 'turn.start' })).toBe(false);
      expect(sessions.list()[0].busy).toBe(false);
    });
  });
});
