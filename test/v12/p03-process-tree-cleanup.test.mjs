import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const repo = process.env.P03_REPO || path.resolve(import.meta.dirname, '../..');
const { terminateShellProcessTree } = await import(
  pathToFileURL(path.join(repo, 'dist/device/process-tree.js')).href
);
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'p03-process-tree-'));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const linuxOnly = { skip: process.platform !== 'linux' };
const nativeKill = process.kill.bind(process);

const processState = pid => {
  const result = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return result.status === 0 ? String(result.stdout || '').trim() : '';
};
const isAlive = pid => {
  const state = processState(pid);
  return Boolean(state) && !state.startsWith('Z');
};
const waitFor = async (predicate, timeoutMs = 2500) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(20);
  }
  throw new Error('Timed out waiting for owned process tree to exit');
};
const killGroup = pid => {
  if (!pid) return;
  try { nativeKill(-pid, 'SIGKILL'); } catch {}
};

async function createTree(name) {
  const pidFile = path.join(root, name + '.json');
  const scriptFile = path.join(root, name + '.cjs');
  const script = [
    "const fs=require('node:fs');",
    "const {spawn}=require('node:child_process');",
    "const child=spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)\"],{stdio:'ignore'});",
    `fs.writeFileSync(${JSON.stringify(pidFile)},JSON.stringify({parent:process.pid,child:child.pid}));`,
    "setInterval(()=>{},1000);"
  ].join(String.fromCharCode(10));
  await fs.writeFile(scriptFile, script);
  const shell = spawn('/bin/bash', ['-lc', 'node "' + path.basename(scriptFile) + '"; sleep 60'], {
    cwd: root,
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore']
  });
  const closePromise = new Promise(resolve => shell.once('close', (code, signal) => resolve({ code, signal })));
  await waitFor(async () => {
    try { await fs.access(pidFile); return true; } catch { return false; }
  });
  const ids = JSON.parse(await fs.readFile(pidFile, 'utf8'));
  return { shell, closePromise, ids };
}

test('B2 POSIX kills a SIGTERM-resistant grandchild after the wrapper and parent exit', linuxOnly, async t => {
  const sentinel = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  const tree = await createTree('sigterm-resistant');
  t.after(async () => {
    killGroup(tree.shell.pid);
    if (sentinel.exitCode === null && sentinel.signalCode === null) {
      const closed = new Promise(resolve => sentinel.once('close', resolve));
      sentinel.kill('SIGKILL');
      await closed;
    }
  });

  await delay(1000);
  const result = await terminateShellProcessTree(tree.shell, tree.closePromise);
  assert.equal(result.status, 'TERMINATED', JSON.stringify(result));
  assert.equal(result.terminated, true, JSON.stringify(result));
  assert.equal(result.pending, false, JSON.stringify(result));
  assert.equal(isAlive(tree.shell.pid), false, 'shell wrapper must be gone');
  await waitFor(() => !isAlive(tree.ids.parent) && !isAlive(tree.ids.child));
  assert.equal(isAlive(sentinel.pid), true, 'unrelated sentinel must remain alive');
});

test('B2 POSIX falls back to exact PIDs when process-group signals return EPERM', linuxOnly, async t => {
  const sentinel = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  const tree = await createTree('eperm-fallback');
  const originalKill = process.kill;
  t.after(async () => {
    process.kill = originalKill;
    killGroup(tree.shell.pid);
    if (sentinel.exitCode === null && sentinel.signalCode === null) {
      const closed = new Promise(resolve => sentinel.once('close', resolve));
      sentinel.kill('SIGKILL');
      await closed;
    }
  });

  await delay(1000);
  process.kill = function(target, signal) {
    if (target < 0 && (signal === 'SIGTERM' || signal === 'SIGKILL')) {
      throw Object.assign(new Error('injected process-group EPERM'), { code: 'EPERM' });
    }
    return originalKill.call(process, target, signal);
  };
  const result = await terminateShellProcessTree(tree.shell, tree.closePromise);
  process.kill = originalKill;

  assert.equal(result.status, 'TERMINATED', JSON.stringify(result));
  assert.equal(result.terminated, true, JSON.stringify(result));
  assert.match(result.method, /pid-fallback/);
  assert.ok(result.fallbackPids.includes(tree.shell.pid), JSON.stringify(result));
  assert.ok(result.fallbackPids.includes(tree.ids.parent), JSON.stringify(result));
  assert.ok(result.fallbackPids.includes(tree.ids.child), JSON.stringify(result));
  await waitFor(() => !isAlive(tree.ids.parent) && !isAlive(tree.ids.child));
  assert.equal(isAlive(sentinel.pid), true, 'unrelated sentinel must remain alive');
});

