// describe/it/expect come from Vitest's `globals: true` (see vitest.config.ts).
// Runs real git in temp folders: the point of this module is what git does.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const cp = require('./checkpoints');

describe('checkpoints', () => {
  let tmp, work;
  const write = (p, s) => { fs.mkdirSync(path.dirname(path.join(work, p)), { recursive: true }); fs.writeFileSync(path.join(work, p), s); };
  const read = (p) => fs.readFileSync(path.join(work, p), 'utf8');
  const exists = (p) => fs.existsSync(path.join(work, p));

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-'));
    work = path.join(tmp, 'project');
    fs.mkdirSync(work);
    cp._setRoot(path.join(tmp, 'state'));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('rewinds edits, deletions and new files, and the rewind can be undone', async () => {
    write('a.txt', 'one');
    write('src/b.txt', 'bee');
    const first = await cp.snapshot(work, 's1', { prompt: 'change things', item: 'u1' });
    expect(first.seq).toBe(1);

    write('a.txt', 'two');
    fs.unlinkSync(path.join(work, 'src/b.txt'));
    write('new/deep/c.txt', 'sea');

    const pv = await cp.preview(work, 's1', 1);
    expect(pv.files.sort((x, y) => x.path.localeCompare(y.path))).toEqual([
      { path: 'a.txt', status: 'restore' },
      { path: 'new/deep/c.txt', status: 'delete' },
      { path: 'src/b.txt', status: 'recreate' },
    ]);

    const r = await cp.rewind(work, 's1', 1);
    expect(read('a.txt')).toBe('one');
    expect(read('src/b.txt')).toBe('bee');
    expect(exists('new')).toBe(false);          // the file and the folders it left empty
    expect(r).toMatchObject({ restored: 2, deleted: 1, undoSeq: 2 });

    await cp.rewind(work, 's1', r.undoSeq);       // undo the rewind
    expect(read('a.txt')).toBe('two');
    expect(exists('src/b.txt')).toBe(false);
    expect(read('new/deep/c.txt')).toBe('sea');

    const listed = await cp.list(work, 's1');
    expect(listed.map(c => [c.seq, c.kind])).toEqual([[1, 'turn'], [2, 'rewind'], [3, 'rewind']]);
    expect(listed[0]).toMatchObject({ prompt: 'change things', item: 'u1' });
  });

  it('never touches ignored folders, nested repositories or the user\'s own repo', async () => {
    execFileSync('git', ['init', '-q'], { cwd: work });
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', 'base'], { cwd: work });
    write('.gitignore', 'build/\n');
    write('app.js', 'v1');
    write('build/out.js', 'built');
    write('node_modules/dep/index.js', 'dep');           // default exclude, no .gitignore line needed
    fs.mkdirSync(path.join(work, 'vendor/lib'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: path.join(work, 'vendor/lib') });  // nested repo, no commits
    write('vendor/lib/x.txt', 'x');
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: work }).toString();

    await cp.snapshot(work, 's1');
    write('app.js', 'v2');
    write('build/out.js', 'rebuilt');
    write('node_modules/dep/new.js', 'more');
    write('vendor/lib/y.txt', 'y');
    await cp.rewind(work, 's1', 1);

    expect(read('app.js')).toBe('v1');
    expect(read('build/out.js')).toBe('rebuilt');       // ignored: left alone
    expect(exists('node_modules/dep/new.js')).toBe(true);
    expect(read('vendor/lib/y.txt')).toBe('y');          // nested repo: left alone
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: work }).toString()).toBe(headBefore);
    expect(execFileSync('git', ['for-each-ref'], { cwd: work }).toString()).not.toMatch(/refs\/cp/);
  });

  it('keeps sessions apart and refuses folders that are too broad', async () => {
    write('a.txt', '1');
    await cp.snapshot(work, 's1');
    await cp.snapshot(work, 's2');
    await cp.snapshot(work, 's2');
    expect((await cp.list(work, 's1')).length).toBe(1);
    expect((await cp.list(work, 's2')).length).toBe(2);
    expect(await cp.snapshot(os.homedir(), 's1')).toBeNull();
    expect(await cp.snapshot(work, '../evil')).toBeNull();
    await expect(cp.rewind(work, 's1', 99)).rejects.toThrow(/gone/);
  });
});
