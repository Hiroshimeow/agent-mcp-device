import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { createDeviceStore } from '../scripts/device-store.mjs';
import { createDeviceUsageStore } from '../scripts/device-usage.mjs';

function publicKeyPem() {
  return generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
}

test('device revoke atomically deletes session activity and rollback preserves it', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-store-activity-forget-'));
  const dbPath = path.join(dir, 'gateway.sqlite');
  const device = createDeviceStore({ dbPath });
  const usage = createDeviceUsageStore({ dbPath });
  t.after(() => {
    try { device.close(); } catch {}
    try { usage.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  device.enroll({ deviceId: 'forget-device', publicKeyPem: publicKeyPem(), ownerAccountId: 'account-a' });
  usage.openActivitySession({ activitySessionId: 'forget-session', accountId: 'account-a', clientId: 'client-a' });
  const handle = usage.startSessionToolCall({
    accountId: 'account-a', activitySessionId: 'forget-session',
    tool: 'read_text_file', deviceId: 'forget-device', startedAt: Date.now()
  });
  usage.recordDeviceStatus('forget-device', { accountId: 'account-a', status: 'offline' });

  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TRIGGER force_forget_rollback BEFORE DELETE ON device_status_events BEGIN SELECT RAISE(ABORT, 'forced rollback'); END;");
  assert.throws(() => device.revoke('forget-device'), /forced rollback/);
  assert.ok(device.get('forget-device'));
  assert.equal(usage.getSessionToolActivity('account-a', 'forget-session').activeCount, 1);

  db.exec("DROP TRIGGER force_forget_rollback");
  db.close();
  assert.ok(device.revoke('forget-device'));
  assert.equal(device.get('forget-device'), null);
  assert.equal(usage.getSessionToolActivity('account-a', 'forget-session').activeCount, 0);
  assert.equal(usage.finishSessionToolCall(handle, { success: true }), false);
  const verify = new DatabaseSync(dbPath);
  assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM session_tool_activity WHERE device_id = ?').get('forget-device').count, 0);
  verify.close();
});

test('device revoke hard-forgets legacy-only sessions and retains mixed legacy/new history atomically', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-store-legacy-forget-'));
  const dbPath = path.join(dir, 'gateway.sqlite');
  const device = createDeviceStore({ dbPath });
  const usage = createDeviceUsageStore({ dbPath });
  t.after(() => { try { device.close(); } catch {} try { usage.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  device.enroll({ deviceId: 'legacy-d0', publicKeyPem: publicKeyPem(), ownerAccountId: 'account-a' });
  device.enroll({ deviceId: 'legacy-d1', publicKeyPem: publicKeyPem(), ownerAccountId: 'account-a' });
  usage.openActivitySession({ activitySessionId: 'legacy-only', accountId: 'account-a', clientId: 'legacy-client-d0' });
  usage.recordToolCall({ accountId: 'account-a', activitySessionId: 'legacy-only', deviceId: 'legacy-d0', tool: 'read_text_file', success: true });
  usage.openActivitySession({ activitySessionId: 'legacy-mixed', accountId: 'account-a', clientId: 'legacy-client-mixed' });
  usage.recordToolCall({ accountId: 'account-a', activitySessionId: 'legacy-mixed', deviceId: 'legacy-d0', tool: 'read_text_file', success: true });
  usage.recordToolCall({ accountId: 'account-a', activitySessionId: 'legacy-mixed', deviceId: 'legacy-d1', tool: 'shell_execute', success: true });
  usage.startSessionToolCall({ accountId: 'account-a', activitySessionId: 'legacy-mixed', deviceId: null, tool: 'load_skill', startedAt: Date.now() });
  usage.openActivitySession({ activitySessionId: 'legacy-new-mixed', accountId: 'account-a', clientId: 'legacy-client-new-mixed' });
  usage.recordToolCall({ accountId: 'account-a', activitySessionId: 'legacy-new-mixed', deviceId: 'legacy-d0', tool: 'read_text_file', success: true });
  usage.startSessionToolCall({ accountId: 'account-a', activitySessionId: 'legacy-new-mixed', deviceId: null, tool: 'load_skill', startedAt: Date.now() });
  usage.recordDeviceStatus('legacy-d0', { accountId: 'account-a', status: 'offline' });
  const verify = new DatabaseSync(dbPath);
  const count = (sql, ...args) => Number(verify.prepare(sql).get(...args).count);
  assert.equal(count('SELECT COUNT(*) AS count FROM activity_sessions WHERE activity_session_id = ?', 'legacy-only'), 1);
  assert.equal(count('SELECT COUNT(*) AS count FROM tool_call_events WHERE activity_session_id = ?', 'legacy-only'), 1);
  const rollback = verify.prepare("CREATE TRIGGER force_legacy_forget_rollback BEFORE DELETE ON device_status_events BEGIN SELECT RAISE(ABORT, 'forced legacy rollback'); END");
  rollback.run();
  assert.throws(() => device.revoke('legacy-d0'), /forced legacy rollback/);
  assert.ok(device.get('legacy-d0'));
  assert.equal(count('SELECT COUNT(*) AS count FROM activity_sessions WHERE activity_session_id = ?', 'legacy-only'), 1);
  assert.equal(count('SELECT COUNT(*) AS count FROM tool_call_events WHERE activity_session_id = ?', 'legacy-only'), 1);
  assert.equal(count('SELECT COUNT(*) AS count FROM tool_call_events WHERE activity_session_id = ? AND device_id = ?', 'legacy-mixed', 'legacy-d0'), 1);
  verify.exec('DROP TRIGGER force_legacy_forget_rollback');
  assert.ok(device.revoke('legacy-d0'));
  assert.equal(device.get('legacy-d0'), null);
  assert.equal(count('SELECT COUNT(*) AS count FROM activity_sessions WHERE activity_session_id = ?', 'legacy-only'), 0);
  assert.equal(count('SELECT COUNT(*) AS count FROM tool_call_events WHERE activity_session_id = ?', 'legacy-only'), 0);
  assert.equal(count('SELECT COUNT(*) AS count FROM activity_sessions WHERE activity_session_id = ?', 'legacy-mixed'), 1);
  assert.equal(count('SELECT COUNT(*) AS count FROM tool_call_events WHERE activity_session_id = ? AND device_id = ?', 'legacy-mixed', 'legacy-d0'), 0);
  assert.equal(count('SELECT COUNT(*) AS count FROM tool_call_events WHERE activity_session_id = ? AND device_id = ?', 'legacy-mixed', 'legacy-d1'), 1);
  assert.equal(count('SELECT COUNT(*) AS count FROM session_tool_activity WHERE activity_session_id = ? AND device_id IS NULL', 'legacy-mixed'), 1);
  assert.equal(count('SELECT COUNT(*) AS count FROM activity_sessions WHERE activity_session_id = ?', 'legacy-new-mixed'), 1);
  assert.equal(count('SELECT COUNT(*) AS count FROM tool_call_events WHERE activity_session_id = ? AND device_id = ?', 'legacy-new-mixed', 'legacy-d0'), 0);
  assert.equal(count('SELECT COUNT(*) AS count FROM session_tool_activity WHERE activity_session_id = ? AND device_id IS NULL', 'legacy-new-mixed'), 1);
  verify.close();
});
test('P02 D10 forgets session-0000 product rows and rolls back only a synthetic snapshot', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p02-d10-'));
  const dbPath = path.join(dir, 'gateway.sqlite');
  const device = createDeviceStore({ dbPath });
  const usage = createDeviceUsageStore({ dbPath });
  t.after(() => { try { device.close(); } catch {} try { usage.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  device.enroll({ deviceId: 'd0', publicKeyPem: publicKeyPem(), ownerAccountId: 'account-a' });
  device.enroll({ deviceId: 'd1', publicKeyPem: publicKeyPem(), ownerAccountId: 'account-a' });
  usage.openActivitySession({ activitySessionId: 'session-0000', accountId: 'account-a', clientId: 'd10-client-d0' });
  usage.startSessionToolCall({ accountId: 'account-a', activitySessionId: 'session-0000', tool: 'read_text_file', deviceId: 'd0', startedAt: 1795908756420 });
  usage.openActivitySession({ activitySessionId: 'session-0001', accountId: 'account-a', clientId: 'd10-client-d1' });
  usage.startSessionToolCall({ accountId: 'account-a', activitySessionId: 'session-0001', tool: 'shell_execute', deviceId: 'd1', startedAt: 1795908756421 });
  usage.openActivitySession({ activitySessionId: 'session-0002', accountId: 'account-a', clientId: 'd10-client-mixed' });
  usage.startSessionToolCall({ accountId: 'account-a', activitySessionId: 'session-0002', tool: 'read_text_file', deviceId: 'd0', startedAt: 1795908756422 });
  usage.startSessionToolCall({ accountId: 'account-a', activitySessionId: 'session-0002', tool: 'shell_execute', deviceId: 'd1', startedAt: 1795908756423 });
  usage.startSessionToolCall({ accountId: 'account-a', activitySessionId: 'session-0002', tool: 'load_skill', deviceId: null, startedAt: 1795908756424 });
  usage.recordDeviceStatus('d0', { accountId: 'account-a', status: 'online', connectionEpoch: 1 });
  usage.recordDeviceStatus('d1', { accountId: 'account-a', status: 'online', connectionEpoch: 1 });
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TRIGGER p02_synthetic_rollback BEFORE DELETE ON device_status_events BEGIN SELECT RAISE(ABORT, 'synthetic snapshot rollback'); END;");
  assert.throws(() => device.revoke('d0'), /synthetic snapshot rollback/);
  assert.ok(device.get('d0'));
  assert.equal(usage.getSessionToolActivity('account-a', 'session-0000').calls.length, 1);
  assert.equal(usage.getSessionToolActivity('account-a', 'session-0001').calls.length, 1);
  assert.equal(usage.getSessionToolActivity('account-a', 'session-0002').calls.length, 3);
  assert.deepEqual(usage.listActivitySessionsPage('account-a', { pageSize: 10 }).items.map(item => item.activitySessionId).sort(), ['session-0000', 'session-0001', 'session-0002']);
  db.exec('DROP TRIGGER p02_synthetic_rollback');
  db.close();
  assert.ok(device.revoke('d0'));
  assert.equal(device.get('d0'), null);
  const forgottenSession = usage.getSessionToolActivity('account-a', 'session-0000');
  assert.equal(forgottenSession.calls.length, 0);
  assert.equal(forgottenSession.activeCount, 0);
  const unrelatedSession = usage.getSessionToolActivity('account-a', 'session-0001');
  assert.deepEqual(unrelatedSession.calls.map(call => call.deviceId), ['d1']);
  const mixedSession = usage.getSessionToolActivity('account-a', 'session-0002');
  assert.deepEqual(mixedSession.calls.map(call => call.deviceId), [null, 'd1']);
  const page = usage.listActivitySessionsPage('account-a', { pageSize: 10 });
  assert.equal(page.total, 2);
  assert.deepEqual(page.items.map(item => item.activitySessionId).sort(), ['session-0001', 'session-0002']);
  const verify = new DatabaseSync(dbPath);
  assert.equal(Number(verify.prepare('SELECT COUNT(*) AS count FROM activity_sessions WHERE activity_session_id = ?').get('session-0000').count), 0);
  assert.equal(Number(verify.prepare('SELECT COUNT(*) AS count FROM session_tool_activity WHERE activity_session_id = ?').get('session-0000').count), 0);
  assert.equal(Number(verify.prepare('SELECT COUNT(*) AS count FROM session_tool_activity WHERE activity_session_id = ? AND device_id = ?').get('session-0001', 'd1').count), 1);
  assert.equal(Number(verify.prepare('SELECT COUNT(*) AS count FROM session_tool_activity WHERE activity_session_id = ? AND device_id = ?').get('session-0002', 'd0').count), 0);
  assert.equal(Number(verify.prepare('SELECT COUNT(*) AS count FROM session_tool_activity WHERE activity_session_id = ? AND device_id = ?').get('session-0002', 'd1').count), 1);
  assert.equal(Number(verify.prepare('SELECT COUNT(*) AS count FROM session_tool_activity WHERE activity_session_id = ? AND device_id IS NULL').get('session-0002').count), 1);
  verify.close();
});
test('device store persists enrolled identities across reopen and hard-forgets on revoke', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-store-'));
  const dbPath = path.join(dir, 'devices.sqlite');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const key = publicKeyPem();
  const first = createDeviceStore({ dbPath });
  first.enroll({ deviceId: 'device-1', publicKeyPem: key });
  assert.equal(first.get('device-1').revokedAt, null);
  assert.equal(first.list().length, 1);
  first.close();

  const second = createDeviceStore({ dbPath });
  const restored = second.get('device-1');
  assert.equal(restored.deviceId, 'device-1');
  assert.equal(restored.publicKeyPem, key);
  const forgotten = second.revoke('device-1');
  assert.equal(forgotten.deviceId, 'device-1');
  assert.ok(forgotten.forgottenAt);
  assert.equal(second.get('device-1'), null);
  assert.equal(second.list().length, 0);
  second.close();
});

test('device store persists bounded machine metadata independently from friendly name', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-store-metadata-'));
  const dbPath = path.join(dir, 'devices.sqlite');
  const store = createDeviceStore({ dbPath });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  store.enroll({
    deviceId: 'g8-a1b2c3d4',
    publicKeyPem: publicKeyPem(),
    deviceName: 'Linux Build Box',
    hostname: 'g8',
    platform: 'linux',
    arch: 'x64',
    pathStyle: 'posix',
    agentVersion: '1.2.3'
  });
  const stored = store.get('g8-a1b2c3d4');
  assert.equal(stored.deviceName, 'Linux Build Box');
  assert.equal(stored.hostname, 'g8');
  assert.equal(stored.platform, 'linux');
  assert.equal(stored.arch, 'x64');
  assert.equal(stored.pathStyle, 'posix');
  assert.equal(stored.agentVersion, '1.2.3');
  store.updateMetadata({ deviceId: 'g8-a1b2c3d4', agentVersion: '1.2.4' });
  assert.equal(store.get('g8-a1b2c3d4').agentVersion, '1.2.4');
});

test('device store refuses silent public-key replacement', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-store-'));
  const dbPath = path.join(dir, 'devices.sqlite');

  const store = createDeviceStore({ dbPath });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  store.enroll({ deviceId: 'g8-1', publicKeyPem: publicKeyPem() });
  assert.throws(
    () => store.enroll({ deviceId: 'g8-1', publicKeyPem: publicKeyPem() }),
    /already enrolled/i
  );
});

test('device store explicitly rotates the key of an active device atomically', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-store-'));
  const dbPath = path.join(dir, 'devices.sqlite');
  const times = ['2026-09-13T00:00:00.000Z', '2026-09-13T01:00:00.000Z'];
  const store = createDeviceStore({ dbPath, now: () => times.shift() });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const firstKey = publicKeyPem();
  const secondKey = publicKeyPem();
  const enrolled = store.enroll({ deviceId: 'device', publicKeyPem: firstKey });
  const rotated = store.rotate({ deviceId: 'device', expectedPublicKeyPem: firstKey, publicKeyPem: secondKey });

  assert.equal(rotated.deviceId, 'device');
  assert.equal(rotated.publicKeyPem, secondKey);
  assert.equal(rotated.enrolledAt, enrolled.enrolledAt);
  assert.equal(rotated.revokedAt, null);
  assert.equal(store.get('device').publicKeyPem, secondKey);
});

test('device store refuses key rotation for unknown or revoked devices', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-store-'));
  const dbPath = path.join(dir, 'devices.sqlite');
  const store = createDeviceStore({ dbPath });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  assert.throws(
    () => store.rotate({ deviceId: 'missing', expectedPublicKeyPem: publicKeyPem(), publicKeyPem: publicKeyPem() }),
    /unknown device/i
  );
  store.enroll({ deviceId: 'revoked', publicKeyPem: publicKeyPem() });
  store.revoke('revoked');
  assert.throws(
    () => store.rotate({ deviceId: 'revoked', expectedPublicKeyPem: publicKeyPem(), publicKeyPem: publicKeyPem() }),
    /revoked/i
  );
});

test('invalid expected or replacement keys leave the enrolled record unchanged', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-store-invalid-key-'));
  const dbPath = path.join(dir, 'devices.sqlite');
  const store = createDeviceStore({ dbPath });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const currentKey = publicKeyPem();
  store.enroll({ deviceId: 'invalid-key-device', publicKeyPem: currentKey });

  assert.throws(
    () => store.rotate({ deviceId: 'invalid-key-device', expectedPublicKeyPem: 'not-a-public-key', publicKeyPem: publicKeyPem() }),
    /invalid|key|decoder/i
  );
  assert.equal(store.get('invalid-key-device').publicKeyPem, currentKey);

  assert.throws(
    () => store.rotate({ deviceId: 'invalid-key-device', expectedPublicKeyPem: currentKey, publicKeyPem: 'not-a-public-key' }),
    /invalid|key|decoder/i
  );
  assert.equal(store.get('invalid-key-device').publicKeyPem, currentKey);

  const ecKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({
    type: 'spki',
    format: 'pem'
  });
  assert.throws(
    () => store.rotate({ deviceId: 'invalid-key-device', expectedPublicKeyPem: ecKey, publicKeyPem: publicKeyPem() }),
    /Ed25519/i
  );
  assert.equal(store.get('invalid-key-device').publicKeyPem, currentKey);

  assert.throws(
    () => store.rotate({ deviceId: 'invalid-key-device', expectedPublicKeyPem: currentKey, publicKeyPem: ecKey }),
    /Ed25519/i
  );
  assert.equal(store.get('invalid-key-device').publicKeyPem, currentKey);
});

