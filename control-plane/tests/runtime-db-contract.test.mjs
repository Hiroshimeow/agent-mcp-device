import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const wrapper = fs.readFileSync(new URL('../scripts/authenticated-mcp-wrapper.mjs', import.meta.url), 'utf8');
const deviceAdmin = fs.readFileSync(new URL('../scripts/device-admin.mjs', import.meta.url), 'utf8');
const importManifest = JSON.parse(fs.readFileSync(new URL('../../specs/008-v12-platform/gateway-import-manifest.json', import.meta.url), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

test('runtime uses gateway.sqlite as the single authoritative state database', () => {
  assert.match(wrapper, /gatewayDbPath/);
  assert.doesNotMatch(wrapper, /devices\.sqlite|deviceDbPath/);
  assert.doesNotMatch(wrapper, /AUTH_STATE_PATH|auth-state\.json/);
  assert.match(deviceAdmin, /gateway\.sqlite/);
  assert.doesNotMatch(deviceAdmin, /MCP_DEVICE_DB_PATH|devices\.sqlite/);
  assert.ok(importManifest.entries.includes('scripts/authenticated-mcp-wrapper.mjs'));
  assert.equal(importManifest.packagingReview?.roots?.state, 'explicit stateRoot outside package');
  assert.equal(importManifest.packagingReview?.roots?.database, 'stateRoot/gateway.sqlite');
  assert.ok(importManifest.excluded.includes('service/tunnel launchers'));
  assert.equal(pkg.scripts['admin:migrate-runtime'], undefined);
  assert.equal(fs.existsSync(new URL('../scripts/migrate-runtime-state.mjs', import.meta.url)), false);
});

test('wrapper preserves account and activity session through MCP caller context and project/device routing', () => {
  assert.match(wrapper, /function createProxyServer\(\{[^}]*\baccountId\b[^}]*\bactivitySessionId\b[^}]*\bcallerKey\b[^}]*\bcallerCategory\b[^}]*\bcallerSubject\b[^}]*\bprotocolRevision\b[^}]*\}\)/);
  assert.match(wrapper, /const callerContext = \{[^}]*\baccountId\b[^}]*\bactivitySessionId\b[^}]*\bcallerKey\b[^}]*\bcallerCategory\b[^}]*\bcallerSubject\b[^}]*\bprotocolRevision\b[^}]*\};/);
  assert.match(wrapper, /routeObservedToolCall\(request, observedRequestContext\(\{[\s\S]*?\.\.\.callerContext,[\s\S]*?protocolRevision:[\s\S]*?\}, extra\)\)/);
  assert.match(wrapper, /activitySessionId: req\.auth\?\.activitySessionId \|\| null/);
  assert.match(wrapper, /protocolRevision: String\(req\.headers\['mcp-protocol-version'\] \|\| ''\)\.trim\(\) \|\| null/);
  assert.match(wrapper, /customToolContext\(context\)/);
  assert.match(wrapper, /deviceBroker\.listDevices\(\{ accountId: callerContext\.accountId \|\| null \}\)/);
});

test('SQLite usage is authoritative while file telemetry is explicit opt-in debug export', () => {
  assert.match(wrapper, /deviceUsageStore\.recordToolCall\(/);
  assert.match(wrapper, /deviceUsageStore\.recordCatalogList\(/);
  assert.match(wrapper, /deviceUsageStore\.setSchemaSnapshot\(/);
  assert.match(wrapper, /MCP_METRICS_ENABLED, false/);
  assert.match(wrapper, /MCP_DEVICE_AUDIT_ENABLED, false/);
});
