import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { shellExecuteSchema, processToolSchemas } from '../../control-plane/scripts/device-execution-tool-definitions.mjs';

test('Gateway exposes the safe shell enum on both process tools', () => {
  for (const schema of [shellExecuteSchema, processToolSchemas.start_process]) {
    assert.deepEqual(schema.properties.shell?.enum, ['powershell', 'pwsh', 'cmd', 'bash', 'sh']);
    assert.equal(schema.required.includes('shell'), false);
  }
});

test('Device rejects an executable path supplied as the remote shell', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spec009-shell-contract-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  Object.assign(process.env, { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, MCP_DEVICE_CONFIG_DIR: path.join(root, 'config') });
  const { configManager } = await import('../../dist/config-manager.js');
  const { GatewayToolAdapter } = await import('../../dist/device/gateway-tool-adapter.js');
  await configManager.setValue('allowedDirectories', [root]);
  const adapter = new GatewayToolAdapter(undefined, { allowedRoots: [root] });
  for (const tool of ['shell_execute', 'start_process']) {
    await assert.rejects(adapter.call(tool, { command: 'echo hello', working_directory: root, shell: '/bin/sh' }), /shell must be one of/);
  }
  if (process.platform !== 'win32') {
    for (const tool of ['shell_execute', 'start_process']) {
      const result = await adapter.call(tool, { command: 'printf shell-ok', working_directory: root, shell: 'sh' });
      assert.equal(path.basename(result.shellResolved), 'sh', `${tool} must return its resolved shell`);
      assert.ok(path.isAbsolute(result.shellResolved));
    }
  }
});