test('B2 POSIX returns UNKNOWN with exact recovery ownership when all owned PID signals are denied', linuxOnly, async t => {
  const tree = await createTree('unknown-recovery');
  const originalKill = process.kill;
  const denied = new Set([tree.shell.pid, tree.ids.parent, tree.ids.child]);
  t.after(() => {
    process.kill = originalKill;
    killGroup(tree.shell.pid);
  });

  await delay(1000);
  process.kill = function(target, signal) {
    if ((signal === 'SIGTERM' || signal === 'SIGKILL') &&
        (target < 0 || denied.has(target))) {
      throw Object.assign(new Error('injected owned-PID EPERM'), { code: 'EPERM' });
    }
    return originalKill.call(process, target, signal);
  };
  const result = await terminateShellProcessTree(tree.shell, tree.closePromise);
  process.kill = originalKill;

  assert.equal(result.status, 'UNKNOWN', JSON.stringify(result));
  assert.equal(result.terminated, false, JSON.stringify(result));
  assert.equal(result.pending, true, JSON.stringify(result));
  assert.equal(result.recovery.platform, 'posix');
  assert.equal(result.recovery.processGroupId, tree.shell.pid);
  assert.equal(result.recovery.enumerationComplete, true);
  assert.ok(result.recovery.remainingProcessIds.includes(tree.shell.pid), JSON.stringify(result));
  assert.ok(result.recovery.remainingProcessIds.includes(tree.ids.parent), JSON.stringify(result));
  assert.ok(result.recovery.remainingProcessIds.includes(tree.ids.child), JSON.stringify(result));
  assert.ok(result.recovery.processIdentities.some(identity =>
    identity.pid === tree.shell.pid && /^\d+$/.test(identity.startTimeTicks)
  ), JSON.stringify(result));
  assert.equal(isAlive(tree.shell.pid), true);
  assert.equal(isAlive(tree.ids.parent), true);
  assert.equal(isAlive(tree.ids.child), true);
});