test('authorization generations are monotonic and serialized authorization rejects stale state', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-store-generation-'));
  const dbPath = path.join(dir, 'devices.sqlite');
  const store = createDeviceStore({ dbPath });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const a = publicKeyPem();
  const b = publicKeyPem();
  const enrolled = store.enroll({ deviceId: 'generation-device', publicKeyPem: a });
  assert.equal(enrolled.authorizationGeneration, 1);
  const rotated = store.rotate({ deviceId: 'generation-device', expectedPublicKeyPem: a, publicKeyPem: b });
  assert.equal(rotated.authorizationGeneration, 2);
  const rolledBack = store.rotate({ deviceId: 'generation-device', expectedPublicKeyPem: b, publicKeyPem: a });
  assert.equal(rolledBack.authorizationGeneration, 3);
  assert.equal(store.withCurrentAuthorization({ deviceId: 'generation-device', publicKeyPem: a, authorizationGeneration: 3 }, () => 'ok'), 'ok');
  assert.throws(() => store.withCurrentAuthorization({ deviceId: 'generation-device', publicKeyPem: a, authorizationGeneration: 1 }, () => {}), /authorization changed|revoked|stale/i);
  store.revoke('generation-device');
  assert.equal(store.get('generation-device'), null);
  assert.throws(() => store.withCurrentAuthorization({ deviceId: 'generation-device', publicKeyPem: a, authorizationGeneration: 3 }, () => {}), /authorization changed|revoked|stale/i);
});

