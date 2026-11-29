import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const repo = path.resolve(import.meta.dirname, '../..');
const { createAccountStore } = await import(pathToFileURL(path.join(repo, 'control-plane/scripts/account-store.mjs')).href);

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function parseRpc(text) {
  const data = text.split(/\r?\n/).filter(line => line.startsWith('data:'));
  return JSON.parse(data.length ? data.at(-1).slice(5) : text);
}

async function fixture(t, role, extraEnv = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'p03-auth-'));
  const state = path.join(dir, 'state');
  const home = path.join(dir, 'home');
  await mkdir(state, { recursive: true });
  await mkdir(home, { recursive: true });
  const preload = path.join(dir, 'isolate-home.mjs');
  await writeFile(preload, "import os from 'node:os'; import {syncBuiltinESMExports} from 'node:module'; os.homedir=()=>" + JSON.stringify(home) + "; syncBuiltinESMExports();\n");
  const mcpConfig = path.join(dir, 'servers.toml');
  await writeFile(mcpConfig, '[external_mcp]\nenabled = false\n');
  const token = randomBytes(32).toString('hex');
  const store = createAccountStore({ dbPath: path.join(state, 'gateway.sqlite') });
  const account = role === 'admin'
    ? store.createAdmin({ email: 'admin@example.test', password: 'FixturePassword123!' })
    : store.createAccount({ email: 'user@example.test', password: 'FixturePassword123!', requireInvite: false });
  store.close();
  const config = path.join(dir, 'server-config.json');
  await writeFile(config, JSON.stringify({
    configPath: mcpConfig,
    env: {
      MCP_BEARER_TOKEN: token,
      MCP_BEARER_ACCOUNT_ID: account.accountId,
      ...extraEnv
    }
  }));
  const port = await freePort();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(MCP_|HCU_|NODE_OPTIONS$)/.test(key)));
  env.NODE_OPTIONS = '--import=' + pathToFileURL(preload).href;
  env.MCP_DEVICE_CONFIG_DIR = state;
  const child = spawn(process.execPath, [path.join(repo, 'dist/mcp-device.js'), 'server',
    '--runtime-dir', state, '--host', '127.0.0.1', '--port', String(port),
    '--config', config, '--public-url', 'https://device.example.test'],
    { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-5000); });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 2500))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { dir, state, token, account, port, child, getStderr: () => stderr, getStdout: () => stdout };
}

async function waitReady(f) {
  return await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('server startup timeout ' + f.getStderr())), 20000);
    const scan = () => {
      for (const line of f.getStdout().split(/\r?\n/)) {
        if (!line.includes('"event":"server_ready"')) continue;
        try { clearTimeout(deadline); resolve(JSON.parse(line)); return true; } catch {}
      }
      return false;
    };
    if (scan()) return;
    f.child.stdout.on('data', () => scan());
    f.child.once('exit', code => {
      clearTimeout(deadline);
      reject(new Error('server exited ' + code + ' ' + f.getStderr()));
    });
  });
}

async function rpc(f, token = f.token) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  return fetch('http://127.0.0.1:' + f.port + '/mcp', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25'
    },
    body,
    signal: AbortSignal.timeout(5000)
  });
}

test('R24/R26 account-bound bearer accepts ordinary user and revocation denies immediately', { timeout: 45000 }, async t => {
  const f = await fixture(t, 'user');
  await waitReady(f);
  const good = await rpc(f);
  assert.equal(good.status, 200);
  assert.ok(parseRpc(await good.text()).result.tools.length >= 10);
  const store = createAccountStore({ dbPath: path.join(f.state, 'gateway.sqlite') });
  store.revokeAccount(f.account.accountId);
  store.close();
  const revoked = await rpc(f);
  assert.equal(revoked.status, 401);
  assert.match(await revoked.text(), /invalid_token|unavailable/i);
});

test('R26 account-bound bearer never grants admin account', { timeout: 45000 }, async t => {
  const f = await fixture(t, 'admin');
  await waitReady(f);
  const response = await rpc(f);
  assert.equal(response.status, 401);
});

test('R26 account-bound bearer rejects stateful transport at startup', { timeout: 30000 }, async t => {
  const f = await fixture(t, 'user', { MCP_STATEFUL_SESSIONS: 'true' });
  const result = await new Promise(resolve => {
    const timer = setTimeout(() => resolve({ timeout: true }), 12000);
    f.child.once('exit', code => { clearTimeout(timer); resolve({ code }); });
  });
  assert.equal(result.timeout, undefined);
  assert.notEqual(result.code, 0);
  assert.match(f.getStderr() + f.getStdout(), /requires stateless MCP transport/i);
});
