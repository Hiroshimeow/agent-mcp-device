import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const repo = path.resolve(import.meta.dirname, '../..');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'p03-process-'));
const home = path.join(root, 'home');
const cwd = path.join(root, 'cwd space');
await fs.mkdir(home, { recursive: true });
await fs.mkdir(cwd, { recursive: true });
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  APPDATA: home,
  LOCALAPPDATA: home,
  MCP_DEVICE_CONFIG_DIR: path.join(home, 'config'),
  MCP_DEVICE_REMOTE: 'true',
  DO_NOT_TRACK: '1',
  XDG_CONFIG_HOME: home,
  XDG_DATA_HOME: home,
  XDG_CACHE_HOME: home
});
const imp = rel => import(pathToFileURL(path.join(repo, rel)).href);
const { configManager } = await imp('dist/config-manager.js');
const { GatewayToolAdapter } = await imp('dist/device/gateway-tool-adapter.js');
const shell = process.platform === 'win32'
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe')
  : '/bin/bash';
await configManager.updateConfig({
  allowedDirectories: [root],
  defaultShell: shell,
  blockedCommands: [],
  telemetryEnabled: false,
  fileReadLineLimit: 10000
});
const adapter = new GatewayToolAdapter(undefined, {
  allowedRoots: [root],
  pathValidator: async value => value,
  context: { deviceId: 'fixture-device', stateRoot: home }
});

const alive = pid => {
  try { process.kill(Number(pid), 0); return true; }
  catch { return false; }
};
const eventually = async (fn, timeout = 3000) => {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { return await fn(); } catch (error) { last = error; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw last || new Error('eventually timeout');
};
const readText = result => result?.content?.filter(item => item.type === 'text').map(item => item.text).join('\n') ?? '';

test.after(async () => fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }));

test('R16/R20 process identity rejects stale execution and runtime generation before dispatch', async () => {
  const started = await adapter.call('start_process', {
    command: 'node -e "setTimeout(()=>{},5000)"',
    working_directory: cwd,
    timeout_ms: 50
  });
  const sid = started.session_id;
  const identity = started._meta?.process;
  assert.match(String(sid), /^[1-9]\d*$/);
  assert.equal(typeof identity?.execution_id, 'string');
  assert.equal(typeof identity?.runtime_generation, 'string');

  await assert.rejects(
    () => adapter.call('read_process_output', {
      session_id: sid,
      expected_execution_id: 'stale-execution',
      expected_process_runtime_generation: identity.runtime_generation
    }),
    error => error?.code === 'PROCESS_SESSION_STALE'
  );
  await assert.rejects(
    () => adapter.call('terminate_process', {
      session_id: sid,
      expected_execution_id: identity.execution_id,
      expected_process_runtime_generation: 'stale-generation'
    }),
    error => error?.code === 'PROCESS_SESSION_STALE'
  );
  assert(alive(Number(sid)), 'stale pre-dispatch guard must not terminate the owned process');
  const terminated = await adapter.call('terminate_process', {
    session_id: sid,
    expected_execution_id: identity.execution_id,
    expected_process_runtime_generation: identity.runtime_generation
  });
  assert.equal(terminated.structuredContent?.ok, true);
});

test('R17 timeout bounds initial wait but does not kill retained process', async () => {
  const started = await adapter.call('start_process', {
    command: 'node -e "setTimeout(()=>process.stdout.write(\'DONE\'),700)"',
    working_directory: cwd,
    timeout_ms: 50
  });
  const sid = started.session_id;
  assert.match(String(sid), /^[1-9]\d*$/);
  assert(alive(Number(sid)), 'process must remain alive after initial wait timeout');
  await new Promise(resolve => setTimeout(resolve, 900));
  const read = await adapter.call('read_process_output', { session_id: sid, offset: 0, length: 100 });
  assert.match(readText(read), /DONE/);
  assert.equal(read._meta?.process?.is_complete, true);
});

test('R18/R19 owned tree is cancelled while unrelated sentinel survives and reparent limit is explicit', async t => {
  const sentinel = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
  assert(sentinel.pid);
  let childPid;
  let grandPid;
  t.after(() => {
    for (const pid of [childPid, grandPid]) {
      if (!pid) continue;
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    try { sentinel.kill('SIGKILL'); } catch {}
  });

  const treeScript = path.join(cwd, 'tree.cjs');
  const childPidFile = path.join(cwd, 'child.pid');
  const grandPidFile = path.join(cwd, 'grand.pid');
  await fs.writeFile(treeScript, `
    const fs=require('node:fs'),{spawn}=require('node:child_process');
    fs.writeFileSync(process.argv[2],String(process.pid));
    const g=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
    fs.writeFileSync(process.argv[3],String(g.pid));
    setInterval(()=>{},1000);
  `);

  const started = await adapter.call('start_process', {
    command: `node tree.cjs "${childPidFile}" "${grandPidFile}"`,
    working_directory: cwd,
    timeout_ms: 100
  });
  const sid = started.session_id;
  await eventually(async () => {
    await fs.access(childPidFile);
    await fs.access(grandPidFile);
    return true;
  });
  childPid = Number(await fs.readFile(childPidFile, 'utf8'));
  grandPid = Number(await fs.readFile(grandPidFile, 'utf8'));
  assert(alive(childPid));
  assert(alive(grandPid));
  assert(alive(sentinel.pid));

  const result = await adapter.call('terminate_process', { session_id: sid });
  assert.equal(result.structuredContent?.ok, true);
  assert.equal(result.structuredContent?.tree_supported, true);
  assert.equal(result.structuredContent?.reparented_descendants_supported, false);
  assert.match(String(result.structuredContent?.method), /tree|process-group/);

  await eventually(() => assert.equal(alive(childPid), false), 5000);
  await eventually(() => assert.equal(alive(grandPid), false), 5000);
  assert.equal(alive(sentinel.pid), true, 'unrelated sentinel must survive owned tree cancellation');
});
