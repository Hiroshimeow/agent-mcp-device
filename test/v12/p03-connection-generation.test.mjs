import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';

const repo = process.env.P03_REPO || path.resolve(import.meta.dirname, '../..');
const imp = rel => import(pathToFileURL(path.join(repo, rel)).href);
const { GatewayDeviceChannel } = await imp('dist/device/gateway-channel.js');
const { GatewayDeviceIdentity } = await imp('dist/device/gateway-identity.js');
const {
  DEVICE_INNER_TLS_SUBPROTOCOL,
  createJsonFrameParser,
  createWebSocketDuplex,
  encodeJsonFrame
} = await imp('dist/device/gateway-secure-transport.js');

const fixtureDir = path.join(repo, 'test', 'fixtures', 'device-inner-tls');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

async function waitFor(predicate, timeoutMs = 7000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(20);
  }
  throw new Error('Timed out waiting for connection-generation test condition');
}

async function createEnrolledIdentity(root) {
  const identity = new GatewayDeviceIdentity(path.join(root, 'identity.json'));
  await identity.loadOrCreate();
  await identity.markEnrolled();
  return identity;
}

async function closeServer(server) {
  if (!server) return;
  for (const socket of server.clients) socket.terminate();
  await new Promise(resolve => server.close(() => resolve()));
}

function attachV1AuthServer(server, deviceId, options = {}) {
  const sockets = [];
  const authResponses = [];
  server.on('connection', ws => {
    const connection = sockets.push(ws);
    authResponses[connection] = 0;
    ws.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'auth_hello') {
        ws.send(JSON.stringify({
          protocol_version: 1,
          type: 'auth_challenge',
          device_id: deviceId,
          payload: { nonce: 'generation-nonce-' + connection }
        }));
      } else if (message.type === 'auth_response') {
        authResponses[connection] += 1;
        ws.send(JSON.stringify({
          protocol_version: 1,
          type: 'auth_ok',
          device_id: deviceId,
          connection_epoch: connection,
          payload: options.authPayload?.(connection) ?? { marker: 'connection-' + connection }
        }));
      }
    });
  });
  return { sockets, authResponses };
}

test('B1 v1 delayed auth challenge signing cannot send through a replacement socket', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'p03-generation-v1-sign-'));
  const identity = await createEnrolledIdentity(root);
  const record = await identity.loadOrCreate();
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => server.once('listening', resolve));
  const port = server.address().port;
  const startedSigning = deferred();
  const releaseOldSigning = deferred();
  const originalSign = identity.signChallenge.bind(identity);
  let signCalls = 0;
  identity.signChallenge = async nonce => {
    signCalls += 1;
    if (signCalls === 1) {
      startedSigning.resolve();
      await releaseOldSigning.promise;
    }
    return await originalSign(nonce);
  };
  const { sockets, authResponses } = attachV1AuthServer(server, record.deviceId);
  const channel = new GatewayDeviceChannel({
    gatewayUrl: `ws://127.0.0.1:${port}/device`,
    identity,
    adapter: { async call() { return {}; } },
    connectTimeoutMs: 1500
  });
  t.after(async () => {
    releaseOldSigning.resolve();
    await channel.stop();
    await closeServer(server);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });

  const started = channel.start();
  await startedSigning.promise;
  sockets[0].close(1012, 'test reconnect during challenge signing');
  await waitFor(() => sockets.length === 2);
  await started;
  assert.equal(authResponses[2], 1, 'replacement socket must answer only its own challenge');
  releaseOldSigning.resolve();
  await delay(100);
  assert.equal(authResponses[2], 1, 'late old signature must not be sent through the replacement socket');
  assert.equal(channel.connectionEpoch, 2);
});

test('B1 v2 delayed inner-TLS challenge signing cannot send through a replacement socket', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'p03-generation-v2-sign-'));
  const identity = await createEnrolledIdentity(root);
  const record = await identity.loadOrCreate();
  const ca = await fs.readFile(path.join(fixtureDir, 'ca-cert.pem'));
  const cert = await fs.readFile(path.join(fixtureDir, 'server-cert.pem'));
  const key = await fs.readFile(path.join(fixtureDir, 'server-key.pem'));
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => server.once('listening', resolve));
  const port = server.address().port;
  const startedSigning = deferred();
  const releaseOldSigning = deferred();
  const originalSign = identity.signChallengeV2.bind(identity);
  let signCalls = 0;
  identity.signChallengeV2 = async options => {
    signCalls += 1;
    if (signCalls === 1) {
      startedSigning.resolve();
      await releaseOldSigning.promise;
    }
    return await originalSign(options);
  };
  const sockets = [];
  const authResponses = [];
  server.on('connection', (ws, request) => {
    assert.equal(ws.protocol, DEVICE_INNER_TLS_SUBPROTOCOL);
    assert.equal(request.headers.authorization, undefined);
    const connection = sockets.push(ws);
    authResponses[connection] = 0;
    const secure = new tls.TLSSocket(createWebSocketDuplex(ws), {
      isServer: true,
      secureContext: tls.createSecureContext({ cert, key, minVersion: 'TLSv1.3' })
    });
    const parser = createJsonFrameParser({
      onMessage: message => {
        if (message.type === 'auth_hello') {
          secure.write(encodeJsonFrame({
            protocol_version: 2,
            type: 'auth_challenge',
            device_id: record.deviceId,
            timestamp: Date.now(),
            payload: {
              nonce: Buffer.alloc(32, connection).toString('base64url'),
              mode: 'reconnect'
            }
          }));
        } else if (message.type === 'auth_response') {
          authResponses[connection] += 1;
          secure.write(encodeJsonFrame({
            protocol_version: 2,
            type: 'auth_ok',
            device_id: record.deviceId,
            connection_epoch: connection,
            timestamp: Date.now(),
            payload: { marker: 'connection-' + connection }
          }));
        }
      }
    });
    secure.on('data', chunk => parser.push(chunk));
    secure.on('error', () => {});
    ws.on('error', () => {});
  });
  const channel = new GatewayDeviceChannel({
    gatewayUrl: `ws://localhost:${port}/device`,
    identity,
    adapter: { async call() { return {}; } },
    securityProtocolFloor: 2,
    appCaPem: ca.toString('utf8'),
    connectTimeoutMs: 1500
  });
  t.after(async () => {
    releaseOldSigning.resolve();
    await channel.stop();
    await closeServer(server);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });

  const started = channel.start();
  await startedSigning.promise;
  sockets[0].close(1012, 'test reconnect during inner-TLS signing');
  await waitFor(() => sockets.length === 2);
  await started;
  assert.equal(authResponses[2], 1, 'replacement inner-TLS socket must answer only its own challenge');
  releaseOldSigning.resolve();
  await delay(100);
  assert.equal(authResponses[2], 1, 'late v2 signature must not be sent through the replacement secure socket');
  assert.equal(channel.connectionEpoch, 2);
});

