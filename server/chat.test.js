// describe/it/expect come from Vitest's `globals: true` (see vitest.config.ts).
// Rows below are trimmed copies of real transcript rows (Claude Code 2.1.33x).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ChatModel, ChatLog, validTranscriptPath, formatDuration } = require('./chat');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

const user = (uuid, content, extra = {}) => ({ type: 'user', uuid, timestamp: '2026-12-03T10:00:00Z', message: { role: 'user', content }, ...extra });
const assistant = (uuid, content) => ({ type: 'assistant', uuid, timestamp: '2026-12-03T10:00:01Z', message: { role: 'assistant', content } });

function model() {
  const stored = [];
  const m = new ChatModel((img, tool) => { stored.push({ img, tool }); return `img${stored.length}`; });
  return { m, stored };
}

describe('ChatModel', () => {
  it('turns a prompt, a tool call, its result and the reply into items', () => {
    const { m } = model();
    m.apply(user('u1', 'fix the build'));
    m.apply(assistant('a1', [{ type: 'thinking', thinking: 'hmm' }]));
    m.apply(assistant('a2', [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test' } }]));
    expect(m.flush().items.map(i => [i.kind, i.status])).toEqual([['user', undefined], ['tool', 'running']]);

    m.apply(user('u2', [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '12 passed', is_error: false }]));
    m.apply(assistant('a3', [{ type: 'text', text: 'All **12** pass.' }]));
    const { items } = m.flush();
    expect(items[0]).toMatchObject({ id: 'toolu_1', kind: 'tool', name: 'Bash', status: 'ok', output: '12 passed', input: { command: 'npm test' } });
    expect(items[1]).toMatchObject({ kind: 'assistant', text: 'All **12** pass.' });
    expect(m.items.map(i => i.kind)).toEqual(['user', 'tool', 'assistant']);
  });

  it('keeps an edit\'s patch and marks failed tools', () => {
    const { m } = model();
    m.apply(assistant('a1', [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/p/a.js', old_string: 'x', new_string: 'y' } }]));
    m.apply(user('u1', [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }], {
      toolUseResult: { filePath: '/p/a.js', structuredPatch: [{ oldStart: 3, newStart: 3, lines: [' a', '-x', '+y'] }] },
    }));
    m.apply(assistant('a2', [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'false' } }]));
    m.apply(user('u2', [{ type: 'tool_result', tool_use_id: 't2', content: 'Exit code 1', is_error: true }]));
    expect(m.byId.get('t1').patch).toEqual([{ oldStart: 3, newStart: 3, lines: [' a', '-x', '+y'] }]);
    expect(m.byId.get('t2').status).toBe('error');
  });

  it('stores pictures from tool results and pasted prompts, by type or by their bytes', () => {
    const { m, stored } = model();
    m.apply(assistant('a1', [{ type: 'tool_use', id: 't1', name: 'mcp__playwright__browser_take_screenshot', input: {} }]));
    m.apply(user('u1', [{ type: 'tool_result', tool_use_id: 't1', content: [
      { type: 'text', text: 'Took a screenshot' },
      // No media_type in the transcript copy: recognised from the PNG signature.
      { type: 'image', source: { type: 'base64', data: PNG.toString('base64') } },
    ] }]));
    m.apply(user('u2', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } }, { type: 'text', text: 'what is this?' }]));
    // SVG is never accepted: a browser would run script in it.
    m.apply(user('u3', [{ type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') } }, { type: 'text', text: 'and this' }]));
    expect(stored.map(s => [s.tool, s.img.mediaType])).toEqual([['mcp__playwright__browser_take_screenshot', 'image/png'], ['paste', 'image/png']]);
    expect(m.byId.get('t1')).toMatchObject({ images: ['img1'], output: 'Took a screenshot' });
    expect(m.byId.get('u2')).toMatchObject({ text: 'what is this?', images: ['img2'] });
    // The CLI's marker for a pasted picture isn't shown: the picture is.
    m.apply(user('u4', [{ type: 'text', text: '[Image #1] [Image #2] compare these' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } }]));
    expect(m.byId.get('u4').text).toBe('compare these');
    expect(m.byId.get('u3').images).toEqual([]);
  });

  it('hides meta rows and reminders, and shows commands, shell lines and notices for what they are', () => {
    const { m } = model();
    m.apply(user('m1', [{ type: 'text', text: '[Image: source: /tmp/x.png]' }], { isMeta: true }));
    m.apply(user('r1', '<system-reminder>secret context</system-reminder>'));
    m.apply(user('c1', '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args>keep the plan</command-args>'));
    m.apply(user('c2', '<local-command-stdout>Compacted.</local-command-stdout>'));
    m.apply(user('b1', '<bash-input>git status</bash-input>'));
    m.apply(user('b2', '<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>'));
    m.apply({ type: 'system', subtype: 'compact_boundary', uuid: 's1', timestamp: '2026-12-03T10:00:00Z' });
    m.apply(user('cs', 'This session is being continued…', { isCompactSummary: true }));
    m.apply({ type: 'system', subtype: 'turn_duration', durationMs: 125000, uuid: 's2' });
    m.apply({ type: 'attachment', uuid: 'x1', attachment: { type: 'date' } });
    m.apply({ ...assistant('side', [{ type: 'text', text: 'subagent' }]), isSidechain: true });
    expect(m.items.map(i => [i.kind, i.text, i.output])).toEqual([
      ['command', '/compact keep the plan', 'Compacted.'],
      ['command', '! git status', 'clean'],
      ['notice', 'Conversation compacted', undefined],
      ['notice', 'Earlier conversation summarized', undefined],
      ['notice', 'Worked for 2m 5s', undefined],
    ]);
  });

  it('shows a prompt typed mid-turn as queued until it reaches the model', () => {
    const { m } = model();
    m.apply({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-12-03T10:00:00Z', content: 'also run lint' });
    expect(m.flush().items).toMatchObject([{ kind: 'queued', text: 'also run lint' }]);
    m.apply({ type: 'queue-operation', operation: 'dequeue', timestamp: '2026-12-03T10:00:05Z' });
    m.apply(user('u1', 'also run lint'));
    const delta = m.flush();
    expect(m.items.map(i => i.kind)).toEqual(['user']);
    expect(delta.removed).toHaveLength(1);

    m.apply({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-12-03T10:01:00Z', content: 'never mind' });
    m.apply({ type: 'queue-operation', operation: 'remove', timestamp: '2026-12-03T10:01:02Z', content: 'never mind' });
    expect(m.items.map(i => i.kind)).toEqual(['user']);
  });

  // The usual mid-turn path (real rows, Claude Code 2.1.33x): no user row at
  // all, just "absorbed" and a queued_command attachment with the prompt.
  it('tracks work started in the background until its report arrives', () => {
    const { m } = model();
    const note = (task, tool, status, summary) => `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>${tool}</tool-use-id>\n<output-file>/tmp/x/${task}.output</output-file>\n${status ? `<status>${status}</status>\n` : ''}<summary>${summary}</summary>\n</task-notification>`;
    m.apply(assistant('a1', [{ type: 'tool_use', id: 'tu_agent', name: 'Agent', input: { description: 'Research Priority 4', prompt: 'long…', run_in_background: true } }]));
    m.apply(assistant('a2', [{ type: 'tool_use', id: 'tu_bash', name: 'Bash', input: { command: 'sleep 99\nnext', run_in_background: true } }]));
    m.apply(assistant('a3', [{ type: 'tool_use', id: 'tu_mon', name: 'Monitor', input: { description: 'Watch the build', command: 'x' } }]));
    m.apply(assistant('a4', [{ type: 'tool_use', id: 'tu_fg', name: 'Agent', input: { description: 'Foreground', prompt: 'p' } }]));
    m.apply(user('r1', [{ type: 'tool_result', tool_use_id: 'tu_agent', content: [{ type: 'text', text: 'Async agent launched successfully.' }] }],
      { toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'a787', description: 'Research Priority 4' } }));
    m.apply(user('r2', [{ type: 'tool_result', tool_use_id: 'tu_bash', content: 'Command running in background with ID: b86' }],
      { toolUseResult: { stdout: '', backgroundTaskId: 'b86' } }));
    m.apply(user('r3', [{ type: 'tool_result', tool_use_id: 'tu_mon', content: 'Monitor started' }], { toolUseResult: { taskId: 'bmon', timeoutMs: 600000 } }));
    const bg = (id) => m.byId.get(id).bg;
    expect(bg('tu_agent')).toEqual({ id: 'a787', kind: 'agent', label: 'Research Priority 4', state: 'running' });
    expect(bg('tu_bash')).toMatchObject({ id: 'b86', kind: 'shell', label: 'sleep 99', state: 'running' });
    expect(bg('tu_mon')).toMatchObject({ id: 'bmon', kind: 'monitor', label: 'Watch the build' });
    expect(bg('tu_fg')).toBeUndefined();

    // Queued: the task is over even while its report waits for the turn.
    m.apply({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-12-03T10:05:00Z', content: note('a787', 'tu_agent', 'completed', 'Agent "Research" finished') });
    expect(bg('tu_agent')).toMatchObject({ state: 'completed', summary: 'Agent "Research" finished', endTs: Date.parse('2026-12-03T10:05:00Z') });
    // Delivered as an attachment: a notice, and the task stays as it was.
    m.apply({ type: 'attachment', uuid: 'n1', timestamp: '2026-12-03T10:05:01Z', attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: note('a787', 'tu_agent', 'completed', 'Agent "Research" finished') } });
    expect(m.byId.get('n1')).toMatchObject({ kind: 'notice', text: 'Agent "Research" finished' });
    expect(bg('tu_agent').endTs).toBe(Date.parse('2026-12-03T10:05:00Z'));
    // A Monitor's interim event has no status: still running. Found by task id too.
    m.apply(user('n2', note('bmon', '', '', 'Build step 2')));
    expect(bg('tu_mon').state).toBe('running');
    m.apply(user('n3', note('bmon', 'unknown', 'failed', 'Build broke')));
    expect(bg('tu_mon').state).toBe('failed');
    // Stopped by Claude.
    m.apply(assistant('a5', [{ type: 'tool_use', id: 'tu_stop', name: 'TaskStop', input: { task_id: 'b86' } }]));
    m.apply(user('r5', [{ type: 'tool_result', tool_use_id: 'tu_stop', content: 'Successfully stopped task: b86' }]));
    expect(bg('tu_bash').state).toBe('killed');
  });

  it('shows a message delivered into a running turn as the user\'s message', () => {
    const { m } = model();
    const at = '2026-12-03T15:37:09.730Z';
    m.apply({ type: 'queue-operation', operation: 'enqueue', timestamp: at, content: 'Also check the usage bars' });
    expect(m.flush().items).toMatchObject([{ kind: 'queued', text: 'Also check the usage bars' }]);
    m.apply({ type: 'queue-operation', operation: 'remove', timestamp: at, content: 'Also check the usage bars', reason: 'absorbed_mid_turn', commandUuid: 'c1' });
    m.apply({ type: 'attachment', uuid: 'att1', timestamp: at, attachment: { type: 'queued_command', prompt: 'Also check the usage bars', source_uuid: 'c1', commandMode: 'prompt', origin: { kind: 'human' } } });
    m.flush();
    expect(m.items.map(i => [i.kind, i.text])).toEqual([['user', 'Also check the usage bars']]);

    // With a picture, the prompt is content blocks and the queue row has the marker.
    m.apply({ type: 'queue-operation', operation: 'enqueue', timestamp: at, content: '[Image #1]Zoom bug on phone' });
    m.apply({ type: 'queue-operation', operation: 'remove', timestamp: at, content: '[Image #1]Zoom bug on phone', reason: 'absorbed_mid_turn' });
    m.apply({ type: 'attachment', uuid: 'att2', timestamp: at, attachment: { type: 'queued_command', prompt: [{ type: 'text', text: '[Image #1]Zoom bug on phone' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } }], imagePasteIds: [1], commandMode: 'prompt' } });
    m.flush();
    expect(m.items.map(i => [i.kind, i.text, (i.images || []).length])).toEqual([['user', 'Also check the usage bars', 0], ['user', 'Zoom bug on phone', 1]]);

    // A background task's report is queued and absorbed the same way: a notice, never "queued".
    m.apply({ type: 'queue-operation', operation: 'enqueue', timestamp: at, content: '<task-notification><summary>Build finished</summary></task-notification>' });
    expect(m.items.some(i => i.kind === 'queued')).toBe(false);
    m.apply({ type: 'attachment', uuid: 'att3', timestamp: at, attachment: { type: 'queued_command', prompt: '<task-notification><summary>Build finished</summary></task-notification>', commandMode: 'task-notification' } });
    expect(m.items[m.items.length - 1]).toMatchObject({ kind: 'notice', text: 'Build finished' });
    // Other attachments are not conversation.
    m.apply({ type: 'attachment', uuid: 'att4', timestamp: at, attachment: { type: 'edited_text_file', filename: '/x' } });
    expect(m.items).toHaveLength(3);
  });

  it('remembers the id TaskCreate gave a task, for the checklist', () => {
    const { m } = model();
    m.apply(assistant('a1', [{ type: 'tool_use', id: 't1', name: 'TaskCreate', input: { subject: 'Write tests', activeForm: 'Writing tests' } }]));
    m.apply(user('u1', [{ type: 'tool_result', tool_use_id: 't1', content: 'Task #7 created' }], { toolUseResult: { task: { id: '7', subject: 'Write tests' } } }));
    expect(m.byId.get('t1')).toMatchObject({ name: 'TaskCreate', taskId: '7' });
  });

  it('clips long tool output, keeping the end where errors are', () => {
    const { m } = model();
    m.apply(assistant('a1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'build' } }]));
    m.apply(user('u1', [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(10000) + 'FINAL ERROR' }]));
    const out = m.byId.get('t1').output;
    expect(out.length).toBeLessThan(2600);
    expect(out.endsWith('FINAL ERROR')).toBe(true);
  });

  it('keeps only the newest items', () => {
    const { m } = model();
    for (let i = 0; i < 350; i++) m.apply(user('u' + i, 'message ' + i));
    m.flush();
    expect(m.items).toHaveLength(300);
    expect(m.items[0].text).toBe('message 50');
  });
});

describe('ChatLog', () => {
  let dir, file;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatlog-'));
    file = path.join(dir, 'conv.jsonl');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const line = (row) => JSON.stringify(row) + '\n';

  it('waits for the file, loads it, then reads only complete new lines', () => {
    const log = new ChatLog(file, () => null);
    expect(log.poll()).toBeNull();

    fs.writeFileSync(file, line(user('u1', 'hello')));
    const first = log.poll();
    expect(first.reset).toBe(true);
    expect(first.items.map(i => i.text)).toEqual(['hello']);
    expect(log.poll()).toBeNull();

    // Half a row: the CLI is mid-write. Nothing until the newline lands.
    const row = line(assistant('a1', [{ type: 'text', text: 'hi there' }]));
    fs.appendFileSync(file, row.slice(0, 20));
    expect(log.poll()).toBeNull();
    fs.appendFileSync(file, row.slice(20));
    const next = log.poll();
    expect(next.reset).toBe(false);
    expect(next.items.map(i => i.text)).toEqual(['hi there']);
    expect(log.snapshot().map(i => i.kind)).toEqual(['user', 'assistant']);
  });

  it('skips lines it cannot parse and starts over if the file shrinks', () => {
    fs.writeFileSync(file, 'not json\n' + line(user('u1', 'one')));
    const log = new ChatLog(file, () => null);
    expect(log.poll().items.map(i => i.text)).toEqual(['one']);
    fs.writeFileSync(file, line(user('u2', 'two')));
    const again = log.poll();
    expect(again.reset).toBe(true);
    expect(again.items.map(i => i.text)).toEqual(['two']);
  });
});

describe('validTranscriptPath', () => {
  const roots = ['/home/me/.claude/projects'];
  it('accepts only .jsonl files inside the CLI\'s projects folder', () => {
    expect(validTranscriptPath('/home/me/.claude/projects/-p/abc.jsonl', roots)).toBe('/home/me/.claude/projects/-p/abc.jsonl');
    expect(validTranscriptPath('/home/me/.claude/projects/../.ssh/id.jsonl', roots)).toBeNull();
    expect(validTranscriptPath('/etc/passwd', roots)).toBeNull();
    expect(validTranscriptPath('/home/me/.claude/projects/-p/abc.json', roots)).toBeNull();
    expect(validTranscriptPath('relative/abc.jsonl', roots)).toBeNull();
    expect(validTranscriptPath(42, roots)).toBeNull();
  });
});

describe('formatDuration', () => {
  it('reads like a person would say it', () => {
    expect(formatDuration(4200)).toBe('4s');
    expect(formatDuration(125000)).toBe('2m 5s');
    expect(formatDuration(3 * 3600000 + 60000)).toBe('3h 1m');
  });
});
