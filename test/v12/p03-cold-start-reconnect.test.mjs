import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';

const repo = process.env.P03_REPO || path.resolve(import.meta.dirname, '../..');
const imp = rel => import(pathToFileURL(path.join(repo, rel)).href);
const { GatewayDeviceChannel } = await imp('dist/device/gateway-channel.js');
const { GatewayDeviceIdentity } = await imp('dist/device/gateway-identity.js');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function reservePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function createEnrolledIdentity(root) {
  const identity = new GatewayDeviceIdentity(path.join(root, 'identity.json'));
  await identity.loadOrCreate();
  await identity.markEnrolled();
  return identity;
}

function authenticateConnections(server, { onConnection } = {}) {
  let connections = 0;
  server.on('connection', ws => {
    connections += 1;
    const current = connections;
    ws.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'auth_hello') {
        if (onConnection) onConnection({ ws, message, connection: current });
        else ws.send(JSON.stringify({
          protocol_version: 1,
          type: 'auth_challenge',
          device_id: message.device_id,
          payload: { nonce: 'cold-start-' + current }
        }));
      } else if (message.type === 'auth_response') {
        ws.send(JSON.stringify({
          protocol_version: 1,
          type: 'auth_ok',
          device_id: message.device_id,
          connection_epoch: current,
          payload: { accepted: true }
        }));
      }
    });
  });
  return () => connections;
}

async function closeServer(server) {
  if (!server) return;
  for (const client of server.clients) client.terminate();
  await new Promise(resolve => server.close(() => resolve()));
}

test('D009-024 retries a transient cold-start TCP failure and authenticates once after recovery', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'p03-cold-retry-'));
  const port = await reservePort();
  const identity = await createEnrolledIdentity(root);
  let server;
  const channel = new GatewayDeviceChannel({
    gatewayUrl: `ws://127.0.0.1:${port}/device`,
    identity,
    adapter: { async call() { return {}; } },
    connectTimeoutMs: 500
  });
  t.after(async () => {
    await channel.stop();
    await closeServer(server);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });

  const started = channel.start();
  const startedOutcome = started.then(() => ({ ok: true }), error => ({ error }));
  await delay(150); // The first connection is refused while no listener exists.
  server = new WebSocketServer({ port, host: '127.0.0.1' });
  await once(server, 'listening');
  const connections = authenticateConnections(server);

  const outcome = await Promise.race([
    startedOutcome,
    delay(6000).then(() => { throw new Error('cold-start retry did not authenticate after server recovery'); })
  ]);
  assert.equal(outcome.error, undefined, outcome.error?.message);
  await delay(1300);
  assert.equal(connections(), 1, 'one retry owner must establish exactly one recovered connection');
  await delay(1300);
  assert.equal(connections(), 1, 'one retry owner should establish one connection, not schedule duplicates');
});

test('D009-024 terminal authentication rejection does not retry', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'p03-terminal-auth-'));
  const identity = await createEnrolledIdentity(root);
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening');
  const port = server.address().port;
  let connections = 0;
  server.on('connection', ws => {
    connections += 1;
    ws.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'auth_hello') {
        ws.send(JSON.stringify({
          protocol_version: 1,
          type: 'auth_challenge',
          device_id: message.device_id,
          payload: { nonce: 'terminal-auth' }
        }));
      } else if (message.type === 'auth_response') {
        ws.close(4003, 'invalid authentication response');
      }
    });
  });
  const channel = new GatewayDeviceChannel({
    gatewayUrl: `ws://127.0.0.1:${port}/device`,
    identity,
    adapter: { async call() { return {}; } },
    connectTimeoutMs: 500
  });
  t.after(async () => {
    await channel.stop();
    await closeServer(server);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });

  await assert.rejects(channel.start(), error => error?.code === 'GATEWAY_AUTH_REJECTED');
  await delay(1200);
  assert.equal(connections, 1);
});

