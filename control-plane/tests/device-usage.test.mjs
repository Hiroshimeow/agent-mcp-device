import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createDeviceUsageStore } from '../scripts/device-usage.mjs';

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-device-usage-'));
  const dbPath = path.join(dir, 'devices.sqlite');
  let now = 1_700_000_000_000;
  const store = createDeviceUsageStore({ dbPath, now: () => now });
  return { dir, dbPath, store, tick: () => { now += 1000; } };
}

test('device usage persists metadata-only connection, call, byte, and error counters', () => {
  const f = fixture();
  try {
    f.store.recordConnection('usage-device', { reconnect: false });
    f.tick();
    f.store.recordConnection('usage-device', { reconnect: true });
    f.store.recordToolStarted('usage-device', 123);
    f.store.recordToolSucceeded('usage-device', 456);
    f.store.recordToolStarted('usage-device', 25);
    f.store.recordToolFailed('usage-device', 12, 'DEVICE_TEST_ERROR');

    const usage = f.store.get('usage-device');
    assert.deepEqual(usage, {
      connections: 2,
      reconnects: 1,
      toolCallsStarted: 2,
      toolCallsSucceeded: 1,
      toolCallsFailed: 1,
      requestBytes: 148,
      responseBytes: 468,
      lastSeenAt: 1_700_000_001_000,
      lastErrorCode: 'DEVICE_TEST_ERROR'
    });
    assert.equal(JSON.stringify(usage).includes('payload'), false);
    f.store.close();

    const reopened = createDeviceUsageStore({ dbPath: f.dbPath, now: () => 1_700_000_002_000 });
    assert.deepEqual(reopened.get('usage-device'), usage);
    reopened.close();
  } finally {
    try { f.store.close(); } catch {}
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('session activity tracks exact pending counts, bounded details, ownership, and session end', () => {
  const f = fixture();
  try {
    f.store.openActivitySession({ activitySessionId: 'activity-pending', accountId: 'account-a', clientId: 'client-a' });
    const handles = Array.from({ length: 25 }, (_, index) => f.store.startSessionToolCall({
      accountId: 'account-a', activitySessionId: 'activity-pending', mcpSessionId: 'mcp-a',
      requestId: index, tool: 'shell_execute', deviceId: 'device-a', startedAt: 1_700_000_000_000 + index
    }));
    assert.ok(handles.every(Boolean));
    const pending = f.store.getSessionToolActivity('account-a', 'activity-pending');
    assert.equal(pending.activeCount, 25);
    assert.equal(pending.calls.length, 20);
    assert.equal(pending.calls[0].requestId, '24');
    assert.equal(f.store.getSessionToolActivity('account-b', 'activity-pending').activeCount, 0);
    assert.equal(f.store.finishSessionToolCall(handles[24], { success: true }), true);
    assert.equal(f.store.finishSessionToolCall(handles[24], { success: true }), false);
    assert.equal(f.store.getSessionToolActivity('account-a', 'activity-pending').activeCount, 24);
    f.store.endActivitySession({ activitySessionId: 'activity-pending', accountId: 'account-a' });
    assert.equal(f.store.finishSessionToolCall(handles[0], { success: true }), false);
    assert.equal(f.store.getSessionToolActivity('account-a', 'activity-pending').activeCount, 0);
    assert.equal(f.store.getSessionToolActivity('account-a', 'activity-pending').calls.length, 0);
  } finally {
    try { f.store.close(); } catch {}
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('restart marks pending activity interrupted at recovery time and out-of-order completion preserves invocation time', () => {
  const f = fixture();
  try {
    f.store.openActivitySession({ activitySessionId: 'activity-restart', accountId: 'account-a', clientId: 'client-a' });
    const first = f.store.startSessionToolCall({ accountId: 'account-a', activitySessionId: 'activity-restart', tool: 'first', startedAt: 1_700_000_000_100 });
    const second = f.store.startSessionToolCall({ accountId: 'account-a', activitySessionId: 'activity-restart', tool: 'second', startedAt: 1_700_000_000_200 });
    f.tick();
    assert.equal(f.store.finishSessionToolCall(second, { success: true }), true);
    f.tick();
    assert.equal(f.store.finishSessionToolCall(first, { success: true }), true);
    const beforeRestart = f.store.getSessionToolActivity('account-a', 'activity-restart');
    assert.equal(beforeRestart.lastToolAt, 1_700_000_000_200);
    assert.equal(beforeRestart.calls[0].startedAt, 1_700_000_000_200);
    assert.equal(beforeRestart.calls[1].startedAt, 1_700_000_000_100);
    assert.equal(beforeRestart.calls[1].finishedAt, 1_700_000_002_000);
    const pending = f.store.startSessionToolCall({ accountId: 'account-a', activitySessionId: 'activity-restart', tool: 'pending', startedAt: 1_700_000_002_000 });
    assert.ok(pending);
    f.store.close();
    const recovered = createDeviceUsageStore({ dbPath: f.dbPath, now: () => 1_700_000_010_000 });
    try {
      const afterRestart = recovered.getSessionToolActivity('account-a', 'activity-restart');
      assert.equal(afterRestart.activeCount, 0);
      assert.equal(afterRestart.calls[0].outcome, 'interrupted');
      assert.equal(afterRestart.calls[0].finishedAt, 1_700_000_010_000);
    } finally { recovered.close(); }
  } finally {
    try { f.store.close(); } catch {}
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('P02 D05 exact invocation timestamps survive out-of-order completion [100,200] -> [300,250]', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p02-d05-'));
  const dbPath = path.join(dir, 'gateway.sqlite');
  let now = 100;
  const store = createDeviceUsageStore({ dbPath, now: () => now });
  try {
    store.openActivitySession({ activitySessionId: 'd05-session', accountId: 'account-a', clientId: 'd05-client' });
    const first = store.startSessionToolCall({ accountId: 'account-a', activitySessionId: 'd05-session', tool: 'read_text_file', deviceId: 'd0', startedAt: 100 });
    const second = store.startSessionToolCall({ accountId: 'account-a', activitySessionId: 'd05-session', tool: 'shell_execute', deviceId: 'd1', startedAt: 200 });
    now = 300;
    assert.equal(store.finishSessionToolCall(second, { success: true }), true);
    now = 250;
    assert.equal(store.finishSessionToolCall(first, { success: true }), true);
    const activity = store.getSessionToolActivity('account-a', 'd05-session');
    assert.equal(activity.lastToolAt, 200);
    assert.deepEqual(activity.calls.map(call => call.startedAt), [200, 100]);
    assert.deepEqual(activity.calls.map(call => call.finishedAt), [300, 250]);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('P02 D06 exact restart converts one pending session call to interrupted at recovery time', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p02-d06-'));
  const dbPath = path.join(dir, 'gateway.sqlite');
  let now = 400;
  const first = createDeviceUsageStore({ dbPath, now: () => now });
  first.openActivitySession({ activitySessionId: 'session-0000', accountId: 'account-a', clientId: 'd06-client' });
  const handle = first.startSessionToolCall({ accountId: 'account-a', activitySessionId: 'session-0000', tool: 'read_text_file', deviceId: 'd0', startedAt: 400 });
  assert.ok(handle);
  assert.equal(first.getSessionToolActivity('account-a', 'session-0000').activeCount, 1);
  first.close();
  now = 500;
  const recovered = createDeviceUsageStore({ dbPath, now: () => now });
  try {
    const activity = recovered.getSessionToolActivity('account-a', 'session-0000');
    assert.equal(activity.activeCount, 0);
    assert.equal(activity.calls.length, 1);
    assert.equal(activity.calls[0].outcome, 'interrupted');
    assert.equal(activity.calls[0].finishedAt, 500);
  } finally { recovered.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
test('dashboard usage uses latest tool call for last seen and supports per-session OAuth labels', () => {
  const f = fixture();
  try {
    f.store.openActivitySession({ activitySessionId: 'session-1', accountId: 'account-1', clientId: 'chatgpt-client' });
    f.store.recordToolCall({
      accountId: 'account-1', activitySessionId: 'session-1', deviceId: 'device-1', tool: 'read_text_file',
      durationMs: 1, success: true, inputBytes: 10, outputBytes: 20, callerCategory: 'oauth'
    });
    const toolSeenAt = 1_700_000_000_000;
    f.tick();
    f.store.recordConnection('device-1', { reconnect: true });
    f.tick();
    f.store.touch('device-1');

    assert.equal(f.store.getDeviceUsageForAccount('account-1')[0].lastSeenAt, toolSeenAt);
    const renamed = f.store.renameActivitySession({ activitySessionId: 'session-1', accountId: 'account-1', displayName: 'ChatGPT office' });
    assert.equal(renamed.displayName, 'ChatGPT office');
    assert.equal(f.store.listActivitySessions('account-1')[0].displayName, 'ChatGPT office');
    assert.throws(
      () => f.store.renameActivitySession({ activitySessionId: 'session-1', accountId: 'account-2', displayName: 'stolen' }),
      /not found/i
    );
  } finally {
    try { f.store.close(); } catch {}
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});
