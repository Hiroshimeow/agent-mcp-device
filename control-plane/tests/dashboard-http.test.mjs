import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

import { createAccountStore } from '../scripts/account-store.mjs';
import { installAccountRoutes } from '../scripts/account-http.mjs';
import { installDashboardRoutes } from '../scripts/dashboard-http.mjs';
import { SQLiteAuthState } from '../scripts/auth-session.mjs';
import { createDeviceBroker } from '../scripts/device-broker.mjs';
import { createDeviceStore } from '../scripts/device-store.mjs';
import { createDeviceUsageStore } from '../scripts/device-usage.mjs';

const DASHBOARD_BASE_TIME = 1795908756420;
const DASHBOARD_TOOLS = ['read_text_file', 'shell_execute', 'start_process'];

function frozenDashboardSeed(count = 1000) {
  return Array.from({ length: count }, (_, index) => ({
    account: index % 2 === 0 ? 'A' : 'B',
    agent: null,
    device: 'd' + (index % 8),
    id: 'session-' + String(index).padStart(4, '0'),
    invoked_at: DASHBOARD_BASE_TIME - index * 1000,
    pending: index % 5 === 0,
    tool: DASHBOARD_TOOLS[index % DASHBOARD_TOOLS.length]
  }));
}

function seedFrozenDashboardSessions(f, rows, clientPrefix) {
  for (const row of rows) {
    const accountId = row.account === 'A' ? f.alice.accountId : f.bob.accountId;
    f.setUsageNow(row.invoked_at);
    f.usageStore.openActivitySession({
      activitySessionId: row.id, accountId, clientId: clientPrefix + '-' + row.id
    });
    if (row.pending) f.usageStore.startSessionToolCall({
      accountId, activitySessionId: row.id, tool: row.tool,
      deviceId: row.device, startedAt: row.invoked_at
    });
  }
}

function frozenDashboardSeedHash(rows) {
  const canonical = rows.map(row => Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]])));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function publicKeyPem() {
  return generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
}

