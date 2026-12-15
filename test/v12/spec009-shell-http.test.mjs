import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';

test('authenticated Gateway routes shell choice and resolved shell to the owned Device', { timeout: 30000 }, async t => {
  if (process.platform === 'win32') return t.skip('Linux sh fixture');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spec009-shell-http-'));
  Object.assign(process.env, { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, MCP_DEVICE_CONFIG_DIR: path.join(root, 'device-config') });
  const { configManager } = await import('../../dist/config-manager.js');
  const { GatewayToolAdapter } = await import('../../dist/device/gateway-tool-adapter.js');
  const { createAccountStore } = await import('../../control-plane/scripts/account-store.mjs');
  const { createDeviceStore } = await import('../../control-plane/scripts/device-store.mjs');
  const { SQLiteAuthState } = await import('../../control-plane/scripts/auth-session.mjs');
  const { createDeviceUsageStore } = await import('../../control-plane/scripts/device-usage.mjs');
  const { startServerRuntime } = await import('../../control-plane/scripts/authenticated-mcp-wrapper.mjs');
  const { buildDeviceAuthChallenge } = await import('../../control-plane/scripts/device-broker.mjs');
  await configManager.setValue('allowedDirectories', [root]);
  const portProbe = net.createServer();
  await new Promise(resolve => portProbe.listen(0, '127.0.0.1', resolve));
  const port = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const stateRoot = path.join(root, 'state');
  await fs.mkdir(stateRoot);
  const dbPath = path.join(stateRoot, 'gateway.sqlite');
  const configPath = path.join(root, 'mcp-servers.toml');
  await fs.writeFile(configPath, '[server]\nname = "shell-test"\n[surface]\nmode = "agent"\n[trusted_roots]\nroots = []\n[external_mcp]\nenabled = false\n');
  const accounts = createAccountStore({ dbPath });
  const account = accounts.createAccount({ email: 'shell@example.invalid', password: 'fixture-password' });
  accounts.close();
  const activitySessionId = randomUUID();
  const usage = createDeviceUsageStore({ dbPath });
  usage.openActivitySession({ activitySessionId, accountId: account.accountId, clientId: 'shell-client' });
  usage.close();
  const token = randomUUID() + randomUUID();
  const auth = new SQLiteAuthState(dbPath);
  auth.setClient({ client_id: 'shell-client', client_name: 'Shell Fixture' });
  auth.setToken(token, { token, accountId: account.accountId, clientId: 'shell-client', activitySessionId, scopes: ['mcp:tools'], expiresAt: Date.now() + 60000, resource: `${base}/mcp` });
  auth.close();
  const pair = generateKeyPairSync('ed25519');
  const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const devices = createDeviceStore({ dbPath });
  devices.enroll({ deviceId: 'shell-fixture', publicKeyPem, ownerAccountId: account.accountId });
  devices.close();
  const runtime = await startServerRuntime({ stateRoot, configPath, packageRoot: process.cwd(), assetRoot: process.cwd(), repoRoot: root, host: '127.0.0.1', port, publicUrl: base, allowHttpLan: true,
    env: { MCP_STATEFUL_SESSIONS: 'false', MCP_RUNTIME_PROFILE: 'yolo', MCP_DEVICE_RELEASE_LOOKUP: 'false', MCP_METRICS_ENABLED: 'false' },
    core: { version: 'test', runtimeInstanceId: 'inert', capabilities: [], invoke: async () => ({}) },
    identity: { loadOrCreate: async () => ({ deviceId: 'inert', publicKeyPem }), signChallenge: async () => Buffer.alloc(64), markEnrolled: async () => {} }, closeCore: false });
  let endpoint;
  let failingEndpoint;
  try {
    const adapter = new GatewayToolAdapter(undefined, { allowedRoots: [root] });
    endpoint = await runtime.broker.attachLocalDevice({ deviceId: 'shell-fixture', publicKeyPem,
      signChallenge: nonce => sign(null, buildDeviceAuthChallenge({ deviceId: 'shell-fixture', nonce }), pair.privateKey).toString('base64'),
      invoke: (tool, args) => adapter.call(tool, args), capabilities: ['shell_execute', 'start_process'], runtimeReady: true, executionRuntimeGeneration: 'shell-fixture-generation' });
    for (const [index, tool] of ['shell_execute', 'start_process'].entries()) {
      const response = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': tool },
        body: JSON.stringify({ jsonrpc: '2.0', id: index + 1, method: 'tools/call', params: { name: tool, arguments: { device_id: 'shell-fixture', command: 'printf shell-http-ok', working_directory: root, shell: 'sh' }, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'shell-test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }) });
      assert.equal(response.status, 200);
      const envelope = await response.json();
      assert.ok(envelope.result, JSON.stringify(envelope));
      assert.notEqual(envelope.result.isError, true, JSON.stringify(envelope));
      assert.equal(path.basename(envelope.result.structuredContent.shellResolved), 'sh');
    }
    const invalid = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'shell_execute' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'shell_execute', arguments: { device_id: 'shell-fixture', command: 'touch denied-marker', working_directory: root, shell: '/bin/sh' }, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'shell-test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }) });
    const rejection = await invalid.json();
    assert.ok(rejection.error || rejection.result?.isError, JSON.stringify(rejection));
    await assert.rejects(fs.access(path.join(root, 'denied-marker')), { code: 'ENOENT' });
    const failureDevices = createDeviceStore({ dbPath });
    failureDevices.enroll({ deviceId: 'effect-fixture', publicKeyPem, ownerAccountId: account.accountId });
    failureDevices.close();
    let effects = 0;
    failingEndpoint = await runtime.broker.attachLocalDevice({ deviceId: 'effect-fixture', publicKeyPem,
      signChallenge: nonce => sign(null, buildDeviceAuthChallenge({ deviceId: 'effect-fixture', nonce }), pair.privateKey).toString('base64'),
      invoke: async () => { effects++; failingEndpoint.close(); return await new Promise(() => {}); },
      capabilities: ['shell_execute'], runtimeReady: true, executionRuntimeGeneration: 'effect-fixture-generation' });
    const dropped = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'shell_execute' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'shell_execute', arguments: { device_id: 'effect-fixture', command: 'printf effect', working_directory: root, shell: 'sh' }, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'shell-test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }) });
    const droppedResult = await dropped.json();
    assert.equal(droppedResult.result?.isError, true, JSON.stringify(droppedResult));
    assert.equal(droppedResult.result?.structuredContent?.code, 'UNKNOWN_EFFECT');
    assert.equal(droppedResult.result?.structuredContent?.dispatchState, 'ambiguous');
    assert.equal(droppedResult.result?.structuredContent?.retrySafe, false);
    assert.match(droppedResult.result.content[0].text, /UNKNOWN_EFFECT/);
    assert.equal(effects, 1);
    const offline = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'shell_execute' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'shell_execute', arguments: { device_id: 'effect-fixture', command: 'printf no-dispatch', working_directory: root, shell: 'sh' }, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'shell-test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }) });
    const offlineResult = await offline.json();
    assert.equal(offlineResult.result?.isError, true, JSON.stringify(offlineResult));
    assert.equal(offlineResult.result?.structuredContent?.dispatchState, 'not_dispatched');
    assert.equal(offlineResult.result?.structuredContent?.retrySafe, true);
    assert.equal(effects, 1);
    const legacyHeaders = { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-03-26' };
    const legacyInit = await fetch(`${base}/mcp`, { method: 'POST', headers: legacyHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'shell-legacy-test', version: '1' } } }) });
    assert.equal(legacyInit.status, 200, await legacyInit.clone().text());
    const sessionId = legacyInit.headers.get('mcp-session-id');
    await legacyInit.text();
    const legacy = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...legacyHeaders, ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'shell_execute', arguments: { device_id: 'effect-fixture', command: 'printf no-dispatch', working_directory: root, shell: 'sh' } } }) });
    const legacyText = await legacy.text();
    assert.equal(legacy.status, 200, legacyText);
    assert.match(legacyText, /not_dispatched/);
    assert.match(legacyText, /retrySafe/);
    assert.equal(effects, 1);
    failingEndpoint = await runtime.broker.attachLocalDevice({ deviceId: 'effect-fixture', publicKeyPem,
      signChallenge: nonce => sign(null, buildDeviceAuthChallenge({ deviceId: 'effect-fixture', nonce }), pair.privateKey).toString('base64'),
      invoke: async () => { effects++; failingEndpoint.close(); return await new Promise(() => {}); },
      capabilities: ['shell_execute'], runtimeReady: true, executionRuntimeGeneration: 'effect-fixture-generation-2' });
    const legacyDropped = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...legacyHeaders, ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'shell_execute', arguments: { device_id: 'effect-fixture', command: 'printf effect', working_directory: root, shell: 'sh' } } }) });
    const legacyDroppedText = await legacyDropped.text();
    assert.equal(legacyDropped.status, 200, legacyDroppedText);
    assert.match(legacyDroppedText, /UNKNOWN_EFFECT/);
    assert.match(legacyDroppedText, /retrySafe/);
    assert.equal(effects, 2);
  } finally {
    endpoint?.close();
    failingEndpoint?.close();
    await runtime.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
