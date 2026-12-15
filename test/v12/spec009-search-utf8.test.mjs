import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { searchManager } from '../../dist/search-manager.js';

test('search preserves UTF-8 filenames split across process output chunks', () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const session = {
    id: 'split-utf8', process: child, results: [], isComplete: false,
    isError: false, startTime: Date.now(), lastReadTime: Date.now(),
    options: { searchType: 'files', pattern: '*', earlyTermination: false },
    buffer: '', totalMatches: 0, totalContextLines: 0,
  };
  searchManager.setupProcessHandlers(session);
  const bytes = Buffer.from('/fixture/tiếng-猫.txt\0');
  const split = bytes.indexOf(Buffer.from('猫')) + 1;
  child.stdout.write(bytes.subarray(0, split));
  child.stdout.write(bytes.subarray(split));
  child.emit('close', 0);
  assert.deepEqual(session.results.map(result => result.file), ['/fixture/tiếng-猫.txt']);
});
