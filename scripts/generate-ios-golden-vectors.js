// SPDX-License-Identifier: GPL-3.0-only
// Generates deterministic cross-language golden test vectors from the Node core
// for ios/Packages/HongguoCore unit tests to guarantee byte-for-byte parity.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sm3 = require('../src/server/native/sm3');
const { Argus, Ladon, Simon } = require('../src/server/native/argus');
const { signPlaybackV5, hashF13V5, AesV3V5 } = require('../src/server/native/v5-sign');
const danmakuSign = require('../src/server/native/danmaku-sign');
const { decryptMp4Buffer, createMp4StreamingPlan } = require('../src/server/native/hongguo');
const { box, encryptedMp4 } = require('../test/helpers/mp4');

const ROOT = path.resolve(__dirname, '..');
const V5_FIXTURES_SRC = path.join(ROOT, 'test', 'fixtures', 'v5');
const IOS_FIXTURES_DIR = path.join(ROOT, 'ios', 'Packages', 'HongguoCore', 'Tests', 'HongguoCoreTests', 'Fixtures');

fs.mkdirSync(IOS_FIXTURES_DIR, { recursive: true });

// 1. Copy official v5 signing fixtures verbatim
for (const filename of [
  'signing-v5-carrier.json',
  'signing-v5-f13.json',
  'signing-v5-playback-envelope.json',
]) {
  fs.copyFileSync(path.join(V5_FIXTURES_SRC, filename), path.join(IOS_FIXTURES_DIR, filename));
}

// Helper: synthesize a valid spade_a string whose deriveContentKey() yields exact 16-byte keyHex
function makeSyntheticSpadeA(keyHex) {
  // We want work[1..32] == Buffer.from(keyHex, 'ascii'), work[0] == '0' (0x30)
  // Inverse of app-source.js deriveContentKey:
  // work_out[i] = (-21 - pop(i) + (prev ^ raw[1+i])) & 255
  // => prev ^ raw[1+i] = (work_out[i] + 21 + pop(i)) & 255
  // => raw[1+i] = prev ^ ((work_out[i] + 21 + pop(i)) & 255)
  const target = Buffer.from('0' + keyHex, 'ascii'); // 33 bytes
  const rawBody = Buffer.alloc(target.length);
  let a = 85;
  let b = 246;
  for (let i = 0; i < target.length; i++) {
    const prev = (i & 1) ? a : b;
    const pop = i.toString(2).split('1').length - 1;
    const old = (prev ^ ((target[i] + 21 + pop) & 0xff)) & 0xff;
    rawBody[i] = old;
    if (i & 1) a = old; else b = old;
  }
  // Choose raw[0] so that v8 = raw.length - (raw[0] ^ raw[1] ^ raw[2]) + 47 == 33
  // Let total raw.length = 34 (1 header + 33 body), plus 0 extra padding => 34 - x + 47 = 33 => x = 48 (0x30)
  // Need raw[0] ^ rawBody[0] ^ rawBody[1] == 0x30
  const raw0 = 0x30 ^ rawBody[0] ^ rawBody[1];
  const raw = Buffer.concat([Buffer.from([raw0]), rawBody]);
  return raw.toString('base64');
}

// Helper: synthesize a valid spade encrypted URL matching app-source.js decryptSpadeUrl
function makeSyntheticSpadeUrl(plainUrl, seedBuf) {
  const constants = Buffer.from(
    '4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58',
    'hex'
  );
  const h1 = crypto.createHash('sha512').update(seedBuf).digest();
  const h2 = crypto.createHash('sha512').update(Buffer.concat([h1, constants])).digest();
  const cipher = crypto.createCipheriv('aes-128-cbc', h2.subarray(0, 16), h2.subarray(16, 32));
  const encrypted = Buffer.concat([cipher.update(Buffer.from(plainUrl, 'utf8')), cipher.final()]);
  return Buffer.concat([Buffer.from([0xa8, 0x00, 0x01, 0x00]), encrypted]).toString('base64');
}

