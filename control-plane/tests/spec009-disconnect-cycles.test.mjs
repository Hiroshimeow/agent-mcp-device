import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { createDeviceBroker } from '../scripts/device-broker.mjs';

test('100 dispatched mutation disconnects remain ambiguous and are never replayed', { timeout: 30000 }, async () => {
  const server = http.createServer((_req, res) => res.end('ok'));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spec009-cycles-'));
  const effectFile = path.join(root, 'effects.txt');
  const broker = createDeviceBroker({ enrollmentToken: 'cycle-fixture', requestTimeoutMs: 2000 });
  broker.attach(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let active;
  let effects = 0;
  const waitFor = async predicate => {
    const until = Date.now() + 2000;
    while (!predicate()) {
      if (Date.now() >= until) throw new Error('fixture condition timed out');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  try {
    for (let cycle = 1; cycle <= 100; cycle++) {
      active = new WebSocket(`ws://127.0.0.1:${server.address().port}/device`, { headers: { authorization: 'Bearer cycle-fixture' } });
      active.on('message', async raw => {
        const message = JSON.parse(raw.toString());
        if (message.type === 'tool_call') {
          await fs.appendFile(effectFile, `${message.payload.arguments.content}\n`);
          effects++;
          active.terminate();
        }
      });
      await new Promise((resolve, reject) => { active.once('open', resolve); active.once('error', reject); });
      active.send(JSON.stringify({ protocol_version: 1, type: 'hello', device_id: 'cycle-device', timestamp: Date.now(), payload: { agent_version: 'test', capabilities: ['write_file'] } }));
      await waitFor(() => broker.listDevices()[0]?.online === true && broker.listDevices()[0]?.connectionEpoch === cycle);
      await assert.rejects(broker.callDevice({ deviceId: 'cycle-device', tool: 'write_file', arguments: { content: `cycle-${cycle}` } }), error => error.dispatchState === 'ambiguous' && error.retrySafe === false);
      assert.equal(effects, cycle, `cycle ${cycle} must produce exactly one effect`);
    }
    assert.equal(effects, 100);
    const lines = (await fs.readFile(effectFile, 'utf8')).trim().split('\n');
    assert.deepEqual(lines, Array.from({ length: 100 }, (_, index) => `cycle-${index + 1}`));
  } finally {
    active?.terminate();
    await broker.shutdown();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
});
