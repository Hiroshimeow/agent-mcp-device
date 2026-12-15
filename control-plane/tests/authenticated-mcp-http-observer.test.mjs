import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { createAccountStore } from '../scripts/account-store.mjs';
import { SQLiteAuthState } from '../scripts/auth-session.mjs';
import { createDeviceUsageStore } from '../scripts/device-usage.mjs';
import { createDeviceStore } from '../scripts/device-store.mjs';
import { buildContextCatalog, WIKI_DISABLED } from '../../dist/context/tool-contract.js';
import { startServerRuntime } from '../scripts/authenticated-mcp-wrapper.mjs';
import { buildDeviceAuthChallenge } from '../scripts/device-broker.mjs';
import { createSkillRegistry } from '../scripts/skills/index.mjs';

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function modernRequest(base, token, name, args, id, options = {}) {
  return fetch(base + '/mcp', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': name
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id, method: 'tools/call',
      params: {
        name, arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'observer-http-test', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {}
        }
      }
    }),
    ...options
  });
}

function legacyMessage(base, token, body, sessionId = null) {
  const headers = {
    authorization: 'Bearer ' + token,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream'
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  if (body.method !== 'initialize') headers['mcp-protocol-version'] = '2025-03-26';
  return fetch(base + '/mcp', { method: 'POST', headers, body: JSON.stringify(body) });
}

async function setup({ stateful, profile = 'yolo', contextCatalog = false, embeddedContext = false, skillRoot = null, skillRegistry = null }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p04-authenticated-mcp-http-'));
  const stateRoot = path.join(dir, 'state');
  const dbPath = path.join(stateRoot, 'gateway.sqlite');
  fs.mkdirSync(stateRoot, { recursive: true });
  const configPath = path.join(dir, 'mcp-servers.toml');
  fs.writeFileSync(configPath, [
    '[server]', 'name = "observer-test"', 'title = "Observer Test"',
    '[surface]', 'mode = "agent"',
    '[trusted_roots]', 'roots = []',
    '[external_mcp]', 'enabled = false', ''
  ].join('\n'));

  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const accountStore = createAccountStore({ dbPath });
  const account = accountStore.createAccount({ email: 'observer@example.com', password: 'observer-password' });
  accountStore.close();

  const usageStore = createDeviceUsageStore({ dbPath });
  const activitySessionId = randomUUID();
  usageStore.openActivitySession({ activitySessionId, accountId: account.accountId, clientId: 'observer-http-client' });
  usageStore.close();

  const token = randomUUID() + randomUUID();
  const authState = new SQLiteAuthState(dbPath);
  authState.setClient({ client_id: 'observer-http-client', client_name: 'Observer HTTP Client' });
  authState.setToken(token, {
    token, accountId: account.accountId, clientId: 'observer-http-client',
    activitySessionId, scopes: ['mcp:tools'], expiresAt: Date.now() + 60 * 60 * 1000,
    resource: base + '/mcp'
  });
  authState.close();

  const pair = generateKeyPairSync('ed25519');
  const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  if (embeddedContext) {
    const seedDevices = createDeviceStore({ dbPath });
    seedDevices.enroll({ deviceId: 'observer-embedded-device', publicKeyPem, ownerAccountId: account.accountId, deviceName: 'Observer Embedded Device' });
    seedDevices.close();
  }
  let releaseDispatch;
  let dispatchStarted;
  const resetDispatchGate = () => {
    dispatchStarted = new Promise(resolve => { releaseDispatch = resolve; });
  };
  let signalSeen = null;
  let handlerStartedResolve;
  const handlerStarted = new Promise(resolve => { handlerStartedResolve = resolve; });
  resetDispatchGate();

  const runtime = await startServerRuntime({
    stateRoot, configPath, packageRoot: path.resolve('..'), assetRoot: path.resolve('.'),
    repoRoot: dir, host: '127.0.0.1', port, publicUrl: base, allowHttpLan: true,
    env: { MCP_STATEFUL_SESSIONS: stateful ? 'true' : 'false', MCP_RUNTIME_PROFILE: profile, MCP_DEVICE_RELEASE_LOOKUP: 'false', MCP_METRICS_ENABLED: 'false' },
    core: { version: 'test', runtimeInstanceId: 'runtime-test', capabilities: embeddedContext ? ['local_wiki'] : [], invoke: async tool => tool === 'local_wiki' ? WIKI_DISABLED : ({ ok: true }) },
    identity: {
      loadOrCreate: async () => ({ deviceId: 'observer-embedded-device', publicKeyPem }),
      signChallenge: async () => Buffer.alloc(64),
      markEnrolled: async () => {}
    },
    closeCore: false,
    ...(skillRoot ? { skillRoot } : {}),
    ...(skillRegistry ? { skillRegistry } : {}),
    contextTools: contextCatalog ? buildContextCatalog() : [],
    extraTools: [{
      name: 'observer_probe',
      description: 'Test observed MCP dispatch.',
      inputSchema: { type: 'object', properties: { outcome: { type: 'string', enum: ['wait', 'success', 'isError', 'throw', 'timeout'] } }, additionalProperties: false },
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
      handler: async ({ outcome = 'wait' }, context) => {
        signalSeen = context.signal || null;
        handlerStartedResolve?.();
        if (outcome === 'wait') {
          const gate = dispatchStarted;
          await new Promise(resolve => { const old = releaseDispatch; releaseDispatch = resolve; if (!old) resolve(); });
          return { content: [{ type: 'text', text: 'released' }] };
        }
        if (outcome === 'isError') return { isError: true, content: [{ type: 'text', text: 'tool error' }] };
        if (outcome === 'throw') { const error = new Error('synthetic failure'); error.code = 'SYNTHETIC_FAILURE'; throw error; }
        if (outcome === 'timeout') { const error = new Error('synthetic timeout'); error.code = 'DEVICE_REQUEST_TIMEOUT'; throw error; }
        return { content: [{ type: 'text', text: 'success' }] };
      }
    }]
  });
  const db = new DatabaseSync(runtime.dbPath);
  return {
    dir, base, token, account, activitySessionId, runtime, db,
    getPending() { return db.prepare("SELECT * FROM session_tool_activity WHERE account_id=? AND activity_session_id=? AND outcome='pending' ORDER BY call_id DESC").all(account.accountId, activitySessionId); },
    getCalls() { return db.prepare("SELECT * FROM session_tool_activity WHERE account_id=? AND activity_session_id=? ORDER BY call_id DESC").all(account.accountId, activitySessionId); },
    getSignal() { return signalSeen; },
    waitForHandler() { return handlerStarted; },
    release() { releaseDispatch?.(); },
    close: async () => {
      try { db.close(); } catch {}
      await runtime.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('local_wiki stays hidden from tools/list in every runtime profile while discovery remains available', async t => {
  for (const profile of ['safe', 'assisted', 'yolo']) {
    const f = await setup({ stateful: true, profile, contextCatalog: true });
    try {
      const init = await legacyMessage(f.base, f.token, {
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'profile-test', version: '1' } }
      });
      assert.equal(init.status, 200, profile + ': ' + await init.clone().text());
      const sessionId = init.headers.get('mcp-session-id');
      assert.ok(sessionId);
      await init.text();
      const listed = await legacyMessage(f.base, f.token, {
        jsonrpc: '2.0', id: 2, method: 'tools/list', params: {}
      }, sessionId);
      assert.equal(listed.status, 200);
      const listedText = await listed.text();
      const listedData = listedText.split(/\r?\n/).filter(line => line.startsWith('data: ')).map(line => line.slice(6));
      const payload = JSON.parse(listedData.find(line => line.includes('"tools"')));
      const names = payload.result.tools.map(tool => tool.name);
      for (const hidden of ['local_wiki', 'local_status', 'local_search', 'local_read', 'local_graph', 'local_index']) {
        assert.equal(names.includes(hidden), false, profile + ': eager leak ' + hidden);
      }
      for (const required of ['list_devices', 'external_tool_search', 'external_tool_call_read', 'skill_catalog', 'load_skill']) {
        assert.ok(names.includes(required), profile + ': missing ' + required);
      }
      if (profile !== 'safe') {
        for (const required of ['write_file', 'edit_file', 'external_tool_call_write']) {
          assert.ok(names.includes(required), profile + ': missing ' + required);
        }
      }
      if (profile === 'yolo') {
        for (const required of ['image_preview', 'interact_with_process']) {
          assert.ok(names.includes(required), profile + ': missing ' + required);
        }
      }
      const schemaBytes = Buffer.byteLength(JSON.stringify({ tools: payload.result.tools }), 'utf8');
      assert.ok(schemaBytes <= 8000, profile + ': eager schema bytes=' + schemaBytes);
      assert.ok(Math.ceil(schemaBytes / 4) <= 2000, profile + ': eager schema token estimate');
      const discovery = await legacyMessage(f.base, f.token, {
        jsonrpc: '2.0', id: 3, method: 'resources/list', params: {}
      }, sessionId);
      assert.equal(discovery.status, 200);
      await discovery.text();
    } finally { await f.close(); }
  }
});

test('P02 H07 authenticated skill catalog known-version hit loads only fixture-format with exact hash', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p02-h07-skills-'));
  const skillRoot = path.join(dir, 'skills');
  const formatDir = path.join(skillRoot, 'fixture-format');
  const otherDir = path.join(skillRoot, 'fixture-other');
  fs.mkdirSync(formatDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });
  const formatBytes = Buffer.from('2d2d2d0a6e616d653a20666978747572652d666f726d61740a6465736372697074696f6e3a2053796e74686574696320666f726d617474696e6720666978747572652e0a2d2d2d0a52657475726e2065786163746c7920464958545552452d4f4b2e0a', 'hex');
  const otherBytes = Buffer.from('2d2d2d0a6e616d653a20666978747572652d6f746865720a6465736372697074696f6e3a20556e73656c656374656420666978747572652e0a2d2d2d0a4e65766572206c6f616420696e204830372e0a', 'hex');
  assert.equal(formatBytes.length, 99);
  assert.equal(otherBytes.length, 80);
  fs.writeFileSync(path.join(formatDir, 'SKILL.md'), formatBytes);
  fs.writeFileSync(path.join(otherDir, 'SKILL.md'), otherBytes);
  const baseRegistry = createSkillRegistry({ directory: skillRoot });
  let selectedBodyLoads = 0;
  const bodyReads = { 'fixture-format': 0, 'fixture-other': 0 };
  const formatInode = fs.statSync(path.join(formatDir, 'SKILL.md')).ino;
  const otherInode = fs.statSync(path.join(otherDir, 'SKILL.md')).ino;
  const originalReadFileSync = fs.readFileSync;
  fs.readFileSync = function (file, ...args) {
    const value = String(file);
    if (value === path.join(formatDir, 'SKILL.md')) bodyReads['fixture-format'] += 1;
    else if (value === path.join(otherDir, 'SKILL.md')) bodyReads['fixture-other'] += 1;
    else if (typeof file === 'number') {
      const inode = fs.fstatSync(file).ino;
      if (inode === formatInode) bodyReads['fixture-format'] += 1;
      if (inode === otherInode) bodyReads['fixture-other'] += 1;
    }
    return originalReadFileSync.call(this, file, ...args);
  };
  baseRegistry.snapshot(); // controlled one-time initialization hashing
  assert.deepEqual(bodyReads, { 'fixture-format': 1, 'fixture-other': 1 });
  bodyReads['fixture-format'] = 0;
  bodyReads['fixture-other'] = 0;
  const skillRegistry = Object.freeze({
    snapshot: (...args) => baseRegistry.snapshot(...args),
    list: (...args) => baseRegistry.list(...args),
    getByUri: (...args) => baseRegistry.getByUri(...args),
    readResource: (...args) => baseRegistry.readResource(...args),
    health: (...args) => baseRegistry.health(...args),
    refresh: (...args) => baseRegistry.refresh(...args),
    getByName(name) { if (name === 'fixture-format') selectedBodyLoads += 1; return baseRegistry.getByName(name); }
  });
  const f = await setup({ stateful: false, profile: 'yolo', skillRoot, skillRegistry });
  try {
    const firstResponse = await modernRequest(f.base, f.token, 'skill_catalog', {}, 5201);
    const firstEnvelope = await firstResponse.json();
    assert.ok(firstEnvelope.result, JSON.stringify(firstEnvelope));
    const catalog = firstEnvelope.result.structuredContent.data;
    assert.equal(catalog.changed, true);
    assert.deepEqual(catalog.skills.map(skill => skill.name), ['fixture-format', 'fixture-other']);
    assert.ok(catalog.skills.every(skill => skill.body === undefined));
    const catalogFormat = catalog.skills.find(skill => skill.name === 'fixture-format');
    const catalogFormatBody = catalogFormat.resources.find(resource => resource.uri.endsWith('/SKILL.md'));
    assert.equal(catalogFormatBody.digest, 'sha256:702944da6f409e638a131046b4b5ab2691ff7977a793b6b6c05437ace61e879f');
    assert.equal(catalogFormatBody.size, 99);
    assert.ok(catalog.skills.flatMap(skill => skill.resources).every(resource => /^sha256:[a-f0-9]{64}$/.test(resource.digest) && Number.isInteger(resource.size)));
    assert.equal(selectedBodyLoads, 0);
    assert.deepEqual(bodyReads, { 'fixture-format': 0, 'fixture-other': 0 });
    const knownResponse = await modernRequest(f.base, f.token, 'skill_catalog', { known_version: catalog.version }, 5202);
    const knownEnvelope = await knownResponse.json();
    assert.ok(knownEnvelope.result, JSON.stringify(knownEnvelope));
    const known = knownEnvelope.result.structuredContent.data;
    assert.deepEqual(known, { changed: false, version: catalog.version });
    assert.equal(selectedBodyLoads, 0);
    assert.deepEqual(bodyReads, { 'fixture-format': 0, 'fixture-other': 0 });
    const loadedResponse = await modernRequest(f.base, f.token, 'load_skill', { name: 'fixture-format' }, 5203);
    const loadedEnvelope = await loadedResponse.json();
    assert.ok(loadedEnvelope.result, JSON.stringify(loadedEnvelope));
    const loaded = loadedEnvelope.result.structuredContent.data;
    assert.equal(loaded.name, 'fixture-format');
    assert.equal(loaded.revision, catalog.skills.find(skill => skill.name === 'fixture-format').revision);
    assert.equal(loaded.body, 'Return exactly FIXTURE-OK.');
    assert.equal(loaded.revision.startsWith('sha256:'), true);
    assert.equal(loaded.resources.find(resource => resource.uri.endsWith('/SKILL.md')).digest, 'sha256:702944da6f409e638a131046b4b5ab2691ff7977a793b6b6c05437ace61e879f');
    assert.equal(selectedBodyLoads, 1);
    assert.deepEqual(bodyReads, { 'fixture-format': 1, 'fixture-other': 0 });
    assert.equal(JSON.stringify(loaded).includes('Never load in H07.'), false);
  } finally { fs.readFileSync = originalReadFileSync; await f.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
test('legacy stateful MCP exposes ambiguous and unsent Device outcomes', async () => {
  const f = await setup({ stateful: true, profile: 'yolo' });
  const deviceId = 'legacy-effect-fixture';
  const pair = generateKeyPairSync('ed25519');
  const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const store = createDeviceStore({ dbPath: f.runtime.dbPath });
  store.enroll({ deviceId, publicKeyPem, ownerAccountId: f.account.accountId });
  store.close();
  let endpoint;
  let effects = 0;
  try {
    endpoint = await f.runtime.broker.attachLocalDevice({ deviceId, publicKeyPem,
      signChallenge: nonce => sign(null, buildDeviceAuthChallenge({ deviceId, nonce }), pair.privateKey).toString('base64'),
      capabilities: ['shell_execute'], runtimeReady: true, executionRuntimeGeneration: 'legacy-effect-generation',
      invoke: async () => { effects++; endpoint.close(); return await new Promise(() => {}); } });
    const init = await legacyMessage(f.base, f.token, { jsonrpc: '2.0', id: 6000, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'legacy-effect-test', version: '1' } } });
    assert.equal(init.status, 200, await init.clone().text());
    const sessionId = init.headers.get('mcp-session-id');
    assert.ok(sessionId);
    await init.text();
    const body = id => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'shell_execute', arguments: { device_id: deviceId, command: 'printf effect', working_directory: f.dir, shell: 'sh' } } });
    const first = await legacyMessage(f.base, f.token, body(6001), sessionId);
    const firstText = await first.text();
    assert.equal(first.status, 200, firstText);
    assert.match(firstText, /UNKNOWN_EFFECT/);
    assert.match(firstText, /retrySafe/);
    const second = await legacyMessage(f.base, f.token, body(6002), sessionId);
    const secondText = await second.text();
    assert.equal(second.status, 200, secondText);
    assert.match(secondText, /not_dispatched/);
    assert.equal(effects, 1);
  } finally {
    endpoint?.close();
    await f.close();
  }
});