test('D009-024 protocol failure after authentication remains terminal despite the resulting socket close', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'p03-terminal-protocol-'));
  const identity = await createEnrolledIdentity(root);
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening');
  const port = server.address().port;
  let connections = 0;
  server.on('connection', ws => {
    connections += 1;
    ws.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'auth_hello') {
        ws.send(JSON.stringify({
          protocol_version: 1,
          type: 'auth_challenge',
          device_id: message.device_id,
          payload: { nonce: 'terminal-protocol' }
        }));
      } else if (message.type === 'auth_response') {
        ws.send(JSON.stringify({
          protocol_version: 1,
          type: 'auth_ok',
          device_id: message.device_id,
          connection_epoch: 1,
          payload: { accepted: true }
        }));
        setTimeout(() => {
          if (ws.readyState === 1) ws.send(JSON.stringify({
            protocol_version: 99,
            type: 'status_snapshot',
            device_id: message.device_id,
            connection_epoch: 1,
            payload: {}
          }));
        }, 20);
      }
    });
  });
  const channel = new GatewayDeviceChannel({
    gatewayUrl: `ws://127.0.0.1:${port}/device`,
    identity,
    adapter: { async call() { return {}; } },
    connectTimeoutMs: 500
  });
  t.after(async () => {
    await channel.stop();
    await closeServer(server);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });

  await channel.start();
  await delay(1200);
  assert.equal(connections, 1, 'a protocol violation must not be reclassified as a retryable 1006 close');
});

test('D009-024 daemon retries beyond the first failure with capped jitter and observable retry status', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'p03-daemon-retry-status-'));
  const port = await reservePort();
  const identity = await createEnrolledIdentity(root);
  const retryEvents = [];
  const channel = new GatewayDeviceChannel({
    gatewayUrl: `ws://127.0.0.1:${port}/device`,
    identity,
    adapter: { async call() { return {}; } },
    connectTimeoutMs: 500,
    onConnectionRetry: event => retryEvents.push(event)
  });
  t.after(async () => {
    await channel.stop();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });

  const startedOutcome = channel.start().then(() => ({ ok: true }), error => ({ error }));
  const deadline = Date.now() + 6500;
  while (retryEvents.length < 2 && Date.now() < deadline) await delay(50);
  assert.equal(retryEvents.length >= 2, true, 'daemon should keep retrying after multiple transient cold-start failures');
  assert.deepEqual(Object.keys(retryEvents[0]).sort(), ['attempt', 'delayMs', 'errorCode']);
  assert.equal(retryEvents[0].attempt, 1);
  assert.equal(retryEvents[0].errorCode, 'ECONNREFUSED');
  assert.ok(retryEvents[0].delayMs >= 800 && retryEvents[0].delayMs <= 1200);
  assert.equal(retryEvents[1].attempt, 2);
  assert.equal(retryEvents[1].errorCode, 'ECONNREFUSED');
  assert.ok(retryEvents[1].delayMs >= 1600 && retryEvents[1].delayMs <= 2400);
  await channel.stop();
  const outcome = await startedOutcome;
  assert.equal(outcome.error, undefined, outcome.error?.message);
});

test('D009-024 stop cancels a pending cold-start retry', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'p03-stop-retry-'));
  const port = await reservePort();
  const identity = await createEnrolledIdentity(root);
  const channel = new GatewayDeviceChannel({
    gatewayUrl: `ws://127.0.0.1:${port}/device`,
    identity,
    adapter: { async call() { return {}; } },
    connectTimeoutMs: 500
  });
  let server;
  t.after(async () => {
    await channel.stop();
    await closeServer(server);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });

  const started = channel.start();
  const startedOutcome = started.then(() => ({ ok: true }), error => ({ error }));
  await delay(150);
  await channel.stop();
  const outcome = await startedOutcome;
  assert.equal(outcome.error, undefined, outcome.error?.message);
  await delay(1300);

  server = new WebSocketServer({ port, host: '127.0.0.1' });
  await once(server, 'listening');
  let connections = 0;
  server.on('connection', () => { connections += 1; });
  await delay(1300);
  assert.equal(connections, 0, 'stop must prevent all future retry attempts');
});
