import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import PizZip from 'pizzip';

test('ZIP size metadata alone cannot bound Office decompression', () => {
  const source = Buffer.alloc(2 * 1024 * 1024, 65);
  const compressed = deflateRawSync(source);
  assert.ok(compressed.length < 4096);
  assert.throws(() => inflateRawSync(compressed, { maxOutputLength: 1024 * 1024 }), { code: 'ERR_BUFFER_TOO_LARGE' });
  const zip = new PizZip();
  zip.file('word/document.xml', source);
  const bytes = zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' });
  const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(central > 0);
  const declaredSize = bytes.readUInt32LE(central + 24);
  assert.equal(declaredSize, source.length);
  bytes.writeUInt32LE(1, central + 24);
  const parsed = new PizZip(bytes);
  assert.equal(parsed.file('word/document.xml')._data.uncompressedSize, 1);
  assert.throws(() => parsed.file('word/document.xml').asNodeBuffer(), /uncompressed data size mismatch/i);
});
