// describe/it/expect come from Vitest's `globals: true` (see vitest.config.ts).
// Rows are trimmed copies of real Kimi Code 2.4 wire.jsonl rows (protocol 1.5).
const fs = require('fs');
const os = require('os');
const path = require('path');
const kimi = require('./kimi');
const { ChatLog } = require('./chat');

const loop = (event, time = 1) => ({ type: 'context.append_loop_event', agentId: 'main', event, time });

describe('KimiModel', () => {
  it('turns prompts, text, tool calls and results into chat items', () => {
    const m = new kimi.KimiModel(() => null);
    m.apply({ type: 'turn.prompt', agentId: 'main', input: [{ type: 'text', text: 'Inspect spanvault' }], time: 10 });
    m.apply(loop({ type: 'content.part', uuid: 'th1', part: { type: 'think', think: 'hmm' } }));
    m.apply(loop({ type: 'tool.call', toolCallId: 'tc1', name: 'Read', args: { path: 'src/app.ts' } }));
    m.apply(loop({ type: 'tool.result', toolCallId: 'tc1', result: { output: '1 line', durationMs: 3 } }));
    m.apply(loop({ type: 'tool.call', toolCallId: 'tc2', name: 'Edit', args: { path: 'a.ts', old_string: 'x', new_string: 'y' } }));
    m.apply(loop({ type: 'tool.result', toolCallId: 'tc2', result: { output: 'nope', isError: true } }));
    m.apply(loop({ type: 'content.part', uuid: 'tx1', part: { type: 'text', text: 'All **good**.' } }));
    // A subagent's rows are not the conversation shown.
    m.apply({ type: 'turn.prompt', agentId: 'explore', input: [{ type: 'text', text: 'sub' }], time: 11 });
    m.flush();
    expect(m.items.map(i => [i.kind, i.text ?? i.name, i.status])).toEqual([
      ['user', 'Inspect spanvault', undefined],
      ['tool', 'Read', 'ok'],
      ['tool', 'Edit', 'error'],
      ['assistant', 'All **good**.', undefined],
    ]);
    expect(m.byId.get('tc2').patch[0].lines).toEqual(['-x', '+y']);
  });

  it('reports turns, approvals, the model and tokens as events', () => {
    const m = new kimi.KimiModel(() => null);
    m.apply({ type: 'agent.turn.started', turnId: 0, time: 1 });
    m.apply({ type: 'llm.request', agentId: 'main', model: 'k3.1-pro', thinkingEffort: 'high', time: 2 });
    m.apply({ type: 'llm.request', agentId: 'main', model: 'k3.1-pro', thinkingEffort: 'high', time: 3 });
    m.apply({ type: 'interaction.request', agentId: 'main', kind: 'approval', request: { toolName: 'Bash', action: 'Running: ls', display: { kind: 'command', command: 'ls -la' } }, time: 4 });
    m.apply({ type: 'interaction.resolved', agentId: 'main', response: { decision: 'approved' }, time: 5 });
    m.apply(loop({ type: 'content.part', uuid: 't', part: { type: 'text', text: 'Done here.' } }, 6));
    m.apply({ type: 'token_counting.measured', agentId: 'main', tokens: 14449, time: 7 });
    m.apply({ type: 'agent.turn.ended', turnId: 0, outcome: 'done', time: 8 });
    m.apply({ type: 'agent.turn.started', turnId: 1, time: 9 });
    m.apply({ type: 'agent.turn.ended', turnId: 1, outcome: 'cancelled', time: 10 });
    expect(m.flush().events).toEqual([
      { type: 'turn.start' },
      { type: 'model', model: 'k3.1-pro', effort: 'high' },
      { type: 'ask', kind: 'permission', text: 'Allow Bash?', tool: 'Bash', detail: 'ls -la' },
      { type: 'answered' },
      { type: 'measure', context: { tokens: 14449 } },
      { type: 'turn.complete', reason: 'answer', answer: 'Done here.' },
      { type: 'turn.start' },
      { type: 'turn.complete', reason: 'aborted', answer: '' },
    ]);
  });

  // Kimi 2.9 (still protocol 1.5) writes no agent.turn.* or llm.request rows:
  // the prompt starts a turn, turn.ended ends it, the model is in profile.bind.
  it('reads Kimi 2.9\'s turn and model rows', () => {
    const m = new kimi.KimiModel(() => null);
    m.apply({ type: 'profile.bind', agentId: 'main', modelAlias: 'kimi-code/kimi-for-coding', profileName: 'agent', thinkingEffort: 'max', time: 1 });
    m.apply({ type: 'turn.prompt', agentId: 'main', input: [{ type: 'text', text: 'Edit notes' }], origin: { kind: 'user' }, time: 2 });
    m.apply(loop({ type: 'step.begin', uuid: 's1', turnId: '0', step: 1 }, 3));
    m.apply({ type: 'usage.record', agentId: 'main', model: 'kimi-code/kimi-for-coding', usage: { output: 211 }, time: 4 });
    m.apply({ type: 'token_counting.measured', agentId: 'main', length: 2, tokens: 13078, time: 5 });
    m.apply(loop({ type: 'content.part', uuid: 'x', turnId: '0', part: { type: 'text', text: 'done' } }, 6));
    m.apply({ type: 'turn.ended', agentId: 'main', turnId: 0, reason: 'completed', durationMs: 4666, time: 7 });
    m.apply({ type: 'turn.prompt', agentId: 'main', input: [{ type: 'text', text: 'Again' }], time: 8 });
    m.apply({ type: 'turn.ended', agentId: 'main', turnId: 1, reason: 'cancelled', time: 9 });
    const out = m.flush();
    expect(out.events).toEqual([
      { type: 'model', model: 'kimi-for-coding', effort: 'max' },
      { type: 'turn.start' },
      { type: 'measure', context: { tokens: 13078 } },
      { type: 'turn.complete', reason: 'answer', answer: 'done' },
      { type: 'turn.start' },
      { type: 'turn.complete', reason: 'aborted', answer: '' },
    ]);
    expect(out.items.map(i => [i.kind, i.text])).toEqual([
      ['user', 'Edit notes'], ['assistant', 'done'], ['notice', 'Worked for 5s'], ['user', 'Again'],
    ]);
  });
});

