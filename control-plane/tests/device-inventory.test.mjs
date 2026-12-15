import test from 'node:test';
import assert from 'node:assert/strict';

import { listDevicesToolDefinition, paginateDeviceInventory } from '../scripts/device-inventory.mjs';

function devices(count) {
  return Array.from({ length: count }, (_, index) => ({
    deviceId: `device-${String(index).padStart(4, '0')}`,
    status: index % 2 === 0 ? 'online' : 'offline',
    capabilities: ['read_text_file', 'shell_execute']
  }));
}

test('list_devices schema is cardinality-independent and explicitly bounded', () => {
  const tool = listDevicesToolDefinition();
  assert.equal(tool.name, 'list_devices');
  assert.equal(tool.inputSchema.properties.limit.maximum, 100);
  assert.equal(tool.inputSchema.properties.limit.default, 50);
  assert.equal(tool.inputSchema.properties.cursor.type, 'string');
  assert.equal(tool.inputSchema.properties.path_hint.type, 'string');
  assert.deepEqual(tool.inputSchema.properties.detail.enum, ['full', 'summary']);
  assert.equal(tool.inputSchema.properties.detail.default, 'full');
  assert.doesNotMatch(JSON.stringify(tool), /device-0000/);
});

test('summary inventory is opt-in and preserves selection, ownership inputs and cursor pagination', () => {
  const inventory = [
    { deviceId: 'a', deviceName: 'Máy A', online: true, pathStyle: 'posix', platform: 'linux', capabilities: ['read'], schema: { secret: 'fixture' } },
    { deviceId: 'b', deviceName: 'B', online: false, pathStyle: 'windows', platform: 'win32', capabilities: ['write'] },
    { deviceId: 'revoked', online: true, revoked: true, pathStyle: 'posix' }
  ];
  const defaultPage = paginateDeviceInventory(inventory, { limit: 1 });
  assert.deepEqual(defaultPage.devices[0].capabilities, ['read']);
  const first = paginateDeviceInventory(inventory, { limit: 1, detail: 'summary', path_hint: '/work' });
  assert.deepEqual(first.devices, [{ device_id: 'a', device_name: 'Máy A', platform: 'linux', online: true }]);
  assert.equal(first.selected_device_id, 'a');
  assert.equal(first.total, 2);
  assert.equal(first.truncated, true);
  const second = paginateDeviceInventory(inventory, { limit: 1, detail: 'summary', cursor: first.nextCursor });
  assert.deepEqual(second.devices, [{ device_id: 'b', device_name: 'B', platform: 'win32', online: false }]);
  assert.equal(second.nextCursor, null);
  assert.throws(() => paginateDeviceInventory(inventory, { detail: 'unexpected' }), /detail/i);
});

test('path_hint selects exactly one compatible online device and fails on ambiguity', () => {
  const inventory = [
    { deviceId: 'win-a', online: true, revoked: false, pathStyle: 'windows', capabilities: [] },
    { deviceId: 'linux-a', online: true, revoked: false, pathStyle: 'posix', capabilities: [] },
    { deviceId: 'linux-offline', online: false, revoked: false, pathStyle: 'posix', capabilities: [] }
  ];
  const selected = paginateDeviceInventory(inventory, { path_hint: '/home/user/project' });
  assert.equal(selected.selected_device_id, 'linux-a');

  assert.throws(
    () => paginateDeviceInventory([...inventory, { deviceId: 'linux-b', online: true, revoked: false, pathStyle: 'posix', capabilities: [] }], { path_hint: '/srv/project' }),
    /DEVICE_SELECTION_AMBIGUOUS/
  );
});

test('device inventory pagination is stable, bounded, and reports truncation', () => {
  const inventory = devices(1000).reverse();
  const first = paginateDeviceInventory(inventory, { limit: 25 });
  assert.equal(first.devices.length, 25);
  assert.equal(first.devices[0].device_id, 'device-0000');
  assert.equal(first.devices[0].deviceId, undefined);
  assert.equal(first.truncated, true);
  assert.equal(typeof first.nextCursor, 'string');
  assert.equal(first.total, 1000);

  const second = paginateDeviceInventory(inventory, { limit: 25, cursor: first.nextCursor });
  assert.equal(second.devices[0].device_id, 'device-0025');
  assert.equal(second.truncated, true);

  assert.throws(
    () => paginateDeviceInventory(devices(999), { limit: 25, cursor: first.nextCursor }),
    /cursor/i
  );
});

test('P02 H03 enumerates exactly eight owned synthetic devices at page size three and selects fixture-g6', () => {
  const inventory = Array.from({ length: 8 }, (_, index) => ({
    deviceId: 'fixture-' + ['a','b','c','d','e','f','g6','h'][index],
    online: index !== 7, revoked: false, pathStyle: index === 6 ? 'windows' : 'posix',
    platform: index === 6 ? 'win32' : 'linux', capabilities: ['read_text_file']
  }));
  const ids = [];
  let cursor;
  let pageNumber = 0;
  do {
    const page = paginateDeviceInventory(inventory, { limit: 3, ...(cursor ? { cursor } : {}) });
    ids.push(...page.devices.map(device => device.device_id));
    cursor = page.nextCursor;
    pageNumber += 1;
    assert.ok(pageNumber <= 3);
    assert.equal(page.total, 8);
    assert.equal(page.devices.length, pageNumber < 3 ? 3 : 2);
  } while (cursor);
  assert.deepEqual(ids, ['fixture-a','fixture-b','fixture-c','fixture-d','fixture-e','fixture-f','fixture-g6','fixture-h']);
  assert.equal(new Set(ids).size, 8);
  const selected = paginateDeviceInventory(inventory, { limit: 3, path_hint: 'C:\\Users\\fixture\\project' });
  assert.equal(selected.selected_device_id, 'fixture-g6');
  assert.equal(selected.devices.length, 3);
  assert.equal(selected.devices.some(device => device.device_id === 'fixture-g6'), false);
  assert.deepEqual(Object.keys(selected.devices[0]).sort(), ['account','agent_version','arch','capabilities','connected_at','connection_epoch','device_id','device_name','hostname','last_seen_at','online','path_style','platform','revoked','schema','usage'].sort());
});
test('revoked legacy entries never reach list_devices output or totals', () => {
  const page = paginateDeviceInventory([
    { deviceId: 'active', online: true, revoked: false, capabilities: [] },
    { deviceId: 'legacy-revoked', online: false, revoked: true, capabilities: [] }
  ]);
  assert.equal(page.total, 1);
  assert.deepEqual(page.devices.map(item => item.device_id), ['active']);
  assert.equal(page.devices[0].revoked, false);
});