test('legacy device registry migrates authorization generation idempotently', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-store-migration-'));
  const dbPath = path.join(dir, 'devices.sqlite');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE devices (
      device_id TEXT PRIMARY KEY,
      public_key_pem TEXT NOT NULL,
      enrolled_at TEXT NOT NULL,
      revoked_at TEXT
    );
  `);
  const key = publicKeyPem();
  legacy.prepare('INSERT INTO devices (device_id, public_key_pem, enrolled_at, revoked_at) VALUES (?, ?, ?, NULL)')
    .run('legacy-device', key, '2026-09-13T00:00:00.000Z');
  legacy.close();

  const first = createDeviceStore({ dbPath });
  assert.equal(first.get('legacy-device').authorizationGeneration, 1);
  first.close();
  const second = createDeviceStore({ dbPath });
  assert.equal(second.get('legacy-device').authorizationGeneration, 1);
  second.close();
});

test('protocol floor defaults to v1, raises monotonically, and persists across reopen', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-store-protocol-floor-'));
  const dbPath = path.join(dir, 'devices.sqlite');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = createDeviceStore({ dbPath });
  first.enroll({ deviceId: 'floor-device', publicKeyPem: publicKeyPem() });
  assert.equal(first.get('floor-device').minProtocol, 1);
  assert.equal(first.raiseProtocolFloor('floor-device', 2).minProtocol, 2);
  assert.equal(first.raiseProtocolFloor('floor-device', 1).minProtocol, 2);
  first.close();
  const second = createDeviceStore({ dbPath });
  assert.equal(second.get('floor-device').minProtocol, 2);
  second.close();
});

test('device store rejects stale expected key during rotation', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-store-'));
  const dbPath = path.join(dir, 'devices.sqlite');
  const store = createDeviceStore({ dbPath });
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const firstKey = publicKeyPem();
  const secondKey = publicKeyPem();
  const thirdKey = publicKeyPem();
  store.enroll({ deviceId: 'cas-device', publicKeyPem: firstKey });
  store.rotate({ deviceId: 'cas-device', expectedPublicKeyPem: firstKey, publicKeyPem: secondKey });
  assert.throws(
    () => store.rotate({ deviceId: 'cas-device', expectedPublicKeyPem: firstKey, publicKeyPem: thirdKey }),
    /current key changed/i
  );
  assert.equal(store.get('cas-device').publicKeyPem, secondKey);
});

test('enrollment-time guard rejects late metrics from a forgotten incarnation after re-pair', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-store-incarnation-'));
  const dbPath = path.join(dir, 'devices.sqlite');
  let now = '2026-09-21T10:00:00.000Z';
  const store = createDeviceStore({ dbPath, now: () => now });
  t.after(() => {
    // Windows cannot unlink SQLite while the connection is still open.
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const firstKey = publicKeyPem();
  const secondKey = publicKeyPem();

  store.enroll({ deviceId: 'same-id', publicKeyPem: firstKey });
  const oldCallStartedAt = Date.parse('2026-09-21T10:00:01.000Z');
  assert.equal(store.containsEnrollmentAt('same-id', oldCallStartedAt), true);
  store.revoke('same-id');
  assert.equal(store.containsEnrollmentAt('same-id', oldCallStartedAt), false);

  now = '2026-09-21T10:00:05.000Z';
  store.enroll({ deviceId: 'same-id', publicKeyPem: secondKey });
  assert.equal(store.containsEnrollmentAt('same-id', oldCallStartedAt), false);
  assert.equal(store.containsEnrollmentAt('same-id', Date.parse('2026-09-21T10:00:06.000Z')), true);
});
