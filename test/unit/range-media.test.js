const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { encryptedMp4 } = require('../helpers/mp4');
const { decryptMp4Buffer } = require('../../src/server/native/hongguo');
const { prepareRangeMedia } = require('../../src/server/services/rangeMedia');

for (const metadataLast of [false, true]) test(`streaming random byte ranges match whole-file decryption (tail moov/co64: ${metadataLast})`, async t => {
  const key = crypto.randomBytes(16);
  const encrypted = encryptedMp4(crypto.randomBytes(2 * 1024 * 1024 + 7), key, crypto.randomBytes(8), 0, { metadataLast, largeOffsets: metadataLast });
  const expected = decryptMp4Buffer(Buffer.from(encrypted), key);
  let transferred = 0, requests = 0;
  const server = http.createServer((req, res) => {
    const [, a, b] = req.headers.range.match(/bytes=(\d+)-(\d+)/);
    const from = Number(a), to = Math.min(Number(b), encrypted.length - 1);
    transferred += to - from + 1;
    requests++;
    res.writeHead(206, { 'Content-Range': `bytes ${from}-${to}/${encrypted.length}` });
    res.end(encrypted.subarray(from, to + 1));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const plan = await prepareRangeMedia({ url: `http://127.0.0.1:${server.address().port}`, contentKey: key }, () => ({}), new AbortController().signal);
  assert.ok(transferred <= 65536 + 4096, 'metadata preparation must stay within the bounded prefetch budget');
  assert.equal(requests, metadataLast ? 2 : 1);
  assert.equal(plan.size, expected.length);
  for (const [start, end] of [[0, 255], [1031, 2009], [expected.length - 100, expected.length - 1], [0, expected.length - 1]]) {
    const pieces = [];
    for await (const piece of plan.read(start, end, new AbortController().signal)) pieces.push(piece);
    assert.deepEqual(Buffer.concat(pieces), expected.subarray(start, end + 1));
  }
  const abort = new AbortController(); abort.abort(new Error('closed'));
  await assert.rejects(async () => { for await (const chunk of plan.read(200, 999, abort.signal)) void chunk; }, /closed/);
});

test('a CDN ignoring Range is detected before buffering its full response', async t => {
  const server = http.createServer((req, res) => res.end(Buffer.alloc(128)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await assert.rejects(prepareRangeMedia({ url: `http://127.0.0.1:${server.address().port}` }, () => ({}), new AbortController().signal), { code: 'RANGE_UNSUPPORTED' });
});

test('streams clear MP4 without a key and rejects encrypted MP4 without one', async t => {
  const key = crypto.randomBytes(16);
  const encrypted = encryptedMp4(crypto.randomBytes(1024), key, crypto.randomBytes(8));
  const clear = decryptMp4Buffer(encrypted, key);
  let data = clear;
  const server = http.createServer((req, res) => {
    const [, a, b] = req.headers.range.match(/bytes=(\d+)-(\d+)/);
    const from = Number(a), to = Math.min(Number(b), data.length - 1);
    res.writeHead(206, { 'Content-Range': `bytes ${from}-${to}/${data.length}` });
    res.end(data.subarray(from, to + 1));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const variant = { url: `http://127.0.0.1:${server.address().port}` };
  const plan = await prepareRangeMedia(variant, () => ({}), new AbortController().signal);
  const chunks = [];
  for await (const chunk of plan.read(0, plan.size - 1, new AbortController().signal)) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), clear);
  data = encrypted;
  await assert.rejects(prepareRangeMedia(variant, () => ({}), new AbortController().signal), /Invalid CENC key/);
});


test('prefetch handles short files and rejects malformed range responses', async t => {
  const key = crypto.randomBytes(16);
  const encrypted = encryptedMp4(crypto.randomBytes(128), key, crypto.randomBytes(8));
  let malformed = false;
  const server = http.createServer((req, res) => {
    const [, a, b] = req.headers.range.match(/bytes=(\d+)-(\d+)/);
    const from = Number(a), to = Math.min(Number(b), encrypted.length - 1);
    res.writeHead(206, { 'Content-Range': `bytes ${from}-${malformed ? to - 1 : to}/${encrypted.length}` });
    res.end(encrypted.subarray(from, to + 1));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const variant = { url: `http://127.0.0.1:${server.address().port}`, contentKey: key };
  const plan = await prepareRangeMedia(variant, () => ({}), new AbortController().signal);
  assert.ok(plan.size > 0);
  malformed = true;
  await assert.rejects(prepareRangeMedia(variant, () => ({}), new AbortController().signal), /Invalid CDN size probe/);
});

test('rangeMedia reuses 64KB prefix and fails over mid-stream to alternate CDN mirror', async t => {
  const key = crypto.randomBytes(16);
  const encrypted = encryptedMp4(crypto.randomBytes(700 * 1024), key, crypto.randomBytes(8));
  const expected = decryptMp4Buffer(Buffer.from(encrypted), key);
  let primaryReads = 0;
  let backupReads = 0;
  let primaryBroken = false;
  const serveRange = (req, res, fail) => {
    if (fail) { res.writeHead(403); res.end('expired'); return; }
    const [, a, b] = req.headers.range.match(/bytes=(\d+)-(\d+)/);
    const from = Number(a), to = Math.min(Number(b), encrypted.length - 1);
    res.writeHead(206, { 'Content-Range': `bytes ${from}-${to}/${encrypted.length}` });
    res.end(encrypted.subarray(from, to + 1));
  };
  const primary = http.createServer((req, res) => { primaryReads++; serveRange(req, res, primaryBroken); });
  const backup = http.createServer((req, res) => { backupReads++; serveRange(req, res, false); });
  await Promise.all([
    new Promise(resolve => primary.listen(0, '127.0.0.1', resolve)),
    new Promise(resolve => backup.listen(0, '127.0.0.1', resolve)),
  ]);
  t.after(() => Promise.all([
    new Promise(resolve => primary.close(resolve)),
    new Promise(resolve => backup.close(resolve)),
  ]));

  const primaryUrl = `http://127.0.0.1:${primary.address().port}/v.mp4`;
  const backupUrl = `http://127.0.0.1:${backup.address().port}/v.mp4`;
  const plan = await prepareRangeMedia(
    { url: primaryUrl, contentKey: key },
    () => ({}),
    new AbortController().signal,
    { alternates: [{ url: backupUrl, contentKey: key }] }
  );
  const readsAfterPrep = primaryReads;

  // Reading inside first 64KB should reuse prefix without extra network GETs
  const headPieces = [];
  for await (const chunk of plan.read(0, 1024, new AbortController().signal)) headPieces.push(chunk);
  assert.deepEqual(Buffer.concat(headPieces), expected.subarray(0, 1025));
  assert.equal(primaryReads, readsAfterPrep);

  // Break primary mid-stream; reading full file should seamlessly fail over to backup CDN
  primaryBroken = true;
  const fullPieces = [];
  for await (const chunk of plan.read(0, expected.length - 1, new AbortController().signal)) fullPieces.push(chunk);
  assert.deepEqual(Buffer.concat(fullPieces), expected);
  assert.ok(backupReads >= 1, 'should have failed over to backup CDN');
});
