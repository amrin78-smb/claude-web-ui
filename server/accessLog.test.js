// describe/it/expect/vi come from Vitest's `globals: true` (see vitest.config.ts).
const fs = require('fs');
const os = require('os');
const path = require('path');
const accessLog = require('./accessLog');

const req = (headers = {}, url = '/') => ({
  url,
  socket: { remoteAddress: '127.0.0.1' },
  headers: { 'cf-connecting-ip': '203.0.113.7', 'cf-ipcountry': 'TH', 'user-agent': 'Mozilla/5.0 (Linux; Android 15) Chrome/140.0', ...headers },
});

describe('accessLog', () => {
  let dir, file;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'access-'));
    file = path.join(dir, 'access.log');
    accessLog._reset(file);
  });
  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('logs a remote connection with who and from where, and how long it lasted', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const id = accessLog.connect(req(), 'me@example.com');
    expect(accessLog.recent()[0]).toMatchObject({ kind: 'connect', email: 'me@example.com', ip: '203.0.113.7', country: 'TH', start: 1_000_000 });
    expect(accessLog.recent()[0].end).toBeUndefined();
    vi.setSystemTime(1_000_000 + 5 * 60000);
    accessLog.disconnect(id);
    expect(accessLog.recent()[0].end).toBe(1_000_000 + 5 * 60000);
    // Private: it holds emails and addresses.
    expect(fs.statSync(file).mode & 0o077).toBe(0);
  });

  it('counts a repeated refusal instead of filling the log with it', () => {
    accessLog.refused(req({}, '/api/claude'), 'no Access token');
    accessLog.refused(req({}, '/'), 'no Access token');
    accessLog.refused(req({ 'cf-connecting-ip': '198.51.100.1' }), 'no Access token');
    accessLog.refused(req(), 'bad signature');
    const list = accessLog.recent();
    expect(list.map(e => [e.ip, e.reason, e.count])).toEqual([
      ['203.0.113.7', 'bad signature', 1],
      ['198.51.100.1', 'no Access token', 1],
      ['203.0.113.7', 'no Access token', 2],
    ]);
  });

  it('comes back from the file after a restart, closing connections the restart cut off', () => {
    const a = accessLog.connect(req(), 'me@example.com');
    accessLog.disconnect(a);
    accessLog.connect(req(), 'me@example.com');     // still open at "restart"
    accessLog.refused(req(), 'expired');
    accessLog._reset(file);
    const list = accessLog.recent();
    expect(list.map(e => e.kind)).toEqual(['refused', 'connect', 'connect']);
    expect(list[1]).toMatchObject({ cut: true });
    expect(list[2].end).toBeGreaterThanOrEqual(list[2].start);
    expect(list[2].cut).toBeUndefined();
  });

  it('falls back to the socket address and clips what visitors send', () => {
    accessLog.connect({ url: '/', socket: { remoteAddress: '::1' }, headers: { 'user-agent': 'x'.repeat(1000) } }, '');
    const e = accessLog.recent()[0];
    expect(e.ip).toBe('::1');
    expect(e.ua).toHaveLength(300);
  });
});
