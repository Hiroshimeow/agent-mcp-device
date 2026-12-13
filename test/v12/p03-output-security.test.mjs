import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '../..');
const { OutputContinuationStore } = await import(pathToFileURL(path.join(repo, 'dist/utils/output-budget.js')).href);

test('R32 expired continuation is denied and reclaimed', () => {
  let now = 1000;
  const store = new OutputContinuationStore({ pageBytes: 8, ttlMs: 50, maxBufferedBytes: 1024, now: () => now });
  const first = store.bound('shell_execute', { stdout: 'A'.repeat(80), stderr: '' }, 'principal:a/session:1/device:d/generation:g');
  const cursor = first._meta.output.next_cursor;
  assert.equal(typeof cursor, 'string');
  now = 1051;
  assert.throws(
    () => store.continue('shell_execute', cursor, 'principal:a/session:1/device:d/generation:g'),
    error => error?.code === 'OUTPUT_CURSOR_INVALID'
  );
});

test('R32 principal/session/generation binding is part of continuation ownership', () => {
  const store = new OutputContinuationStore({ pageBytes: 8, ttlMs: 1000, maxBufferedBytes: 1024 });
  const first = store.bound('shell_execute', { stdout: 'B'.repeat(80), stderr: '' }, 'principal:a/session:1/device:d/generation:g');
  const cursor = first._meta.output.next_cursor;
  for (const foreign of [
    'principal:b/session:1/device:d/generation:g',
    'principal:a/session:2/device:d/generation:g',
    'principal:a/session:1/device:d/generation:other'
  ]) {
    assert.throws(() => store.continue('shell_execute', cursor, foreign), error => error?.code === 'OUTPUT_CURSOR_FOREIGN');
  }
  assert(store.continue('shell_execute', cursor, 'principal:a/session:1/device:d/generation:g'));
});

test('R32 bounded eviction invalidates the oldest cursor instead of spilling to a path', () => {
  const store = new OutputContinuationStore({ pageBytes: 8, ttlMs: 1000, maxBufferedBytes: 120 });
  const first = store.bound('shell_execute', { stdout: 'C'.repeat(80), stderr: '' }, 'a');
  const firstCursor = first._meta.output.next_cursor;
  const second = store.bound('shell_execute', { stdout: 'D'.repeat(80), stderr: '' }, 'a');
  assert.equal(typeof second._meta.output.next_cursor, 'string');
  assert.throws(() => store.continue('shell_execute', firstCursor, 'a'), error => error?.code === 'OUTPUT_CURSOR_INVALID');
});

test('D009-023 continuation completion preserves source truncation metadata', () => {
  const store = new OutputContinuationStore({ pageBytes: 32, ttlMs: 1000, maxBufferedBytes: 1024 });
  let page = store.bound('shell_execute', {
    stdout: 'E'.repeat(100),
    stderr: '',
    stdoutBytes: 140,
    stdoutCapturedBytes: 100,
    stdoutTruncated: true,
    sourceComplete: false,
    _meta: { output: { source_complete: false, source_truncated: true } }
  }, 'a');
  assert.equal(page._meta.output.partial, true);
  assert.equal(page._meta.output.source_complete, false);
  while (page._meta.output.partial) {
    page = store.continue('shell_execute', page._meta.output.next_cursor, 'a');
  }
  assert.equal(page._meta.output.complete, true);
  assert.equal(page._meta.output.source_complete, false);
  assert.equal(page._meta.output.source_truncated, true);
});
