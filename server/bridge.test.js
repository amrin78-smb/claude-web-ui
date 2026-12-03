// describe/it/expect come from Vitest's `globals: true` (see vitest.config.ts).
const bridge = require('./bridge');

describe('bridge', () => {
  it('parses versions out of `claude --version` output', () => {
    expect(bridge.parseVersion('2.1.331 (Claude Code)')).toEqual([2, 1, 331]);
    expect(bridge.parseVersion('nonsense')).toBeNull();
  });

  it('compares versions field by field, not as strings', () => {
    expect(bridge.atLeast([2, 1, 287], [2, 1, 287])).toBe(true);
    expect(bridge.atLeast([2, 1, 1000], [2, 1, 287])).toBe(true);
    expect(bridge.atLeast([2, 1, 99], [2, 1, 287])).toBe(false);
    expect(bridge.atLeast([3, 0, 0], [2, 1, 287])).toBe(true);
  });

  it('launches with the mod and its env once configured, and not for a CLI that predates mods', () => {
    bridge.configure({ port: 4999 });
    bridge.setCliVersion('2.1.331');
    const l = bridge.launchFor('abc', {});
    expect(l.args).toEqual(['--plugin-dir', bridge.MOD_DIR]);
    expect(l.env).toEqual({
      CLAUDE_WEB_UI_BRIDGE: 'http://127.0.0.1:4999/api/bridge',
      CLAUDE_WEB_UI_SESSION: 'abc',
      CLAUDE_WEB_UI_TOKEN: bridge.TOKEN,
    });

    expect(bridge.launchFor('abc', { CLAUDE_WEB_UI_NO_MOD: '1' })).toEqual({ args: [], env: {} });
    expect(bridge.launchFor('', {})).toEqual({ args: [], env: {} });

    bridge.setCliVersion('2.1.200 (Claude Code)');
    expect(bridge.launchFor('abc', {})).toEqual({ args: [], env: {} });
    bridge.setCliVersion('');  // unknown: assume current
    expect(bridge.launchFor('abc', {}).args).toHaveLength(2);
  });

  it('checks the token in constant time and rejects anything else', () => {
    expect(bridge.authorized(bridge.TOKEN)).toBe(true);
    expect(bridge.authorized('')).toBe(false);
    expect(bridge.authorized(bridge.TOKEN + 'x')).toBe(false);
  });

  it('reduces posted bodies to known types with bounded fields', () => {
    expect(bridge.parseEvent({ type: 'rm -rf', session: 'a' })).toBeNull();
    expect(bridge.parseEvent({ type: 'turn.start' })).toBeNull();
    expect(bridge.parseEvent(null)).toBeNull();
    expect(bridge.parseEvent({ type: 'ask', session: 'a', kind: 'evil', text: 'x'.repeat(1000) }))
      .toEqual({ type: 'ask', session: 'a', kind: 'question', text: 'x'.repeat(300) });
    expect(bridge.parseEvent({ type: 'measure', session: 'a', context: { tokens: 5, window: 10, percent: 'lots' }, cost: 0.5 }))
      .toEqual({ type: 'measure', session: 'a', context: { tokens: 5, window: 10, percent: undefined }, cost: 0.5 });
    expect(bridge.parseEvent({ type: 'turn.complete', session: 'a', answer: 7 }))
      .toEqual({ type: 'turn.complete', session: 'a', reason: 'answer', answer: '' });
  });
});

describe('bridge images', () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');

  it('accepts raster images and decodes them', () => {
    const ev = bridge.parseEvent({ type: 'image', session: 'a', tool: 'mcp__playwright__browser_take_screenshot', mediaType: 'image/png', data: png });
    expect(ev.mediaType).toBe('image/png');
    expect(ev.bytes.equals(Buffer.from('89504e470d0a1a0a', 'hex'))).toBe(true);
    expect(ev.tool).toBe('mcp__playwright__browser_take_screenshot');
  });

  it('refuses SVG, unknown types, empty and oversized data', () => {
    expect(bridge.parseEvent({ type: 'image', session: 'a', mediaType: 'image/svg+xml', data: png })).toBeNull();
    expect(bridge.parseEvent({ type: 'image', session: 'a', mediaType: 'text/html', data: png })).toBeNull();
    expect(bridge.parseEvent({ type: 'image', session: 'a', mediaType: 'image/png', data: '' })).toBeNull();
    expect(bridge.parseEvent({ type: 'image', session: 'a', mediaType: 'image/png', data: 'A'.repeat(13 * 1024 * 1024) })).toBeNull();
  });

  it('keeps an ask\'s questions, plan or tool, bounded', () => {
    const q = bridge.parseEvent({ type: 'ask', session: 'a', kind: 'question', text: 'Pick', questions: [
      { question: 'Season?', header: 'S', multiSelect: false, options: [{ label: 'Spring', description: 'warm' }, 'junk', { label: 'x'.repeat(500) }] },
    ] });
    expect(q.questions).toEqual([{ question: 'Season?', header: 'S', multiSelect: false, options: [
      { label: 'Spring', description: 'warm' }, { label: 'x'.repeat(120), description: '' },
    ] }]);
    const p = bridge.parseEvent({ type: 'ask', session: 'a', kind: 'permission', text: 'Allow Bash?', tool: 'Bash', detail: 'rm -rf build' });
    expect(p).toMatchObject({ kind: 'permission', tool: 'Bash', detail: 'rm -rf build' });
    expect(bridge.parseEvent({ type: 'ask', session: 'a', kind: 'plan', plan: '# Plan' }).plan).toBe('# Plan');
    expect(bridge.parseEvent({ type: 'ask', session: 'a', kind: 'weird' }).kind).toBe('question');
  });

  it('passes a transcript path on (checked where it is used) and streamed text, keeping its tail', () => {
    expect(bridge.parseEvent({ type: 'transcript', session: 'a', path: '/x/y.jsonl' })).toMatchObject({ path: '/x/y.jsonl' });
    expect(bridge.parseEvent({ type: 'transcript', session: 'a' })).toBeNull();
    const long = 'a'.repeat(70000) + 'END';
    const p = bridge.parseEvent({ type: 'partial', session: 'a', text: long, seq: 5 });
    expect(p.text.endsWith('END')).toBe(true);
    expect(p.text.length).toBe(60000);
    expect(bridge.parseEvent({ type: 'partial', session: 'a', done: true, seq: 9 })).toMatchObject({ done: true, seq: 9, text: '' });
  });

  it('takes the command list (names checked, sources known) and the model', () => {
    const c = bridge.parseEvent({ type: 'commands', session: 'a', commands: [
      { name: 'compact', description: 'Compact the conversation', source: 'builtin' },
      { name: 'code-review:code-review', description: 'Review', source: 'plugin' },
      { name: 'bad name; rm -rf', description: 'x', source: 'user' },
      { name: 'mine', description: 'd'.repeat(500), source: 'weird' },
    ] });
    expect(c.commands.map(x => [x.name, x.source, x.description.length])).toEqual([
      ['compact', 'builtin', 24], ['code-review:code-review', 'plugin', 6], ['mine', 'builtin', 200],
    ]);
    expect(bridge.parseEvent({ type: 'model', session: 'a', model: 'claude-opus-5-5', effort: 'high' })).toMatchObject({ model: 'claude-opus-5-5', effort: 'high' });
    expect(bridge.parseEvent({ type: 'model', session: 'a' })).toBeNull();
  });
});
