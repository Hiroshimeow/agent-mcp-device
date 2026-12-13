import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '../..');
const { reconnectDelayMs, isRetryableGatewayConnectionError } = await import(pathToFileURL(path.join(repo, 'dist/device/gateway-channel.js')).href);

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

test('D009-024 retries only transient transport and temporary server failures', () => {
  for (const code of ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'GATEWAY_STALE_EPOCH']) {
    assert.equal(isRetryableGatewayConnectionError({ code }), true, code);
  }
  for (const statusCode of [429, 500, 502, 503, 504]) {
    assert.equal(isRetryableGatewayConnectionError({ statusCode }), true, String(statusCode));
  }
  for (const closeCode of [1001, 1006, 1011, 1012, 1013, 1014]) {
    assert.equal(isRetryableGatewayConnectionError({ closeCode }), true, String(closeCode));
  }
});

test('D009-024 keeps authentication, protocol and certificate failures terminal', () => {
  for (const code of ['GATEWAY_AUTH_REJECTED', 'DEVICE_FORGOTTEN', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'EPROTO']) {
    assert.equal(isRetryableGatewayConnectionError({ code }), false, code);
  }
  for (const closeCode of [1000, 1002, 1008, 4000, 4001, 4002, 4003, 4004]) {
    assert.equal(isRetryableGatewayConnectionError({ closeCode }), false, String(closeCode));
  }
  assert.equal(isRetryableGatewayConnectionError({ statusCode: 401 }), false);
  assert.equal(isRetryableGatewayConnectionError({ statusCode: 403 }), false);
});
