import test from 'node:test';
import assert from 'node:assert/strict';

import { fail, ok, parseToolResult, projectStructuredResultForClient, redactSecret, truncateText } from '../scripts/custom-tools/response-utils.mjs';

test('ok and fail return structured JSON text responses', () => {
  assert.deepEqual(parseToolResult(ok('grep', 'done', { count: 1 })), {
    ok: true,
    tool: 'grep',
    summary: 'done',
    data: { count: 1 }
  });
  assert.deepEqual(parseToolResult(fail('grep', 'VALIDATION_ERROR', 'bad', { field: 'query' })), {
    ok: false,
    tool: 'grep',
    error: { code: 'VALIDATION_ERROR', message: 'bad', details: { field: 'query' } }
  });
});

test('structured result projection removes only exact duplicate JSON text for supported protocol revisions', () => {
  const result = ok('skill_catalog', 'Read skill catalog', { changed: false, version: 'v1' });
  const projected = projectStructuredResultForClient('skill_catalog', result, { protocolRevision: '2025-03-26' });
  assert.deepEqual(projected.structuredContent, result.structuredContent);
  assert.deepEqual(projected.content, [{ type: 'text', text: 'Read skill catalog' }]);

  const legacy = projectStructuredResultForClient('skill_catalog', result, { protocolRevision: '2024-11-05' });
  assert.deepEqual(legacy, result);

  const textOriented = projectStructuredResultForClient('read_text_file', {
    content: [{ type: 'text', text: JSON.stringify({ content: 'hello' }) }],
    structuredContent: { content: 'hello' }
  }, { protocolRevision: '2025-03-26' });
  assert.equal(textOriented.content.length, 1);
});

test('list_devices projection emits a concise non-duplicate text summary', () => {
  const structuredContent = { ok: true, devices: [{ device_id: 'a' }], truncated: true, nextCursor: 'x', total: 8 };
  const result = {
    content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }],
    structuredContent
  };
  const projected = projectStructuredResultForClient('list_devices', result, { protocolRevision: '2025-03-26' });
  assert.deepEqual(projected.structuredContent, structuredContent);
  assert.equal(projected.content[0].text, 'Listed 1 of 8 devices; more available.');
});

test('redactSecret never returns full long secret', () => {
  assert.equal(redactSecret('ghp_1234567890abcdef'), 'ghp_...cdef');
  assert.equal(redactSecret('short'), '****');
});

test('truncateText respects byte limits', () => {
  const result = truncateText('abcdef', 3);
  assert.equal(result.text, 'abc');
  assert.equal(result.truncated, true);
  assert.equal(truncateText('abc', 3).truncated, false);
});