// Helper: build an encrypted MP4 containing an encv/sinf/frma(hvc1)/hvcC stsd entry
function makeEncryptedHevcMp4(plain, key, nonce, { metadataLast = false, largeOffsets = false } = {}) {
  const iv = Buffer.alloc(16);
  nonce.copy(iv);
  const cipher = crypto.createCipheriv('aes-128-ctr', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);

  const senc = Buffer.alloc(8 + nonce.length);
  senc.writeUInt32BE(0, 0);
  senc.writeUInt32BE(1, 4);
  nonce.copy(senc, 8);

  const frma = box('frma', Buffer.from('hvc1', 'latin1'));
  const sinf = box('sinf', frma);
  const hvcC = box('hvcC', Buffer.from([0x01, 0x01, 0x60, 0x00]));
  const encvHeader = Buffer.alloc(78, 0);
  encvHeader.writeUInt16BE(1, 6); // data_reference_index
  encvHeader.writeUInt16BE(1080, 24); // width
  encvHeader.writeUInt16BE(1920, 26); // height
  const encv = box('encv', Buffer.concat([encvHeader, hvcC, sinf]));
  const stsdPayload = Buffer.alloc(8);
  stsdPayload.writeUInt32BE(1, 4); // entry count
  const stsd = box('stsd', Buffer.concat([stsdPayload, encv]));

  const fullBox = (type, numbers) => {
    const payload = Buffer.alloc(4 + numbers.length * 4);
    numbers.forEach((n, i) => payload.writeUInt32BE(n, 4 + 4 * i));
    return box(type, payload);
  };
  const chunkBox = offset => {
    if (!largeOffsets) return fullBox('stco', [1, offset]);
    const payload = Buffer.alloc(16);
    payload.writeUInt32BE(1, 4);
    payload.writeBigUInt64BE(BigInt(offset), 8);
    return box('co64', payload);
  };
  const makeMoov = offset => box('moov', box('trak', box('mdia', box('minf', box('stbl', Buffer.concat([
    stsd,
    fullBox('stsz', [0, 1, plain.length]),
    chunkBox(offset),
    fullBox('stsc', [1, 1, 1, 1]),
    box('senc', senc),
  ]))))));

  const ftyp = box('ftyp', Buffer.from('isom\x00\x00\x02\x00isom', 'latin1'));
  const moovPlaceholder = makeMoov(0);
  if (metadataLast) {
    return Buffer.concat([ftyp, box('mdat', encrypted), makeMoov(ftyp.length + 8)]);
  }
  return Buffer.concat([ftyp, makeMoov(ftyp.length + moovPlaceholder.length + 8), box('mdat', encrypted)]);
}

// Build golden vectors
const sm3Cases = [
  { label: 'empty', inputHex: '' },
  { label: 'abc', inputHex: Buffer.from('abc', 'utf8').toString('hex') },
  { label: '64-bytes', inputHex: Buffer.alloc(64, 0x61).toString('hex') },
  { label: 'chinese-utf8', inputHex: Buffer.from('红果开源播放器-SM3测试向量-2026', 'utf8').toString('hex') },
  { label: 'multi-block-300', inputHex: Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 37) & 0xff)).toString('hex') },
].map(c => ({ ...c, digestHex: sm3(Buffer.from(c.inputHex, 'hex')).toString('hex') }));

// Argus / Ladon / Simon
const argusQuery = 'iid=1624456208327972&device_id=1624456208323876&aid=1967&app_name=novelapp&version_code=72132&version_name=7.2.1.32&device_platform=android&device_brand=Xiaomi&os_version=13&cdid=91d56f7e-c027-4ce9-9a3c-229d59a13c3b';
const argusBody = Buffer.from('{"video_id":"7400000000000000001","content_type":1004}', 'utf8');
const argusStubHex = crypto.createHash('md5').update(argusBody).digest('hex');
const argusTs = 1794307248;
const ladonRand = Buffer.from('11223344', 'hex');
const argusRandField = 0x12345678;

const simonKey = [0x0123456789abcdef, 0xfedcba9876543210, 0x0f1e2d3c4b5a6978, 0x8796a5b4c3d2e1f0].map(BigInt);
const simonCt = Simon.encrypt(0x1111222233334444n, 0x5555666677778888n, simonKey);

// V5 Empty GET signing
const v5GetValues = {
  aid: '8662', app_name: 'novelread', version_code: '74732', version_name: '7.4.7.32',
  update_version_code: '74732', manifest_version_code: '74732', os: 'android', ssmix: 'a',
  channel: 'update_64', device_platform: 'android', device_type: '25053RT47C',
  device_brand: 'Redmi', os_version: '16', os_api: '36', ac: 'wifi', language: 'zh',
  host_abi: 'arm64-v8a', iid: '456', cdid: 'synthetic-cdid', device_id: '123',
  video_id: '7400000000000000001', video_id_type: '0', device_level: '1',
};
const v5EmptyGetSigned = signPlaybackV5(
  'https://example.test/tab',
  v5GetValues,
  Buffer.alloc(0),
  1800000000000,
  { random: () => 0.5, nonce: 'synthetic', started: 1800000000000, now: 1800000000000 }
);

// Danmaku signing
const dmStampMs = 1794307248123;
const dmStamp = Math.floor(dmStampMs / 1000);
const dmDeviceId = '1624456208323876';
const dmInstallId = '1624456208327972';
const dmNonce = Buffer.from('0102030405060708090a0b', 'hex');
const dmRawQuery = danmakuSign.buildQuery({ stampMs: dmStampMs, deviceId: dmDeviceId, installId: dmInstallId });
const dmHeaders = danmakuSign.signCommentHeaders({ rawQuery: dmRawQuery, stamp: dmStamp, nonce: dmNonce });

// Spade-A key + URL
const expectedKeyHex = '00112233445566778899aabbccddeeff';
const spadeAString = makeSyntheticSpadeA(expectedKeyHex);
const spadeSeed = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
const spadePlainUrl = 'https://v3-default.fqnovelvod.com/video/tos/cn/sample_1080p.mp4?expire=1800000000';
const spadeCipherUrl = makeSyntheticSpadeUrl(spadePlainUrl, spadeSeed);

