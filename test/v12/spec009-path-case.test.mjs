import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('Linux allowlist distinguishes paths differing only in case', async t => {
  if (process.platform !== 'linux') return t.skip('Linux case-sensitive path check');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spec009-path-case-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  Object.assign(process.env, { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, MCP_DEVICE_CONFIG_DIR: path.join(root, 'config') });
  const { configManager } = await import('../../dist/config-manager.js');
  const { validatePath } = await import('../../dist/tools/filesystem.js');
  const allowed = path.join(root, 'Allowed');
  const denied = path.join(root, 'allowed');
  await fs.mkdir(allowed);
  await fs.mkdir(denied);
  await configManager.setValue('allowedDirectories', [allowed]);
  assert.equal(await validatePath(allowed), allowed);
  await assert.rejects(validatePath(denied), /Path not allowed/);
  const getConfig = configManager.getConfig;
  t.after(() => { configManager.getConfig = getConfig; });
  configManager.getConfig = async () => { throw new Error('fixture config failure'); };
  await assert.rejects(validatePath(denied), /fixture config failure/);
});
