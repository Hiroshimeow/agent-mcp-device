import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GatewayDeviceChannel } from '../../dist/device/gateway-channel.js';
import { GatewayDeviceIdentity } from '../../dist/device/gateway-identity.js';
import { createDeviceBroker } from '../../control-plane/scripts/device-broker.mjs';
import { createDeviceStore } from '../../control-plane/scripts/device-store.mjs';

test('Device heartbeat receives matching ID and epoch from isolated Gateway broker', { timeout: 30000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spec009-heartbeat-'));
  const identity = new GatewayDeviceIdentity(path.join(root, 'identity.json'));
  const record = await identity.loadOrCreate();
  await identity.markEnrolled();
  const store = createDeviceStore({ dbPath: path.join(root, 'gateway.sqlite') });
  store.enroll({ deviceId: record.deviceId, publicKeyPem: record.publicKeyPem });
  const server = http.createServer((_req, res) => res.end('ok'));
  const broker = createDeviceBroker({ deviceStore: store, requireAccountOwnership: false, requestTimeoutMs: 1000 });
  broker.attach(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const channel = new GatewayDeviceChannel({ gatewayUrl: `ws://127.0.0.1:${server.address().port}/device`, enrollmentToken: 'fixture-secret', identity, adapter: { call: async () => ({}) } });
  try {
    await channel.start();
    const connection = channel.connectionContext;
    channel.sendHeartbeat(connection);
    assert.match(connection.pendingHeartbeatId, /^[0-9a-f-]{36}$/);
    for (let i = 0; i < 200 && connection.pendingHeartbeatId; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(connection.pendingHeartbeatId, undefined);
    assert.equal(typeof connection.lastHeartbeatAckAt, 'number');
    channel.sendHeartbeat(connection);
    const pending = connection.pendingHeartbeatId;
    await channel.handleMessage({ protocol_version: 1, type: 'status_snapshot', device_id: connection.authenticatedDeviceId, connection_epoch: connection.connectionEpoch, payload: {} }, connection);
    await channel.handleMessage({ protocol_version: 1, type: 'heartbeat_ack', device_id: connection.authenticatedDeviceId, connection_epoch: 999, payload: { heartbeat_id: pending } }, connection);
    await channel.handleMessage({ protocol_version: 1, type: 'heartbeat_ack', device_id: connection.authenticatedDeviceId, connection_epoch: connection.connectionEpoch, payload: { heartbeat_id: 'wrong-id' } }, connection);
    await channel.handleMessage({ protocol_version: 1, type: 'heartbeat_ack', device_id: 'another-device', connection_epoch: connection.connectionEpoch, payload: { heartbeat_id: pending } }, connection);
    assert.equal(connection.pendingHeartbeatId, pending);
    for (let i = 0; i < 200 && connection.pendingHeartbeatId; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(connection.pendingHeartbeatId, undefined);
  } finally {
    await channel.stop();
    await broker.shutdown();
    await new Promise(resolve => server.close(resolve));
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('opt-in watchdog reconnects after a negotiated heartbeat ACK is lost', { timeout: 15000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spec009-watchdog-'));
  const identity = new GatewayDeviceIdentity(path.join(root, 'identity.json'));
  const record = await identity.loadOrCreate();
  await identity.markEnrolled();
  const store = createDeviceStore({ dbPath: path.join(root, 'gateway.sqlite') });
  store.enroll({ deviceId: record.deviceId, publicKeyPem: record.publicKeyPem });
  const server = http.createServer((_req, res) => res.end('ok'));
  const broker = createDeviceBroker({ deviceStore: store, requireAccountOwnership: false, requestTimeoutMs: 1000 });
  broker.attach(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const channel = new GatewayDeviceChannel({ gatewayUrl: `ws://127.0.0.1:${server.address().port}/device`, identity, adapter: { call: async () => ({}) }, enableHeartbeatWatchdog: true, heartbeatAckTimeoutMs: 100 });
  const handle = channel.handleMessage.bind(channel);
  channel.handleMessage = (raw, connection) => {
    const message = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return message.type === 'heartbeat_ack' ? Promise.resolve() : handle(raw, connection);
  };
  try {
    await channel.start();
    const first = channel.connectionContext;
    assert.equal(first.heartbeatAckSupported, true);
    channel.sendHeartbeat(first);
    for (let i = 0; i < 500 && channel.connectionContext === first; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.notEqual(channel.connectionContext, first, 'lost ACK must retire the original connection');
    for (let i = 0; i < 500 && !channel.connectionContext?.authenticatedDeviceId; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(channel.connectionContext?.authenticatedDeviceId, 'channel must reconnect');
    assert.notEqual(channel.connectionContext.connectionEpoch, first.connectionEpoch);
  } finally {
    await channel.stop();
    await broker.shutdown();
    await new Promise(resolve => server.close(resolve));
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('watchdog stays inactive without negotiation and stop clears a pending deadline', { timeout: 15000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spec009-watchdog-compat-'));
  const identity = new GatewayDeviceIdentity(path.join(root, 'identity.json'));
  const record = await identity.loadOrCreate();
  await identity.markEnrolled();
  const store = createDeviceStore({ dbPath: path.join(root, 'gateway.sqlite') });
  store.enroll({ deviceId: record.deviceId, publicKeyPem: record.publicKeyPem });
  const server = http.createServer((_req, res) => res.end('ok'));
  const broker = createDeviceBroker({ deviceStore: store, requireAccountOwnership: false });
  broker.attach(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const channel = new GatewayDeviceChannel({ gatewayUrl: `ws://127.0.0.1:${server.address().port}/device`, identity, adapter: { call: async () => ({}) }, enableHeartbeatWatchdog: true, heartbeatAckTimeoutMs: 100 });
  const handle = channel.handleMessage.bind(channel);
  channel.handleMessage = (raw, connection) => {
    const message = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (message.type === 'heartbeat_ack') return Promise.resolve();
    if (message.type === 'auth_ok') delete message.payload.heartbeat_ack_supported;
    return handle(message, connection);
  };
  try {
    await channel.start();
    const connection = channel.connectionContext;
    assert.equal(connection.heartbeatAckSupported, false);
    channel.sendHeartbeat(connection);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(channel.connectionContext, connection);
    assert.equal(connection.heartbeatDeadline, undefined);
    connection.heartbeatAckSupported = true;
    connection.pendingHeartbeatId = undefined;
    channel.sendHeartbeat(connection);
    assert.ok(connection.heartbeatDeadline);
    await channel.stop();
    assert.equal(connection.heartbeatDeadline, undefined);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(channel.connectionContext, undefined);
  } finally {
    await channel.stop();
    await broker.shutdown();
    await new Promise(resolve => server.close(resolve));
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('v2 Device receives its correlated ACK through isolated inner TLS', { timeout: 15000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spec009-heartbeat-v2-'));
  const identity = new GatewayDeviceIdentity(path.join(root, 'identity.json'));
  const record = await identity.loadOrCreate();
  await identity.markEnrolled();
  const store = createDeviceStore({ dbPath: path.join(root, 'gateway.sqlite') });
  store.enroll({ deviceId: record.deviceId, publicKeyPem: record.publicKeyPem });
  const tlsRoot = path.resolve('test/fixtures/device-inner-tls');
  const ca = await fs.readFile(path.join(tlsRoot, 'ca-cert.pem'), 'utf8');
  const cert = await fs.readFile(path.join(tlsRoot, 'server-cert.pem'));
  const key = await fs.readFile(path.join(tlsRoot, 'server-key.pem'));
  const server = http.createServer((_req, res) => res.end('ok'));
  const broker = createDeviceBroker({ deviceStore: store, requireAccountOwnership: false, innerTls: { cert, key } });
  broker.attach(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const channel = new GatewayDeviceChannel({ gatewayUrl: `ws://127.0.0.1:${server.address().port}/device`, identity, adapter: { call: async () => ({}) }, securityProtocolFloor: 2, appCaPem: ca, enableHeartbeatWatchdog: true, heartbeatAckTimeoutMs: 1000 });
  try {
    await channel.start();
    const connection = channel.connectionContext;
    assert.equal(connection.protocolVersion, 2);
    assert.equal(connection.heartbeatAckSupported, true);
    channel.sendHeartbeat(connection);
    assert.ok(connection.pendingHeartbeatId);
    for (let i = 0; i < 200 && connection.pendingHeartbeatId; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(connection.pendingHeartbeatId, undefined);
    assert.equal(connection.heartbeatDeadline, undefined);
    assert.equal(typeof connection.lastHeartbeatAckAt, 'number');
  } finally {
    await channel.stop();
    await broker.shutdown();
    await new Promise(resolve => server.close(resolve));
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