function sessionIdsFromDashboard(html) {
  const ids = [];
  const token = '<td class="session-client">';
  let cursor = 0;
  while ((cursor = html.indexOf(token, cursor)) >= 0) {
    const next = html.indexOf(token, cursor + token.length);
    const section = html.slice(cursor, next < 0 ? html.length : next);
    const marker = '<small>OAuth session</small><code>';
    const start = section.indexOf(marker);
    if (start >= 0) {
      const valueStart = start + marker.length;
      const end = section.indexOf('</code>', valueStart);
      if (end >= 0) ids.push(section.slice(valueStart, end));
    }
    cursor += token.length;
  }
  return ids;
}

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hcu-dashboard-'));
  const dbPath = path.join(dir, 'gateway.sqlite');
  const accountStore = createAccountStore({ dbPath });
  let usageNow = Date.now();
  const usageStore = createDeviceUsageStore({ dbPath, now: () => usageNow });
  const deviceStore = createDeviceStore({ dbPath });
  const alice = accountStore.createAccount({ email: 'alice@example.com', password: 'alice-password' });
  const bob = accountStore.createAccount({ email: 'bob@example.com', password: 'bob-password' });
  const admin = accountStore.createAdmin({ email: 'admin@example.com', password: 'admin-password' });
  const aliceBrowser = accountStore.createSession(alice.accountId);
  const bobBrowser = accountStore.createSession(bob.accountId);
  const adminBrowser = accountStore.createSession(admin.accountId);

  deviceStore.enroll({ deviceId: 'alice-device', deviceName: 'Alice Workstation', publicKeyPem: publicKeyPem(), ownerAccountId: alice.accountId, agentVersion: 'ignored', packageVersion: '1.0.5', platform: 'win32' });
  deviceStore.enroll({ deviceId: 'alice-laptop', deviceName: 'Alice Laptop', publicKeyPem: publicKeyPem(), ownerAccountId: alice.accountId, packageVersion: '1.0.4' });
  deviceStore.enroll({ deviceId: 'alice-idle', deviceName: 'Alice Idle', publicKeyPem: publicKeyPem(), ownerAccountId: alice.accountId });
  deviceStore.enroll({ deviceId: 'bob-device', deviceName: 'Bob Secret Workstation', publicKeyPem: publicKeyPem(), ownerAccountId: bob.accountId });

  usageStore.openActivitySession({ activitySessionId: 'alice-activity', accountId: alice.accountId, clientId: 'chatgpt-alice' });
  usageStore.openActivitySession({ activitySessionId: 'alice-idle-client', accountId: alice.accountId, clientId: 'pi-alice' });
  usageStore.openActivitySession({ activitySessionId: 'bob-activity', accountId: bob.accountId, clientId: 'chatgpt-bob' });
  usageStore.recordToolCall({
    accountId: alice.accountId, activitySessionId: 'alice-activity', deviceId: 'alice-device', tool: 'shell_execute',
    durationMs: 12, success: true, inputBytes: 100, outputBytes: 200, callerCategory: 'oauth'
  });
  usageStore.recordToolCall({
    accountId: alice.accountId, activitySessionId: 'alice-activity', tool: 'load_skill', skillName: 'mcp-builder',
    durationMs: 2, success: false, errorCode: 'UNKNOWN_SKILL', inputBytes: 20, outputBytes: 401, callerCategory: 'oauth'
  });
  usageStore.recordToolCall({
    accountId: alice.accountId, activitySessionId: 'alice-activity', deviceId: 'alice-laptop', tool: 'read_text_file',
    durationMs: 3, success: true, inputBytes: 40, outputBytes: 60, callerCategory: 'oauth',
    requestBody: 'NEVER_RENDER_REQUEST_BODY', responseBody: 'NEVER_RENDER_RESPONSE_BODY'
  });
  usageStore.recordToolCall({
    accountId: alice.accountId, activitySessionId: 'alice-activity', deviceId: 'alice-laptop', tool: 'write_file',
    durationMs: 4, success: false, errorCode: 'WRITE_FAILED', inputBytes: 20, outputBytes: 20, callerCategory: 'oauth'
  });
  usageStore.recordToolCall({
    accountId: bob.accountId, activitySessionId: 'bob-activity', deviceId: 'bob-device', tool: 'bob_secret_tool',
    durationMs: 1, success: true, inputBytes: 10, outputBytes: 20, callerCategory: 'oauth'
  });
  usageStore.recordCatalogList({
    accountId: alice.accountId, activitySessionId: 'alice-activity', toolCount: 16, schemaBytes: 15297,
    estimatedTokens: 3825, estimationMethod: 'utf8_bytes_div_4_estimate'
  });
  usageStore.setSchemaSnapshot({
    toolCount: 16, schemaBytes: 15297, estimatedTokens: 3825, estimationMethod: 'utf8_bytes_div_4_estimate'
  });

  const broker = createDeviceBroker({ deviceStore, usageStore });
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  const accountHttp = installAccountRoutes(app, { accountStore, needInvite: false });
  const oauthState = new SQLiteAuthState(dbPath);
  oauthState.setClient({ client_id: 'chatgpt-alice', client_name: 'ChatGPT' });
  oauthState.setClient({ client_id: 'pi-alice', client_name: 'Pi Coding Agent' });
  oauthState.setClient({ client_id: 'chatgpt-bob', client_name: 'Bob OAuth Client' });
  const toolCatalog = [
    {
      name: 'shell_execute',
      description: 'Execute a shell command on one owned device.',
      inputSchema: { type: 'object', properties: { command: { type: 'string' }, device_id: { type: 'string' } }, required: ['command', 'device_id'], additionalProperties: false }
    },
    {
      name: 'read_text_file',
      description: 'Read a text file from one owned device.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' }, device_id: { type: 'string' } }, required: ['path', 'device_id'], additionalProperties: false }
    },
    {
      name: 'write_file',
      description: 'Write a text file on one owned device.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, device_id: { type: 'string' } }, required: ['path', 'content', 'device_id'], additionalProperties: false }
    },
    {
      name: 'bob_secret_tool',
      description: 'Must never appear in Alice device detail.',
      inputSchema: { type: 'object', properties: { secret: { type: 'string' } } }
    }
  ];
  installDashboardRoutes(app, {
    accountFromRequest: accountHttp.accountFromRequest,
    usageStore,
    deviceBroker: broker,
    baseUrlFromRequest: () => 'https://mcp.matcha.me',
    oauthClientLookup: clientId => oauthState.getClient(clientId),
    listTools: async () => toolCatalog,
    serverVersion: '1.0.0 · testsha',
    deviceReleaseProvider: { latestVersion: async () => '1.0.6' }
  });
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  broker.attach(server);
  const base = `http://127.0.0.1:${server.address().port}`;

  return {
    dir, dbPath, accountStore, usageStore, deviceStore, oauthState, broker, server, base,
    alice, bob, admin,
    setUsageNow: value => { usageNow = value; },
    aliceCookie: `hcu_account_session=${encodeURIComponent(aliceBrowser.sessionId)}`,
    bobCookie: `hcu_account_session=${encodeURIComponent(bobBrowser.sessionId)}`,
    adminCookie: `hcu_account_session=${encodeURIComponent(adminBrowser.sessionId)}`,
    close: async () => {
      await broker.shutdown();
      await new Promise(resolve => server.close(resolve));
      oauthState.close();
      deviceStore.close();
      usageStore.close();
      accountStore.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function cookieValue(response, name) {
  const raw = response.headers.get('set-cookie') || '';
  const match = raw.match(new RegExp(`${name}=([^;]+)`));
  return match ? decodeURIComponent(match[1]) : null;
}

function form(data) {
  return new URLSearchParams(data).toString();
}

async function post(base, route, data, cookie) {
  return fetch(`${base}${route}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
    body: form(data)
  });
}

test('dashboard is user-only, account-isolated, compact, and labels token values as estimates', async () => {
  const f = await fixture();
  try {
    const anonymous = await fetch(`${f.base}/dashboard`, { redirect: 'manual' });
    assert.equal(anonymous.status, 302);
    assert.match(anonymous.headers.get('location'), /^\/login\?return_to=/);

    const admin = await fetch(`${f.base}/dashboard`, { headers: { cookie: f.adminCookie }, redirect: 'manual' });
    assert.equal(admin.status, 302);

    const response = await fetch(`${f.base}/dashboard`, { headers: { cookie: f.aliceCookie } });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /alice@example\.com/);
    assert.match(html, /Alice Workstation/);
    assert.match(html, /alice-device/);
    assert.doesNotMatch(html, /Bob Secret Workstation|bob-device|bob-activity|bob@example\.com|bob_secret_tool/);
    assert.match(html, /Gateway\s+online/i);
    assert.match(html, /16\s+tools/i);
    assert.match(html, /15,297|15297/);
    assert.match(html, /Usage for this account/i);
    assert.match(html, /rolling 24H window/i);
    assert.match(html, /href="\/dashboard\?range=day" class="active"|class="active" href="\/dashboard\?range=day"/);
    assert.match(html, /Search name \/ host \/ id/);
    assert.match(html, /All status/);
    assert.match(html, /Recent activity/);
    assert.match(html, /IN = gateway → device/);
    assert.match(html, /OUT = device → gateway/);
    assert.match(html, /v1\.0\.0 · testsha/);
    assert.match(html, /Estimated tokens/i);
    assert.match(html, /~216/);
    assert.doesNotMatch(html, /Estimated I\/O tokens|Estimated schema context|not billing tokens|estimated context size/i);
    assert.match(html, /Alice Laptop/);
    assert.match(html, /alice-laptop/);
    assert.match(html, /href="\/dashboard\/devices\/alice-device\?range=day"/);
    assert.match(html, /href="\/dashboard\/devices\/alice-laptop\?range=day"/);
    assert.doesNotMatch(html, /Platform \/ agent|agent ignored/i);
    assert.match(html, /<th>Device<\/th><th>Version<\/th><th>Last seen<\/th><th>OK \/ Fail<\/th><th>Input \/ Output<\/th><th>Estimated tokens<\/th>/);
    assert.match(html, /<code>1\.0\.5<\/code><small>latest 1\.0\.6<\/small>/);
    assert.match(html, /<code>1\.0\.4<\/code><small>latest 1\.0\.6<\/small>/);
    assert.match(html, /Bootstrap 1\.0\.6 once/);
    assert.match(html, /Bootstrap 1\.0\.5 once/);
    assert.match(html, /<strong>0<\/strong> online[\s\S]*?<strong>3<\/strong> offline/i);
    assert.match(html, /100 B/);
    assert.match(html, /200 B/);
    assert.match(html, /~75/);
    assert.match(html, /60 B/);
    assert.match(html, /80 B/);
    assert.match(html, /~35/);
    assert.match(html, /Alice Idle[\s\S]*?alice-idle · offline[\s\S]*?<td>—<\/td>\s*<td>0 \/ 0<\/td>\s*<td><span[^>]*>IN 0 B<\/span>[\s\S]*?OUT 0 B<\/span><\/td>\s*<td>~0<\/td>/);
    assert.match(html, /section,\.panel-details\{overflow-x:auto\}/);
    assert.match(html, /table\{min-width:760px\}/);
    assert.match(html, /shell_execute/);
    assert.match(html, /mcp-builder/);
    assert.match(html, /UNKNOWN_SKILL/);
    assert.match(html, /OAuth client sessions/i);
    assert.match(html, /<details class="panel-details"[^>]*data-collapse-key="oauth-sessions"/);
    assert.match(html, />2<\/span> active/);
    assert.match(html, /ChatGPT/);
    assert.match(html, /Pi Coding Agent/);
    assert.match(html, /<th>OAuth application \/ session<\/th>[\s\S]*?<th>Agent<\/th>[\s\S]*?<th>Activity<\/th>[\s\S]*?<th>Last invocation<\/th>[\s\S]*?<th>Recent calls<\/th>[\s\S]*?<th>State<\/th>/);
    assert.match(html, /Agent:<\/strong> UNKNOWN/);
    assert.match(html, /OAuth application/);
    assert.match(html, /Active calls:<\/strong> 0/);
    assert.match(html, /ChatGPT[\s\S]*?<div class="session-devices">[\s\S]*?(?:Alice Workstation[\s\S]*?Alice Laptop|Alice Laptop[\s\S]*?Alice Workstation)[\s\S]*?alice-activity/);
    assert.match(html, /Pi Coding Agent[\s\S]*?No device activity yet[\s\S]*?alice-idle-client/i);
    assert.match(html, /session-device/);
    assert.match(html, /Search client ID or session/);
    assert.match(html, /Agent:<\/strong> UNKNOWN/);
    assert.match(html, /session-devices\{display:flex;flex-wrap:wrap/);
    assert.doesNotMatch(html, /chatgpt-alice/);
    assert.match(html, /Disconnect client session/i);
    assert.match(html, /alice-activity/);
    assert.doesNotMatch(html, /action="\/dashboard\/devices\/alice-device\/revoke"/);
    assert.match(html, /visibilityState/);
    assert.match(html, /\/dashboard\/state/);
    assert.match(html, /\/dashboard\/activity/);
    assert.match(html, /fetch\(/);
    assert.match(html, /dirty/);
    assert.doesNotMatch(html, /location\.reload\(/);
    assert.doesNotMatch(html, /payload body/i);
    assert.ok(cookieValue(response, 'hcu_dashboard_csrf'));
  } finally { await f.close(); }
});

test('device usage detail is account-owned and aggregates only that device tools', async () => {
  const f = await fixture();
  try {
    const response = await fetch(`${f.base}/dashboard/devices/alice-laptop`, { headers: { cookie: f.aliceCookie } });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /Alice Laptop/);
    assert.match(html, /alice-laptop/);
    assert.match(html, /read_text_file/);
    assert.match(html, /write_file/);
    assert.match(html, /2/);
    assert.match(html, /1/);
    assert.match(html, /60 B/);
    assert.match(html, /80 B/);
    assert.match(html, /~35/);
    assert.match(html, /Estimated tokens/i);
    assert.doesNotMatch(html, /not billing tokens/i);
    assert.match(html, /Tool definitions & input contracts/i);
    assert.match(html, /Read a text file from one owned device\./);
    assert.match(html, /Write a text file on one owned device\./);
    assert.match(html, /device_id/);
    assert.match(html, /Recent metadata calls/i);
    assert.match(html, /Duration/);
    assert.match(html, /3 ms/);
    assert.match(html, /WRITE_FAILED/);
    assert.match(html, /ChatGPT/);
    assert.match(html, /alice-activity/);
    assert.doesNotMatch(html, /NEVER_RENDER_REQUEST_BODY|NEVER_RENDER_RESPONSE_BODY/);
    assert.match(html, /Danger zone/i);
    assert.match(html, /Revoke & forget Alice Laptop/i);
    assert.match(html, /onsubmit="return confirm\(&quot;Revoke and forget Alice Laptop\?/i);
    assert.match(html, /disconnects this device/i);
    assert.match(html, /forgets all product-facing device state/i);
    assert.doesNotMatch(html, /shell_execute|Bob Secret Workstation|bob-device|bob_secret_tool/);

    const foreign = await fetch(`${f.base}/dashboard/devices/bob-device`, { headers: { cookie: f.aliceCookie } });
    const unknown = await fetch(`${f.base}/dashboard/devices/unknown-device`, { headers: { cookie: f.aliceCookie } });
    assert.equal(foreign.status, 404);
    assert.equal(unknown.status, 404);
    assert.equal(await foreign.text(), 'Resource unavailable.');
    assert.equal(await unknown.text(), 'Resource unavailable.');
  } finally { await f.close(); }
});

test('dashboard live state returns account-scoped fragments without a page reload', async () => {
  const f = await fixture();
  try {
    const response = await fetch(`${f.base}/dashboard/state`, { headers: { cookie: f.aliceCookie } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /application\/json/);
    const state = await response.json();
    assert.match(state.status, /0[\s\S]*online[\s\S]*3[\s\S]*offline/i);
    assert.match(state.devices, /Alice Workstation/);
    assert.match(state.sessions, /ChatGPT/);
    assert.doesNotMatch(JSON.stringify(state), /Bob Secret Workstation|bob-device|bob-activity/);
  } finally { await f.close(); }
});

test('dashboard session pagination is stable, account-scoped, and hides unresolved device identifiers', async () => {
  const f = await fixture();
  try {
    for (let index = 0; index < 1000; index += 1) {
      const sessionId = 'scale-session-' + String(index).padStart(3, '0');
      f.usageStore.openActivitySession({
        activitySessionId: sessionId, accountId: f.alice.accountId,
        clientId: 'scale-client-' + String(index).padStart(3, '0')
      });
      if (index % 5 === 0) {
        f.usageStore.startSessionToolCall({
          accountId: f.alice.accountId, activitySessionId: sessionId,
          requestId: 'request-' + index, mcpSessionId: 'mcp-scale',
          tool: 'read_text_file', deviceId: 'foreign-device-id', startedAt: Date.now() - index
        });
      }
    }
    const first = await fetch(f.base + '/dashboard?session_page=1', { headers: { cookie: f.aliceCookie } });
    const firstHtml = await first.text();
    assert.equal(first.status, 200);
    assert.match(firstHtml, /of 1,002 active sessions/);
    assert.match(firstHtml, /scale-session-999/);
    assert.doesNotMatch(firstHtml, /foreign-device-id/);
    assert.match(firstHtml, /Unavailable or unpaired device/);

    const middle = await (await fetch(f.base + '/dashboard?session_page=20', { headers: { cookie: f.aliceCookie } })).text();
    const last = await (await fetch(f.base + '/dashboard?session_page=41', { headers: { cookie: f.aliceCookie } })).text();
    assert.match(middle, /page 20 \/ 41/);
    assert.match(last, /page 41 \/ 41/);
    assert.doesNotMatch(last, /scale-session-999/);
    assert.match(firstHtml, /Agent:<\/strong> UNKNOWN/);
    assert.match(firstHtml, /Search client ID or session/);

    const filtered = await (await fetch(f.base + '/dashboard?session_query=scale-client-001', { headers: { cookie: f.aliceCookie } })).text();
    assert.match(filtered, /of 1 active sessions/);
    assert.match(filtered, /scale-session-001/);
    assert.doesNotMatch(filtered, /scale-session-002/);

    const bob = await (await fetch(f.base + '/dashboard', { headers: { cookie: f.bobCookie } })).text();
    assert.doesNotMatch(bob, /scale-session-|scale-client-/);
  } finally { await f.close(); }
});

test('dashboard shows fixed duration for completed calls and live elapsed time for pending calls', async () => {
  const f = await fixture();
  try {
    const sessionId = 'duration-session';
    f.usageStore.openActivitySession({ activitySessionId: sessionId, accountId: f.alice.accountId, clientId: 'fixture' });
    const start = Date.now() - 60000;
    const completed = f.usageStore.startSessionToolCall({ accountId: f.alice.accountId, activitySessionId: sessionId, tool: 'done_tool', startedAt: start });
    f.setUsageNow(start + 5000);
    f.usageStore.finishSessionToolCall(completed, { success: true });
    f.usageStore.startSessionToolCall({ accountId: f.alice.accountId, activitySessionId: sessionId, tool: 'pending_tool', startedAt: start });
    const html = await (await fetch(f.base + '/dashboard?session_query=duration-session', { headers: { cookie: f.aliceCookie } })).text();
    assert.match(html, /<code>done_tool<\/code>[\s\S]*?<td>5s<\/td><td>success/);
    assert.match(html, /<code>pending_tool<\/code>[\s\S]*?<td data-elapsed-start="\d+">/);
  } finally { await f.close(); }
});

test('dashboard keeps an older running call visible among recent completed calls', async () => {
  const f = await fixture();
  try {
    const sessionId = 'active-priority-session';
    const accountId = f.alice.accountId;
    f.usageStore.openActivitySession({ activitySessionId: sessionId, accountId, clientId: 'fixture' });
    f.usageStore.startSessionToolCall({ accountId, activitySessionId: sessionId, tool: 'long_running_tool' });
    for (let i = 0; i < 20; i++) {
      const call = f.usageStore.startSessionToolCall({ accountId, activitySessionId: sessionId, tool: 'finished_tool_' + i });
      f.usageStore.finishSessionToolCall(call, { success: true });
    }
    const html = await (await fetch(f.base + '/dashboard?session_query=active-priority-session', { headers: { cookie: f.aliceCookie } })).text();
    assert.match(html, /<code>long_running_tool<\/code>/);
    assert.match(html, /Active calls:<\/strong> 1/);
  } finally { await f.close(); }
});

test('dashboard pages all running calls for an owned session without exposing another account', async () => {
  const f = await fixture();
  try {
    const sessionId = 'many-running-calls';
    f.usageStore.openActivitySession({ activitySessionId: sessionId, accountId: f.alice.accountId, clientId: 'fixture' });
    for (let i = 0; i < 45; i++) f.usageStore.startSessionToolCall({
      accountId: f.alice.accountId, activitySessionId: sessionId,
      tool: 'concurrent_tool_' + String(i).padStart(2, '0'), requestId: 'request-' + i
    });
    const dashboard = await (await fetch(f.base + '/dashboard?session_query=many-running-calls', { headers: { cookie: f.aliceCookie } })).text();
    assert.match(dashboard, /href="\/dashboard\/sessions\/many-running-calls\/calls"/);
    let url = '/dashboard/sessions/many-running-calls/calls';
    const names = [];
    for (let page = 0; url; page++) {
      assert.ok(page < 3);
      const res = await fetch(f.base + url, { headers: { cookie: f.aliceCookie } });
      assert.equal(res.status, 200);
      const html = await res.text();
      names.push(...[...html.matchAll(/<code>(concurrent_tool_\d+)<\/code>/g)].map(match => match[1]));
      url = html.match(/href="([^\"]+)"[^>]*>Next calls<\/a>/)?.[1].replaceAll('&amp;', '&') || null;
    }
    assert.equal(names.length, 45);
    assert.equal(new Set(names).size, 45);
    assert.equal((await fetch(f.base + '/dashboard/sessions/many-running-calls/calls', { headers: { cookie: f.bobCookie } })).status, 404);
    assert.equal((await fetch(f.base + '/dashboard/sessions/many-running-calls/calls?before=invalid', { headers: { cookie: f.aliceCookie } })).status, 400);
  } finally { await f.close(); }
});

test('running-call cursor keeps its position as calls start and finish', async () => {
  const f = await fixture();
  try {
    const accountId = f.alice.accountId, activitySessionId = 'changing-calls';
    f.usageStore.openActivitySession({ accountId, activitySessionId, clientId: 'fixture' });
    const handles = Array.from({ length: 25 }, (_, i) => f.usageStore.startSessionToolCall({ accountId, activitySessionId, tool: 'tool_' + i }));
    const first = f.usageStore.getPendingSessionCallsPage(accountId, activitySessionId);
    assert.equal(first.calls.length, 20);
    f.usageStore.finishSessionToolCall(handles[0], { success: true });
    f.usageStore.startSessionToolCall({ accountId, activitySessionId, tool: 'new_tool' });
    const next = f.usageStore.getPendingSessionCallsPage(accountId, activitySessionId, String(first.nextBefore));
    assert.deepEqual(next.calls.map(call => call.tool), ['tool_4', 'tool_3', 'tool_2', 'tool_1']);
    assert.equal(next.nextBefore, null);
    assert.equal(f.usageStore.getPendingSessionCallsPage(accountId, activitySessionId).calls[0].tool, 'new_tool');
  } finally { await f.close(); }
});

test('browser can browse running calls on a narrow screen without executing tool labels', { skip: process.env.SPEC009_BROWSER_TEST !== '1' }, async () => {
  const puppeteer = (await import('puppeteer')).default;
  const f = await fixture();
  let browser;
  try {
    const accountId = f.alice.accountId, activitySessionId = 'browser-calls';
    f.usageStore.openActivitySession({ accountId, activitySessionId, clientId: 'fixture' });
    for (let i = 0; i < 25; i++) f.usageStore.startSessionToolCall({ accountId, activitySessionId, tool: i === 0 ? '<img src=x onerror=alert(1)>' : 'tool_' + i });
    browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
    const page = await browser.newPage();
    await page.setViewport({ width: 360, height: 800 });
    const [name, value] = f.aliceCookie.split('=');
    await page.setCookie({ name, value, url: f.base });
    let dialogs = 0;
    page.on('dialog', dialog => { dialogs++; void dialog.dismiss(); });
    await page.goto(f.base + '/dashboard?session_query=browser-calls', { waitUntil: 'networkidle0' });
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('a[href="/dashboard/sessions/browser-calls/calls"]')]);
    assert.equal(await page.$$eval('tbody tr', rows => rows.length), 20);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('a[href*="?before="]')]);
    assert.equal(await page.$$eval('tbody tr', rows => rows.length), 5);
    assert.match(await page.$eval('tbody', node => node.textContent), /<img src=x onerror=alert\(1\)>/);
    assert.equal(await page.$$eval('tbody img', nodes => nodes.length), 0);
    assert.equal(dialogs, 0);
  } finally { if (browser) await browser.close(); await f.close(); }
});

test('dashboard D03 never promotes a caller-claimed agent label and D04 counts all pending calls beyond detail cap', async () => {
  const f = await fixture();
  try {
    const sessionId = 'd04-pending-session';
    f.usageStore.openActivitySession({ activitySessionId: sessionId, accountId: f.alice.accountId, clientId: 'claimed-agent' });
    for (let index = 0; index < 25; index += 1) {
      f.usageStore.startSessionToolCall({
        accountId: f.alice.accountId, activitySessionId: sessionId,
        requestId: 'd04-request-' + index, tool: 'read_text_file', deviceId: 'alice-device',
        startedAt: 1795908756420 + index
      });
    }
    const html = await (await fetch(f.base + '/dashboard?session_query=d04-pending-session', { headers: { cookie: f.aliceCookie } })).text();
    assert.match(html, /<strong>Agent:<\/strong> UNKNOWN/);
    assert.doesNotMatch(html, /<th>Agent<\/th><td>claimed-agent/);
    assert.match(html, /Active calls:<\/strong> 25/);
    assert.match(html, /Recent detail: 20 \/ 20/);
    assert.equal((html.match(/<td>pending<small>MCP unknown/g) || []).length, 20);
  } finally { await f.close(); }
});
test('dashboard D02 traverses all 1000 manifest sessions with exact 200/800 activity totals', async () => {
  const f = await fixture();
  try {
    const rows = frozenDashboardSeed();
    assert.equal(frozenDashboardSeedHash(rows), '86fe51e43b864f4cd0b8b631b8ed83955f0398f2abc12427f7100ceb238d0eba');
    seedFrozenDashboardSessions(f, rows, 'd02');
    const seen = [];
    for (const [cookie, account] of [[f.aliceCookie, 'A'], [f.bobCookie, 'B']]) {
      const expected = rows.filter(row => row.account === account).map(row => row.id);
      const accountSeen = [];
      for (let page = 1; page <= 20; page += 1) {
        const html = await (await fetch(f.base + '/dashboard?session_query=d02-session-&session_page=' + page, { headers: { cookie } })).text();
        const ids = sessionIdsFromDashboard(html);
        assert.equal(ids.length, 25, account + ' page ' + page + ' row count');
        assert.deepEqual(ids, expected.slice((page - 1) * 25, page * 25), account + ' page ' + page + ' IDs');
        accountSeen.push(...ids);
      }
      assert.equal(accountSeen.length, 500);
      assert.equal(new Set(accountSeen).size, 500);
      seen.push(...accountSeen);
      const active = await (await fetch(f.base + '/dashboard?session_query=d02-session-&session_activity=active', { headers: { cookie } })).text();
      assert.match(active, /of 100 active sessions/);
      const idle = await (await fetch(f.base + '/dashboard?session_query=d02-session-&session_activity=idle', { headers: { cookie } })).text();
      assert.match(idle, /of 400 active sessions/);
    }
    assert.equal(seen.length, 1000);
    assert.equal(new Set(seen).size, 1000);
    assert.deepEqual([...seen].sort(), rows.map(row => row.id).sort());
  } finally { await f.close(); }
});
test('dashboard D07 paginates 500 sessions per account without cross-account rows', async () => {
  const f = await fixture();
  try {
    const rows = frozenDashboardSeed();
    assert.equal(frozenDashboardSeedHash(rows), '86fe51e43b864f4cd0b8b631b8ed83955f0398f2abc12427f7100ceb238d0eba');
    seedFrozenDashboardSessions(f, rows, 'd07');
    for (const [cookie, account] of [[f.aliceCookie, 'A'], [f.bobCookie, 'B']]) {
      const expected = rows.filter(row => row.account === account).map(row => row.id);
      const seen = [];
      for (let page = 1; page <= 30; page += 1) {
        const html = await (await fetch(f.base + '/dashboard?session_page_size=17&session_query=d07-session-&session_page=' + page, { headers: { cookie } })).text();
        const ids = sessionIdsFromDashboard(html);
        assert.equal(ids.length, page === 30 ? 7 : 17, account + ' page ' + page);
        assert.deepEqual(ids, expected.slice((page - 1) * 17, page * 17), account + ' page ' + page + ' IDs');
        seen.push(...ids);
      }
      assert.equal(seen.length, 500);
      assert.equal(new Set(seen).size, 500);
      assert.deepEqual(seen, expected);
      const foreignPrefix = account === 'A' ? 'session-0001' : 'session-0000';
      const foreign = await (await fetch(f.base + '/dashboard?session_query=' + foreignPrefix, { headers: { cookie } })).text();
      assert.equal(sessionIdsFromDashboard(foreign).length, 0);
    }
  } finally { await f.close(); }
});

test('dashboard D07 frozen account-A-only fixture traverses all 500 IDs at page size 17', async () => {
  const f = await fixture();
  try {
    const allRows = frozenDashboardSeed();
    assert.equal(frozenDashboardSeedHash(allRows), '86fe51e43b864f4cd0b8b631b8ed83955f0398f2abc12427f7100ceb238d0eba');
    const rows = allRows.filter(row => row.account === 'A');
    assert.equal(rows.length, 500);
    seedFrozenDashboardSessions(f, rows, 'd07-a-only');
    const expected = rows.map(row => row.id);
    const seen = [];
    for (let page = 1; page <= 30; page += 1) {
      const html = await (await fetch(f.base + '/dashboard?session_page_size=17&session_query=d07-a-only-session-&session_page=' + page, { headers: { cookie: f.aliceCookie } })).text();
      const ids = sessionIdsFromDashboard(html);
      assert.equal(ids.length, page === 30 ? 7 : 17, 'page ' + page + ' row count');
      assert.deepEqual(ids, expected.slice((page - 1) * 17, page * 17), 'page ' + page + ' exact IDs');
      seen.push(...ids);
    }
    assert.equal(seen.length, 500);
    assert.equal(new Set(seen).size, 500);
    assert.deepEqual(seen, expected);
    const bob = await (await fetch(f.base + '/dashboard?session_query=d07-a-only-session-', { headers: { cookie: f.bobCookie } })).text();
    assert.equal(sessionIdsFromDashboard(bob).length, 0);
  } finally { await f.close(); }
});
test('dashboard D09 returns exact active account-A d0 session IDs', async () => {
  const f = await fixture();
  try {
    const rows = frozenDashboardSeed();
    assert.equal(frozenDashboardSeedHash(rows), '86fe51e43b864f4cd0b8b631b8ed83955f0398f2abc12427f7100ceb238d0eba');
    seedFrozenDashboardSessions(f, rows, 'd09');
    const html = await (await fetch(f.base + '/dashboard?session_query=d09-session-&session_activity=active&session_device=d0', { headers: { cookie: f.aliceCookie } })).text();
    assert.match(html, /of 25 active sessions/);
    const ids = sessionIdsFromDashboard(html);
    assert.deepEqual(ids, rows.filter(row => row.account === 'A' && row.device === 'd0' && row.pending).map(row => row.id));
    assert.equal(new Set(ids).size, 25);
    assert.deepEqual(ids, ['session-0000','session-0040','session-0080','session-0120','session-0160','session-0200','session-0240','session-0280','session-0320','session-0360','session-0400','session-0440','session-0480','session-0520','session-0560','session-0600','session-0640','session-0680','session-0720','session-0760','session-0800','session-0840','session-0880','session-0920','session-0960']);
  } finally { await f.close(); }
});
test('dashboard traverses every page of a 120-session fixture and applies activity/device filters', async () => {
  const f = await fixture();
  try {
    for (let index = 0; index < 120; index += 1) {
      const sessionId = 'scale120-session-' + String(index).padStart(3, '0');
      f.usageStore.openActivitySession({ activitySessionId: sessionId, accountId: f.alice.accountId, clientId: 'scale120-client-' + index });
      if (index % 5 === 0) f.usageStore.startSessionToolCall({
        accountId: f.alice.accountId, activitySessionId: sessionId,
        tool: 'read_text_file', deviceId: 'alice-device', startedAt: 1795908756420 - index * 1000
      });
    }
    const seen = [];
    const expectedIds = Array.from({ length: 120 }, (_, i) => 'scale120-session-' + String(i).padStart(3, '0')).reverse();
    for (let page = 1; page <= 5; page += 1) {
      const html = await (await fetch(f.base + '/dashboard?session_query=scale120-client-&session_page=' + page, { headers: { cookie: f.aliceCookie } })).text();
      const pageIds = sessionIdsFromDashboard(html);
      const expectedPage = expectedIds.slice((page - 1) * 25, page * 25);
      assert.equal(pageIds.length, expectedPage.length, 'outer session row count on page ' + page);
      assert.deepEqual(pageIds, expectedPage, 'outer session row IDs on page ' + page);
      assert.equal(new Set(pageIds).size, pageIds.length);
      seen.push(...pageIds);
    }
    assert.equal(seen.length, 120);
    assert.equal(new Set(seen).size, 120);
    assert.deepEqual([...seen].sort(), [...expectedIds].sort());
    const active = await (await fetch(f.base + '/dashboard?session_page_size=25&session_query=scale120-client-&session_activity=active', { headers: { cookie: f.aliceCookie } })).text();
    assert.match(active, /of 24 active sessions/);
    const idle = await (await fetch(f.base + '/dashboard?session_query=scale120-client-&session_activity=idle', { headers: { cookie: f.aliceCookie } })).text();
    assert.match(idle, /of 96 active sessions/);
    const byDevice = await (await fetch(f.base + '/dashboard?session_query=scale120-client-&session_device=alice-device', { headers: { cookie: f.aliceCookie } })).text();
    assert.match(byDevice, /of 24 active sessions/);
    const clamped = await (await fetch(f.base + '/dashboard?session_query=scale120-client-&session_page=999', { headers: { cookie: f.aliceCookie } })).text();
    assert.match(clamped, /page 5 \/ 5/);
    const state = await (await fetch(f.base + '/dashboard/state?session_query=scale120-client-&session_activity=active&session_page=3', { headers: { cookie: f.aliceCookie } })).json();
    assert.match(state.sessions, /of 24 active sessions/);
    assert.match(state.sessions, /page 1 \/ 1/);
  } finally { await f.close(); }
});

test('dashboard D08 escapes exact frozen script label without execution', async () => {
  const f = await fixture();
  try {
    const label = '<script>fixture</script>';
    f.usageStore.startSessionToolCall({
      accountId: f.alice.accountId, activitySessionId: 'alice-activity',
      requestId: label, mcpSessionId: 'mcp-xss', tool: label,
      deviceId: 'foreign-xss-device', startedAt: Date.now()
    });
    const html = await (await fetch(f.base + '/dashboard', { headers: { cookie: f.aliceCookie } })).text();
    assert.ok(html.includes('&lt;script&gt;fixture&lt;/script&gt;'));
    assert.equal(html.includes('<script>fixture</script>'), false);
    assert.doesNotMatch(html, /foreign-xss-device/);
  } finally { await f.close(); }
});

test('dashboard escapes device names in session and call details', async () => {
  const f = await fixture();
  try {
    f.deviceStore.updateMetadata({ deviceId: 'alice-device', deviceName: '<img src=x onerror=alert(3)>' });
    f.usageStore.startSessionToolCall({ accountId: f.alice.accountId, activitySessionId: 'alice-activity', tool: 'read_text_file', deviceId: 'alice-device', startedAt: Date.now() });
    const html = await (await fetch(f.base + '/dashboard', { headers: { cookie: f.aliceCookie } })).text();
    assert.doesNotMatch(html, /<img src=x onerror=alert\(3\)>/);
    assert.match(html, /&lt;img src=x onerror=alert\(3\)&gt;/);
  } finally { await f.close(); }
});

test('dashboard escapes OAuth display names and client metadata', async () => {
  const f = await fixture();
  try {
    f.usageStore.renameActivitySession({
      activitySessionId: 'alice-activity', accountId: f.alice.accountId,
      displayName: '<img src=x onerror=alert(1)>'
    });
    f.oauthState.setClient({ client_id: 'pi-alice', client_name: '<script>alert(2)</script>' });
    const html = await (await fetch(f.base + '/dashboard', { headers: { cookie: f.aliceCookie } })).text();
    assert.doesNotMatch(html, /<img src=x onerror|<script>alert\(2\)<\/script>/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(html, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
  } finally { await f.close(); }
});

test('dashboard activity endpoint is account-scoped and contains only lightweight RAM state', async () => {
  const f = await fixture();
  try {
    const response = await fetch(`${f.base}/dashboard/activity`, { headers: { cookie: f.aliceCookie } });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(typeof payload.now, 'number');
    assert.deepEqual(payload.devices.map(item => item.deviceId).sort(), ['alice-device', 'alice-idle', 'alice-laptop']);
    assert.equal(payload.devices.every(item => Object.hasOwn(item, 'inFlight')), true);
    assert.equal(JSON.stringify(payload).includes('bob-device'), false);
  } finally { await f.close(); }
});

test('dashboard defaults to rolling 24h and supports 7d/30d usage windows', async () => {
  const f = await fixture();
  try {
    f.usageStore.recordToolCall({
      timestamp: Date.now() - 2 * 24 * 60 * 60 * 1000,
      accountId: f.alice.accountId,
      activitySessionId: 'alice-idle-client',
      deviceId: 'alice-idle',
      tool: 'weekly_only_tool',
      durationMs: 7,
      success: true,
      inputBytes: 7,
      outputBytes: 11,
      callerCategory: 'oauth'
    });

    const dayHtml = await (await fetch(`${f.base}/dashboard`, { headers: { cookie: f.aliceCookie } })).text();
    assert.doesNotMatch(dayHtml, /weekly_only_tool/);
    assert.match(dayHtml, /rolling 24H window/i);

    const weekHtml = await (await fetch(`${f.base}/dashboard?range=week`, { headers: { cookie: f.aliceCookie } })).text();
    assert.match(weekHtml, /weekly_only_tool/);
    assert.match(weekHtml, /rolling 7D window/i);
    assert.match(weekHtml, /class="active" href="\/dashboard\?range=week"/);

    const monthHtml = await (await fetch(`${f.base}/dashboard?range=month`, { headers: { cookie: f.aliceCookie } })).text();
    assert.match(monthHtml, /weekly_only_tool/);
    assert.match(monthHtml, /rolling 30D window/i);
  } finally { await f.close(); }
});

test('dashboard empty state onboards the account without hard-coded deployment branding', async () => {
  const f = await fixture();
  try {
    const empty = f.accountStore.createAccount({ email: 'empty@example.com', password: 'empty-password' });
    const session = f.accountStore.createSession(empty.accountId);
    const response = await fetch(`${f.base}/dashboard`, {
      headers: { cookie: `hcu_account_session=${encodeURIComponent(session.sessionId)}` }
    });
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /Pair your first device/i);
    assert.match(html, /href="\/pair"/);
    assert.match(html, /https:\/\/mcp\.matcha\.me/);
    assert.match(html, /private device key/i);
    assert.match(html, /outbound/i);
    assert.doesNotMatch(html, /HCU CONTROL|mcp-v2\.hcu-lab\.me/i);
  } finally { await f.close(); }
});

test('recent errors prefer friendly device names and render only the newest bounded 20', async () => {
  const f = await fixture();
  try {
    for (let index = 0; index < 25; index += 1) {
      f.usageStore.recordToolCall({
        accountId: f.alice.accountId,
        activitySessionId: 'alice-activity',
        deviceId: 'alice-device',
        tool: 'bounded_error_tool',
        durationMs: index,
        success: false,
        errorCode: `BOUNDED_${index}`,
        inputBytes: 1,
        outputBytes: 2,
        callerCategory: 'oauth'
      });
    }
    const response = await fetch(`${f.base}/dashboard`, { headers: { cookie: f.aliceCookie } });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /v1\.0\.0 · testsha/);
    assert.match(html, /Alice Workstation/);
    assert.match(html, /Show 15 more \(max 20\)/);
    assert.match(html, /BOUNDED_24/);
    assert.match(html, /BOUNDED_5/);
    assert.doesNotMatch(html, /BOUNDED_4|BOUNDED_0/);
    assert.equal((html.match(/BOUNDED_\d+/g) || []).length, 20);
  } finally { await f.close(); }
});

test('dashboard permanently excludes revoked devices from inventory and counts', async () => {
  const f = await fixture();
  try {
    f.deviceStore.revoke('alice-device');

    for (const route of ['/dashboard', '/dashboard?show_revoked=1']) {
      const response = await fetch(`${f.base}${route}`, { headers: { cookie: f.aliceCookie } });
      assert.equal(response.status, 200);
      const html = await response.text();
      assert.doesNotMatch(html, /href="\/dashboard\/devices\/alice-device"|alice-device · revoked|Show revoked|Hide revoked/);
      assert.match(html, /<strong>0<\/strong> online[\s\S]*?<strong>2<\/strong> offline/i);
    }
  } finally { await f.close(); }
});

test('dashboard mutations require CSRF and cannot mutate another account resources', async () => {
  const f = await fixture();
  try {
    const page = await fetch(`${f.base}/dashboard`, { headers: { cookie: f.aliceCookie } });
    const html = await page.text();
    const csrf = cookieValue(page, 'hcu_dashboard_csrf');
    assert.ok(csrf);
    assert.match(html, new RegExp(`name="_csrf" value="${csrf}"`));
    const cookies = `${f.aliceCookie}; hcu_dashboard_csrf=${encodeURIComponent(csrf)}`;

    const noCsrf = await post(f.base, '/dashboard/devices/alice-device/rename', { device_name: 'Nope' }, f.aliceCookie);
    assert.equal(noCsrf.status, 403);
    assert.equal(f.deviceStore.get('alice-device').deviceName, 'Alice Workstation');

    const bobRename = await post(f.base, '/dashboard/devices/bob-device/rename', { _csrf: csrf, device_name: 'Stolen' }, cookies);
    assert.equal(bobRename.status, 404);
    assert.equal(f.deviceStore.get('bob-device').deviceName, 'Bob Secret Workstation');

    const renamed = await post(f.base, '/dashboard/devices/alice-device/rename', { _csrf: csrf, device_name: 'Alice Renamed' }, cookies);
    assert.equal(renamed.status, 303);
    assert.equal(f.deviceStore.get('alice-device').deviceName, 'Alice Renamed');

    const bobClientRename = await post(f.base, '/dashboard/sessions/bob-activity/rename', { _csrf: csrf, client_name: 'Stolen client' }, cookies);
    assert.equal(bobClientRename.status, 404);
    assert.equal(f.usageStore.listActivitySessions(f.bob.accountId)[0].displayName, null);

    const clientRenamed = await post(f.base, '/dashboard/sessions/alice-activity/rename', { _csrf: csrf, client_name: 'ChatGPT G6' }, cookies);
    assert.equal(clientRenamed.status, 303);
    assert.equal(f.usageStore.listActivitySessions(f.alice.accountId).find(item => item.activitySessionId === 'alice-activity')?.displayName, 'ChatGPT G6');
    const renamedPage = await fetch(`${f.base}/dashboard`, { headers: { cookie: f.aliceCookie } });
    assert.match(await renamedPage.text(), /ChatGPT G6/);

    const bobEnd = await post(f.base, '/dashboard/sessions/bob-activity/end', { _csrf: csrf }, cookies);
    assert.equal(bobEnd.status, 404);
    assert.equal(f.usageStore.listActivitySessions(f.bob.accountId)[0].endedAt, null);

    const ended = await post(f.base, '/dashboard/sessions/alice-activity/end', { _csrf: csrf }, cookies);
    assert.equal(ended.status, 303);
    assert.ok(f.usageStore.listActivitySessions(f.alice.accountId).find(item => item.activitySessionId === 'alice-activity')?.endedAt);

    const afterEnd = await fetch(`${f.base}/dashboard`, { headers: { cookie: f.aliceCookie } });
    const afterEndHtml = await afterEnd.text();
    assert.doesNotMatch(afterEndHtml, /alice-activity/);
    assert.match(afterEndHtml, /alice-idle-client/);
    assert.match(afterEndHtml, />1<\/span> active/);

    const bobRevoke = await post(f.base, '/dashboard/devices/bob-device/revoke', { _csrf: csrf }, cookies);
    assert.equal(bobRevoke.status, 404);
    assert.equal(f.deviceStore.get('bob-device').revokedAt, null);

    const revoked = await post(f.base, '/dashboard/devices/alice-device/revoke', { _csrf: csrf }, cookies);
    assert.equal(revoked.status, 303);
    assert.equal(f.deviceStore.get('alice-device'), null);

    const getMutation = await fetch(`${f.base}/dashboard/devices/bob-device/revoke`, { headers: { cookie: cookies } });
    assert.equal(getMutation.status, 404);
  } finally { await f.close(); }
});
