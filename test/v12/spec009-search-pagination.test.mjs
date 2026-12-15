import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spec009-pagination-'));
Object.assign(process.env, { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, MCP_DEVICE_CONFIG_DIR: path.join(root, 'config') });
const { searchFiles } = await import('../../dist/tools/filesystem.js');
const { SearchManager, searchManager } = await import('../../dist/search-manager.js');
const { configManager } = await import('../../dist/config-manager.js');
const { handleGetMoreSearchResults, handleSearchOnce, handleStartSearch } = await import('../../dist/handlers/search-handlers.js');
test.after(async () => fs.rm(root, { recursive: true, force: true }));

test('public search reports errors even when partial results exist', async t => {
  const start = searchManager.startSearch, read = searchManager.readSearchResults;
  t.after(() => { searchManager.startSearch = start; searchManager.readSearchResults = read; });
  searchManager.startSearch = async () => ({ sessionId: 'fixture', isComplete: true, isError: true, results: [{ type: 'file', file: '/partial' }], totalResults: 1, runtime: 0 });
  searchManager.readSearchResults = () => ({ results: [{ type: 'file', file: '/partial' }], isComplete: true, isError: true, totalResults: 1, totalMatches: 1, error: 'Search exceeded the 5000 result limit' });
  const initial = await handleStartSearch({ path: '/fixture', pattern: '*', searchType: 'files' });
  assert.equal(initial.isError, true);
  const next = await handleGetMoreSearchResults({ sessionId: 'fixture', offset: 0, length: 100 });
  assert.equal(next.isError, true);
  assert.match(next.content[0].text, /5000 result limit/);
});

test('search refuses new sessions when retained session quota is exhausted', async () => {
  const manager = new SearchManager();
  for (let i = 0; i < 64; i++) manager.sessions.set(`fixture-${i}`, {});
  await assert.rejects(manager.startSearch({ rootPath: '/unused', pattern: '*', searchType: 'files' }), /session.*limit/i);
  await assert.rejects(manager.searchOnce({ rootPath: '/unused', pattern: '*', searchType: 'files' }), /session.*limit/i);
});

test('search reserves quota before concurrent asynchronous startup', async () => {
  const manager = new SearchManager();
  const abort = new AbortController();
  abort.abort();
  const pending = Array.from({ length: 64 }, () => manager.startSearch({ rootPath: '/unused', pattern: '*', searchType: 'files', signal: abort.signal }));
  const settled = Promise.allSettled(pending);
  await assert.rejects(manager.startSearch({ rootPath: '/unused', pattern: '*', searchType: 'files' }), /session.*limit/i);
  await settled;
  assert.equal(manager.startingSessions, 0);
});

test('one-shot search rejects unbounded resource requests before dispatch', async t => {
  const original = searchManager.searchOnce;
  let calls = 0;
  searchManager.searchOnce = async () => { calls++; throw new Error('must not dispatch'); };
  t.after(() => { searchManager.searchOnce = original; });
  for (const extra of [{ maxBytes: 2 * 1024 * 1024 }, { maxResults: 5001 }, { contextLines: 51 }, { timeout_ms: 28001 }]) {
    const result = await handleSearchOnce({ path: root, pattern: 'needle', searchType: 'content', ...extra });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Invalid arguments/);
  }
  assert.equal(calls, 0);
});

test('one-shot deadline includes slow path authorization and prevents late spawn', async t => {
  await configManager.setValue('allowedDirectories', [root]);
  const originalConfig = configManager.getConfig;
  const manager = new SearchManager();
  const originalArgs = manager.buildRipgrepArgs;
  let constructed = 0;
  manager.buildRipgrepArgs = function (...args) { constructed++; return originalArgs.apply(this, args); };
  configManager.getConfig = async () => { await new Promise(resolve => setTimeout(resolve, 200)); return originalConfig.call(configManager); };
  t.after(() => { configManager.getConfig = originalConfig; manager.buildRipgrepArgs = originalArgs; });
  const started = Date.now();
  const result = await manager.searchOnce({ rootPath: root, pattern: 'needle', searchType: 'files', timeout: 30 });
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - started < 180, 'deadline must cover path authorization');
  assert.equal(manager.oneShotSearches, 1, 'unfinished authorization must retain its quota slot');
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(constructed, 0, 'timed-out startup must not proceed to spawn');
  assert.equal(manager.oneShotSearches, 0);
});

test('compatibility search reads all result pages exactly once', async t => {
  const start = searchManager.startSearch;
  const read = searchManager.readSearchResults;
  const terminate = searchManager.terminateSearch;
  t.after(() => { searchManager.startSearch = start; searchManager.readSearchResults = read; searchManager.terminateSearch = terminate; });
  const entries = Array.from({ length: 235 }, (_, i) => ({ type: 'file', file: `/fixture/file-${i}` }));
  searchManager.startSearch = async () => ({ sessionId: 'fixture', isComplete: false, isError: false, results: entries.slice(0, 3), totalResults: 3, runtime: 0 });
  searchManager.readSearchResults = (_id, offset = 0, length = 100) => ({ results: entries.slice(offset, offset + length), isComplete: true, isError: false, hasMoreResults: offset + length < entries.length });
  searchManager.terminateSearch = () => true;
  assert.deepEqual(await searchFiles('/fixture', 'file'), entries.map(e => e.file));
});

test('search polls growing pages with advancing offsets and propagates session errors', async t => {
  const start = searchManager.startSearch, read = searchManager.readSearchResults;
  t.after(() => { searchManager.startSearch = start; searchManager.readSearchResults = read; });
  searchManager.startSearch = async () => ({ sessionId: 'fixture', isComplete: false, isError: false, results: [], totalResults: 0, runtime: 0 });
  const offsets = [];
  const pages = [
    { results: [{ type: 'file', file: '/a' }], isComplete: false, hasMoreResults: true },
    { results: [], isComplete: false, hasMoreResults: true },
    { results: [{ type: 'file', file: '/b' }], isComplete: true, hasMoreResults: false },
  ];
  searchManager.readSearchResults = (_id, offset) => { offsets.push(offset); return { ...pages.shift(), isError: false }; };
  assert.deepEqual(await searchFiles('/fixture', '*'), ['/a', '/b']);
  assert.deepEqual(offsets, [0, 1, 1]);
  searchManager.readSearchResults = () => ({ results: [], isComplete: true, hasMoreResults: false, isError: true, error: 'fixture failure' });
  await assert.rejects(searchFiles('/fixture', '*.ts'), /fixture failure/);
});

test('search rejects excessive results rather than returning silent partial success', async t => {
  const start = searchManager.startSearch, read = searchManager.readSearchResults, terminate = searchManager.terminateSearch;
  t.after(() => { searchManager.startSearch = start; searchManager.readSearchResults = read; searchManager.terminateSearch = terminate; });
  searchManager.startSearch = async () => ({ sessionId: 'fixture', isComplete: false, results: [] });
  searchManager.readSearchResults = (_id, offset, length) => ({ results: Array.from({ length }, (_, i) => ({ type: 'file', file: `${offset + i}` })), isComplete: false, isError: false, hasMoreResults: true });
  let terminated = false;
  searchManager.terminateSearch = () => { terminated = true; return true; };
  await assert.rejects(searchFiles('/fixture', '*'), /5000 result limit/);
  assert.equal(terminated, true);
});