test('B1 delayed old auth_ok enrollment completion cannot overwrite the replacement epoch or status', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'p03-generation-auth-ok-'));
  const identity = await createEnrolledIdentity(root);
  const record = await identity.loadOrCreate();
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => server.once('listening', resolve));
  const port = server.address().port;
  const startedMarking = deferred();
  const releaseOldMarking = deferred();
  const originalMarkEnrolled = identity.markEnrolled.bind(identity);
  let markCalls = 0;
  identity.markEnrolled = async () => {
    markCalls += 1;
    if (markCalls === 1) {
      startedMarking.resolve();
      await releaseOldMarking.promise;
    }
    return await originalMarkEnrolled();
  };
  const seenStatuses = [];
  const { sockets } = attachV1AuthServer(server, record.deviceId, {
    authPayload: connection => ({ marker: connection === 1 ? 'old-auth-ok' : 'new-auth-ok' })
  });
  const channel = new GatewayDeviceChannel({
    gatewayUrl: `ws://127.0.0.1:${port}/device`,
    identity,
    adapter: { async call() { return {}; } },
    connectTimeoutMs: 1500,
    onStatus: payload => { seenStatuses.push(payload.marker); }
  });
  t.after(async () => {
    releaseOldMarking.resolve();
    await channel.stop();
    await closeServer(server);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });

  const started = channel.start();
  await startedMarking.promise;
  sockets[0].close(1012, 'test reconnect while old auth_ok is awaiting identity');
  await waitFor(() => sockets.length === 2);
  await started;
  assert.equal(channel.connectionEpoch, 2);
  releaseOldMarking.resolve();
  await delay(100);
  assert.equal(channel.connectionEpoch, 2, 'late old auth_ok must not overwrite the current connection epoch');
  assert.deepEqual(seenStatuses, ['new-auth-ok'], 'stale auth_ok status must not be published');
});

test('B1 delayed old status callback is discarded after a newer connection authenticates', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'p03-generation-status-'));
  const identity = await createEnrolledIdentity(root);
  const record = await identity.loadOrCreate();
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => server.once('listening', resolve));
  const port = server.address().port;
  const oldStatusStarted = deferred();
  const releaseOldStatus = deferred();
  const newStatusStarted = deferred();
  const releaseNewStatus = deferred();
  const seenStatuses = [];
  const { sockets } = attachV1AuthServer(server, record.deviceId, {
    authPayload: connection => ({ marker: connection === 1 ? 'old-status' : 'new-status' })
  });
  const channel = new GatewayDeviceChannel({
    gatewayUrl: `ws://127.0.0.1:${port}/device`,
    identity,
    adapter: { async call() { return {}; } },
    connectTimeoutMs: 1500,
    onStatus: async (payload, connection) => {
      if (payload.marker === 'old-status') {
        oldStatusStarted.resolve();
        await releaseOldStatus.promise;
      } else if (payload.marker === 'new-status') {
        newStatusStarted.resolve();
        await releaseNewStatus.promise;
      }
      if (connection.isCurrent()) seenStatuses.push(payload.marker);
    }
  });
  t.after(async () => {
    releaseOldStatus.resolve();
    releaseNewStatus.resolve();
    await channel.stop();
    await closeServer(server);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });

  let startedResolved = false;
  const started = channel.start().then(() => { startedResolved = true; });
  await oldStatusStarted.promise;
  sockets[0].close(1012, 'test reconnect while old status callback is pending');
  await waitFor(() => sockets.length === 2);
  await newStatusStarted.promise;
  releaseOldStatus.resolve();
  await delay(100);
  assert.equal(startedResolved, false, 'late old auth_ok must not resolve the replacement connection startup');
  assert.deepEqual(seenStatuses, [], 'neither pending status callback may publish before the new callback completes');
  releaseNewStatus.resolve();
  await started;
  assert.equal(channel.connectionEpoch, 2);
  assert.deepEqual(seenStatuses, ['new-status']);
  await delay(100);
  assert.deepEqual(seenStatuses, ['new-status'], 'late old status callback must not publish after reconnect');
});
