import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

import { startServerRuntime } from '../../control-plane/scripts/authenticated-mcp-wrapper.mjs';
import { SQLiteAuthState } from '../../control-plane/scripts/auth-session.mjs';
import { buildDeviceAuthChallenge } from '../../control-plane/scripts/device-broker.mjs';

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function cookieFrom(response) {
  const raw = response.headers.get('set-cookie');
  assert.ok(raw);
  return raw.split(';', 1)[0];
}

function hidden(html, name) {
  const value = String(html).match(new RegExp('name="' + name + '" value="([^"]+)"'))?.[1];
  assert.ok(value, 'missing authorization gate field ' + name);
  return value;
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'p03-r25-'));
  const stateRoot = path.join(root, 'state');
  await mkdir(stateRoot, { recursive: true });
  const configPath = path.join(root, 'servers.toml');
  await writeFile(configPath, '[external_mcp]\nenabled = false\n');
  const port = await freePort();
  const baseUrl = 'http://127.0.0.1:' + port;
  const pair = generateKeyPairSync('ed25519');
  const record = {
    deviceId: 'r25-stateful-oauth-fixture',
    publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    enrolled: false
  };
  const identity = {
    loadOrCreate: async () => ({ ...record }),
    markEnrolled: async () => { record.enrolled = true; },
    signChallenge: async nonce => sign(
      null,
      buildDeviceAuthChallenge({ deviceId: record.deviceId, nonce }),
      pair.privateKey
    ).toString('base64')
  };
  const core = {
    capabilities: [],
    runtimeInstanceId: 'r25-stateful-oauth-runtime',
    async invoke() { throw new Error('R25 fixture must not dispatch Device tools'); },
    async close() {}
  };
  const runtime = await startServerRuntime({
    core,
    identity,
    stateRoot,
    packageRoot: path.resolve(import.meta.dirname, '../..'),
    configPath,
    port,
    host: '127.0.0.1',
    env: { MCP_STATEFUL_SESSIONS: 'true' },
    deviceReleaseProvider: { latestVersion: async () => '1.0.12' }
  });
  t.after(async () => {
    await runtime.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { root, stateRoot, port, baseUrl, runtime };
}

async function http(f, route, { token, cookie, form, json, method, headers = {} } = {}) {
  const requestHeaders = { ...headers };
  if (token) requestHeaders.authorization = 'Bearer ' + token;
  if (cookie) requestHeaders.cookie = cookie;
  if (form) requestHeaders['content-type'] = 'application/x-www-form-urlencoded';
  if (json) requestHeaders['content-type'] = 'application/json';
  return fetch(f.baseUrl + route, {
    method: method || (form || json ? 'POST' : 'GET'),
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
    headers: requestHeaders,
    ...(form ? { body: new URLSearchParams(form) } : {}),
    ...(json ? { body: JSON.stringify(json) } : {})
  });
}

async function login(f, label) {
  const password = 'FixturePassword-' + label + '-123!';
  const account = f.runtime.accounts.createAccount({
    email: label + '@example.test',
    password,
    requireInvite: false
  });
  const response = await http(f, '/login', {
    form: { identity: account.email, password }
  });
  assert.equal(response.status, 302);
  return { account, cookie: cookieFrom(response) };
}

async function authorize(f, cookie, label) {
  const callback = f.baseUrl + '/fixture-' + label + '-callback';
  const registration = await http(f, '/register', { json: {
    client_name: 'R25 ' + label,
    redirect_uris: [callback],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code']
  } });
  assert.equal(registration.status, 201);
  const client = await registration.json();
  const verifier = randomBytes(32).toString('base64url');
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: callback,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    scope: 'mcp:tools offline_access',
    state: 'r25-' + label,
    resource: f.baseUrl + '/mcp'
  });
  const gate = await http(f, '/authorize?' + params, { cookie });
  assert.equal(gate.status, 200);
  const html = await gate.text();
  const accepted = await http(f, '/oauth/continue', {
    cookie,
    form: { pending: hidden(html, 'pending'), csrf: hidden(html, 'csrf') }
  });
  assert.equal(accepted.status, 302);
  const target = new URL(accepted.headers.get('location'));
  assert.equal(target.searchParams.get('iss'), f.baseUrl + '/');
  const code = target.searchParams.get('code');
  assert.ok(code);
  const exchanged = await http(f, '/token', { form: {
    grant_type: 'authorization_code',
    client_id: client.client_id,
    code,
    code_verifier: verifier,
    redirect_uri: callback
  } });
  assert.equal(exchanged.status, 200);
  const tokens = await exchanged.json();
  assert.ok(tokens.access_token);
  return { ...tokens, client_id: client.client_id };
}

function legacyHeaders(token, sessionId, extra = {}) {
  return {
    authorization: 'Bearer ' + token,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    'mcp-protocol-version': '2025-03-26',
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    ...extra
  };
}

