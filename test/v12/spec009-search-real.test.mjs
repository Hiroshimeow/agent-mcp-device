import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import PizZip from 'pizzip';
import ExcelJS from 'exceljs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spec009-search-'));
Object.assign(process.env, { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, MCP_DEVICE_CONFIG_DIR: path.join(root, 'config') });
const { configManager } = await import('../../dist/config-manager.js');
const { searchFiles } = await import('../../dist/tools/filesystem.js');
const { searchManager } = await import('../../dist/search-manager.js');
await configManager.setValue('allowedDirectories', [root]);
test.after(async () => fs.rm(root, { recursive: true, force: true }));

test('real file search preserves whitespace and newline in filenames', async t => {
  if (process.platform === 'win32') return t.skip('Windows filenames cannot contain newlines');
  const fixture = path.join(root, 'unusual-names');
  await fs.mkdir(fixture);
  const files = ['line\nbreak.txt', 'trailing .txt', 'trailing.txt '].map(name => path.join(fixture, name));
  await Promise.all(files.map(file => fs.writeFile(file, 'x')));
  const results = await searchFiles(fixture, 'trailing');
  assert.deepEqual(new Set(results), new Set(files.slice(1)));
  assert.deepEqual(await searchFiles(fixture, 'line'), [files[0]]);
  const once = await searchManager.searchOnce({ rootPath: fixture, pattern: 'line', searchType: 'files' });
  assert.deepEqual(once.results.map(result => result.file), [files[0]]);
});

test('real search returns every matching exact name and releases the session', async () => {
  const fixture = path.join(root, 'names');
  await Promise.all(Array.from({ length: 21 }, async (_, i) => {
    const dir = path.join(fixture, String(i));
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'README.md'), 'x');
  }));
  const before = new Set(searchManager.listSearchSessions().map(s => s.id));
  const results = await searchFiles(fixture, 'README.md');
  assert.equal(results.length, 21);
  assert.equal(new Set(results).size, 21);
  assert.deepEqual(searchManager.listSearchSessions().filter(s => !before.has(s.id)), []);
});