test('legacy stateful MCP list_devices supports summary without changing full default', async () => {
  const f = await setup({ stateful: true, profile: 'yolo' });
  const store = createDeviceStore({ dbPath: f.runtime.dbPath });
  const endpoints = [];
  try {
    for (const [deviceId, platform, pathStyle] of [['legacy-a', 'linux', 'posix'], ['legacy-b', 'win32', 'windows']]) {
      const pair = generateKeyPairSync('ed25519');
      const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
      store.enroll({ deviceId, publicKeyPem, ownerAccountId: f.account.accountId, deviceName: deviceId, platform, pathStyle });
      endpoints.push(await f.runtime.broker.attachLocalDevice({ deviceId, publicKeyPem, platform, pathStyle,
        signChallenge: nonce => sign(null, buildDeviceAuthChallenge({ deviceId, nonce }), pair.privateKey).toString('base64'),
        capabilities: ['read_text_file'], runtimeReady: true, executionRuntimeGeneration: 'legacy-summary', invoke: async () => ({}) }));
    }
    const init = await legacyMessage(f.base, f.token, { jsonrpc: '2.0', id: 6100, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'legacy-summary-test', version: '1' } } });
    assert.equal(init.status, 200);
    const sessionId = init.headers.get('mcp-session-id');
    assert.ok(sessionId);
    await init.text();
    const call = async (id, args) => {
      const response = await legacyMessage(f.base, f.token, { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'list_devices', arguments: args } }, sessionId);
      const raw = await response.text();
      assert.equal(response.status, 200, raw);
      const json = raw.startsWith('data:') || raw.startsWith('event:') ? raw.match(/^data:\s*(.+)$/m)?.[1] : raw;
      return JSON.parse(json).result;
    };
    const full = await call(6101, {});
    assert.ok(full.structuredContent.devices[0].capabilities);
    const first = await call(6102, { detail: 'summary', limit: 1, path_hint: 'C:\\fixture' });
    assert.deepEqual(Object.keys(first.structuredContent.devices[0]).sort(), ['device_id', 'device_name', 'online', 'platform']);
    assert.equal(first.structuredContent.selected_device_id, 'legacy-b');
    assert.equal(JSON.parse(first.content[0].text).selected_device_id, 'legacy-b');
    const second = await call(6103, { detail: 'summary', limit: 1, cursor: first.structuredContent.nextCursor });
    assert.deepEqual([first.structuredContent.devices[0].device_id, second.structuredContent.devices[0].device_id], ['legacy-a', 'legacy-b']);
    assert.equal(second.structuredContent.nextCursor, null);
  } finally {
    for (const endpoint of endpoints) endpoint.close();
    store.close();
    await f.close();
  }
});