async function legacyPost(f, token, body, sessionId, extraHeaders = {}) {
  return fetch(f.baseUrl + '/mcp', {
    method: 'POST',
    signal: AbortSignal.timeout(8000),
    headers: legacyHeaders(token, sessionId, extraHeaders),
    body: JSON.stringify(body)
  });
}

test('R25 stateful OAuth transport stays bound to one authenticated principal', { timeout: 45000 }, async t => {
  const f = await fixture(t);
  const alice = await login(f, 'alice-r25');
  const bob = await login(f, 'bob-r25');
  assert.notEqual(alice.account.accountId, bob.account.accountId);
  const aliceTokens = await authorize(f, alice.cookie, 'alice');
  const bobTokens = await authorize(f, bob.cookie, 'bob');

  const initialize = await legacyPost(f, aliceTokens.access_token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'r25-owner-a', version: '1.0.0' }
    }
  });
  assert.equal(initialize.status, 200);
  const sessionId = initialize.headers.get('mcp-session-id');
  assert.ok(sessionId);

  const ownerPost = await legacyPost(f, aliceTokens.access_token, {
    jsonrpc: '2.0', id: 2, method: 'tools/list', params: {}
  }, sessionId);
  assert.equal(ownerPost.status, 200);

  const foreignPost = await legacyPost(f, bobTokens.access_token, {
    jsonrpc: '2.0', id: 3, method: 'tools/list', params: {}
  }, sessionId);
  assert.equal(foreignPost.status, 403);
  assert.match(await foreignPost.text(), /another authenticated principal/i);

  const foreignGet = await fetch(f.baseUrl + '/mcp', {
    method: 'GET',
    signal: AbortSignal.timeout(8000),
    headers: legacyHeaders(bobTokens.access_token, sessionId)
  });
  assert.equal(foreignGet.status, 403);
  assert.match(await foreignGet.text(), /another authenticated principal/i);

  const foreignDelete = await fetch(f.baseUrl + '/mcp', {
    method: 'DELETE',
    signal: AbortSignal.timeout(8000),
    headers: legacyHeaders(bobTokens.access_token, sessionId)
  });
  assert.equal(foreignDelete.status, 403);
  assert.match(await foreignDelete.text(), /another authenticated principal/i);

  const ownerStillValid = await legacyPost(f, aliceTokens.access_token, {
    jsonrpc: '2.0', id: 4, method: 'tools/list', params: {}
  }, sessionId);
  assert.equal(ownerStillValid.status, 200);

  const badOrigin = await legacyPost(f, aliceTokens.access_token, {
    jsonrpc: '2.0', id: 5, method: 'tools/list', params: {}
  }, sessionId, { origin: 'https://attacker.invalid' });
  assert.equal(badOrigin.status, 403, 'foreign browser Origin must be denied before the owned session is used');

  const wrongToken = randomBytes(32).toString('base64url');
  const wrongState = new SQLiteAuthState(f.runtime.dbPath);
  wrongState.setToken(wrongToken, {
    accountId: alice.account.accountId,
    clientId: aliceTokens.client_id,
    scopes: ['mcp:tools'],
    expiresAt: Date.now() + 60_000,
    resource: 'https://wrong-issuer.invalid/mcp'
  });
  wrongState.close();
  const wrongIssuer = await legacyPost(f, wrongToken, {
    jsonrpc: '2.0',
    id: 6,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'r25-wrong-issuer', version: '1.0.0' }
    }
  });
  assert.ok([401, 403].includes(wrongIssuer.status), 'wrong protected-resource issuer/origin must be denied');

  const ownerAfterDenials = await legacyPost(f, aliceTokens.access_token, {
    jsonrpc: '2.0', id: 7, method: 'tools/list', params: {}
  }, sessionId);
  assert.equal(ownerAfterDenials.status, 200, 'denials must not transfer, rebind or close owner A session');

  const ownerDelete = await fetch(f.baseUrl + '/mcp', {
    method: 'DELETE',
    signal: AbortSignal.timeout(8000),
    headers: legacyHeaders(aliceTokens.access_token, sessionId)
  });
  assert.ok([200, 202, 204].includes(ownerDelete.status));

  const closed = await legacyPost(f, aliceTokens.access_token, {
    jsonrpc: '2.0', id: 8, method: 'tools/list', params: {}
  }, sessionId);
  assert.equal(closed.status, 400);
  t.diagnostic(JSON.stringify({
    principals: ['synthetic-alice', 'synthetic-bob'],
    initializeA: initialize.status,
    postA: ownerPost.status,
    postB: foreignPost.status,
    getB: foreignGet.status,
    deleteB: foreignDelete.status,
    postAAfterForeign: ownerStillValid.status,
    wrongOrigin: badOrigin.status,
    wrongResource: wrongIssuer.status,
    postAAfterDenials: ownerAfterDenials.status,
    deleteA: ownerDelete.status,
    postAfterClose: closed.status
  }));
});