test('real search rejects overflow and releases its private session', { timeout: 30000 }, async () => {
  const fixture = path.join(root, 'many');
  await fs.mkdir(fixture);
  for (let start = 0; start < 5001; start += 200) {
    await Promise.all(Array.from({ length: Math.min(200, 5001 - start) }, (_, i) => fs.writeFile(path.join(fixture, `file-${start + i}.txt`), '')));
  }
  const before = new Set(searchManager.listSearchSessions().map(s => s.id));
  await assert.rejects(searchFiles(fixture, '*.txt'), /5000 result limit/);
  for (let i = 0; i < 50 && searchManager.listSearchSessions().some(s => !before.has(s.id)); i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.deepEqual(searchManager.listSearchSessions().filter(s => !before.has(s.id)), []);
});

test('public file search reports overflow instead of storing unbounded results', { timeout: 30000 }, async () => {
  const fixture = path.join(root, 'many');
  const started = await searchManager.startSearch({ rootPath: fixture, pattern: '*.txt', searchType: 'files', earlyTermination: false });
  try {
    let page;
    for (let i = 0; i < 300; i++) {
      page = searchManager.readSearchResults(started.sessionId, 0, 1);
      if (page.isComplete) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(page.isComplete, true, 'search must finish');
    assert.equal(page.isError, true, 'overflow must be reported as an error');
    assert.match(page.error, /5000 result limit/);
    assert.ok(page.totalResults <= 5000);
  } finally {
    searchManager.releaseSearch(started.sessionId);
  }
});

test('public content search reports overflow instead of retaining unbounded matches', { timeout: 30000 }, async () => {
  const fixture = path.join(root, 'many-matches.txt');
  await fs.writeFile(fixture, 'needle\n'.repeat(5001));
  const started = await searchManager.startSearch({ rootPath: fixture, pattern: 'needle', searchType: 'content', contextLines: 0 });
  try {
    let page;
    for (let i = 0; i < 300; i++) {
      page = searchManager.readSearchResults(started.sessionId, 0, 1);
      if (page.isComplete) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(page.isComplete, true, 'search must finish');
    assert.equal(page.isError, true, 'overflow must be reported as an error');
    assert.match(page.error, /5000 result limit/);
    assert.ok(page.totalResults <= 5000);
  } finally {
    searchManager.releaseSearch(started.sessionId);
  }
});

test('content search rejects an oversized ripgrep record without buffering it indefinitely', { timeout: 10000 }, async () => {
  const fixture = path.join(root, 'oversized-line.txt');
  await fs.writeFile(fixture, `needle${'x'.repeat(2 * 1024 * 1024)}\n`);
  const started = await searchManager.startSearch({ rootPath: fixture, pattern: 'needle', searchType: 'content', contextLines: 0 });
  try {
    let page;
    for (let i = 0; i < 300; i++) {
      page = searchManager.readSearchResults(started.sessionId);
      if (page.isComplete) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(page.isComplete, true);
    assert.equal(page.isError, true);
    assert.match(page.error, /record.*limit/i);
    assert.equal(page.totalResults, 0);
    const once = await searchManager.searchOnce({ rootPath: fixture, pattern: 'needle', searchType: 'content', contextLines: 0 });
    assert.equal(once.truncated, true);
    assert.equal(once.results.length, 0);
  } finally {
    searchManager.releaseSearch(started.sessionId);
  }
});

test('content search limits aggregate retained result bytes', { timeout: 15000 }, async () => {
  const fixture = path.join(root, 'large-context.txt');
  await fs.writeFile(fixture, ('needle\n' + 'x'.repeat(200000) + '\n').repeat(50));
  const started = await searchManager.startSearch({ rootPath: fixture, pattern: 'needle', searchType: 'content', contextLines: 1 });
  try {
    let page;
    for (let i = 0; i < 500; i++) {
      page = searchManager.readSearchResults(started.sessionId, 0, 1);
      if (page.isComplete) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(page.isComplete, true);
    assert.equal(page.isError, true);
    assert.match(page.error, /result.*byte.*limit/i);
  } finally {
    searchManager.releaseSearch(started.sessionId);
  }
});

test('one-shot search keeps the match and reports dropped oversized context', async () => {
  const fixture = path.join(root, 'one-shot-context.txt');
  await fs.writeFile(fixture, `${('x'.repeat(2000) + '\n').repeat(40)}needle\n`);
  const result = await searchManager.searchOnce({ rootPath: fixture, pattern: 'needle', searchType: 'content', contextLines: 40 }, 10, 10000);
  assert.equal(result.truncated, true);
  assert.ok(result.results.some(item => item.match === 'needle'));
  assert.ok(Buffer.byteLength(JSON.stringify(result.results), 'utf8') < 12000);
});

test('content session remains running until its Office search completes', { timeout: 10000 }, async t => {
  const original = searchManager.searchDocxFiles;
  let finishOffice;
  const office = new Promise(resolve => { finishOffice = resolve; });
  searchManager.searchDocxFiles = () => office;
  t.after(() => { searchManager.searchDocxFiles = original; finishOffice([]); });
  const started = await searchManager.startSearch({ rootPath: root, pattern: 'not-present', searchType: 'content', filePattern: '*.docx', contextLines: 0 });
  t.after(() => searchManager.releaseSearch(started.sessionId));
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(searchManager.readSearchResults(started.sessionId).isComplete, false);
  finishOffice([{ type: 'content', file: '/office.docx', line: 1, match: 'not-present' }]);
  for (let i = 0; i < 100; i++) {
    const page = searchManager.readSearchResults(started.sessionId);
    if (page.isComplete) {
      assert.equal(page.totalMatches, 1);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('session did not finish after Office search');
});

test('releasing a session retains its quota until pending Office work finishes', { timeout: 10000 }, async t => {
  const original = searchManager.searchDocxFiles;
  let finishOffice;
  searchManager.searchDocxFiles = () => new Promise(resolve => { finishOffice = resolve; });
  t.after(() => { searchManager.searchDocxFiles = original; finishOffice?.([]); });
  const started = await searchManager.startSearch({ rootPath: root, pattern: 'unlikely-needle', searchType: 'content', filePattern: '*.docx' });
  const session = searchManager.sessions.get(started.sessionId);
  for (let i = 0; i < 100 && !session.processClosed; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(session.processClosed, true);
  searchManager.releaseSearch(started.sessionId);
  assert.equal(searchManager.sessions.has(started.sessionId), true, 'Office work must retain the reservation');
  finishOffice([]);
  for (let i = 0; i < 100 && searchManager.sessions.has(started.sessionId); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(searchManager.sessions.has(started.sessionId), false);
});

test('Office search concurrency is capped across managers and released after pending jobs finish', { timeout: 10000 }, async t => {
  const { SearchManager } = await import('../../dist/search-manager.js');
  const managers = Array.from({ length: 3 }, () => new SearchManager());
  const pending = [];
  for (const manager of managers) manager.searchDocxFiles = () => new Promise(resolve => pending.push(resolve));
  const sessions = [];
  t.after(() => {
    for (const resolve of pending) resolve([]);
    for (const [manager, id] of sessions) manager.releaseSearch(id);
  });
  for (const manager of managers) {
    const started = await manager.startSearch({ rootPath: root, pattern: 'none', searchType: 'content', filePattern: '*.docx' });
    sessions.push([manager, started.sessionId]);
  }
  assert.equal(pending.length, 2, 'third Office job must not start');
  const [third, id] = sessions[2];
  let page;
  for (let i = 0; i < 100; i++) {
    page = third.readSearchResults(id);
    if (page.isComplete) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(page.isError, true);
  assert.match(page.error, /Office.*concurrency limit/i);
  pending.splice(0).forEach(resolve => resolve([]));
  for (let i = 0; i < 100 && sessions.slice(0, 2).some(([manager, sid]) => !manager.readSearchResults(sid).isComplete); i++) await new Promise(resolve => setTimeout(resolve, 10));
  const next = await third.startSearch({ rootPath: root, pattern: 'none', searchType: 'content', filePattern: '*.docx' });
  sessions.push([third, next.sessionId]);
  assert.equal(pending.length, 1, 'slot becomes available after previous Office work finishes');
});

test('stopping a search signals Office work and reports it as incomplete', { timeout: 10000 }, async t => {
  const original = searchManager.searchDocxFiles;
  let finishOffice;
  let officeSignal;
  searchManager.searchDocxFiles = (...args) => { officeSignal = args[6]; return new Promise(resolve => { finishOffice = resolve; }); };
  t.after(() => { searchManager.searchDocxFiles = original; finishOffice?.([]); });
  const started = await searchManager.startSearch({ rootPath: root, pattern: 'unlikely-needle', searchType: 'content', filePattern: '*.docx' });
  t.after(() => searchManager.releaseSearch(started.sessionId));
  assert.equal(searchManager.terminateSearch(started.sessionId), true);
  assert.equal(officeSignal.aborted, true);
  finishOffice([{ type: 'content', file: '/late', match: 'needle' }]);
  let page;
  for (let i = 0; i < 100; i++) {
    page = searchManager.readSearchResults(started.sessionId);
    if (page.isComplete) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(page.isComplete, true);
  assert.equal(page.isError, true);
  assert.match(page.error, /stopped/);
  assert.equal(page.results.some(result => result.file === '/late'), false);
});

test('Office deadline remains active after ripgrep closes', { timeout: 10000 }, async t => {
  const original = searchManager.searchDocxFiles;
  let finishOffice;
  searchManager.searchDocxFiles = () => new Promise(resolve => { finishOffice = resolve; });
  t.after(() => { searchManager.searchDocxFiles = original; finishOffice?.([]); });
  const started = await searchManager.startSearch({ rootPath: root, pattern: 'unlikely-needle', searchType: 'content', filePattern: '*.docx', timeout: 120 });
  t.after(() => searchManager.releaseSearch(started.sessionId));
  const session = searchManager.sessions.get(started.sessionId);
  await new Promise(resolve => setTimeout(resolve, 220));
  assert.equal(session.processClosed, true);
  assert.equal(session.officeAbort.signal.aborted, true);
  assert.equal(session.isComplete, false, 'quota remains while Office work is pending');
  assert.match(session.error, /timed out/);
  finishOffice([]);
  for (let i = 0; i < 100 && !session.isComplete; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(session.isComplete, true);
});

test('cancelling Office directory discovery closes the active iterator', { timeout: 10000 }, async t => {
  const fixture = path.join(root, 'cancel-office-walk');
  await fs.mkdir(fixture);
  const originalOpen = fs.opendir;
  let resume;
  let visited = 0;
  let closed = false;
  const gate = new Promise(resolve => { resume = resolve; });
  fs.opendir = async (target, ...args) => target === fixture ? {
    async *[Symbol.asyncIterator]() {
      try {
        await gate;
        for (let i = 0; i < 100; i++) { visited++; yield { name: `file-${i}.txt`, isDirectory: () => false, isFile: () => true }; }
      } finally { closed = true; }
    }
  } : originalOpen.call(fs, target, ...args);
  t.after(() => { resume(); fs.opendir = originalOpen; });
  const started = await searchManager.startSearch({ rootPath: fixture, pattern: 'needle', searchType: 'content', filePattern: '*.docx' });
  t.after(() => searchManager.releaseSearch(started.sessionId));
  searchManager.terminateSearch(started.sessionId);
  resume();
  for (let i = 0; i < 100 && !closed; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(closed, true);
  assert.ok(visited <= 1, `visited ${visited} entries after cancellation`);
});

test('Office matches share the session result limit', { timeout: 10000 }, async t => {
  const original = searchManager.searchDocxFiles;
  searchManager.searchDocxFiles = async () => Array.from({ length: 5001 }, (_, i) => ({ type: 'content', file: '/office.docx', line: i + 1, match: 'needle' }));
  t.after(() => { searchManager.searchDocxFiles = original; });
  const started = await searchManager.startSearch({ rootPath: root, pattern: 'needle', searchType: 'content', filePattern: '*.docx', contextLines: 0 });
  t.after(() => searchManager.releaseSearch(started.sessionId));
  for (let i = 0; i < 100; i++) {
    const page = searchManager.readSearchResults(started.sessionId);
    if (page.isComplete) {
      assert.equal(page.isError, true);
      assert.match(page.error, /5000 result limit/);
      assert.equal(page.totalResults, 5000);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Office search did not finish');
});

test('Office parser failure is reported instead of presenting a successful incomplete search', { timeout: 10000 }, async t => {
  const original = searchManager.searchDocxFiles;
  searchManager.searchDocxFiles = async () => { throw new Error('fixture Office parser failure'); };
  t.after(() => { searchManager.searchDocxFiles = original; });
  const started = await searchManager.startSearch({ rootPath: root, pattern: 'needle', searchType: 'content', filePattern: '*.docx', contextLines: 0 });
  t.after(() => searchManager.releaseSearch(started.sessionId));
  for (let i = 0; i < 100; i++) {
    const page = searchManager.readSearchResults(started.sessionId);
    if (page.isComplete) {
      assert.equal(page.isError, true);
      assert.match(page.error, /Office.*failed/i);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Office search did not finish');
});

test('corrupt Office documents are reported as incomplete searches', { timeout: 10000 }, async () => {
  const fixture = path.join(root, 'corrupt-office');
  await fs.mkdir(fixture);
  for (const ext of ['docx', 'xlsx']) {
    await fs.writeFile(path.join(fixture, `corrupt.${ext}`), 'not an Office archive');
    const started = await searchManager.startSearch({ rootPath: fixture, pattern: 'needle', searchType: 'content', filePattern: `*.${ext}`, contextLines: 0 });
    try {
      let page;
      for (let i = 0; i < 200; i++) {
        page = searchManager.readSearchResults(started.sessionId);
        if (page.isComplete) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(page.isComplete, true);
      assert.equal(page.isError, true, ext);
      assert.match(page.error, /Office.*failed/i);
      assert.ok(page.error.includes(`corrupt.${ext}`), 'failure identifies the document');
    } finally { searchManager.releaseSearch(started.sessionId); }
  }
});

test('DOCX search rejects over-budget decompression even with a forged declared size', { timeout: 10000 }, async () => {
  const fixture = path.join(root, 'oversized.docx');
  const zip = new PizZip();
  zip.file('word/document.xml', `<w:t>${'x'.repeat(9 * 1024 * 1024)}</w:t>`);
  const bytes = zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
  const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(central > 0);
  bytes.writeUInt32LE(1, central + 24);
  await fs.writeFile(fixture, bytes);
  const started = await searchManager.startSearch({ rootPath: fixture, pattern: 'needle', searchType: 'content' });
  try {
    let page;
    for (let i = 0; i < 200; i++) {
      page = searchManager.readSearchResults(started.sessionId);
      if (page.isComplete) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(page.isComplete, true);
    assert.equal(page.isError, true);
    assert.match(page.error, /decompression limit/i);
  } finally { searchManager.releaseSearch(started.sessionId); }
});

test('DOCX search applies one decompression budget across document parts', { timeout: 10000 }, async () => {
  const fixture = path.join(root, 'multi-part-limit.docx');
  const zip = new PizZip();
  for (const part of ['word/document.xml', 'word/header1.xml']) zip.file(part, `<w:t>${'x'.repeat(5 * 1024 * 1024)}</w:t>`);
  await fs.writeFile(fixture, zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' }));
  const started = await searchManager.startSearch({ rootPath: fixture, pattern: 'needle', searchType: 'content' });
  try {
    let page;
    for (let i = 0; i < 200; i++) {
      page = searchManager.readSearchResults(started.sessionId);
      if (page.isComplete) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(page.isComplete, true);
    assert.equal(page.isError, true);
    assert.match(page.error, /decompression limit/i);
  } finally { searchManager.releaseSearch(started.sessionId); }
});

test('XLSX search rejects actual expanded bytes over budget when metadata lies', { timeout: 10000 }, async () => {
  const fixture = path.join(root, 'oversized.xlsx');
  const zip = new PizZip();
  zip.file('xl/worksheets/sheet1.xml', 'x'.repeat(9 * 1024 * 1024));
  const bytes = zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
  const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(central > 0);
  bytes.writeUInt32LE(1, central + 24);
  await fs.writeFile(fixture, bytes);
  const started = await searchManager.startSearch({ rootPath: fixture, pattern: 'needle', searchType: 'content' });
  try {
    let page;
    for (let i = 0; i < 200; i++) {
      page = searchManager.readSearchResults(started.sessionId);
      if (page.isComplete) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(page.isComplete, true);
    assert.equal(page.isError, true);
    assert.match(page.error, /decompression limit/i);
  } finally { searchManager.releaseSearch(started.sessionId); }
});

test('XLSX search limits the sum of all expanded entries', { timeout: 10000 }, async () => {
  const fixture = path.join(root, 'multipart.xlsx');
  const zip = new PizZip();
  zip.file('xl/a.xml', 'x'.repeat(5 * 1024 * 1024));
  zip.file('xl/b.xml', 'y'.repeat(5 * 1024 * 1024));
  await fs.writeFile(fixture, zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' }));
  const started = await searchManager.startSearch({ rootPath: fixture, pattern: 'needle', searchType: 'content' });
  try {
    let page;
    for (let i = 0; i < 200; i++) {
      page = searchManager.readSearchResults(started.sessionId);
      if (page.isComplete) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(page.isComplete, true);
    assert.equal(page.isError, true);
    assert.match(page.error, /decompression limit/i);
  } finally { searchManager.releaseSearch(started.sessionId); }
});

test('XLSX search rejects an archive larger than the compressed input limit', { timeout: 10000 }, async () => {
  const fixture = path.join(root, 'large-input.xlsx');
  const handle = await fs.open(fixture, 'w');
  try { await handle.truncate(16 * 1024 * 1024 + 1); } finally { await handle.close(); }
  const started = await searchManager.startSearch({ rootPath: fixture, pattern: 'needle', searchType: 'content' });
  try {
    let page;
    for (let i = 0; i < 200; i++) {
      page = searchManager.readSearchResults(started.sessionId);
      if (page.isComplete) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(page.isComplete, true);
    assert.equal(page.isError, true);
    assert.match(page.error, /decompression limit/i);
  } finally { searchManager.releaseSearch(started.sessionId); }
});

test('Office directory enumeration failures report an incomplete search', { timeout: 10000 }, async t => {
  const fixture = path.join(root, 'unreadable-office');
  await fs.mkdir(fixture);
  const original = fs.readdir;
  const originalOpen = fs.opendir;
  fs.readdir = async (target, ...args) => {
    if (target === fixture) throw Object.assign(new Error('fixture access denied'), { code: 'EACCES' });
    return original.call(fs, target, ...args);
  };
  fs.opendir = async (target, ...args) => {
    if (target === fixture) throw Object.assign(new Error('fixture access denied'), { code: 'EACCES' });
    return originalOpen.call(fs, target, ...args);
  };
  t.after(() => { fs.readdir = original; fs.opendir = originalOpen; });
  for (const extension of ['docx', 'xlsx']) {
    const started = await searchManager.startSearch({ rootPath: fixture, pattern: 'needle', searchType: 'content', filePattern: `*.${extension}`, contextLines: 0 });
    try {
      let page;
      for (let i = 0; i < 100; i++) {
        page = searchManager.readSearchResults(started.sessionId);
        if (page.isComplete) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(page.isComplete, true);
      assert.equal(page.isError, true, extension);
      assert.match(page.error, /Office.*failed/i);
    } finally { searchManager.releaseSearch(started.sessionId); }
  }
});

test('Office discovery fails explicitly at its document count budget', async t => {
  const fixture = path.join(root, 'office-count-limit');
  await fs.mkdir(fixture);
  const originalOpen = fs.opendir;
  fs.opendir = async (target, ...args) => target === fixture ? {
    async *[Symbol.asyncIterator]() {
      for (let i = 0; i < 1001; i++) yield { name: `file-${i}.docx`, isDirectory: () => false, isFile: () => true };
    }
  } : originalOpen.call(fs, target, ...args);
  t.after(() => { fs.opendir = originalOpen; });
  await assert.rejects(searchManager.findDocxFiles(fixture), /limit/i);
  const started = await searchManager.startSearch({ rootPath: fixture, pattern: 'needle', searchType: 'content', filePattern: '*.docx', contextLines: 0 });
  try {
    let page;
    for (let i = 0; i < 100; i++) {
      page = searchManager.readSearchResults(started.sessionId);
      if (page.isComplete) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(page.isComplete, true);
    assert.equal(page.isError, true);
    assert.match(page.error, /document limit of 1000 exceeded/i);
  } finally { searchManager.releaseSearch(started.sessionId); }
});

test('Office discovery limits total directory entries even without matching files', async t => {
  const fixture = path.join(root, 'office-entry-limit');
  await fs.mkdir(fixture);
  const originalOpen = fs.opendir;
  fs.opendir = async (target, ...args) => target === fixture ? {
    async *[Symbol.asyncIterator]() {
      for (let i = 0; i < 10001; i++) yield { name: `file-${i}.txt`, isDirectory: () => false, isFile: () => true };
    }
  } : originalOpen.call(fs, target, ...args);
  t.after(() => { fs.opendir = originalOpen; });
  await assert.rejects(searchManager.findExcelFiles(fixture), /entry limit of 10000 exceeded/i);
});

test('Office discovery bounds directory depth on a real tree', async () => {
  const fixture = path.join(root, 'office-depth-limit');
  let deepest = fixture;
  for (let i = 0; i < 65; i++) deepest = path.join(deepest, 'd');
  await fs.mkdir(deepest, { recursive: true });
  await assert.rejects(searchManager.findDocxFiles(fixture), /directory depth limit of 64 exceeded/i);
});

test('real DOCX and XLSX searches finish after returning document matches', { timeout: 30000 }, async () => {
  const fixture = path.join(root, 'office');
  await fs.mkdir(fixture);
  const docx = new PizZip();
  docx.file('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>needle office</w:t></w:r></w:p></w:body></w:document>');
  await fs.writeFile(path.join(fixture, 'sample.docx'), docx.generate({ type: 'nodebuffer' }));
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet('Sheet1').addRow(['needle office']);
  workbook.addWorksheet('Sheet2').addRow([{ richText: [{ text: 'needle ' }, { text: 'second sheet' }] }]);
  await workbook.xlsx.writeFile(path.join(fixture, 'sample.xlsx'));
  for (const extension of ['docx', 'xlsx']) {
    const started = await searchManager.startSearch({ rootPath: fixture, pattern: 'needle', searchType: 'content', filePattern: `*.${extension}`, contextLines: 0 });
    try {
      let page;
      for (let i = 0; i < 500; i++) {
        page = searchManager.readSearchResults(started.sessionId);
        if (page.isComplete) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(page.isComplete, true);
      assert.equal(page.isError, false, page.error);
      assert.ok(page.results.some(result => result.file.includes(`sample.${extension}`) && result.match.includes('needle')));
      if (extension === 'xlsx') assert.ok(page.results.some(result => result.file.includes('Sheet2') && result.match.includes('needle second sheet')));
    } finally {
      searchManager.releaseSearch(started.sessionId);
    }
  }
});

test('bounded XLSX archive preserves ExcelJS values across common workbook features', { timeout: 30000 }, async () => {
  const fixture = path.join(root, 'compatibility.xlsx');
  const workbook = new ExcelJS.Workbook();
  const main = workbook.addWorksheet('Main');
  main.addRow(['hello', 42, true, new Date('2020-01-01T00:00:00Z')]);
  main.addRow([{ formula: '1+2', result: 3 }, { text: 'link', hyperlink: 'https://example.invalid' }, { richText: [{ text: 'hello ' }, { text: 'world' }] }]);
  main.mergeCells('A3:B3');
  main.getCell('A3').value = 'merged';
  workbook.addWorksheet('Second').addRow(['second']);
  await workbook.xlsx.writeFile(fixture);
  const original = new ExcelJS.Workbook();
  await original.xlsx.readFile(fixture);
  const boundedBytes = await searchManager.loadBoundedXlsx(fixture);
  const bounded = new ExcelJS.Workbook();
  await bounded.xlsx.load(boundedBytes);
  assert.deepEqual(bounded.worksheets.map(sheet => sheet.name), original.worksheets.map(sheet => sheet.name));
  for (const name of ['Main', 'Second']) {
    for (const address of name === 'Main' ? ['A1', 'B1', 'C1', 'D1', 'A2', 'B2', 'C2', 'A3', 'B3'] : ['A1']) {
      assert.deepEqual(bounded.getWorksheet(name).getCell(address).value, original.getWorksheet(name).getCell(address).value, `${name}!${address}`);
    }
  }
});