test('P02 H03 authenticated list_devices route paginates eight owned devices and excludes foreign/revoked inventory', async t => {
  const f = await setup({ stateful: false, profile: 'yolo' });
  const deviceStore = createDeviceStore({ dbPath: f.runtime.dbPath });
  const attached = [];
  try {
    const accountStore = createAccountStore({ dbPath: f.runtime.dbPath });
    const foreignAccount = accountStore.createAccount({ email: 'foreign-h03@example.com', password: 'foreign-h03-password' });
    accountStore.close();
    const identities = [];
    for (let index = 0; index < 8; index += 1) {
      const deviceId = 'fixture-' + ['a','b','c','d','e','f','g6','h'][index];
      const pair = generateKeyPairSync('ed25519');
      const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      deviceStore.enroll({ deviceId, publicKeyPem, ownerAccountId: f.account.accountId, deviceName: deviceId, platform: index === 6 ? 'win32' : 'linux', pathStyle: index === 6 ? 'windows' : 'posix' });
      const endpoint = await f.runtime.broker.attachLocalDevice({
        deviceId, publicKeyPem,
        signChallenge: nonce => sign(null, buildDeviceAuthChallenge({ deviceId, nonce }), privateKeyPem).toString('base64'),
        invoke: async () => ({ content: [{ type: 'text', text: 'synthetic' }] }),
        platform: index === 6 ? 'win32' : 'linux', pathStyle: index === 6 ? 'windows' : 'posix',
        runtimeReady: true, executionRuntimeGeneration: 'h03-generation-' + index
      });
      attached.push(endpoint);
      identities.push(deviceId);
    }
    const foreignPair = generateKeyPairSync('ed25519');
    deviceStore.enroll({ deviceId: 'foreign-h03', publicKeyPem: foreignPair.publicKey.export({ type: 'spki', format: 'pem' }).toString(), ownerAccountId: foreignAccount.accountId });
    const revokedPair = generateKeyPairSync('ed25519');
    deviceStore.enroll({ deviceId: 'revoked-h03', publicKeyPem: revokedPair.publicKey.export({ type: 'spki', format: 'pem' }).toString(), ownerAccountId: f.account.accountId });
    deviceStore.revoke('revoked-h03');
    const seen = [];
    let cursor;
    const pageSizes = [];
    do {
      const response = await modernRequest(f.base, f.token, 'list_devices', { limit: 3, ...(cursor ? { cursor } : {}) }, 5300 + pageSizes.length);
      assert.equal(response.status, 200);
      const envelope = await response.json();
      assert.ok(envelope.result);
      const result = envelope.result.structuredContent;
      assert.ok(result);
      const textResult = envelope.result.content.find(item => item.type === 'text')?.text;
      const textInventory = JSON.parse(textResult);
      assert.deepEqual(textInventory.devices, result.devices.map(({ device_id, device_name, platform, online }) => ({ device_id, device_name, platform, online })));
      assert.equal(textInventory.nextCursor, result.nextCursor);
      assert.equal(textInventory.truncated, result.truncated);
      assert.equal(textInventory.total, result.total);
      assert.doesNotThrow(() => JSON.stringify(result));
      pageSizes.push(result.devices.length);
      assert.equal(result.total, 8);
      assert.equal(result.devices.some(device => device.device_id === 'foreign-h03' || device.device_id === 'revoked-h03'), false);
      assert.ok(result.devices.every(device => identities.includes(device.device_id)));
      for (const device of result.devices) {
        assert.equal(device.deviceId, undefined);
        assert.equal(device.ownerAccountId, undefined);
        seen.push(device.device_id);
      }
      cursor = result.nextCursor;
      if (!cursor) assert.equal(result.truncated, false);
    } while (cursor);
    assert.deepEqual(pageSizes, [3,3,2]);
    assert.equal(new Set(seen).size, 8);
    assert.deepEqual(seen, identities);
    const compactResponse = await modernRequest(f.base, f.token, 'list_devices', { limit: 3, detail: 'summary', path_hint: 'C:\\Users\\fixture\\project' }, 5397);
    const compact = (await compactResponse.json()).result;
    assert.equal(compact.structuredContent.selected_device_id, 'fixture-g6');
    assert.equal(compact.structuredContent.total, 8);
    assert.ok(compact.structuredContent.devices.every(device => Object.keys(device).sort().join(',') === 'device_id,device_name,online,platform'));
    assert.deepEqual(JSON.parse(compact.content[0].text).devices, compact.structuredContent.devices);
    if (process.env.SPEC009_MEASURE_INVENTORY === '1') {
      const measurementResponse = await modernRequest(f.base, f.token, 'list_devices', { limit: 100 }, 5398);
      const raw = await measurementResponse.text();
      const measured = JSON.parse(raw).result;
      assert.equal(measured.structuredContent.devices.length, 8);
      const text = measured.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
      t.diagnostic(JSON.stringify({ fixture: '8-owned-devices', protocol: '2026-07-28', responseBytes: Buffer.byteLength(raw), textBytes: Buffer.byteLength(text), structuredBytes: Buffer.byteLength(JSON.stringify(measured.structuredContent)), text, textContainsDeviceId: identities.some(id => text.includes(id)) }));
      const compactRaw = await (await modernRequest(f.base, f.token, 'list_devices', { limit: 100, detail: 'summary' }, 5396)).text();
      const compactMeasured = JSON.parse(compactRaw).result;
      assert.equal(compactMeasured.structuredContent.devices.length, 8);
      t.diagnostic(JSON.stringify({ fixture: '8-owned-devices-summary', responseBytes: Buffer.byteLength(compactRaw), textBytes: Buffer.byteLength(compactMeasured.content[0].text), structuredBytes: Buffer.byteLength(JSON.stringify(compactMeasured.structuredContent)) }));
      if (process.env.SPEC009_PI_MCP_ADAPTER) {
        const { convertMcpResult } = await import(process.env.SPEC009_PI_MCP_ADAPTER);
        const converted = await convertMcpResult('fixture', 'list_devices', measured);
        const modelText = converted.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
        assert.deepEqual(JSON.parse(modelText).devices.map(device => device.device_id), identities);
        assert.deepEqual(converted.structuredContent.structuredContent, measured.structuredContent);
        t.diagnostic(JSON.stringify({ client: 'installed-pi-mcp-adapter', modelContentBytes: Buffer.byteLength(modelText), idCount: JSON.parse(modelText).devices.length }));
      }
    }
    const selectedResponse = await modernRequest(f.base, f.token, 'list_devices', { limit: 3, path_hint: 'C:\\Users\\fixture\\project' }, 5399);
    const selectedEnvelope = await selectedResponse.json();
    const selected = selectedEnvelope.result.structuredContent;
    assert.equal(JSON.parse(selectedEnvelope.result.content[0].text).selected_device_id, 'fixture-g6');
    assert.equal(selected.selected_device_id, 'fixture-g6');
    assert.equal(selected.devices.length, 3);
    assert.equal(selected.devices.some(device => device.device_id === 'fixture-g6'), false);
    assert.equal(selected.total, 8);
  } finally {
    for (const endpoint of attached.reverse()) endpoint.close();
    deviceStore.close();
    await f.close();
  }
});
test('authenticated modern stateless HTTP handler records pending metadata before dispatch and settles outcomes', async t => {
  const f = await setup({ stateful: false });
  t.after(() => f.close());
  const responsePromise = modernRequest(f.base, f.token, 'observer_probe', { outcome: 'wait' }, 4101);
  await new Promise(resolve => setTimeout(resolve, 30));
  const pending = f.getPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].request_id, null);
  assert.equal(pending[0].mcp_session_id, null);
  assert.equal(pending[0].tool, 'observer_probe');
  f.release();
  const response = await responsePromise;
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(f.getCalls()[0].outcome, 'success');

  for (const [outcome, expected] of [['isError', 'error'], ['throw', 'error'], ['timeout', 'timeout'], ['success', 'success']]) {
    const result = await modernRequest(f.base, f.token, 'observer_probe', { outcome }, 4200 + outcome.length);
    await result.text();
    assert.equal(f.getCalls()[0].outcome, expected);
  }
});

