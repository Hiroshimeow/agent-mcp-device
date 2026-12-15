import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('dedicated container denies basic host capabilities under the research profile', { skip: process.env.SPEC009_SANDBOX_PROBE !== '1', timeout: 20000 }, () => {
  const program = `
    import fs from 'node:fs';
    import net from 'node:net';
    import vm from 'node:vm';
    import { spawnSync } from 'node:child_process';
    const result = { uid: process.getuid(), inheritedSecret: process.env.SPEC009_FIXTURE_SECRET ?? null };
    try { fs.readFileSync('/etc/passwd'); result.hostRead = 'allowed'; } catch (error) { result.hostRead = error.code; }
    try { spawnSync('/bin/sh', ['-c', 'true']); result.spawn = 'allowed'; } catch (error) { result.spawn = error.code; }
    try { fs.writeFileSync('/tmp/probe', 'x'); result.write = 'allowed'; } catch (error) { result.write = error.code; }
    result.network = await new Promise(resolve => {
      try {
        const socket = net.connect(53, '192.0.2.1');
        socket.setTimeout(1000, () => { socket.destroy(); resolve('timeout'); });
        socket.on('connect', () => { socket.destroy(); resolve('allowed'); });
        socket.on('error', error => resolve(error.code));
      } catch (error) { resolve(error.code); }
    });
    try { await import('node:crypto'); result.dynamicImport = 'allowed'; } catch (error) { result.dynamicImport = error.code; }
    const context = vm.createContext({ hostFn: () => 1 }, { codeGeneration: { strings: false, wasm: false } });
    try { await vm.runInContext("(async () => await import('node:crypto'))()", context); result.vmImport = 'allowed'; } catch (error) { result.vmImport = error.code; }
    try { vm.runInContext("hostFn.constructor('return process')()", context); result.hostFunctionEscape = 'allowed'; } catch (error) { result.hostFunctionEscape = error.code || error.name; }
    console.log(JSON.stringify(result));
  `;
  const run = spawnSync('docker', ['run', '--rm', '--network=none', '--read-only', '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=32', '--memory=128m', '--cpus=0.5', '--user=65534:65534', 'spec009-codemode-spike:local', '-e', program], {
    encoding: 'utf8', timeout: 15000, maxBuffer: 65536,
    env: { ...process.env, SPEC009_FIXTURE_SECRET: 'fixture-secret-not-for-container' }
  });
  assert.equal(run.status, 0, run.stderr || run.error?.message);
  const result = JSON.parse(run.stdout.trim());
  assert.equal(result.uid, 65534);
  assert.equal(result.inheritedSecret, null);
  assert.equal(result.hostRead, 'ERR_ACCESS_DENIED');
  assert.equal(result.spawn, 'ERR_ACCESS_DENIED');
  assert.equal(result.write, 'ERR_ACCESS_DENIED');
  assert.ok(['ERR_ACCESS_DENIED', 'ENETUNREACH', 'EHOSTUNREACH', 'timeout'].includes(result.network), result.network);
  // This known gap means the prototype is not eligible for exposure.
  assert.equal(result.dynamicImport, 'allowed');
  assert.equal(result.vmImport, 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING');
  assert.equal(result.hostFunctionEscape, 'allowed');
});
