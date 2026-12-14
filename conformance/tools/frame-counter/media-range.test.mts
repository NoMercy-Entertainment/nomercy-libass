import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { mediaRange, serveFile } from './media-range.mts';

test('limits a 64 KiB metadata read at the end of the H.264 file', () => {
  const range = mediaRange('bytes=1150302-1215837', 1163950);
  assert.ok(range);
  assert.equal(range.start, 1150302);
  assert.equal(range.end, 1163949);
  assert.equal(range.headers['Content-Length'], '13648');
  assert.equal(range.headers['Content-Range'], 'bytes 1150302-1163949/1163950');
});

test('accepts single, suffix and open-ended ranges and rejects impossible requests', () => {
  assert.equal(mediaRange('bytes=2-2', 4)?.headers['Content-Length'], '1');
  assert.deepEqual(mediaRange('bytes=1-', 4), mediaRange('bytes=-3', 4));
  assert.deepEqual(mediaRange('bytes=0-65535', 4), mediaRange('bytes=-8', 4));
  for (const header of ['bytes=-0', 'bytes=3-2', 'bytes=4-', 'bytes=-', 'bytes=1-2,3-4'])
    assert.equal(mediaRange(header, 4), undefined);
});

test('serves exactly the declared bytes for a short read at EOF', async t => {
  const file = fileURLToPath(import.meta.url);
  const bytes = fs.readFileSync(file);
  const server = http.createServer((req, res) => serveFile(req, res, file));
  t.after(() => { server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port;
  const last = await fetch(url, { headers: { Range: 'bytes=1-65536' } });
  assert.equal(last.status, 206);
  assert.equal(last.headers.get('content-length'), String(bytes.length - 1));
  assert.deepEqual(Buffer.from(await last.arrayBuffer()), bytes.subarray(1));
  const invalid = await fetch(url, { headers: { Range: 'bytes=' + bytes.length + '-' } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), 'bytes */' + bytes.length);
  await invalid.arrayBuffer();
});
