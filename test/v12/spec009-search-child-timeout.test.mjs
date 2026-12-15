import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('one-shot timeout returns promptly and kills a child ignoring SIGTERM while retaining its quota', { skip: process.platform === 'win32', timeout: 8000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spec009-search-child-'));
  const marker = path.join(root, 'child-pid');
  const executable = path.join(root, 'fake-rg');
  await fs.writeFile(executable, `#!${process.execPath}\nprocess.on('SIGTERM', () => {});\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid));\nif (process.argv.some(arg => arg.includes('trigger-overflow'))) process.stdout.write('one\\0two\\0');\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
  Object.assign(process.env, { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, MCP_DEVICE_CONFIG_DIR: path.join(root, 'config') });
  const moduleMock = mock.module('../../dist/utils/ripgrep-resolver.js', { exports: { getRipgrepPath: async () => executable, clearRipgrepCache: () => {} } });
  t.after(async () => {
    try { process.kill(Number(await fs.readFile(marker, 'utf8')), 'SIGKILL'); } catch {}
    moduleMock.restore();
    await fs.rm(root, { recursive: true, force: true });
  });
  const { configManager } = await import('../../dist/config-manager.js');
  const { SearchManager } = await import('../../dist/search-manager.js');
  await configManager.setValue('allowedDirectories', [root]);
  const manager = new SearchManager();
  const start = Date.now();
  const result = await Promise.race([
    manager.searchOnce({ rootPath: root, pattern: 'needle', searchType: 'files', timeout: 400 }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('search did not return after its deadline')), 1300))
  ]);
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - start < 1200, 'timeout must not wait indefinitely for the child');
  const pid = Number(await fs.readFile(marker, 'utf8'));
  assert.ok(pid > 0);
  assert.equal(manager.oneShotSearches, 1, 'quota remains reserved while child is alive');
  const until = Date.now() + 3000;
  while (manager.oneShotSearches && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(manager.oneShotSearches, 0, 'quota is released after child closes');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });

  for (const mode of ['stop', 'timeout', 'overflow']) {
    await fs.rm(marker, { force: true });
    const session = await manager.startSearch({ rootPath: root, pattern: mode === 'overflow' ? 'trigger-overflow' : 'needle', searchType: 'files', ...(mode === 'timeout' ? { timeout: 500 } : {}), ...(mode === 'overflow' ? { boundedResults: 1, earlyTermination: false } : {}) });
    const markerDeadline = Date.now() + 2000;
    while (Date.now() < markerDeadline) {
      try { await fs.access(marker); break; } catch { await new Promise(resolve => setTimeout(resolve, 10)); }
    }
    const childPid = Number(await fs.readFile(marker, 'utf8'));
    if (mode === 'stop') manager.terminateSearch(session.sessionId);
    const deadline = Date.now() + 2000;
    let page;
    while (Date.now() < deadline) {
      page = manager.readSearchResults(session.sessionId);
      if (page.isComplete) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(page.isComplete, true, `${mode}: child must close after escalation`);
    assert.equal(page.isError, true);
    assert.match(page.error, mode === 'stop' ? /stopped/ : mode === 'timeout' ? /timed out/ : /result limit/);
    assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
    manager.releaseSearch(session.sessionId);
  }
});
