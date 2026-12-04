// describe/it/expect come from Vitest's `globals: true` (see vitest.config.ts).
// Real folders and symlinks: what matters here is what the filesystem allows.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const yauzl = require('yauzl');
const files = require('./files');

// A stand-in for express's res: headers in `.headers`, body collected.
function fakeRes() {
  const res = new PassThrough();
  res.headers = {};
  res.set = (h) => { Object.assign(res.headers, h); return res; };
  res.body = () => new Promise((resolve) => { const parts = []; res.on('data', c => parts.push(c)); res.on('end', () => resolve(Buffer.concat(parts))); });
  return res;
}
const zipNames = (buf) => new Promise((resolve, reject) => {
  yauzl.fromBuffer(buf, { lazyEntries: true }, (err, z) => {
    if (err) return reject(err);
    const names = [];
    z.on('entry', e => { names.push(e.fileName); z.readEntry(); });
    z.on('end', () => resolve(names.sort()));
    z.readEntry();
  });
});

describe('files', () => {
  let tmp, work;
  const write = (p, s) => { fs.mkdirSync(path.dirname(path.join(work, p)), { recursive: true }); fs.writeFileSync(path.join(work, p), s); };

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'files-'));
    work = path.join(tmp, 'project');
    fs.mkdirSync(work);
    write('report.xlsx', 'xlsx-bytes');
    write('out/site/index.html', '<h1>hi</h1>');
    write('out/site/node_modules/dep/x.js', 'dep');
    write('.env', 'SECRET=1');
    write('.git/config', 'x');
    write('out/.cache/c', 'c');
    fs.writeFileSync(path.join(tmp, 'outside.txt'), 'nope');
    fs.symlinkSync(path.join(tmp, 'outside.txt'), path.join(work, 'escape.txt'));
    fs.symlinkSync(path.join(work, '.env'), path.join(work, 'env-link'));
    fs.symlinkSync(path.join(work, 'report.xlsx'), path.join(work, 'report-link.xlsx'));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('lists a folder without hidden entries or links that lead out', () => {
    const top = files.listFiles(work, '');
    expect(top.entries.map(e => [e.name, e.dir])).toEqual([['out', true], ['report-link.xlsx', false], ['report.xlsx', false]]);
    expect(top.entries.find(e => e.name === 'report.xlsx').size).toBe(10);
    expect(files.listFiles(work, 'out').entries.map(e => e.name)).toEqual(['site']);
  });

  it('only resolves visible paths inside the folder', () => {
    expect(files.resolveInside(work, 'report.xlsx').rel).toBe('report.xlsx');
    expect(files.resolveInside(work, path.join(work, 'out/site/index.html')).rel).toBe(path.join('out', 'site', 'index.html'));
    const refused = (p) => { try { files.resolveInside(work, p); return null; } catch (e) { return e.status; } };
    expect(refused('../outside.txt')).toBe(403);
    expect(refused(path.join(tmp, 'outside.txt'))).toBe(403);
    expect(refused('escape.txt')).toBe(403);           // symlink out of the folder
    expect(refused('.env')).toBe(403);
    expect(refused('env-link')).toBe(403);             // visible link to a hidden file
    expect(refused('.git/config')).toBe(403);
    expect(refused('out/.cache/c')).toBe(403);
    expect(refused('missing.txt')).toBe(404);
    expect(refused('/etc/passwd')).toBe(403);
  });

  it('sends a file as an attachment', async () => {
    const res = fakeRes();
    const body = res.body();
    files.sendDownload(work, 'report.xlsx', res);
    expect((await body).toString()).toBe('xlsx-bytes');
    expect(res.headers['Content-Disposition']).toBe(`attachment; filename="report.xlsx"; filename*=UTF-8''report.xlsx`);
    expect(res.headers['Content-Type']).toBe('application/octet-stream');
  });

  it('sends a folder as a zip, without hidden files, links or node_modules', async () => {
    write('out/site/a b ไทย.txt', 'thai');
    fs.symlinkSync(path.join(tmp, 'outside.txt'), path.join(work, 'out/site/leak.txt'));
    const res = fakeRes();
    const body = res.body();
    files.sendDownload(work, 'out', res);
    expect(res.headers['Content-Disposition']).toMatch(/filename="out.zip"/);
    expect(await zipNames(await body)).toEqual(['out/site/a b ไทย.txt', 'out/site/index.html']);
  });
});
