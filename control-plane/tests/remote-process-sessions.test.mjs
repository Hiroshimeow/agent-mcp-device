import test from 'node:test';
import assert from 'node:assert/strict';

import { createRemoteProcessSessionRegistry } from '../scripts/remote-process-sessions.mjs';

function record(overrides = {}) {
  return {
    connectionEpoch: 1,
    executionRuntimeGeneration: 'runtime-test',
    processRuntimeGeneration: 'process-test',
    executionId: 'exec-test',
    ownerKey: 'a',
    deviceId: 'g8',
    remoteSessionId: '99',
    ...overrides
  };
}

test('remote process registry keeps device routing internal and caller-owned', () => {
  let now = 1000;
  const registry = createRemoteProcessSessionRegistry({ ttlMs: 1000, now: () => now });
  const sessionId = registry.register(record({
    ownerKey: 'caller-a',
    deviceId: 'device',
    connectionEpoch: 7,
    executionRuntimeGeneration: 'runtime-a',
    processRuntimeGeneration: 'process-a',
    executionId: 'exec-a',
    remoteSessionId: 'native-42'
  }));

  assert.match(sessionId, /^remote-/);
  assert.deepEqual(registry.resolve({ sessionId, ownerKey: 'caller-a' }), {
    ownerKey: 'caller-a',
    deviceId: 'device',
    connectionEpoch: 7,
    executionRuntimeGeneration: 'runtime-a',
    processRuntimeGeneration: 'process-a',
    executionId: 'exec-a',
    remoteSessionId: 'native-42',
    createdAt: 1000,
    lastUsedAt: 1000
  });
  assert.throws(() => registry.resolve({ sessionId, ownerKey: 'caller-b' }), /different caller/);

  now = 1500;
  assert.equal(registry.resolve({ sessionId, ownerKey: 'caller-a' }).lastUsedAt, 1000);
  assert.equal(registry.touch({ sessionId, ownerKey: 'caller-a' }).lastUsedAt, 1500);

  now = 2501;
  assert.throws(() => registry.resolve({ sessionId, ownerKey: 'caller-a' }), /Unknown or expired/);
});

test('registry requires epoch, broker runtime generation, process generation, and execution identity', () => {
  const registry = createRemoteProcessSessionRegistry();
  for (const [field, value, pattern] of [
    ['connectionEpoch', null, /connection epoch/],
    ['executionRuntimeGeneration', '', /execution runtime generation/],
    ['processRuntimeGeneration', '', /process runtime generation/],
    ['executionId', '', /execution identity/]
  ]) {
    assert.throws(() => registry.register(record({ [field]: value })), pattern);
  }
});

test('removing a remote process session requires the owning caller', () => {
  const registry = createRemoteProcessSessionRegistry();
  const sessionId = registry.register(record());
  assert.throws(() => registry.remove({ sessionId, ownerKey: 'b' }), /different caller/);
  assert.equal(registry.size(), 1);
  assert.equal(registry.remove({ sessionId, ownerKey: 'a' }).deviceId, 'g8');
  assert.equal(registry.size(), 0);
});

test('forgetting a device drops every retained process session for that device', () => {
  const registry = createRemoteProcessSessionRegistry();
  const first = registry.register(record({ ownerKey: 'a', deviceId: 'g6', remoteSessionId: '1', executionId: 'exec-1' }));
  const second = registry.register(record({ ownerKey: 'b', deviceId: 'g6', remoteSessionId: '2', executionId: 'exec-2' }));
  const other = registry.register(record({ ownerKey: 'a', deviceId: 'g8', remoteSessionId: '3', executionId: 'exec-3' }));

  assert.equal(registry.removeByDevice('g6'), 2);
  assert.throws(() => registry.resolve({ sessionId: first, ownerKey: 'a' }), /Unknown or expired/);
  assert.throws(() => registry.resolve({ sessionId: second, ownerKey: 'b' }), /Unknown or expired/);
  assert.equal(registry.resolve({ sessionId: other, ownerKey: 'a' }).deviceId, 'g8');
  assert.equal(registry.size(), 1);
});