test('B2 POSIX terminates a setsid descendant outside the shell process group', linuxOnly, async t => {
  const pidFile = path.join(root, 'setsid-descendant.json');
  const scriptFile = path.join(root, 'setsid-descendant.cjs');
  const script = [
    "const fs=require('node:fs');",
    "const {spawn}=require('node:child_process');",
    "const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});",
    "child.unref();",
    `fs.writeFileSync(${JSON.stringify(pidFile)},JSON.stringify({parent:process.pid,child:child.pid}));`,
    "setInterval(()=>{},1000);"
  ].join(String.fromCharCode(10));
  await fs.writeFile(scriptFile, script);
  const shell = spawn('/bin/bash', ['-lc', 'node "' + path.basename(scriptFile) + '"; sleep 60'], {
    cwd: root,
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore']
  });
  const closePromise = new Promise(resolve => shell.once('close', (code, signal) => resolve({ code, signal })));
  const sentinel = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  let ids;
  let childIdentity;
  t.after(async () => {
    if (childIdentity) {
      try {
        const stat = await fs.readFile('/proc/' + childIdentity.pid + '/stat', 'utf8');
        const close = stat.lastIndexOf(')');
        const fields = stat.slice(close + 2).trim().split(/\s+/);
        if (fields[19] === childIdentity.startTimeTicks) nativeKill(childIdentity.pid, 'SIGKILL');
      } catch {}
    }
    killGroup(shell.pid);
    if (sentinel.exitCode === null && sentinel.signalCode === null) {
      const closed = new Promise(resolve => sentinel.once('close', resolve));
      sentinel.kill('SIGKILL');
      await closed;
    }
  });

  await waitFor(async () => {
    try { await fs.access(pidFile); return true; } catch { return false; }
  });
  ids = JSON.parse(await fs.readFile(pidFile, 'utf8'));
  const parentInfo = spawnSync('ps', ['-o', 'pgid=,sid=', '-p', String(ids.parent)], { encoding: 'utf8' });
  assert.equal(parentInfo.status, 0, 'normal descendant must be observable');
  const [parentGroup, parentSession] = String(parentInfo.stdout || '').trim().split(/\s+/).map(Number);
  assert.equal(parentGroup, shell.pid, 'normal descendant must remain in the shell process group');
  assert.equal(parentSession, shell.pid, 'normal descendant must remain in the shell session');
  const stat = await fs.readFile('/proc/' + ids.child + '/stat', 'utf8');
  const close = stat.lastIndexOf(')');
  const fields = stat.slice(close + 2).trim().split(/\s+/);
  childIdentity = { pid: ids.child, startTimeTicks: fields[19] };
  const processInfo = spawnSync('ps', ['-o', 'pgid=,sid=', '-p', String(ids.child)], { encoding: 'utf8' });
  assert.equal(processInfo.status, 0, 'detached descendant must be observable');
  const [childGroup, childSession] = String(processInfo.stdout || '').trim().split(/\s+/).map(Number);
  assert.notEqual(childGroup, shell.pid, 'setsid child must leave the shell process group');
  assert.notEqual(childSession, shell.pid, 'setsid child must leave the shell session');

  const result = await terminateShellProcessTree(shell, closePromise);
  assert.equal(result.status, 'TERMINATED', JSON.stringify(result));
  assert.equal(result.terminated, true, JSON.stringify(result));
  assert.equal(isAlive(shell.pid), false, 'shell must be gone before TERMINATED is returned');
  assert.equal(isAlive(ids.parent), false, 'parent must be gone before TERMINATED is returned');
  assert.equal(isAlive(ids.child), false, 'setsid descendant must be gone before TERMINATED is returned');
  assert.ok(result.fallbackPids.includes(ids.child), JSON.stringify(result));
  assert.equal(isAlive(sentinel.pid), true, 'unrelated sentinel must remain alive');
});

test('B2 POSIX refuses to signal a reused PID when the captured root start time differs', linuxOnly, async t => {
  const sentinel = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  const tree = await createTree('stale-root-identity');
  t.after(async () => {
    killGroup(tree.shell.pid);
    if (sentinel.exitCode === null && sentinel.signalCode === null) {
      const closed = new Promise(resolve => sentinel.once('close', resolve));
      sentinel.kill('SIGKILL');
      await closed;
    }
  });

  const result = await terminateShellProcessTree(tree.shell, tree.closePromise, undefined, {
    pid: tree.shell.pid,
    startTimeTicks: '0',
    processGroupId: tree.shell.pid,
    sessionId: tree.shell.pid
  });
  assert.equal(result.status, 'UNKNOWN', JSON.stringify(result));
  assert.equal(result.terminated, false, JSON.stringify(result));
  assert.equal(result.recovery.enumerationComplete, false, JSON.stringify(result));
  assert.equal(isAlive(tree.shell.pid), true, 'a PID with a different start time must not be signaled');
  assert.equal(isAlive(tree.ids.parent), true, 'owned descendants remain untouched when root identity is unproven');
  assert.equal(isAlive(tree.ids.child), true, 'owned descendants remain untouched when root identity is unproven');
  assert.equal(isAlive(sentinel.pid), true, 'unrelated sentinel must remain alive');
});

test.after(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
});
