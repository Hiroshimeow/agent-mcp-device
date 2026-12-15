import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import os from 'node:os';

test('Spec009 isolated MCP endpoint requires auth and returns real tool catalog', { timeout: 45000 }, async t => {
  const dir = await mkdtemp(join(os.tmpdir(), 'spec009-mcp-'));
  let child;
  let exited;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      let timer;
      await Promise.race([exited, new Promise(ok => { timer = setTimeout(ok, 3500); })]);
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const listener = createServer();
  await new Promise((ok, bad) => listener.once('error', bad).listen(0, '127.0.0.1', ok));
  const port = Number(process.env.SPEC009_TEST_PORT || listener.address().port);
  await new Promise(ok => listener.close(ok));
  const home = join(dir, 'home');
  const state = join(dir, 'state');
  await mkdir(home);
  const preload = join(dir, 'isolate-home.mjs');
  await writeFile(preload, `import os from 'node:os'; import {syncBuiltinESMExports} from 'node:module'; os.homedir=()=>${JSON.stringify(home)}; syncBuiltinESMExports();\n`);
  const config = join(dir, 'server-config.json');
  const mcpConfig = join(dir, 'servers.toml');
  await writeFile(mcpConfig, '[external_mcp]\nenabled = false\n');
  const token = randomBytes(32).toString('hex');
  await writeFile(config, JSON.stringify({ configPath: mcpConfig, env: { MCP_BEARER_TOKEN: token } }));
  const env = { PATH: process.env.PATH, HOME: home, MCP_DEVICE_CONFIG_DIR: state, NODE_OPTIONS: '--import=' + pathToFileURL(preload).href };
  child = spawn(process.execPath, [fileURLToPath(new URL('../../dist/mcp-device.js', import.meta.url)), 'server', '--runtime-dir', state,
    '--host', '127.0.0.1', '--port', String(port), '--config', config,
    '--public-url', 'https://device.example.test'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  exited = new Promise(ok => { child.once('exit', ok); child.once('error', ok); });
  let stdout = '', stderr = '';
  child.stderr.on('data', c => { stderr = (stderr + c).slice(-4000); });
  await new Promise((ok, bad) => {
    const timer = setTimeout(() => bad(new Error('server startup timeout: ' + stderr)), 20000);
    child.stdout.on('data', c => {
      stdout += c;
      if (stdout.split(/\r?\n/).some(line => line.includes('"event":"server_ready"'))) { clearTimeout(timer); ok(); }
    });
    child.once('error', e => { clearTimeout(timer); bad(e); });
    child.once('exit', code => { clearTimeout(timer); bad(new Error('server exited ' + code + ': ' + stderr)); });
  });
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' };
  async function rpc(bearer) {
    return fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { ...headers, ...(bearer ? { authorization: 'Bearer ' + bearer } : {}) }, body, signal: AbortSignal.timeout(5000) });
  }
  assert.equal((await rpc()).status, 401);
  assert.equal((await rpc('incorrect-token')).status, 401);
  const response = await rpc(token);
  assert.equal(response.status, 200);
  const text = await response.text();
  const lines = text.split(/\r?\n/).filter(line => line.startsWith('data:'));
  const result = JSON.parse(lines.length ? lines.at(-1).slice(5) : text);
  assert.equal(result.jsonrpc, '2.0');
  assert.equal(result.id, 1);
  assert.ok(Array.isArray(result.result.tools));
  assert.ok(result.result.tools.length >= 10);
  assert.ok(result.result.tools.every(tool => typeof tool.name === 'string' && typeof tool.inputSchema === 'object'));
  t.diagnostic(`${port}: missing/wrong token 401; authenticated tools/list returned ${result.result.tools.length} tools`);
});
