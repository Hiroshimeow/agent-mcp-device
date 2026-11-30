import test from 'node:test';
import assert from 'node:assert/strict';
import { runObservedToolCall, observedRequestContext } from '../scripts/observed-tool-call.mjs';
import { InMemoryTransport, Server } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/client';

function harness() {
  const events = [];
  const usageStore = {
    startSessionToolCall(value) { events.push(['start', value]); return { callId: 7, accountId: 'account-a', activitySessionId: 'activity-a' }; },
    finishSessionToolCall(handle, outcome) { events.push(['finish', handle, outcome]); return true; }
  };
  const buildMetric = value => ({ ...value, success: !value.error && value.result?.isError !== true, error: value.error ? 'exception' : (value.result?.isError === true ? 'tool-error' : null) });
  const recordMetric = (metric, startedAt) => events.push(['metric', metric, startedAt]);
  return { events, usageStore, buildMetric, recordMetric };
}

test('SDK server handler metadata is adapted without inventing stateless session IDs', async t => {
  for (const sessionId of ['legacy-sdk-session', undefined]) {
    const server = new Server({ name: 'observer-integration', version: '1' }, { capabilities: { tools: {} } });
    const client = new Client({ name: 'observer-client', version: '1' }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    serverTransport.sessionId = sessionId;
    const h = harness();
    server.setRequestHandler('tools/call', async (request, extra = {}) => {
      const context = observedRequestContext({
        accountId: 'account-a', activitySessionId: 'activity-a', callerCategory: 'oauth'
      }, extra);
      return await runObservedToolCall({
        request, context, usageStore: h.usageStore, buildMetric: h.buildMetric,
        recordMetric: h.recordMetric, dispatch: async () => ({ content: [{ type: 'text', text: 'ok' }] })
      });
    });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      await client.callTool({ name: 'probe', arguments: {} }).catch(() => {});
    } finally {
      await client.close();
      await server.close();
    }
    assert.equal(h.events[0][0], 'start');
    assert.equal(h.events[0][1].mcpSessionId, sessionId || null);
    assert.equal(h.events[0][1].requestId, null);
    assert.equal(observedRequestContext({}, { requestId: 42 }).requestId, 42);
    assert.equal(h.events.at(-1)[0], 'finish');
  }
});

test('observed calls expose pending before delayed dispatch and preserve trusted request metadata', async () => {
  const h = harness();
  let release;
  const work = runObservedToolCall({
    request: { params: { name: 'read_text_file', arguments: { device_id: 'device-a' } } },
    context: { accountId: 'account-a', activitySessionId: 'activity-a', mcpSessionId: 'mcp-a', requestId: 42, callerCategory: 'oauth' },
    usageStore: h.usageStore, buildMetric: h.buildMetric, recordMetric: h.recordMetric,
    dispatch: () => new Promise(resolve => { release = resolve; })
  });
  await Promise.resolve();
  assert.equal(h.events[0][0], 'start');
  assert.equal(h.events[0][1].requestId, 42);
  assert.equal(h.events[0][1].mcpSessionId, 'mcp-a');
  assert.equal(h.events.some(event => event[0] === 'finish'), false);
  release({ content: [{ type: 'text', text: 'ok' }] });
  await work;
  assert.equal(h.events.at(-1)[0], 'finish');
  assert.deepEqual(h.events.at(-1)[2], { success: true, timeout: false, interrupted: false });
});

test('returned isError, thrown errors, and explicit timeouts settle distinctly', async () => {
  for (const scenario of [
    { dispatch: async () => ({ isError: true }), shouldReject: false, expected: { success: false, timeout: false, interrupted: false } },
    { dispatch: async () => { const error = new Error('remote failure'); error.code = 'REMOTE_DEVICE_ERROR'; throw error; }, shouldReject: true, expected: { success: false, timeout: false, interrupted: false } },
    { dispatch: async () => { const error = new Error('request deadline'); error.code = 'DEVICE_REQUEST_TIMEOUT'; throw error; }, shouldReject: true, expected: { success: false, timeout: true, interrupted: false } }
  ]) {
    const h = harness();
    if (!scenario.shouldReject) await runObservedToolCall({ request: { params: { name: 'tool' } }, context: { accountId: 'account-a', activitySessionId: 'activity-a' }, usageStore: h.usageStore, buildMetric: h.buildMetric, recordMetric: h.recordMetric, dispatch: scenario.dispatch });
    else await assert.rejects(runObservedToolCall({ request: { params: { name: 'tool' } }, context: { accountId: 'account-a', activitySessionId: 'activity-a' }, usageStore: h.usageStore, buildMetric: h.buildMetric, recordMetric: h.recordMetric, dispatch: scenario.dispatch }));
    assert.deepEqual(h.events.at(-1)[2], scenario.expected);
  }
});

test('AbortSignal cancellation settles interrupted and late dispatch completion cannot resettle', async () => {
  const h = harness();
  const controller = new AbortController();
  let release;
  const work = runObservedToolCall({
    request: { params: { name: 'tool' } },
    context: { accountId: 'account-a', activitySessionId: 'activity-a', signal: controller.signal },
    usageStore: h.usageStore, buildMetric: h.buildMetric, recordMetric: h.recordMetric,
    dispatch: () => new Promise(resolve => { release = resolve; })
  });
  await Promise.resolve();
  controller.abort();
  await work.catch(error => assert.equal(error.code, 'REQUEST_CANCELLED'));
  const metric = h.events.find(event => event[0] === 'metric')[1];
  assert.equal(metric.success, false);
  assert.equal(metric.error, 'exception');
  assert.deepEqual(h.events.filter(event => event[0] === 'finish').map(event => event[2]), [
    { interrupted: true }
  ]);
  // The underlying dispatch deliberately ignores AbortSignal and resolves late.
  // Its result is consumed by Promise.race and cannot become a success metric.
  release({ content: [] });
  await Promise.resolve();
  assert.equal(h.events.filter(event => event[0] === 'metric').length, 1);
  assert.equal(h.events.filter(event => event[0] === 'finish').length, 1);
});