// CENC MP4 fixtures
const mp4Key = Buffer.from(expectedKeyHex, 'hex');
const mp4Nonce = Buffer.from('a1b2c3d4e5f60708', 'hex');
const mp4Plain = Buffer.from('HONGGUO-IOS-CENC-SAMPLE-PAYLOAD-0123456789ABCDEF-END-OF-SAMPLE-BLOCK!!', 'utf8');

const mp4MoovFirstEnc = makeEncryptedHevcMp4(mp4Plain, mp4Key, mp4Nonce, { metadataLast: false, largeOffsets: false });
const mp4MoovFirstDec = decryptMp4Buffer(mp4MoovFirstEnc, mp4Key);

const mp4MoovLastCo64Enc = makeEncryptedHevcMp4(mp4Plain, mp4Key, mp4Nonce, { metadataLast: true, largeOffsets: true });
const mp4MoovLastCo64Dec = decryptMp4Buffer(mp4MoovLastCo64Enc, mp4Key);

const mp4SimpleEnc = encryptedMp4(mp4Plain, mp4Key, mp4Nonce, 0, { metadataLast: true, largeOffsets: false });
const mp4SimpleDec = decryptMp4Buffer(mp4SimpleEnc, mp4Key);

// Also extract streaming plan metadata for mp4MoovLastCo64Enc
function topBoxesOf(buf) {
  const out = [];
  let off = 0;
  while (off + 8 <= buf.length) {
    const size = buf.readUInt32BE(off);
    const typ = buf.subarray(off + 4, off + 8).toString('latin1');
    out.push({ off, size, typ });
    off += size;
  }
  return out;
}
const co64Top = topBoxesOf(mp4MoovLastCo64Enc);
const co64Moov = co64Top.find(b => b.typ === 'moov');
const co64Plan = createMp4StreamingPlan(
  Buffer.from(mp4MoovLastCo64Enc.subarray(co64Moov.off, co64Moov.off + co64Moov.size)),
  co64Top,
  mp4MoovLastCo64Enc.length
);

const output = {
  sm3: sm3Cases,
  simon: {
    keyHex: simonKey.map(v => v.toString(16).padStart(16, '0')),
    inLeftHex: '1111222233334444',
    inRightHex: '5555666677778888',
    outLeftHex: simonCt[0].toString(16).padStart(16, '0'),
    outRightHex: simonCt[1].toString(16).padStart(16, '0'),
  },
  argus: {
    query: argusQuery,
    stubHex: argusStubHex,
    ts: argusTs,
    aid: 1967,
    licenseId: 1611921764,
    deviceId: '1624456208323876',
    installId: '1624456208327972',
    randField: argusRandField,
    ladonRandomHex: ladonRand.toString('hex'),
    expectedLadon: Ladon.encrypt(argusTs, 1611921764, 1967, ladonRand),
    expectedArgus: Argus.sign(argusQuery, argusStubHex, argusTs, 1967, 1611921764, '1624456208323876', '1624456208327972', argusRandField),
  },
  v5EmptyGet: {
    base: 'https://example.test/tab',
    queryOrder: Object.keys(v5GetValues),
    values: v5GetValues,
    nowMs: 1800000000000,
    startedMs: 1800000000000,
    nonce: 'synthetic',
    expectedUrl: v5EmptyGetSigned.url,
    expectedHeaders: v5EmptyGetSigned.headers,
  },
  danmakuSign: {
    stampMs: dmStampMs,
    stamp: dmStamp,
    deviceId: dmDeviceId,
    installId: dmInstallId,
    nonceHex: dmNonce.toString('hex'),
    expectedQuery: dmRawQuery,
    expectedHeaders: dmHeaders,
  },
  spade: {
    spadeA: spadeAString,
    expectedKeyHex,
    urlSeedBase64: spadeSeed.toString('base64'),
    urlCipherBase64: spadeCipherUrl,
    expectedUrl: spadePlainUrl,
  },
  cencMp4: {
    keyHex: expectedKeyHex,
    nonceHex: mp4Nonce.toString('hex'),
    plainBase64: mp4Plain.toString('base64'),
    moovFirst: {
      encryptedBase64: mp4MoovFirstEnc.toString('base64'),
      decryptedBase64: mp4MoovFirstDec.toString('base64'),
    },
    moovLastCo64: {
      encryptedBase64: mp4MoovLastCo64Enc.toString('base64'),
      decryptedBase64: mp4MoovLastCo64Dec.toString('base64'),
      planTotalSize: co64Plan.size,
      planSegmentCount: co64Plan.segments.length,
      planSampleCount: co64Plan.samples.length,
    },
    simpleMoovLast: {
      encryptedBase64: mp4SimpleEnc.toString('base64'),
      decryptedBase64: mp4SimpleDec.toString('base64'),
    },
  },
};

const outPath = path.join(IOS_FIXTURES_DIR, 'golden-vectors.json');
fs.writeFileSync(outPath, JSON.stringify(output, null, 2) + '\n', 'utf8');
console.log(`Generated golden vectors at ${outPath}`);