describe('finding a Kimi session by folder', () => {
  let home, prev;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-'));
    prev = process.env.KIMI_CODE_HOME;
    process.env.KIMI_CODE_HOME = home;
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  });

  function session(wd, id, cwd, mtime) {
    const dir = path.join(home, 'sessions', wd, id);
    fs.mkdirSync(path.join(dir, 'agents', 'main'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ id, cwd }));
    const wire = path.join(dir, 'agents', 'main', 'wire.jsonl');
    fs.writeFileSync(wire, JSON.stringify({ type: 'turn.prompt', agentId: 'main', input: [{ type: 'text', text: id }], time: 1 }) + '\n');
    fs.utimesSync(wire, mtime / 1000, mtime / 1000);
    return wire;
  }

  it('lists the folder\'s sessions newest first, only inside Kimi\'s folder', () => {
    const old = session('wd_my-app_aa11', 'session_1', '/work/my app', 1000_000);
    const recent = session('wd_my-app_aa11', 'session_2', '/work/my app', 2000_000);
    session('wd_other_bb22', 'session_3', '/work/other', 3000_000);
    expect(kimi.sessionsFor('/work/my app').map(s => s.wire)).toEqual([recent, old]);
    expect(kimi.hasKimiHistory('/work/nothing')).toBe(false);
    expect(kimi.validWirePath(recent)).toBe(recent);
    expect(kimi.validWirePath('/etc/wire.jsonl')).toBeNull();
    expect(kimi.validWirePath(path.join(home, 'sessions', 'x', 'state.json'))).toBeNull();

    const log = new ChatLog(recent, () => null, kimi.KimiModel);
    expect(log.poll().items.map(i => i.text)).toEqual(['session_2']);
  });
});
