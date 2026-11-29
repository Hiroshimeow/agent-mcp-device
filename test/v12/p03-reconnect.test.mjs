import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '../..');
const { reconnectDelayMs } = await import(pathToFileURL(path.join(repo, 'dist/device/gateway-channel.js')).href);

function seeded(seed) {
  let x = seed >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 0x100000000;
  };
}

test('R23 reconnect delay is capped exponential with deterministic jitter', () => {
  const rng = seeded(20261129);
  const values = Array.from({ length: 12 }, (_, i) => reconnectDelayMs(i, rng));
  assert.deepEqual(values, [994, 2372, 3924, 6505, 14124, 30000, 27102, 30000, 29402, 30000, 30000, 29397]);
  assert(values.every(v => v >= 100 && v <= 30000));
});

test('R23 stable reset base stays in first-attempt band and cap never exceeds 30s', () => {
  assert.equal(reconnectDelayMs(0, () => 0), 800);
  assert.equal(reconnectDelayMs(0, () => 1), 1200);
  assert.equal(reconnectDelayMs(99, () => 1), 30000);
});