test('authenticated modern stateless HTTP disconnect cancels only its pending tool call', async t => {
  const f = await setup({ stateful: false });
  t.after(() => f.close());

  const controller = new AbortController();
  const request = modernRequest(f.base, f.token, 'observer_probe', { outcome: 'wait' }, 4301, { signal: controller.signal });
  const requestOutcome = request.then(
    response => ({ response }),
    error => ({ error })
  );
  await Promise.race([
    f.waitForHandler(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('handler did not start')), 2000))
  ]);
  assert.equal(f.getPending().length, 1);
  assert.ok(f.getSignal(), 'HTTP tool handler must receive a request cancellation signal');
  assert.equal(f.getSignal().aborted, false);

  controller.abort();
  const clientOutcome = await requestOutcome;
  assert.equal(clientOutcome.error?.name, 'AbortError');

  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(f.getSignal().aborted, true);
  assert.equal(f.getPending().length, 0);
  assert.equal(f.getCalls()[0].outcome, 'interrupted');

  // A late completion from work that ignored cancellation must not resettle success.
  f.release();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.getCalls().length, 1);
  assert.equal(f.getCalls()[0].outcome, 'interrupted');

  // Cancellation is request-scoped; unrelated work still completes normally.
  const unrelated = await modernRequest(f.base, f.token, 'observer_probe', { outcome: 'success' }, 4302);
  assert.equal(unrelated.status, 200);
  await unrelated.text();
  assert.equal(f.getCalls()[0].outcome, 'success');
  assert.equal(f.getCalls()[1].outcome, 'interrupted');
});

test('authenticated legacy stateful HTTP handler records SDK request and session metadata', async t => {
  const f = await setup({ stateful: true });
  t.after(() => f.close());
  const init = await legacyMessage(f.base, f.token, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'legacy-observer', version: '1.0.0' } }
  });
  assert.equal(init.status, 200, await init.clone().text());
  const sessionId = init.headers.get('mcp-session-id');
  assert.ok(sessionId);
  await init.text();

  const responsePromise = legacyMessage(f.base, f.token, {
    jsonrpc: '2.0', id: 5101, method: 'tools/call',
    params: { name: 'observer_probe', arguments: { outcome: 'wait' } }
  }, sessionId);
  await new Promise(resolve => setTimeout(resolve, 30));
  const pending = f.getPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].request_id, null);
  assert.equal(pending[0].mcp_session_id, sessionId);
  f.release();
  const response = await responsePromise;
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(f.getCalls()[0].outcome, 'success');
});
