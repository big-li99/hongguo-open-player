// SPDX-License-Identifier: GPL-3.0-only
// Signing and Spade algorithms adapted from woshishiq1/drpys
// commit 22261adfa31435e3b3ef5a730b8a2a75bcaf1715, spider/js/红果果[短].js,
// via N3urda/hongguoTV eea73e6a45569a2cbbb9440f7cd5290c459b0b70.
// Changes: registered in-memory playback identity; pure JS SM3;
// bounded HTTPS transport; exact episode matching; supported codec selection.
// Crypto tables and SDK protocol constants below are not user credentials.
const crypto = require('node:crypto');
const https = require('node:https');
const { gzipSync } = require('node:zlib');
const sharedApiHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 8 });
const logger = require('../services/logger');
const { getPlaybackDevice, DEFAULT_VERIFIED_DEVICE } = require('./playback-device');
const { deviceKey } = require('./device-session');
const sm3 = require('./sm3');
const { PlayerSigner } = require('./argus');
const { signPlaybackV5 } = require('./v5-sign');
const { normalizeDownloadQuality, meetsDownloadQuality } = require('./download-quality');
const localId = () => String(1000000000000000n + BigInt('0x' + crypto.randomBytes(6).toString('hex')));
const PROCESS_NONCE = crypto.randomBytes(18).toString('base64url');
const PROCESS_STARTED = Date.now();
const VIDEO_API = 'https://reading.snssdk.com/novel/player/multi_video_model/preload/v1';
const VIDEO_API_FALLBACK = 'https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_model/preload/v1';
const VIDEO_APIS = [
    VIDEO_API,
    VIDEO_API_FALLBACK,
    'https://api5-normal-lq.fqnovel.com/novel/player/multi_video_model/preload/v1',
    'https://is.snssdk.com/novel/player/multi_video_model/preload/v1',
    'https://api5-normal-hl.fqnovel.com/novel/player/multi_video_model/preload/v1',
];
const DETAIL_APIS = [
    'https://reading.snssdk.com/novel/player/multi_video_detail/preload/v1',
    'https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_detail/preload/v1',
    'https://api5-normal-sinfonlineb.fqnovel.com/novel/player/multi_video_detail/preload/v1',
    'https://api5-normal-lq.fqnovel.com/novel/player/multi_video_detail/preload/v1',
    'https://is.snssdk.com/novel/player/multi_video_detail/preload/v1',
    'https://api5-normal-hl.fqnovel.com/novel/player/multi_video_detail/preload/v1',
    'https://reading.snssdk.com/novel/player/multi_video_detail/v1/',
    'https://api5-normal-sinfonlineb.fqnovel.com/novel/player/multi_video_detail/v1/',
];
const DETAIL_BIZ_PARAM = {
    detail_page_version: 0,
    disable_digg_stat: false,
    need_all_video_definition: false,
    need_mp4_align: false,
    screen_width_px: '1280',
    source: 7,
    use_os_player: false,
    use_server_dns: false,
};
const SHORTPLAY_API = 'https://api3-normal-sinfonlinea.fqnovel.com/novel/player/video_model/v1/';
const SHORTPLAY_APIS = [
    SHORTPLAY_API,
    'https://api5-normal-lq.fqnovel.com/novel/player/video_model/v1/',
    'https://reading.snssdk.com/novel/player/video_model/v1/',
];
const V5_SINGLE_APIS = [
    'https://reading.snssdk.com/novel/player/video_model/v1/',
    'https://is.snssdk.com/novel/player/video_model/v1/',
    'https://api5-normal-lq.fqnovel.com/novel/player/video_model/v1/',
    'https://api5-normal-sinfonlinea.fqnovel.com/novel/player/video_model/v1/',
    'https://api5-normal-sinfonlineb.fqnovel.com/novel/player/video_model/v1/',
    'https://api5-normal-hl.fqnovel.com/novel/player/video_model/v1/',
    'https://api5-normal-lf.fqnovel.com/novel/player/video_model/v1/',
];
// hongguoTV 0.16.10 (#75): when every POST player route answers with an empty
// body, the signed GET video_tab endpoint can still serve the playback model.
const TAB_APIS = [
    'https://api5-normal-sinfonlineb.fqnovel.com/reading/bookapi/video_tab/multi_video_model/v1/',
    'https://api5-normal-hl.fqnovel.com/reading/bookapi/video_tab/multi_video_model/v1/',
    'https://api5-normal-lf.fqnovel.com/reading/bookapi/video_tab/multi_video_model/v1/',
];
const SEARCH_API = 'https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/search/tab/v';
const VIDEO_UA = 'com.phoenix.read/71332 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)';
const PLAYBACK_UA = 'com.phoenix.read/74732 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)';
// v5 playback uses the verified 7.4.7.32 Android 16 (25053RT47C) profile (see hongguoTV MobilePlayback.kt).
const V5_PLAYBACK_UA = PLAYBACK_UA;
const V5_PLAYBACK_QUERY = {
    aid: '8662', app_name: 'novelread',
    version_code: '74732', version_name: '7.4.7.32',
    update_version_code: '74732', manifest_version_code: '74732',
    os: 'android', ssmix: 'a',
    channel: 'update_64', device_platform: 'android',
    device_type: '25053RT47C', device_brand: 'Redmi',
    os_version: '16', os_api: '36',
    ac: 'wifi', language: 'zh', host_abi: 'arm64-v8a',
};
const SEARCH_UA = 'com.phoenix.read/72232 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)';
const DEVICE = {
    ac: 'wifi', channel: 'update_64', aid: '8662', app_name: 'novelread',
    version_code: '71332', version_name: '7.1.3.32', device_platform: 'android', os: 'android',
    ssmix: 'a', device_type: '25053RT47C', device_brand: 'Redmi', language: 'zh', os_api: '36',
    os_version: '16', manifest_version_code: '71332', resolution: '1280*2772', dpi: '520',
    update_version_code: '71332', host_abi: 'arm64-v8a', dragon_device_type: 'phone', pv_player: '71332',
    compliance_status: '0', need_personal_recommend: '1', player_so_load: '1', is_android_pad_screen: '0',
};
function str(value, fallback = '') { return String(value == null ? fallback : value).trim(); }
function cleanUrl(value) { return str(value).replace(/\\\//g, '/').replace(/\\u0026/g, '&').replace(/&amp;/g, '&'); }
function jsonBody(value) { try { return JSON.parse(value); } catch { return null; } }
// 签名对 query 字节级敏感：python urllib.parse.quote 的 ['!'*'()'] 兜底编码行为须保持一致
function pythonUrlEncode(values) {
    return Object.entries(values).map(([key, value]) => {
        const encode = (item) => encodeURIComponent(String(item == null ? '' : item))
            .replace(/[!'()]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
        return `${encode(key)}=${encode(value)}`;
    }).join('&');
}
function md5(value) { return crypto.createHash('md5').update(value).digest('hex').toUpperCase(); }

function u32(value) { return Number(value) >>> 0; }
function rol32(value, count) { const n = count & 31; const x = u32(value); return u32((x << n) | (x >>> (32 - n))); }
function ror32(value, count) { const n = count & 31; const x = u32(value); return u32((x >>> n) | (x << (32 - n))); }
function ror64(value, count) { const n = BigInt(count) & 63n; const x = BigInt.asUintN(64, BigInt(value)); return BigInt.asUintN(64, (x >> n) | (x << (64n - n))); }
function le32(value) { const b = Buffer.alloc(4); b.writeUInt32LE(u32(value)); return b; }
function be32(value) { const b = Buffer.alloc(4); b.writeUInt32BE(u32(value)); return b; }
function zigzag(value) { const n = BigInt(value); return n < 0n ? ((-n) * 2n - 1n) : n * 2n; }
function varint(value) { let n = BigInt(value); const out = []; while (n > 127n) { out.push(Number((n & 127n) | 128n)); n >>= 7n; } out.push(Number(n)); return Buffer.from(out); }
function protoField(tag, value, type = 'string') {
    if (value === undefined || value === null || value === '') return Buffer.alloc(0);
    if (type === 'bytes' || type === 'string' || type === 'message') {
        const body = type === 'bytes' ? Buffer.from(value) : type === 'message' ? value : Buffer.from(String(value));
        return Buffer.concat([varint((BigInt(tag) << 3n) | 2n), varint(body.length), body]);
    }
    if (type === 'float') { const body = Buffer.alloc(4); body.writeFloatLE(Number(value)); return Buffer.concat([varint((BigInt(tag) << 3n) | 5n), body]); }
    return Buffer.concat([varint(BigInt(tag) << 3n), varint(type === 'sint' ? zigzag(value) : value)]);
}
function proto(fields) { return Buffer.concat(fields.map(([tag, value, type]) => protoField(tag, value, type))); }
function getIv(iv, data) { let value = u32(iv); for (let i = 0; i < data.length; i += 1) { if ((i & 1) === 0) value = u32((value >>> 4) ^ value ^ (value << 6) ^ data[i]); else value = u32(~((value >>> 7) ^ value ^ (data[i] | (value << 12)))); } return value; }
function sumMd5(data) { let check = 0x20220420; for (let i = 0; i < 12; i += 1) { const temp = (i & 1) === 0 ? (check >>> 3) ^ check : (check >>> 5) ^ check; check = (i & 1) === 0 ? data[i] ^ (check << 7) : data[i] | (check << 11); if ((i & 1) !== 0) check = ~check; check = u32(check ^ temp); } return u32((check | 4) ^ 0x1000000); }
const BRANCH2_SV = [0xa7aefe20,0x7149f1d6,0x47e4ca07,0xe9b58f67,0x93b924de,0xc614d0f5,0x38afe0ef,0xb2bbad73,0xe24444c3,0x9d3aec9b,0xdf7b37e4,0xd8b16d40,0xf8ac31b8,0x76b9a90b,0x31d833ee,0x953fce64,0x353595a4,0x4609c13b,0x36925008,0x8c6d0925,0x5df5c177,0x1cfbf52b,0x8a4fa7f0,0x114ca35e,0x8193f984,0x7a7a8733,0x316ab4d5,0x3c20cfc9,0xa6d84453,0x3a18500c,0x798ec47a,0x97a76b28,0x66c4ff96,0x51716443,0xdd2fc3b,0xb5696da7,0xbbeb3ac5,0x5c53d204,0xd32608ce,0x7279b9ec,0xf4188ecf,0xf7d793db,0x332cc491,0xab76ae15,0x9bebe727,0x18a01384,0x5be9f8a7,0x5f90a754,0x39b663c0,0x36673c83,0x7c92f514,0x9d7d94d7,0xe2e8d9aa,0x5f7e9ea9,0x7abd4551,0x569e05da,0x40a25632,0x3df5a9a5,0xbab37d80,0x454286dc,0x3f5d4e78,0x3d7b75d,0xb1fe4af7,0xa5ab26a3];
const BRANCH2_ORDERS = Buffer.from('0f0704000908030a060b050d0e010c020f05080c0009020103070e060b0a0d04060500070c000a04080f010b0d09020e060b02050403080101070a000d0c090e0d070e0f0b0208030c0509010004060a0d0902060f0b0a040807000c0503010e0c090f07060f030e020d0405010b0a000c050a090e0802040407030f01060b000b0f0408020a0700090d06010e03050c0b060a0508020c03070f0e090d0001040906080f050800040a0b030d01020c0e090d0c0604070a03030f00080105020e01000d0f090a0b0e0402080703060c0501080a0c0f0905060b000304020e070d04080f000c0f0e0d0a01060207090503040205080d0b0a0606000e0f070c09030a08040f000b01060d0c0709030e05020a070b050f00020e0108030d0c0609040d070f08050f06040b0a0e0c090002030d0c020704010b0e0e08060f09050003','hex');
function md5V3Step(kind, a, b, c, d, m, shift, constant) { let f; if (kind === 0) f = (b & c) | ((~b) & d); else if (kind === 1) f = (b & d) | (c & (~d)); else if (kind === 2) f = b ^ c ^ d; else f = c ^ (b | (~d)); return u32(b + rol32(u32(a + f + m + constant), shift)); }
function md5SumV3(message, countV2, orders, countV1) {
    const sv = BRANCH2_SV.map((value) => ror32(value, countV1)); const start = [ror32(0x79e0f2fb, countV2), ror32(0xc8b52570, countV2), ror32(0xebc2f8cd, countV2), ror32(0x7c104d93, countV2)]; const endCount = (countV2 + 6) & 255; const end = [ror32(0x19be4866, endCount), ror32(0xe85986b4, endCount), ror32(0xe19b326e, endCount), ror32(0x71d1d7d4, endCount)]; const m = []; for (let i = 0; i < 16; i += 1) m.push(message.readUInt32LE(i * 4)); let [a,b,c,d] = start;
    const run = (kind, order, shifts, offset) => { for (let i = 0; i < 16; i += 1) { const phase = i & 3; const next = phase === 0 ? md5V3Step(kind,a,b,c,d,m[orders[offset + i]],shifts[i],sv[offset + i]) : phase === 1 ? md5V3Step(kind,d,a,b,c,m[orders[offset + i]],shifts[i],sv[offset + i]) : phase === 2 ? md5V3Step(kind,c,d,a,b,m[orders[offset + i]],shifts[i],sv[offset + i]) : md5V3Step(kind,b,c,d,a,m[orders[offset + i]],shifts[i],sv[offset + i]); if (phase === 0) a = next; else if (phase === 1) d = next; else if (phase === 2) c = next; else b = next; } };
    run(0, orders, [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22], 0);
    run(1, orders, [5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20], 16);
    run(2, orders, [4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23], 32);
    run(3, orders, [6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21], 48);
    const ret = Buffer.alloc(16); ret.writeUInt32LE(u32((start[0] + a) ^ end[0]), 0); ret.writeUInt32LE(u32((start[1] + b) ^ end[1]), 4); ret.writeUInt32LE(u32((start[2] + c) ^ end[2]), 8); ret.writeUInt32LE(u32((start[3] + d) ^ end[3]), 12); return Buffer.concat([ret, le32(sumMd5(ret))]);
}
function branch2F13(iv, querySm3, bodyMd5, tsBytes, khronos) { const v = (iv & 13) * 86; const ivV0 = ((v >>> 15) & 255) + ((v >>> 8) & 255); const n1 = [0x8980f29b,0xeb549c7f,0xb08726db,0xd40cb5e6,0xe8f559e4][ivV0]; const countV1 = (n1 + khronos + 1) & 255; const countV2 = u32(n1 + khronos); const shift = (countV2 + 5) & 7; const seed = [0x84,0x96,0x77,0x9d,0xd4,0x15,0x0b,0xf8]; const pad = Buffer.from(seed.map((value) => ((value | (value << 8)) >> shift) & 255)); const input = Buffer.concat([querySm3,bodyMd5,tsBytes,pad,Buffer.from('a0010000','hex')]); return md5SumV3(input,countV2,BRANCH2_ORDERS.subarray(ivV0 << 6,(ivV0 + 1) << 6),countV1); }
function bxor(a, b) { const out = Buffer.alloc(Math.min(a.length, b.length)); for (let i = 0; i < out.length; i += 1) out[i] = a[i] ^ b[i]; return out; }
function hashF13(querySm3, bodyMd5, tsBytes, khronos) {
    const iv = getIv(getIv(getIv(0x20230928, querySm3), bodyMd5), tsBytes); const low = iv & 15; const ivV0 = (low * 171) >> 9; const branch = low - ivV0 * 3;
    if (branch === 2) return branch2F13(iv, querySm3, bodyMd5, tsBytes, khronos);
    if (branch !== 0) return Buffer.concat([querySm3.subarray(0, 16), bodyMd5, le32(sumMd5(Buffer.concat([querySm3, bodyMd5]))) ]);
    const ivV1List = [0xc4a78580, 0xb3c0fd39, 0xc58c5686, 0xc9aa3ba7, 0xf5a7adf2, 0x963c2ed1]; const ivV1 = ivV1List[ivV0]; const countV1 = (ivV1 + khronos + 1) & 255; const countV2 = u32(ivV1 + khronos);
    const tt02 = [0xebb64faf,0x7aadcc2,0xcf3187bf,0xe01138ff,0x6d0bfcff,0x5a30a3be,0xb41ad638,0x34180eb8,0xf233eb6f,0xb1a584cc,0xccc30dc7,0x47d1db51,0xd55653de,0x70a84fa1,0x57473c12,0xf76f0288,0x2c077f0a,0xda0dcad0,0xfbb86f6c,0xfdc4cf00,0x688a020d,0xe676c6a6,0x8cd6338b,0x1a3c8d0e,0xcce8b06b,0x6ad0ed0b,0xa0522717,0xdc71ac83,0x2285db71,0xd5b4dda6,0x736f8650,0x6560306c,0x617ce2a6,0xe423417e,0xa40e143,0x544e4032,0x88dffb2a,0x716c1ae0,0x4c467a88,0x5b23bb3,0xe1d0b866,0xbaa3dcb8,0xae3374d3,0xc3381a50,0x1702f75b,0xfe6da368,0xf0b4cf48,0x4e0ffbb8,0x72aad10d,0x26c53a3d,0xf2bce0f6,0xb4557581,0x4a257fdd,0x8c3182a2,0xab0b3b86,0x3d5dfb14,0x4f103634,0xd37b52d7,0x444eff16,0xeb0a33d1,0x6ca86f6e,0x284ba7,0x8387cfa,0x5fb37586];
    const tt = tt02.map((value) => ror32(value, countV1)); const n0 = (countV2 + 2) & 7; const seed = [0xfa,0x45,0x61,0xd7]; const pad = Buffer.from(seed.map((value) => ((value | (value << 8)) >> n0) & 255));
    const data = Buffer.concat([querySm3, bodyMd5, tsBytes, pad, Buffer.from('00000000000001a0','hex')]); const di = []; for (let i = 0; i < data.length; i += 4) di.push(data.readUInt32BE(i)); let di0 = di[0]; for (let i = 0; i < 112; i += 1) { const di1 = di[i + 1]; const di14 = di[i + 14]; const r1 = rol32(di1, 14) ^ rol32(di1, 25) ^ (di1 >>> 3); const r2 = rol32(di14, 13) ^ rol32(di14, 15) ^ (di14 >>> 10); di.push(u32(di0 + di[i + 9] + r1 + r2)); di0 = di1; }
    const init = [0x7aba4fc8,0x67166507,0x6403fa00,0x340f512f,984304912,3005047866,2874125293,2152413264].map((v) => ror32(v, countV2 & 31)); const chosen = [[101,5,7,6,3,2,1,0,5,4,3],[96,0,6,7,5,3,2,1,5,4,4],[96,7,6,2,1,4,0,5,4,3,5],[99,3,6,2,4,5,1,0,0,7,6],[96,0,5,6,7,3,1,2,5,4,4],[100,2,0,3,5,4,6,7,2,1,5]][ivV0]; let d = init.slice(); for (let i = 0; i < chosen[0]; i += 1) { const base = ivV1 + i; const n0v = di[base & 127]; const n1 = ((d[chosen[3]] ^ d[chosen[4]]) & d[chosen[1]]) ^ d[chosen[3]]; const n2 = rol32(d[chosen[1]],26)^rol32(d[chosen[1]],21)^rol32(d[chosen[1]],7); const n4 = u32(n0v+n1+n2+tt[base&63]+d[chosen[5]]); const n5=rol32(d[chosen[2]],30)^rol32(d[chosen[2]],19)^rol32(d[chosen[2]],10); const n6=(d[chosen[2]]&d[chosen[6]])|((d[chosen[2]]|d[chosen[6]])&d[chosen[7]]); const n7=u32(n5+n6); const old=d[chosen[9]]; d.unshift(d.pop()); d[chosen[10]]=u32(n7+n4); d[chosen[8]]=u32(old+n4); }
    const ret = Buffer.alloc(32); for (let i = 0; i < 8; i += 1) ret.writeUInt32BE(u32(d[i]+init[i]), i*4); const folded = bxor(ret.subarray(0,16), ret.subarray(16)); folded.copy(ret,0); return Buffer.concat([ret.subarray(0,16), le32(sumMd5(ret.subarray(0,16)))]);
}
function reverseBits(value) { let result = 0; for (let i = 0; i < 8; i += 1) result = (result << 1) | ((value >> i) & 1); return result; }
function rc4Gorgon(data, key) {
    const s = Array.from({ length: 256 }, (_v, i) => i); let j = 0;
    for (let i = 0; i < 256; i += 1) { j = (j + s[i] + key[i % key.length]) & 255; s[i] = s[j]; }
    let i = 0; j = 0;
    return Buffer.from(data.map((value) => { i += 1; const x = s[i]; j += x; const y = s[j & 255]; s[i] = y; return value ^ s[(y + y) & 255]; }));
}
function xGorgon(query, body, timestamp, random) {
    const sdk = Buffer.alloc(4); sdk.writeUInt32LE(67503104);
    const input = Buffer.concat([crypto.createHash('md5').update(query).digest().subarray(0, 4), body ? crypto.createHash('md5').update(body).digest().subarray(0, 4) : Buffer.alloc(4), Buffer.alloc(4), sdk, be32(timestamp)]);
    const key = [0x4a, 0x40, 0x16, (random >> 8) & 255, 0x47, 0x6c, 0x01, random & 255]; const out = rc4Gorgon([...input], key);
    for (let i = 0; i < out.length; i += 1) { let value = out[i]; value = ((value >> 4) | (value << 4)) & 255; const next = i + 1 < out.length ? out[i + 1] : out[0]; out[i] = (~(reverseBits((next ^ value) & 255) ^ 20)) & 255; }
    return Buffer.concat([Buffer.from('8404', 'hex'), Buffer.from([random & 255, (random >> 8) & 255, 0x40, 0x01]), out]).toString('hex');
}
function deviceProto(deviceId) { return proto([[1,1,'sint'],[2,2,'sint'],[3,'8662'],[4,deviceId],[5,PROCESS_NONCE],[6,'!noperm!'],[7,-888888,'sint'],[8,-888888,'sint'],[9,3,'sint'],[10,-888888,'sint'],[11,'!notset!'],[12,'Asia/Shanghai,8'],[13,'zh_CN'],[14,4,'sint'],[16,0,'float'],[17,0,'float'],[18,0,'float'],[19,0,'float'],[20,0,'float'],[21,0,'float'],[22,'16'],[23,41,'sint'],[24,36,'sint'],[25,PROCESS_STARTED,'sint'],[26,PROCESS_STARTED,'sint'],[27,PROCESS_STARTED,'sint'],[28,PROCESS_STARTED,'sint'],[29,-1,'sint'],[30,'25053RT47C'],[31,'Redmi'],[32,'25053RT47C'],[33,'25053RT47C'],[34,'Xiaomi'],[35,'Redmi'],[36,'Redmi'],[38,31,'sint']]); }
const SBOX = Buffer.from('+n0Ia5xZs0sEXznQOEqRmQBnpiCf9U2Ccybu3xhmgzOAAxn72f6uqqmwUsYL83klTni0NqxdGieeiNu9PGPsSRXBMB/cuFbUbM3KCUPINaPvHvSW0vwOcnuUhNHqRVpiAj/TEoE0K91+5ijypUYTATsh9mE3KSoN7Yyvv51cuyR2D3XkU4nhmI2xmmVwT1RMWKtub4sjxAcRDLrPoKSO2AU9FLLadMPX577Wf95IFj6FkKFVt3dCIsmGUC4X+WQxLJvxbRxEaOPpqJOXyzJX6+Vxaq3AzMfF/WAdoi1Hp+JRaV56zgpBtpWP97mH4DoGEIq1+FvV8LyS/3wvwugbQOwb2r26mJEMsiuDQTRn+wrYdrVGBVlhI3WQhyrjUBVMrLF5667llUcEaPCGPVGLD8qO5LlO8hKCvA7V9+8oJc9bXelqVQLhM76T5/WtnT45JKji+hdX0HoNCDDWuKON/QeaxB5uImSX0h2wv0VmP2zd2yeApxHcpsVS+MC2yFwAc2B7oBkTqsk1SEvTpM2fmfMQREBUfin0Bh+iq6EvPPavhWI2IX9e3yAas7Tm/3KEj2UmlFp36kN4x0rMLBRrxuh0U/zUHM4xcAMYjJY4MonxOl/X+alpt2M3WMI7w3HLnpIBigtNiJu7T21v4P6lSd5WFgntnMEt7oF92XzRLkJbTcGmXepE/UVOG6E/0YnhfS+q26utWcuxzpooyeD2cDlK1/8w9d28VzsRjbLuALbmGlp8+d7EzS6Au7lMpZ+ECMZvQmzwJ+eLOpxR+2chdUExp8ogQyq3v9l68rX4jCwjg0+PYKAEEzcU4wHFY2ZcdIHfWL1okD3SszT0GZMyKdZJrg1L2AeerB4tC0C4crp2EHGo5FYdSP7lwkeR2ocmnR+Ia8CYviUJlzOjhRZef9xuVOn3qcjow3fQgivsAmKKkg4+sA8F8/GWeDiGNhg8JM8KtFPMYWWkx5TVFX5t73kiNRJqjlIGVXtGZFCV4gzt0xcDopuZ6xz8r9Rzafpf9ywev8jh8592gHFIqpStZPuJxmDDMrNN0uBE3V+oscdoIzTJbRJ/t+sVvqnReJOgDJKk10fjisJwqyZBmnmn2BSFj8BvVtCMEbkuPOKdzw7eA11GPs04Qw8zWtkaZWwiO/wwpojqN6K0jY5RnNZA7vn4hPSul+nKCkVnVwQvg1zVxcSCtqORmB9KrJaBbssbCQivGJVJfVTt+hYxOtq4ZvWl8f4QAQZ0zGPffCgl9s6yT4vlvIdpu4YhBwA25wtQWZsc6GJYGWHyvSdeuh3mmUI9DSq13Fsp8C1MU3tqc04/df9LoTUXVXI5INOw/e8C7Hd+5CvbkMEFnnrUUmskEw==','base64');
function xorBytes(a, b) { const out = Buffer.from(a); for (let i = 0; i < out.length; i += 1) out[i] ^= b[i % b.length]; return out; }
function matrix(bytes) { return Array.from({ length: 4 }, (_v, i) => Array.from(bytes.subarray(i * 4, i * 4 + 4))); }
function flat(rows) { return Buffer.from(rows.flat()); }
function aesMix(rows) { for (let i = 0; i < 4; i += 1) { const t=rows[0][i]^rows[1][i]^rows[2][i]^rows[3][i]; const u=rows[0][i]; const xt=(x)=>((x<<1)^((x&128)?0x1b:0))&255; rows[0][i]^=t^xt(rows[0][i]^rows[1][i]); rows[1][i]^=t^xt(rows[1][i]^rows[2][i]); rows[2][i]^=t^xt(rows[2][i]^rows[3][i]); rows[3][i]^=t^xt(rows[3][i]^u); } }
class AesV3 {
    constructor(key, khronos) { this.wordSize=khronos&3; this.box=SBOX.subarray(this.wordSize*256,(this.wordSize+1)*256); this.con=[[1,0,2,3],[1,3,0,2],[0,1,3,2],[1,0,2,3]][this.wordSize]; this.con2=[[1,0,2,3],[2,0,3,1],[0,1,3,2],[1,0,2,3]][this.wordSize]; this.order=[[0,9,14,11,4,13,2,7,8,1,6,15,12,5,10,3],[0,9,14,15,4,13,2,7,8,1,6,3,12,5,10,11],[0,9,14,7,4,13,2,11,8,1,6,3,12,5,10,15],[0,9,14,11,4,13,2,7,8,1,6,15,12,5,10,3]][this.wordSize]; const init=[0xca025ddc,0x823dc546,0xc9420583,0xc298225f][this.wordSize]; const initial=Buffer.alloc(16); for(let i=0;i<4;i+=1)initial.writeUInt32LE(init,i*4); const mk=xorBytes(initial,key); const expanded=Buffer.concat([mk,Buffer.alloc(32)]); let rounds=8; for(let i=4;i<12;i+=1){let at=4*(i-1);let a=expanded[at],b=expanded[at+1],c=expanded[at+2],d=expanded[at+3];if((i&3)===0){const t=(u32(init>>((rounds&24)))^this.box[b])&255;b=this.box[c];c=this.box[d];d=this.box[a];a=t;}rounds+=2;expanded[at+4]=a^expanded[at-12];expanded[at+5]=b^expanded[at-11];expanded[at+6]=c^expanded[at-10];expanded[at+7]=d^expanded[at-9];} this.keys=Array.from({length:12},(_v,i)=>Array.from(expanded.subarray(i*4,i*4+4))); }
    add(rows,key) { for(let i=0;i<4;i+=1) for(let j=0;j<4;j+=1) rows[i][j]^=key[i][j]; }
    addCon(rows, keys) { for(let i=0;i<4;i+=1) for(let j=0;j<4;j+=1) rows[i][j]^=keys[i][this.con2[j]]; }
    sub(rows) { for(let i=0;i<4;i+=1) for(let j=0;j<4;j+=1) rows[i][j]=this.box[rows[i][j]]; const old=rows.map((x)=>x.slice()); for(let i=0;i<4;i+=1) rows[i]=old[this.con2[i]]; }
    shift(rows) { const b=flat(rows); for(let i=0;i<16;i+=1) rows[Math.floor(i/4)][i%4]=b[this.order[i]]; }
    shiftCon(rows) { const old=rows.map((x)=>x.slice()); for(let i=0;i<4;i+=1) rows[i]=this.con2.map((x)=>old[i][x]); }
    block(value) { const rows=matrix(value); this.addCon(rows,this.keys.slice(0,4)); for(let i=1;i<3;i+=1){this.sub(rows);this.shift(rows);if(i===1){this.shiftCon(rows);aesMix(rows);}this.addCon(rows,this.keys.slice(i*4));}this.add(rows,this.keys.slice(4));return flat(rows); }
    encrypt(data, iv) { const source=Buffer.from(data); const plaintext=Buffer.alloc(32); for(let i=0;i<31;i+=1){const at=i*8;const n0=(source[at]>>4)&2;const n1=n0|(source[at+1]&64);const n2=n1|((source[at+2]>>2)&1);const n3=n2|((source[at+3]<<3)&128);const n4=n3|((source[at+4]>>1)&4);const n5=n4|((source[at+5]<<3)&16);const n6=n5|((source[at+6]<<5)&32);plaintext[i]=n6|((source[at+7]>>4)&8);} plaintext[31]=1; const blocks=[]; let previous=Buffer.from(iv); for(let i=0;i<plaintext.length;i+=16){const value=this.block(xorBytes(plaintext.subarray(i,i+16),previous));blocks.push(value);previous=value;} const key=Buffer.concat(blocks); const out=Buffer.from(source); for(let i=0;i<31;i+=1){const at=i*8; const k=key[i]; out[at]&=0xdf;out[at]|=(k<<4)&32;out[at+1]&=0xbf;out[at+1]|=k&64;out[at+2]&=0xfb;out[at+2]|=(k<<2)&4;out[at+3]&=0xef;out[at+3]|=(k>>3)&16;out[at+4]&=0xf7;out[at+4]|=(k+k)&8;out[at+5]&=0xfd;out[at+5]|=(k>>3)&2;out[at+6]&=0xfe;out[at+6]|=(k>>5)&1;out[at+7]&=0x7f;out[at+7]|=(k<<4)&128;} return Buffer.concat([key.subarray(-1),out]); }
}
function xmxor(data, key) { const encoded=Buffer.alloc(data.length); for(let i=0;i<data.length;i+=1){const at=(i*4)&28;const d0=key[at],d1=key[at+1];let d2=((((data[i]<<4)|(data[i]>>>4))&255)+d0);d2=(~d2)^d1;d2=((((d2&255)<<3)|((d2&255)>>>5))&255);d2=(d2+d1)&255;d2=(d2^d0)&255;encoded[data.length-i-1]=(~d2)&255;} let last=encoded[encoded.length-1]^encoded[encoded.length-2];const first=encoded[0];encoded[0]=(~last+first)&255;encoded[1]=((encoded[0]^encoded[encoded.length-1]^254)+encoded[1])&255;encoded[2]=(encoded[2]+((last-first)^(((encoded[1]<<3)|(encoded[1]>>>5))&255)^2))&255;for(let i=0;i<encoded.length-4;i+=1){const temp=(((encoded[i+2]<<3)|(encoded[i+2]>>>5))&255)^encoded[i+1]^(i+3);encoded[i+3]=(~temp+encoded[i+3])&255;}encoded[encoded.length-1]^=encoded[encoded.length-2];let sum=0;for(let i=0;i<encoded.length-1;i+=1)sum+=encoded[i+1];encoded[0]=((encoded[0]^encoded[1])+sum)&255;return encoded; }
function keyHash(signKey, random) { const input=Buffer.concat([signKey,le32(random),signKey]); const hash=sm3(input); const d1=(random>>16)&255; let d2=((d1<<11)|(random>>>24))^(d1>>5)^d1; d2=(~d2)>>>0; return [hash,le32(d2)]; }
function buildMedusa(url, body, khronos, device) {
    const bodyMd5=body?crypto.createHash('md5').update(body).digest():Buffer.alloc(16); const querySm3=sm3(url.split('?')[1]); const ts=le32(khronos); const queryBodyTs=hashF13(querySm3,bodyMd5,ts,khronos); const nested=proto([[1,111,'sint'],[2,10,'sint'],[3,694367,'sint'],[5,586952199,'sint']]); const messageRand=Math.floor(Math.random()*0x100000000); const envLaunch=Math.floor(Math.random()*21)+100; const envPid=Math.floor(Math.random()*2000)+10001; const env=proto([[1,envLaunch,'sint'],[2,146331399,'sint'],[3,146331396,'sint'],[5,7,'sint'],[6,'v04.06.04.03-bugfix'],[7,envPid,'sint'],[12,deviceProto(device.device_id),'message'],[13,proto([[1,Math.floor(Date.now()/1000),'sint'],[2,-2,'sint'],[4,200,'sint']]),'message'],[14,device.version_name]]); const queryHash=sm3(Buffer.concat([Buffer.from(url.split('?')[1]),bodyMd5,Buffer.from('none')])); const message=proto([[1,Buffer.from('f7e85ffad7d7dc3bd62ac87057cf6118','hex'),'bytes'],[2,3,'sint'],[3,messageRand,'sint'],[4,'8662'],[5,device.device_id],[6,'1588093228'],[7,device.version_name],[8,'v04.06.04-ml-android'],[9,67503104,'sint'],[10,Buffer.from('4001000000000000','hex'),'bytes'],[12,khronos,'sint'],[13,queryBodyTs,'bytes'],[14,querySm3.subarray(0,6),'bytes'],[15,nested,'message'],[16,PROCESS_NONCE],[17,khronos,'sint'],[19,queryHash,'bytes'],[20,'none'],[21,312,'sint'],[23,env,'message'],[24,'{\"cmr\":16777216,\"cmr2\":16777216,\"un_h\":1879194040,\"vpn\":0,\"kd\":0,\"fkd\":3672518972,\"pd\":-1872573247,\"dyn\":\"\",\"do\":0,\"tk\":true}']]); const random=Math.floor(Math.random()*0x100000000); const [hash,seed]=keyHash(Buffer.from('8ebdfa3806ecc5cee79423e6029ed82540bc2218bb7eae f71cb691f7aa8aa2f5'.replace(/ /g,''),'hex'),random); let transformed=xmxor(message,hash); transformed=Buffer.concat([Buffer.from('4001000000000000','hex'),transformed]).reverse(); for(let i=0;i<transformed.length;i+=1)transformed[i]^=seed[(~i)&3]; const check=((querySm3[0]&63)<<14)|0x18000001|((queryBodyTs[0]&63)<<8); const xmRand=Math.floor(Math.random()*0x100000000); const packed=Buffer.concat([Buffer.from([0x35]),le32(xmRand),le32(check),transformed,Buffer.from([random>>16,random>>24])]); const encrypted=new AesV3(Buffer.from('f1593376766ea98d34f31b057a9d5be4','hex'),khronos).encrypt(packed,Buffer.from('1fe109a4125283f418de9e051a969e12','hex')); const version=Buffer.from('03000000f7e85ffad7d7dc3bd62ac87057cf6118','hex'); const prefix=Buffer.alloc(20); for(let i=0;i<20;i+=4) prefix.writeUInt32LE(u32(version.readUInt32LE(i)^khronos),i); return Buffer.concat([prefix,Buffer.from([random&255,(random>>8)&255,0,1]),encrypted]).toString('base64');
}
function helios(khronos) {
    const random = Math.floor(Math.random() * 0x100000000); const data = Buffer.concat([le32(random), Buffer.from('8662')]); const digest = crypto.createHash('md5').update(data).digest(); const ascii = Buffer.from(digest.toString('hex'), 'ascii'); const words = [];
    for (let i = 0; i < 4; i += 1) words.push(ascii.readBigUInt64LE(i * 8)); const table = [words[0]]; let b0 = words[0]; let b8 = words[1]; words.splice(0, 2);
    for (let i = 0; i < 34; i += 1) { let x8 = BigInt.asUintN(64, ror64(b8, 8) + b0); x8 = BigInt.asUintN(64, x8 ^ BigInt(i)); words.push(x8); x8 = BigInt.asUintN(64, x8 ^ ror64(b0, 61)); table.push(x8); b0 = x8; b8 = words.shift(); }
    const text = Buffer.from(`${khronos}-1588093228-8662`); const pad = Buffer.alloc(Math.ceil((text.length + 1) / 16) * 16, 16 - (text.length % 16)); text.copy(pad); const output = [];
    for (let at = 0; at < pad.length; at += 16) { let a = pad.readBigUInt64LE(at); let b = pad.readBigUInt64LE(at + 8); for (let i = 0; i < 34; i += 1) { b = BigInt.asUintN(64, table[i] ^ (a + ror64(b, 8))); a = BigInt.asUintN(64, b ^ ror64(a, 61)); } const block = Buffer.alloc(16); block.writeBigUInt64LE(a); block.writeBigUInt64LE(b, 8); output.push(block); }
    return Buffer.concat([le32(random), ...output]).toString('base64');
}

function branchOf(url, body, khronos, precomputedBodyMd5 = null) { const bodyMd5 = precomputedBodyMd5 || (body ? crypto.createHash('md5').update(body).digest() : Buffer.alloc(16)); const q = sm3(url.split('?')[1]); const iv = getIv(getIv(getIv(0x20230928, q), bodyMd5), le32(khronos)); const low = iv & 15; return low - (((low * 171) >> 9) * 3); }
function playbackRequest(payload, identity, apiBase = VIDEO_API) {
    // v04.10.03 mobile playback signing. The v3 medusa is rejected with an empty
    // HTTP 200 by the current player endpoint; v5 binds the registered device
    // identity into both the query and the medusa plaintext. Search/catalogue
    // endpoints still use the legacy v3 signer elsewhere in this module.
    const body = gzipSync(Buffer.from(payload));
    const { device_id, iid, cdid } = identity || {};
    const values = {
        ...V5_PLAYBACK_QUERY,
        iid: iid || '', cdid: cdid || '', device_id: device_id || '',
    };
    const { url, headers: signedHeaders } = signPlaybackV5(apiBase, values, body);
    const headers = {
        'User-Agent': V5_PLAYBACK_UA, Accept: 'application/json',
        'Content-Encoding': 'gzip',
        ...signedHeaders,
    };
    // The transport supplies cookies scoped to the destination from the active session.
    return { url, body, headers };
}

function singleVideoModelRequest(vid, identity, apiBase = V5_SINGLE_APIS[0]) {
    const payload = JSON.stringify({
        video_id: String(vid),
        biz_param: {
            detail_page_version: 0, device_level: 1, disable_digg_stat: false,
            disable_video_relate_book: false, need_all_video_definition: true,
            need_mp4_align: false, use_os_player: false, use_server_dns: false,
            video_platform: 1024,
        },
    });
    return playbackRequest(payload, identity, apiBase);
}

function shortplayRequest(vid, identity, apiBase = SHORTPLAY_API) {
    const khronos = Math.floor(Date.now() / 1000);
    const query = pythonUrlEncode({
        iid: identity?.iid || '',
        device_id: identity?.device_id || '',
        aid: '1967',
        app_name: 'novelapp',
        version_code: '72132',
        version_name: '7.2.1.32',
        device_platform: 'android',
        device_brand: 'Xiaomi',
        os_version: '13',
        cdid: identity?.cdid || '',
    });
    const url = `${apiBase}?${query}`;
    const payload = JSON.stringify({
        video_id: String(vid),
        content_type: 1004,
        biz_param: {
            detail_page_version: 0, device_level: 3, disable_digg_stat: false, disable_video_relate_book: false,
            from_video_id: '', need_all_video_definition: true, need_mp4_align: false, source: 4,
            use_os_player: false, use_server_dns: false, video_platform: 3,
        },
    });
    const body = Buffer.from(payload);
    const signerHeaders = PlayerSigner.headers(query, body, khronos);
    const headers = {
        'User-Agent': 'com.dragon.read',
        'Content-Type': 'application/json; charset=utf-8',
        ...signerHeaders,
    };
    // Session cookies are added by requestJson after domain/path/expiry checks.
    return { url, body, headers };
}

// GET video_tab uses the same registered identity and verified 7.4.7.32 playback profile.
function tabVideoModelRequest(vid, identity, apiBase = TAB_APIS[0]) {
    const values = {
        ...V5_PLAYBACK_QUERY,
        iid: identity?.iid || '', cdid: identity?.cdid || '', device_id: identity?.device_id || '',
        video_id: String(vid), video_id_type: '0', device_level: '1',
        need_all_video_definition: '1', need_mp4_align: '0', use_os_player: '0',
        video_platform: '1024', source: '0', from_video_id: '',
    };
    // GET video_tab requires v5 signing over empty bytes MD5(""), not null (16 zero bytes).
    const { url, headers } = signPlaybackV5(apiBase, values, Buffer.alloc(0));
    return {
        url,
        headers: {
            'User-Agent': V5_PLAYBACK_UA,
            Accept: 'application/json; charset=utf-8',
            'Accept-Language': 'zh-CN,zh;q=0.9',
            ...headers,
        },
    };
}

function parseSearchInteger(value) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value.trim()))) return null;
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= 0 ? number : null;
}
function signedSearchRequest({ keyword, page = 1, cursor = null, identity } = {}) {
    const pg = parseSearchInteger(page);
    if (pg === null || pg < 1 || pg > 50) throw Object.assign(new Error('App 搜索页码需为 1 至 50 的整数'), { code: 'APP_INPUT' });
    if (![identity?.device_id, identity?.iid].every(value => typeof value === 'string' && /^\d{1,30}$/.test(value) && /[1-9]/.test(value))
        || typeof identity?.cdid !== 'string' || !/^[a-f0-9-]{36}$/i.test(identity.cdid)) {
        throw Object.assign(new Error('App 搜索设备身份无效'), { code: 'APP_INPUT' });
    }
    // Search uses the hongguoTV 7.2.2.32 profile and only hash branch 0.
    const device = { ...DEVICE, version_code: '72232', version_name: '7.2.2.32', manifest_version_code: '72232',
        update_version_code: '72232', pv_player: '72232', iid: identity.iid, device_id: identity.device_id, cdid: identity.cdid };
    const khronos = Math.floor(Date.now() / 1000), ticketBase = Date.now();
    const base = { ...device, query: String(keyword || '').slice(0, 80), count: '20', tab_type: '11',
        bookshelf_search_plan: '4', use_correct: 'true', user_is_login: '0' };
    if (cursor?.search_id) base.search_id = cursor.search_id;
    if (cursor?.passback) base.passback = cursor.passback;
    const offset = parseSearchInteger(cursor?.next_offset) ?? (pg - 1) * 20;
    base.offset = String(offset);
    let requestTicket = ticketBase, query = '', url = '';
    for (let n = 0; n < 128; n += 1) {
        requestTicket = ticketBase + n;
        query = pythonUrlEncode({ ...base, ts: String(khronos), _rticket: String(requestTicket) });
        url = `${SEARCH_API}?${query}`;
        if (branchOf(url, null, khronos) === 0) break;
        if (n === 127) throw new Error('无法生成搜索请求签名');
    }
    const random = Math.floor(Math.random() * 65536);
    const headers = {
        'User-Agent': SEARCH_UA, Accept: 'application/json; charset=utf-8,application/x-protobuf',
        'x-ss-req-ticket': String(requestTicket), 'x-tt-request-tag': 't=0;n=0', 'sdk-version': '2',
        'passport-sdk-version': '50561', 'x-xs-from-web': '0', 'x-khronos': String(khronos),
        'x-ladon': be32(khronos).toString('base64'), 'x-argus': le32(khronos).toString('base64'),
        'x-gorgon': xGorgon(query, null, khronos, random), 'x-helios': helios(khronos),
        'x-medusa': buildMedusa(url, null, khronos, device), 'x-tt-dt': '',
    };
    return { url, headers };
}

// Catalogue cursors belong to one anonymous identity; keep it in memory for this process only.
const metadataDevice = { ...DEVICE, version_code: '73532', version_name: '7.3.5.32', manifest_version_code: '73532',
    update_version_code: '73532', pv_player: '73532', iid: localId(), device_id: localId() };
function getActiveMetadataDevice() {
    const current = typeof getPlaybackDevice.getCurrentDevice === 'function' ? getPlaybackDevice.getCurrentDevice() : null;
    if (current?.device_id && current?.iid) {
        return {
            ...DEVICE,
            version_code: '73532',
            version_name: '7.3.5.32',
            manifest_version_code: '73532',
            update_version_code: '73532',
            pv_player: '73532',
            iid: current.iid,
            device_id: current.device_id,
            cdid: current.cdid || metadataDevice.cdid,
        };
    }
    return metadataDevice;
}
function signedMetadataRequest(apiPath, values = {}, payload = null) {
    if (!['/reading/distribution/category/landpage/v/', '/reading/bookapi/bookmall/cell/change/v', '/reading/bookapi/bookmall/tab/v', '/reading/bookapi/plan/v', '/reading/user/celebrity/homepage/v1/', '/reading/user/celebrity/works/v1/'].includes(apiPath)) {
        throw new Error('不支持的 App 目录接口');
    }
    const targetDevice = getActiveMetadataDevice();
    const body = payload === null ? null : Buffer.from(JSON.stringify(payload));
    const bodyMd5Buf = body ? crypto.createHash('md5').update(body).digest() : Buffer.alloc(16);
    const khronos = Math.floor(Date.now() / 1000), ticketBase = Date.now();
    let query, url, requestTicket;
    for (let n = 0; n < 128; n += 1) {
        requestTicket = ticketBase + n;
        query = pythonUrlEncode({ ...values, ...targetDevice, ts: String(khronos), _rticket: String(requestTicket) });
        url = `https://api5-normal-sinfonlineb.fqnovel.com${apiPath}?${query}`;
        if (branchOf(url, body, khronos, bodyMd5Buf) === 0) break;
        if (n === 127) throw new Error('无法生成 App 目录请求签名');
    }
    const headers = {
        'User-Agent': VIDEO_UA.replace('71332', '73532'), Accept: 'application/json', 'Accept-Encoding': 'identity',
        'x-xs-from-web': '0', 'sdk-version': '2', 'x-ss-dp': '8662', 'x-tt-store-region': 'cn', 'x-tt-store-region-src': 'did',
        'x-ss-req-ticket': String(requestTicket), 'x-khronos': String(khronos),
        'x-gorgon': xGorgon(query, body, khronos, Math.floor(Math.random() * 65536)),
        'x-ladon': be32(khronos).toString('base64'), 'x-argus': le32(khronos).toString('base64'),
        'x-helios': helios(khronos), 'x-medusa': buildMedusa(url, body, khronos, targetDevice), 'x-tt-dt': '',
    };
    if (body) { headers['Content-Type'] = 'application/json; charset=utf-8'; headers['x-ss-stub'] = md5(body); }
    return { url, headers, body };
}

// 账号接口签名（登录态 Cookie 由调用方自行携带，不走 requestJson 的匿名设备 Cookie 注入）。
// 仅保留账号资料、观看进度同步与官方个性化推荐白名单路径。
const ACCOUNT_API_ALLOWLIST = [
    '/reading/user/info/v1/',
    '/reading/bookapi/read_history/list/v1/',
    '/reading/bookapi/read_history/update/v1/',
    '/reading/bookapi/read_progress/list/v1/',
    '/reading/bookapi/multi-detail/v1/',
    '/reading/bookapi/read_progress/upload/v1/',
    '/reading/bookapi/bookmall/tab/v',
    '/reading/bookapi/bookmall/cell/change/v',
];
function signedAccountRequest(apiPath, values = {}, identity, { payload = null, gzip = false, host = 'api5-normal-sinfonlinea.fqnovel.com' } = {}) {
    if (!ACCOUNT_API_ALLOWLIST.includes(apiPath)) throw Object.assign(new Error('不支持的账号接口'), { code: 'APP_INPUT' });
    if (![identity?.device_id, identity?.iid].every(value => typeof value === 'string' && /^\d{1,30}$/.test(value) && /[1-9]/.test(value))
        || typeof identity?.cdid !== 'string' || !/^[a-f0-9-]{36}$/i.test(identity.cdid)) {
        throw Object.assign(new Error('账号请求设备身份无效'), { code: 'APP_INPUT' });
    }
    const write = payload !== null;
    const versionCode = write ? '73932' : '72232';
    const versionName = write ? '7.3.9.32' : '7.2.2.32';
    const device = { ...DEVICE, version_code: versionCode, version_name: versionName, manifest_version_code: versionCode,
        update_version_code: versionCode, pv_player: versionCode, iid: identity.iid, device_id: identity.device_id, cdid: identity.cdid };
    const body = write ? (gzip ? gzipSync(Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload))) : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload))) : null;
    const bodyMd5Buf = body ? crypto.createHash('md5').update(body).digest() : Buffer.alloc(16);
    const khronos = Math.floor(Date.now() / 1000), ticketBase = Date.now();
    let requestTicket = ticketBase, query = '', url = '';
    for (let n = 0; n < 128; n += 1) {
        requestTicket = ticketBase + n;
        query = pythonUrlEncode({ ...values, ...device, ts: String(khronos), _rticket: String(requestTicket) });
        url = `https://${host}${apiPath}?${query}`;
        if (branchOf(url, body, khronos, bodyMd5Buf) === 0) break;
        if (n === 127) throw new Error('无法生成账号请求签名');
    }
    const headers = {
        'User-Agent': SEARCH_UA.replace('72232', versionCode), Accept: 'application/json; charset=utf-8,application/x-protobuf',
        'x-ss-req-ticket': String(requestTicket), 'x-tt-request-tag': 't=0;n=0', 'sdk-version': '2',
        'passport-sdk-version': '50561', 'x-xs-from-web': '0', 'x-khronos': String(khronos),
        'x-ladon': be32(khronos).toString('base64'), 'x-argus': le32(khronos).toString('base64'),
        'x-gorgon': xGorgon(query, body, khronos, Math.floor(Math.random() * 65536)), 'x-helios': helios(khronos),
        'x-medusa': buildMedusa(url, body, khronos, device), 'x-tt-dt': '',
    };
    if (body) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        headers['x-ss-stub'] = md5(body);
        if (gzip) headers['Content-Encoding'] = 'gzip';
    }
    return { url, headers, body };
}

function parseFallback(value) {
    if (typeof value === 'string') { const parsed = jsonBody(value); return parsed?.fallback_api || value; }
    if (Array.isArray(value)) return str(value[0]);
    return str(value?.fallback_api);
}
function deriveContentKey(value) {
    const raw = Buffer.from(str(value).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (raw.length < 3) throw new Error('spade_a too short');
    let v8 = raw.length - (raw[0] ^ raw[1] ^ raw[2]) + 47;
    v8 = Math.min(v8, raw.length - 1);
    if (v8 < 33) throw new Error('spade_a key length invalid');
    const work = Buffer.from(raw.subarray(1, 1 + v8)); let a = 85; let b = 246;
    for (let i = 0; i < v8; i += 1) {
        const old = work[i]; const previous = i & 1 ? a : b;
        if (i & 1) a = old; else b = old;
        const pop = i.toString(2).split('1').length - 1;
        work[i] = (-21 - pop + (previous ^ old)) & 255;
    }
    const hex = work.subarray(1, 33).toString('ascii');
    if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error('App 视频密钥格式无效');
    return Buffer.from(hex, 'hex');
}

function decryptSpadeUrl(value, seed) {
    const encoded = str(value); if (!encoded) return '';
    const raw = Buffer.from(encoded, 'base64');
    if (raw.length < 5) throw new Error('spade URL ciphertext too short');
    if (raw[0] !== 0xa8 || raw[2] !== 0x01 || raw[3] !== 0x00) throw new Error('spade URL header format error');
    const cipherLength = Math.floor((raw.length - 4) / 16) * 16;
    if (!cipherLength) throw new Error('spade URL ciphertext has no complete block');
    const constants = Buffer.from('4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58', 'hex');
    const h1 = crypto.createHash('sha512').update(seed).digest(); const h2 = crypto.createHash('sha512').update(Buffer.concat([h1, constants])).digest();
    const decipher = crypto.createDecipheriv('aes-128-cbc', h2.subarray(0, 16), h2.subarray(16, 32));
    decipher.setAutoPadding(false);
    let plaintext = Buffer.concat([decipher.update(raw.subarray(4, 4 + cipherLength)), decipher.final()]);
    if (plaintext.length) {
        const padding = plaintext[plaintext.length - 1];
        if (padding >= 1 && padding <= 16 && padding <= plaintext.length) plaintext = plaintext.subarray(0, plaintext.length - padding);
    }
    while (plaintext.length && plaintext[plaintext.length - 1] === 0) plaintext = plaintext.subarray(0, plaintext.length - 1);
    return plaintext.toString('utf8');
}

function checkedUrl(value, domains) {
    let url;
    try { url = new URL(value); } catch (_) { throw Object.assign(new Error('App 片源地址格式无效'), { code: 'INVALID_RESPONSE' }); }
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') ||
        !domains.some(domain => url.hostname === domain || url.hostname.endsWith(`.${domain}`))) {
        throw Object.assign(new Error('App 片源返回了不受支持的服务地址'), { code: 'SECURITY_BLOCKED' });
    }
    return url.href;
}

async function requestJson(url, options, deadline, signal) {
    const axios = require('axios');
    const requestId = crypto.randomUUID();
    const { diagnostics, identity: explicitIdentity, attemptTimeoutMs, ...transportOptions } = options;
    const matchedIdentity = getPlaybackDevice.matchRequest(url);
    const identity = matchedIdentity || explicitIdentity || null;
    for (let redirects = 0; redirects < 4; redirects++) {
        url = checkedUrl(url, ['fqnovel.com', 'snssdk.com']);
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw Object.assign(new Error('App 片源请求超时'), { code: 'ETIMEDOUT' });
        const timeout = attemptTimeoutMs ? Math.min(attemptTimeoutMs, remaining) : remaining;
        const target = new URL(url);
        const started = Date.now();
        const session = matchedIdentity && getPlaybackDevice.beginRequest(matchedIdentity, url);
        const headers = { ...options.headers };
        if (session) {
            for (const key of Object.keys(headers)) if (key.toLowerCase() === 'cookie') delete headers[key];
            if (session.cookie) headers.Cookie = session.cookie;
        } else if (explicitIdentity?.cookie) {
            // 降级探测 DEFAULT_VERIFIED_DEVICE 等非当前设备时，附带其自身 Cookie 而不污染当前设备会话状态
            const hasCookie = Object.keys(headers).some(key => key.toLowerCase() === 'cookie');
            if (!hasCookie) headers.Cookie = explicitIdentity.cookie;
        }
        const context = { request_id: requestId, host: target.hostname, path: target.pathname,
            method: options.method || 'GET',
            ...(session ? { idle_before_request_ms: session.idle_before_request_ms,
                sent_cookie_names: session.cookie_names, sent_cookie_count: session.cookie_count } : {}),
            ...(diagnostics ? { playback_id: diagnostics.playback_id, vid: diagnostics.vid } : {}),
            ...(identity ? { device_key: deviceKey(identity) } : {}) };
        let response;
        try {
            response = await axios({
                httpsAgent: sharedApiHttpsAgent,
                ...transportOptions, headers, url, timeout, signal, maxRedirects: 0,
                responseType: 'text', transformResponse: [(data) => data],
                maxContentLength: transportOptions.maxContentLength || 2 * 1024 * 1024, maxBodyLength: 1024 * 1024,
                validateStatus: () => true,
            });
        } catch (error) {
            const isAborted = Boolean(signal?.aborted);
            const code = isAborted ? (signal.reason?.name === 'TimeoutError' ? 'ETIMEDOUT' : 'ERR_CANCELED') : ['ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
                'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ERR_CANCELED'].includes(error.code) ? error.code : 'ERR_NETWORK';
            const state = matchedIdentity && getPlaybackDevice.recordResponse(matchedIdentity, url, {}, code);
            logger.warn('AppRequest', '接口网络异常', { ...context, elapsed_ms: Date.now() - started, outcome: code, ...state });
            throw Object.assign(new Error(['ECONNABORTED', 'ETIMEDOUT'].includes(code)
                ? 'App 片源请求超时' : 'App 片源网络请求失败，请稍后重试'), { code, requestId });
        }
        const raw = typeof response.data === 'string' ? response.data : '';
        const parsed = typeof response.data === 'string' ? jsonBody(raw) : response.data;
        const businessCode = Number(parsed?.Code ?? parsed?.code ?? parsed?.status_code ?? 0);
        const outcome = response.status !== 200 ? `HTTP_${response.status}` : !raw.trim() && typeof response.data === 'string'
            ? 'EMPTY_RESPONSE' : !parsed || typeof parsed !== 'object' ? 'INVALID_RESPONSE'
                : businessCode !== 0 ? 'BUSINESS_REJECTED' : 'ok';
        const state = matchedIdentity && getPlaybackDevice.recordResponse(matchedIdentity, url, response.headers, outcome);
        const logid = String(response.headers?.['x-tt-logid'] || '').slice(0, 128);
        logger[outcome === 'ok' ? 'info' : 'warn']('AppRequest', '接口响应诊断', {
            ...context, status: response.status, elapsed_ms: Date.now() - started,
            response_bytes: Buffer.byteLength(raw), outcome, business_code: Number.isFinite(businessCode) ? businessCode : null,
            logid, retry_after: String(response.headers?.['retry-after'] || '').slice(0, 64),
            content_type: String(response.headers?.['content-type'] || '').slice(0, 128),
            ...(diagnostics?.vid && target.pathname.includes('/player/')
                ? { has_requested_video: Boolean(extractModelEntries(parsed?.data)?.[diagnostics.vid] || parsed?.data?.video_model) } : {}), ...state,
        });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
            // Do not resend a signed body to a redirect destination.
            if (options.method === 'POST' || !response.headers.location) throw Object.assign(new Error('App 接口发生不支持的跳转'), { code: 'SECURITY_BLOCKED' });
            url = checkedUrl(new URL(response.headers.location, url).href, ['fqnovel.com', 'snssdk.com']);
            continue;
        }
        if (response.status !== 200) throw Object.assign(new Error(`App 片源请求失败（HTTP ${response.status}）`), { status: response.status });
        if (typeof response.data === 'string' && !raw.trim()) {
            throw Object.assign(new Error('App 接口返回空响应，可能是签名或设备鉴权问题'), {
                code: 'EMPTY_RESPONSE',
                status: response.status,
                logid, requestId,
            });
        }
        if (!parsed || typeof parsed !== 'object') throw Object.assign(new Error('App 接口未返回有效数据'), { code: 'INVALID_RESPONSE' });
        if (response.headers) {
            Object.defineProperty(parsed, '_headers', {
                value: response.headers,
                enumerable: false,
                writable: true,
                configurable: true,
            });
        }
        return parsed;
    }
    throw Object.assign(new Error('App 片源跳转次数过多'), { code: 'SECURITY_BLOCKED' });
}

const entryCache = new Map();
const preferredRouteByDevice = new Map();
const preferredDetailApiByDevice = new Map();
const inFlightEntryRequests = new Map();
const SHORTPLAY_PREF_TTL_MS = 300000;
const FRESH_DEVICE_SYNC_WINDOW_MS = 15000;
const FRESH_DEVICE_RETRY_DELAY_MS = 1500;
// When every playback route answers with an empty body the server is rate
// limiting this network: retrying immediately only extends the block window
// (observed 2026-11-20: a frontend refresh storm fired dozens of upstream
// calls within two minutes). Fail fast instead, like hongguoTV's session
// health handling, and let the caller retry after the cooldown.
const PLAYBACK_CHANNEL_COOLDOWN_MS = 60000;
let playbackChannelCooldownUntil = 0;
let playbackChannelCooldownLoggedAt = 0;

function clearEntryCache(vid) {
    if (vid) {
        const key = String(vid);
        entryCache.delete(key);
        const existing = inFlightEntryRequests.get(key);
        if (existing) {
            existing.controller?.abort(new Error('Entry cache cleared'));
            inFlightEntryRequests.delete(key);
        }
    } else {
        entryCache.clear();
        preferredRouteByDevice.clear();
        preferredDetailApiByDevice.clear();
        for (const existing of inFlightEntryRequests.values()) {
            existing.controller?.abort(new Error('Entry cache cleared'));
        }
        inFlightEntryRequests.clear();
        playbackChannelCooldownUntil = 0;
    }
}

const H264_CODECS = ['h264', 'avc', 'avc1'];
const HEVC_CODECS = ['hevc', 'h265', 'hvc1', 'hev1', 'bytevc1'];
const BYTEVC2_CODECS = ['bytevc2', 'bvc2'];

function isHevcCodec(codec) {
    return HEVC_CODECS.includes(str(codec).toLowerCase());
}

async function parseEntryPlayInfo(vid, entry, requestedQuality, allowLowerQuality, deadline, signal, allowBytevc2 = false, allowHevc = true, allowHevcTranscode = false) {
    const model = typeof entry?.video_model === 'string' ? jsonBody(entry.video_model) : entry?.video_model;
    if (!model) throw Object.assign(new Error('App 接口未返回所选分集，已停止取址'), { code: entry?.video_model ? 'INVALID_RESPONSE' : 'MISSING_MODEL' });
    const inline = Array.isArray(model.video_list) && model.video_list.length > 0;
    let info = model;
    if (!inline) {
        const fallback = parseFallback(model.fallback_api);
        if (!fallback) throw Object.assign(new Error('App 接口未返回本集片源地址'), { code: 'MISSING_MODEL' });
        const outer = await requestJson(fallback, { headers: { 'User-Agent': VIDEO_UA } }, deadline, signal);
        if ([outer, outer.video_info].some(value => Number(value?.Code || value?.code || 0) !== 0)) {
            throw Object.assign(new Error('App 接口暂未提供本集播放信息'), { code: 'BUSINESS_REJECTED' });
        }
        info = outer?.video_info?.data;
    }
    if (!info) throw Object.assign(new Error('App 接口未返回本集片源模型'), { code: 'MISSING_MODEL' });
    const candidates = Object.values(info?.video_list || {}).filter(item => item && (item.main_url || item.backup_url || Array.isArray(item.backup_url_list))).map(item => {
        const codec = str(item.codec_type || item.video_meta?.codec_type).toLowerCase();
        let codecRank = 3;
        if (H264_CODECS.includes(codec)) {
            codecRank = 0;
        } else if (allowHevc) {
            if (HEVC_CODECS.includes(codec)) codecRank = 1;
            else if (allowBytevc2 && BYTEVC2_CODECS.includes(codec)) codecRank = 2;
        } else {
            // When the client cannot decode HEVC natively, prefer direct H.264 first,
            // then ByteVC2 (transcoded via bundled ffmpeg), and finally HEVC transcode if supported.
            if (allowBytevc2 && BYTEVC2_CODECS.includes(codec)) codecRank = 1;
            else if (allowBytevc2 && allowHevcTranscode && HEVC_CODECS.includes(codec)) codecRank = 2;
        }
        const quality = str(item.quality_desc || item.definition || item.video_meta?.definition || item.height || item.vheight);
        const meta = item.video_meta || {};
        const [width, height] = [[item.vwidth, item.vheight], [item.width, item.height], [meta.vwidth, meta.vheight], [meta.width, meta.height]]
            .map(pair => pair.map(Number)).find(pair => pair.every(value => Number.isFinite(value) && value > 0)) || [0, 0];
        const pixels = width && height ? Math.min(width, height) : Number(quality.match(/\d+/)?.[0] || 0);
        return { item, codec, codecRank, quality, pixels, width, height };
    });
    const maxAcceptedRank = allowHevc
        ? (candidates.some(row => row.codecRank < 2) ? 2 : 3)
        : (candidates.some(row => row.codecRank === 0) ? 1 : candidates.some(row => row.codecRank === 1) ? 2 : 3);
    const rows = candidates.filter(row => row.codecRank < maxAcceptedRank
        && (allowLowerQuality || meetsDownloadQuality(row, requestedQuality))).sort((a, b) => {
        if (requestedQuality === 'auto') return b.pixels - a.pixels || a.codecRank - b.codecRank;
        const aMeets = meetsDownloadQuality(a, requestedQuality), bMeets = meetsDownloadQuality(b, requestedQuality);
        if (aMeets !== bMeets) return Number(bMeets) - Number(aMeets);
        const aPixels = Math.min(a.width, a.height), bPixels = Math.min(b.width, b.height);
        return (aMeets ? aPixels - bPixels : bPixels - aPixels) || a.codecRank - b.codecRank;
    });
    if (!allowBytevc2 && !rows.length && candidates.some(row => BYTEVC2_CODECS.includes(row.codec))
        && !candidates.some(row => row.codecRank < 2)) {
        throw Object.assign(new Error('本集使用 ByteVC2 编码，当前播放器暂不支持'), { code: 'UNSUPPORTED_BYTEVC2' });
    }
    if (!allowHevc && !rows.length && candidates.some(row => HEVC_CODECS.includes(row.codec))
        && !candidates.some(row => H264_CODECS.includes(row.codec))) {
        throw Object.assign(new Error('当前设备不支持 HEVC (H.265) 硬件解码，且本集暂无兼容片源'), { code: 'UNSUPPORTED_HEVC' });
    }
    if (!rows.length) throw new Error(requestedQuality === 'auto' || allowLowerQuality
        ? '本集暂未提供兼容的 H.264/HEVC 片源'
        : `本集暂无尺寸可确认且满足 ${requestedQuality} 的 H.264/HEVC 片源，未降级`);
    let lastError;
    const variants = [];
    const seen = new Set();
    // Auto means "best available". Keep every compatible encoding at the same
    // resolution tier, but never silently fall through to a lower rendition.
    const bestPixels = rows[0].pixels;
    const selectedRows = requestedQuality === 'auto'
        ? (bestPixels > 0 ? rows.filter(row => row.pixels === bestPixels) : rows.slice(0, 1))
        : rows;
    for (const selected of selectedRows) {
        try {
            const spade = selected.item.spade_a || selected.item.encrypt_info?.spade_a;
            if (inline && !spade && selected.item.encrypt_info != null
                && ![false, 0, '0', 'false'].includes(selected.item.encrypt_info?.encrypt)) {
                throw Object.assign(new Error('本集片源缺少有效解密信息'), { code: 'INVALID_RESPONSE' });
            }
            const key = spade ? deriveContentKey(spade) : null;
            for (const candidate of [selected.item.main_url, selected.item.backup_url, ...(Array.isArray(selected.item.backup_url_list) ? selected.item.backup_url_list : [])]) {
                if (typeof candidate !== 'string' || !candidate) continue;
                try {
                    const media = info.key_seed
                        ? decryptSpadeUrl(candidate, Buffer.from(info.key_seed, 'base64'))
                        : cleanUrl(candidate);
                    const url = checkedUrl(media, ['qznovelvod.com', 'fqnovelvod.com', 'douyinvod.com']);
                    const contentKey = key ? key.toString('hex') : null;
                    const identity = `${url}:${contentKey || ''}`;
                    if (seen.has(identity)) continue;
                    seen.add(identity);
                    variants.push({ url, contentKey, codec: selected.codec === 'bytevc1' ? 'hevc' : selected.codec === 'bvc2' ? 'bytevc2' : selected.codec, source: 'app', vid,
                        userAgent: inline ? PLAYBACK_UA : VIDEO_UA, quality: allowLowerQuality ? (selected.width && selected.height ? `${Math.min(selected.width, selected.height)}p` : '') : requestedQuality === 'auto' ? selected.quality : requestedQuality,
                        ...(requestedQuality === 'auto' ? {} : { width: selected.width, height: selected.height }) });
                } catch (error) { lastError = error; }
            }
        } catch (error) { lastError = error; }
    }
    if (variants.length) return { ...variants[0], variants, duration: Number(model.video_duration || info.video_duration) || 0 };
    throw lastError?.code === 'SECURITY_BLOCKED' ? lastError
        : Object.assign(new Error('本集片源地址或密钥无法解析'), { code: 'INVALID_RESPONSE' });
}

function sleepWithSignal(ms, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
        const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

function getPreferredRoute(devKey) {
    if (!devKey) return null;
    const pref = preferredRouteByDevice.get(devKey);
    if (!pref) return null;
    if (pref.expires && pref.expires <= Date.now()) {
        preferredRouteByDevice.delete(devKey);
        return null;
    }
    return pref;
}

function setPreferredRoute(devKey, kind, apiBase) {
    if (!devKey || !apiBase) return;
    preferredRouteByDevice.delete(devKey);
    preferredRouteByDevice.set(devKey, (kind === 'shortplay' || kind === 'tab' || kind === 'single')
        ? { kind, apiBase, expires: Date.now() + SHORTPLAY_PREF_TTL_MS }
        : { kind, apiBase });
    while (preferredRouteByDevice.size > 32) {
        preferredRouteByDevice.delete(preferredRouteByDevice.keys().next().value);
    }
}

function buildPlaybackSteps(devKey) {
    const pref = getPreferredRoute(devKey);
    if (pref?.kind === 'tab') {
        // The POST routes may still be blocked for this device; retry the working
        // GET channel first, but keep the full POST ladder as the recovery path.
        return [
            { kind: 'tab', apiBase: pref.apiBase },
            ...buildPlaybackSteps(null),
        ];
    }
    if (pref?.kind === 'single') {
        const restSingle = V5_SINGLE_APIS.filter(api => api !== pref.apiBase).map(apiBase => ({ kind: 'single', apiBase }));
        return [
            { kind: 'single', apiBase: pref.apiBase },
            ...restSingle,
            ...VIDEO_APIS.map(apiBase => ({ kind: 'multi', apiBase })),
            ...SHORTPLAY_APIS.map(apiBase => ({ kind: 'shortplay', apiBase })),
        ];
    }
    if (pref?.kind === 'shortplay') {
        const restShortplay = SHORTPLAY_APIS.filter(api => api !== pref.apiBase).map(apiBase => ({ kind: 'shortplay', apiBase }));
        const multiSteps = VIDEO_APIS.map(apiBase => ({ kind: 'multi', apiBase }));
        return [
            { kind: 'shortplay', apiBase: pref.apiBase },
            ...multiSteps,
            ...V5_SINGLE_APIS.map(apiBase => ({ kind: 'single', apiBase })),
            ...restShortplay,
        ];
    }
    const orderedMulti = pref?.kind === 'multi' && VIDEO_APIS.includes(pref.apiBase)
        ? [pref.apiBase, ...VIDEO_APIS.filter(api => api !== pref.apiBase)]
        : VIDEO_APIS;
    return [
        ...orderedMulti.map(apiBase => ({ kind: 'multi', apiBase })),
        ...V5_SINGLE_APIS.map(apiBase => ({ kind: 'single', apiBase })),
        ...SHORTPLAY_APIS.map(apiBase => ({ kind: 'shortplay', apiBase })),
    ];
}

function extractModelEntries(data) {
    if (!data || typeof data !== 'object') return null;
    return data['1004'] && typeof data['1004'] === 'object' && !Array.isArray(data['1004'])
        ? data['1004']
        : data;
}

function cacheResponseEntries(response) {
    const entries = extractModelEntries(response?.data);
    if (entries && typeof entries === 'object') {
        const now = Date.now();
        for (const [id, entry] of Object.entries(entries)) {
            if (entry && (entry.video_model || entry.fallback_api)) {
                entryCache.set(id, { entry, expires: now + 180000 });
            }
        }
        while (entryCache.size > 64) {
            entryCache.delete(entryCache.keys().next().value);
        }
    }
}

async function runPlaybackSteps(steps, vid, payload, device, execRequestJson, deadline, signal) {
    const devKey = deviceKey(device);
    let lastError = null;
    let allEmpty = true;
    let skipRemainingMulti = false;
    let loggedMultiRetry = false;
    let loggedSingleFallback = false;
    let loggedShortplay = false;

    for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        if (step.kind === 'multi' && skipRemainingMulti) continue;
        signal.throwIfAborted();
        if (deadline - Date.now() <= 0) break;

        try {
            if (step.kind === 'tab') {
                const tabSigned = tabVideoModelRequest(vid, device, step.apiBase);
                const tabResp = await execRequestJson(tabSigned.url, { method: 'GET', headers: tabSigned.headers, identity: device, attemptTimeoutMs: 4000 }, deadline, signal);
                if (Number(tabResp?.Code || tabResp?.code || 0) === 0) {
                    const rows = tabResp?.data?.video_model_data || tabResp?.data;
                    const row = rows?.[vid] || null;
                    const model = typeof row?.video_model === 'string' ? jsonBody(row.video_model) : row?.video_model;
                    // Strict like hongguoTV: the exact episode row is required and an
                    // empty rendition list is not a usable fallback.
                    if (model && !(Array.isArray(model.video_list) && model.video_list.length === 0)) {
                        const resp = { code: 0, data: { [vid]: { ...row, video_model: model } } };
                        cacheResponseEntries(resp);
                        setPreferredRoute(devKey, 'tab', step.apiBase);
                        return { response: resp, allEmpty: false };
                    }
                }
                allEmpty = false;
            } else if (step.kind === 'single') {
                const singleSigned = singleVideoModelRequest(vid, device, step.apiBase);
                const singleResp = await execRequestJson(singleSigned.url, { method: 'POST', headers: singleSigned.headers, data: singleSigned.body, identity: device, attemptTimeoutMs: 4000 }, deadline, signal);
                if (Number(singleResp?.Code || singleResp?.code || 0) === 0) {
                    const explicitId = singleResp?.data?.video_id;
                    if (!explicitId || String(explicitId) === String(vid)) {
                        const row = extractModelEntries(singleResp?.data)?.[vid]
                            || (singleResp?.data?.video_model ? singleResp.data : null);
                        const model = typeof row?.video_model === 'string' ? jsonBody(row.video_model) : row?.video_model;
                        if (model && (!(Array.isArray(model.video_list) && model.video_list.length === 0) || model.fallback_api)) {
                            const resp = { code: 0, data: { [vid]: { ...row, video_model: model } } };
                            cacheResponseEntries(resp);
                            setPreferredRoute(devKey, 'single', step.apiBase);
                            return { response: resp, allEmpty: false };
                        }
                    }
                }
                allEmpty = false;
            } else if (step.kind === 'multi') {
                const signed = playbackRequest(payload, device, step.apiBase);
                const resp = await execRequestJson(signed.url, { method: 'POST', headers: signed.headers, data: signed.body, identity: device, attemptTimeoutMs: 4500 }, deadline, signal);
                if (Number(resp?.Code || resp?.code || 0) !== 0) {
                    throw Object.assign(new Error('App 接口暂未提供本集播放信息'), { code: 'BUSINESS_REJECTED' });
                }
                cacheResponseEntries(resp);
                const entries = extractModelEntries(resp?.data);
                const hasEntry = Boolean(entries?.[vid] || entryCache.get(vid)?.entry);
                if (hasEntry) setPreferredRoute(devKey, 'multi', step.apiBase);
                return { response: resp, allEmpty: false };
            } else {
                const shortSigned = shortplayRequest(vid, device, step.apiBase);
                const shortResp = await execRequestJson(shortSigned.url, { method: 'POST', headers: shortSigned.headers, data: shortSigned.body, identity: device, attemptTimeoutMs: 4000 }, deadline, signal);
                const entry = shortResp?.data?.[vid] || (shortResp?.data?.video_model ? shortResp.data : null);
                if (entry) {
                    const resp = { code: 0, data: { [vid]: entry } };
                    cacheResponseEntries(resp);
                    setPreferredRoute(devKey, 'shortplay', step.apiBase);
                    return { response: resp, allEmpty: false };
                }
                allEmpty = false;
            }
        } catch (err) {
            signal.throwIfAborted();
            if (err.code === 'BUSINESS_REJECTED') throw err;
            lastError = err;
            if (err.code !== 'EMPTY_RESPONSE') {
                allEmpty = false;
                if (step.kind === 'multi') skipRemainingMulti = true;
            }
            const nextStep = steps.slice(i + 1).find(candidate => !(candidate.kind === 'multi' && skipRemainingMulti));
            if (nextStep?.kind === 'multi' && err.code === 'EMPTY_RESPONSE' && !loggedMultiRetry) {
                loggedMultiRetry = true;
                logger.warn('AppSource', '播放接口返回空响应，尝试备用接口重试...');
            } else if (nextStep?.kind === 'single' && !loggedSingleFallback) {
                loggedSingleFallback = true;
                logger.warn('AppSource', '多集预加载接口返回空响应，降级尝试 v5 单集多集群通道...');
            } else if (nextStep?.kind === 'shortplay' && !loggedShortplay) {
                loggedShortplay = true;
                logger.warn('AppSource', '红果接口受阻，降级至番茄小说短剧备用通道...');
            }
        }
    }
    return { response: null, lastError, allEmpty };
}

function waitForInFlightEntry(job, signal) {
    if (!signal) return job.promise;
    if (signal.aborted) return Promise.reject(signal.reason);
    const waiter = Symbol();
    job.waiters.add(waiter);
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            signal.removeEventListener('abort', onAbort);
            job.waiters.delete(waiter);
        };
        const onAbort = () => {
            cleanup();
            if (!job.waiters.size) job.controller.abort(signal.reason);
            reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        job.promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    });
}

async function resolveUpstreamEntry(vid, batch, refresh, callerSignal) {
    if (refresh) {
        entryCache.delete(vid);
        inFlightEntryRequests.delete(vid);
    } else if (inFlightEntryRequests.has(vid)) {
        return await waitForInFlightEntry(inFlightEntryRequests.get(vid), callerSignal);
    }

    const controller = new AbortController();
    const timeoutSignal = AbortSignal.timeout(12000);
    const internalSignal = AbortSignal.any([timeoutSignal, controller.signal]);
    const deadline = Date.now() + 12000;

    const job = { controller, waiters: new Set(), promise: null };
    job.promise = (async () => {
        const now = Date.now();
        if (now < playbackChannelCooldownUntil) {
            // Rate-limited log: a refresh storm hits this once per second, not once per call.
            if (now - playbackChannelCooldownLoggedAt > 1000) {
                playbackChannelCooldownLoggedAt = now;
                logger.warn('AppSource', `播放通道处于冷却期（${Math.ceil((playbackChannelCooldownUntil - now) / 1000)}s），跳过本次上游取址`);
            }
            throw Object.assign(new Error('播放接口空响应冷却中，请稍后重试'), { code: 'EMPTY_RESPONSE', cooldown: true });
        }
        const payload = JSON.stringify({
            biz_param: { detail_page_version: 0, device_level: 1, disable_digg_stat: false, disable_video_relate_book: false, need_all_video_definition: true, need_mp4_align: false, use_os_player: false, use_server_dns: false, video_platform: 1024 },
            mixed_video_id_map: { '1004': batch },
            dr_scene: 'preload',
        });
        const playbackId = crypto.randomUUID();
        const execRequestJson = (url, requestOptions, ...args) => (module.exports.requestJson || requestJson)(url,
            { ...requestOptions, diagnostics: { playback_id: playbackId, vid } }, ...args);
        const device = await getPlaybackDevice(execRequestJson, internalSignal);
        const steps = buildPlaybackSteps(deviceKey(device));
        let result = await runPlaybackSteps(steps, vid, payload, device, execRequestJson, deadline, internalSignal);

        if (!result.response && result.allEmpty && device?.created_at
            && (Date.now() - device.created_at < FRESH_DEVICE_SYNC_WINDOW_MS)
            && (deadline - Date.now() > FRESH_DEVICE_RETRY_DELAY_MS + 1000)) {
            logger.info('AppSource', `新设备刚完成注册可能仍在跨集群同步中，等待 ${FRESH_DEVICE_RETRY_DELAY_MS}ms 后重试播放通道...`);
            await sleepWithSignal(FRESH_DEVICE_RETRY_DELAY_MS, internalSignal);
            const retrySteps = [
                { kind: 'single', apiBase: V5_SINGLE_APIS[0] },
                { kind: 'single', apiBase: V5_SINGLE_APIS[1] },
                { kind: 'single', apiBase: V5_SINGLE_APIS[2] },
                { kind: 'single', apiBase: V5_SINGLE_APIS[3] },
                { kind: 'multi', apiBase: 'https://api5-normal-lq.fqnovel.com/novel/player/multi_video_model/preload/v1' },
                { kind: 'multi', apiBase: VIDEO_API },
            ];
            result = await runPlaybackSteps(retrySteps, vid, payload, device, execRequestJson, deadline, internalSignal);
        }

        if (!result.response && (result.allEmpty || result.lastError?.code === 'EMPTY_RESPONSE')) {
            logger.warn('AppSource', '播放 POST 通道全部返回空响应，降级尝试 GET video_tab 备用通道...');
            result = await runPlaybackSteps(
                TAB_APIS.map(apiBase => ({ kind: 'tab', apiBase })),
                vid, payload, device, execRequestJson, deadline, internalSignal);
        }

        if (!result.response && result.allEmpty
            && device?.device_id !== DEFAULT_VERIFIED_DEVICE.device_id
            && (deadline - Date.now() > 1000)) {
            logger.warn('AppSource', `当前设备 (device_id=${device?.device_id || ''}) 全部播放通道返回空响应，尝试降级基准播放设备恢复...`);
            const fallbackSteps = [
                { kind: 'multi', apiBase: VIDEO_API },
                { kind: 'single', apiBase: V5_SINGLE_APIS[0] },
                { kind: 'single', apiBase: V5_SINGLE_APIS[1] },
            ];
            const fallbackResult = await runPlaybackSteps(fallbackSteps, vid, payload, DEFAULT_VERIFIED_DEVICE, execRequestJson, deadline, internalSignal);
            if (fallbackResult.response) {
                const current = getPlaybackDevice.getCurrentDevice?.();
                if (!getPlaybackDevice.getCurrentDevice
                    || (current && current.device_id === device?.device_id
                        && current.iid === device?.iid && current.cdid === device?.cdid)) {
                    getPlaybackDevice.fallbackToDefault();
                }
                result = fallbackResult;
            } else {
                result = {
                    response: null,
                    lastError: fallbackResult.lastError || result.lastError,
                    allEmpty: result.allEmpty && fallbackResult.allEmpty,
                };
            }
        }

        if (!result.response && result.allEmpty) {
            playbackChannelCooldownUntil = Math.max(playbackChannelCooldownUntil, Date.now() + PLAYBACK_CHANNEL_COOLDOWN_MS);
            logger.warn('AppSource', `全部播放通道（POST+video_tab）均返回空响应，进入 ${PLAYBACK_CHANNEL_COOLDOWN_MS / 1000}s 冷却期，避免加重服务端限流`);
        }

        if (result.response) playbackChannelCooldownUntil = 0;

        if (!result.response) {
            throw result.lastError || Object.assign(new Error('App 接口未返回所选分集，已停止取址'), { code: 'MISSING_MODEL' });
        }
        const currentEntry = extractModelEntries(result.response.data)?.[vid] || entryCache.get(vid)?.entry;
        if (!currentEntry) throw Object.assign(new Error('App 接口未返回所选分集，已停止取址'), { code: 'MISSING_MODEL' });
        return currentEntry;
    })().finally(() => {
        if (inFlightEntryRequests.get(vid) === job) inFlightEntryRequests.delete(vid);
    });

    inFlightEntryRequests.set(vid, job);
    return await waitForInFlightEntry(job, callerSignal);
}

async function fetchAppPlayUrl(vid, options = {}) {
    const requestedQuality = normalizeDownloadQuality(options.quality);
    const allowLowerQuality = options.allowLowerQuality === true && requestedQuality !== 'auto';
    vid = String(vid || '');
    if (!/^\d{1,30}$/.test(vid)) throw new Error('分集编号无效');
    const deadline = Date.now() + 12000;
    const timeoutSignal = AbortSignal.timeout(12000);
    const signal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;

    const allowHevc = options.allowHevc !== false;
    const allowHevcTranscode = options.allowHevcTranscode === true;
    if (!options.refresh && entryCache.has(vid)) {
        const cached = entryCache.get(vid);
        if (cached?.expires > Date.now()) {
            try {
                return await parseEntryPlayInfo(vid, cached.entry, requestedQuality, allowLowerQuality, deadline, signal, options.allowBytevc2 === true, allowHevc, allowHevcTranscode);
            } catch (error) {
                if (error.code === 'UNSUPPORTED_BYTEVC2' || error.code === 'UNSUPPORTED_HEVC') throw error;
                entryCache.delete(vid);
            }
        } else {
            entryCache.delete(vid);
        }
    }

    const batch = [vid];
    const extra = Array.isArray(options.nextVids) ? options.nextVids : options.nextVid ? [options.nextVid] : [];
    for (const next of extra) {
        const nVid = String(next || '');
        if (/^\d{1,30}$/.test(nVid) && !batch.includes(nVid)) {
            batch.push(nVid);
            if (batch.length >= 4) break;
        }
    }

    const currentEntry = await resolveUpstreamEntry(vid, batch, options.refresh === true, signal);
    return await parseEntryPlayInfo(vid, currentEntry, requestedQuality, allowLowerQuality, deadline, signal, options.allowBytevc2 === true, allowHevc, allowHevcTranscode);
}

/**
 * Normalize App image URLs and convert novel-pic HEIC assets to a Chromium-decodable JPEG variant.
 */
function normalizeAppImageUrl(value) {
    const cleaned = cleanUrl(value);
    if (!cleaned) return '';
    let url;
    try {
        url = new URL(cleaned);
    } catch {
        return '';
    }
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    if (/\.heic$/i.test(url.pathname)) {
        if (/(^|\.)(fqnovelpic\.com|byteimg\.com)$/i.test(url.hostname)
            && url.pathname.startsWith('/novel-pic/')
            && url.pathname.includes('~')) {
            return `https://p3-novel.byteimg.com${url.pathname.split('~', 1)[0]}~tplv-shrink:640:0.image`;
        }
        return '';
    }
    return url.href;
}

/**
 * Build a Medusa v5 signed POST request for /novel/player/multi_video_detail/*.
 */
function detailRequest(seriesId, identity, apiBase = DETAIL_APIS[0]) {
    const payload = JSON.stringify({
        biz_param: DETAIL_BIZ_PARAM,
        dr_scene: 'preload',
        series_id: String(seriesId),
    });
    return playbackRequest(payload, identity, apiBase);
}

function formatHotScoreText(hotScore, subTitles) {
    const score = Number(hotScore);
    if (Number.isFinite(score) && score > 0) {
        if (score >= 1e8) return `${(score / 1e8).toFixed(1).replace(/\.0$/, '')}亿热度`;
        if (score >= 1e4) return `${Math.floor(score / 1e4)}万热度`;
        return `${Math.floor(score)}热度`;
    }
    if (Array.isArray(subTitles)) {
        const match = subTitles.map(item => str(item)).find(text => /热度/.test(text));
        if (match) return match;
    }
    return '';
}

function extractDetailTags(vd) {
    const tags = [];
    const addTag = (raw) => {
        const text = str(raw);
        if (text && !tags.includes(text)) tags.push(text);
    };
    const schema = typeof vd.category_schema === 'string' ? jsonBody(vd.category_schema) : vd.category_schema;
    if (Array.isArray(schema)) {
        for (const item of schema) addTag(item?.name);
    }
    if (!tags.length && Array.isArray(vd.secondary_infos)) {
        for (const item of vd.secondary_infos) {
            if (item && item.data_type === 3) addTag(item.content);
        }
    }
    if (!tags.length) {
        for (const list of [vd.tags, vd.abstract_tags, vd.rec_tags]) {
            if (!Array.isArray(list)) continue;
            for (const item of list) {
                addTag(typeof item === 'string' ? item : item?.name || item?.tag_name || item?.title);
            }
            if (tags.length) break;
        }
    }
    return tags;
}

/**
 * Strictly parse and normalize App multi_video_detail payload into the DramaService series contract.
 */
function parseAppSeriesDetail(resp, seriesId) {
    const sid = str(seriesId);
    if (!resp || typeof resp !== 'object') {
        throw Object.assign(new Error('App 分集接口未返回有效数据'), { code: 'INVALID_RESPONSE' });
    }
    if (Number(resp.Code ?? resp.code ?? 0) !== 0) {
        throw Object.assign(new Error('App 接口暂未提供该短剧分集信息'), { code: 'BUSINESS_REJECTED' });
    }
    const d = resp.data;
    if (!d || typeof d !== 'object' || Array.isArray(d) || !Object.prototype.hasOwnProperty.call(d, sid)) {
        throw Object.assign(new Error('App 分集接口返回的剧集与请求不一致'), { code: 'INVALID_RESPONSE' });
    }
    const vd = d[sid]?.video_data || {};
    // JSON 64-bit integers like series_id overflow JS safe integers, so prefer series_id_str when present.
    const seriesIdMismatch = vd.series_id_str != null
        ? str(vd.series_id_str) !== sid
        : typeof vd.series_id === 'number'
            ? vd.series_id !== Number(sid)
            : vd.series_id != null && str(vd.series_id) !== sid;
    if (seriesIdMismatch) {
        throw Object.assign(new Error('App 分集接口返回的剧集与请求不一致'), { code: 'INVALID_RESPONSE' });
    }
    const vl = vd.video_list;
    if (!Array.isArray(vl) || vl.length === 0) {
        throw Object.assign(new Error('App 分集列表为空'), { code: 'MISSING_MODEL' });
    }
    const seenVids = new Set();
    for (const item of vl) {
        if (!item || typeof item !== 'object') {
            throw Object.assign(new Error('App 分集数据格式异常'), { code: 'INVALID_RESPONSE' });
        }
        if (item.series_id != null && str(item.series_id) !== sid) {
            throw Object.assign(new Error('App 分集接口返回了其他剧集的分集'), { code: 'INVALID_RESPONSE' });
        }
        const vid = str(item.vid);
        if (!/^\d{1,30}$/.test(vid) || seenVids.has(vid)) {
            throw Object.assign(new Error('App 分集数据异常'), { code: 'INVALID_RESPONSE' });
        }
        seenVids.add(vid);
    }

    const seriesTitle = str(vd.series_title) || '未命名短剧';
    const intro = str(vd.series_intro);
    const episodeLabel = str(vd.episode_right_text);
    const seriesCover = normalizeAppImageUrl(vd.series_cover) || normalizeAppImageUrl(vd.cover_url);
    const episodes = vl.map((item, idx) => {
        const rawIndex = Number(item.vid_index);
        const vidIndex = Number.isInteger(rawIndex) && rawIndex > 0 ? rawIndex : idx + 1;
        const rawTitle = str(item.title);
        // multi_video_detail repeats the full series synopsis in each episode's title.
        const title = !rawTitle || rawTitle === intro || rawTitle.length > 60 ? '' : rawTitle;
        return {
            vid: str(item.vid),
            vid_index: vidIndex,
            title,
            series_id: sid,
            series_title: seriesTitle,
            cover: normalizeAppImageUrl(item.cover || item.episode_cover || item.cover_url) || seriesCover,
        };
    });
    episodes.sort((a, b) => a.vid_index - b.vid_index);
    const cover = seriesCover || episodes[0]?.cover || '';

    const tags = extractDetailTags(vd);
    const celebrities = Array.isArray(vd.celebrities)
        ? vd.celebrities
            .filter(c => c && !c.is_label && (c.nickname || c.name))
            .map(c => ({
                actor_id: str(c.celebrity_id || c.actor_id),
                name: str(c.nickname || c.name),
                avatar: normalizeAppImageUrl(c.avatar),
                role: str(c.sub_title || c.role),
            }))
        : [];

    const secondaryInfos = Array.isArray(vd.secondary_infos) ? vd.secondary_infos : [];
    const ratingItem = secondaryInfos.find(item => item && item.data_type === 4);
    const ratingMatch = str(ratingItem?.content).match(/(\d+(?:\.\d+)?)/);
    const parsedRating = ratingMatch ? Number(ratingMatch[1]) : null;
    const rating = Number.isFinite(parsedRating) && parsedRating > 0 ? parsedRating : null;
    const hotText = formatHotScoreText(vd.hot_score, vd.series_sub_title_list);
    const diggNum = Number(vd.digg_cnt);
    const likeCount = Number.isFinite(diggNum) && diggNum > 0 ? String(Math.floor(diggNum)) : '';
    const favNum = Number(vd.followed_cnt);
    const favoriteCount = Number.isFinite(favNum) && favNum > 0 ? String(Math.floor(favNum)) : '';
    const socialInfo = (rating || hotText || likeCount || favoriteCount)
        ? {
            rating,
            rating_count: '',
            hot_text: hotText,
            like_count: likeCount,
            favorite_count: favoriteCount,
        }
        : null;

    return {
        series_id: sid,
        series_title: seriesTitle,
        cover,
        total: episodes.length,
        episodes,
        intro,
        tags,
        episode_label: episodeLabel,
        social_info: socialInfo,
        celebrities,
        source: 'app',
    };
}

function rememberDetailApi(devKey, apiBase) {
    if (!devKey || !apiBase) return;
    preferredDetailApiByDevice.delete(devKey);
    preferredDetailApiByDevice.set(devKey, apiBase);
    while (preferredDetailApiByDevice.size > 32) {
        preferredDetailApiByDevice.delete(preferredDetailApiByDevice.keys().next().value);
    }
}

/**
 * Fetch series episode list and metadata via Medusa v5 signed App detail endpoints.
 */
async function fetchAppSeriesDetail(seriesId, options = {}) {
    const sid = str(seriesId);
    if (!/^\d{1,30}$/.test(sid)) {
        throw Object.assign(new Error('剧集编号无效'), { status: 400 });
    }
    const rawDeadline = Number(options.deadline) || 0;
    if (rawDeadline > 0 && rawDeadline <= Date.now()) {
        throw Object.assign(new Error('App 分集请求超时'), { code: 'ETIMEDOUT' });
    }
    const budgetMs = rawDeadline > 0 ? Math.min(12000, rawDeadline - Date.now()) : 12000;
    const deadline = Date.now() + budgetMs;
    const timeoutSignal = AbortSignal.timeout(budgetMs);
    const signal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;

    const execRequestJson = (url, requestOptions, ...args) => (module.exports.requestJson || requestJson)(
        url,
        { ...requestOptions, maxContentLength: 8 * 1024 * 1024, diagnostics: { series_id: sid } },
        ...args
    );
    const checkAborted = () => {
        if (!signal.aborted) return;
        if (signal.reason?.name === 'TimeoutError') {
            throw Object.assign(new Error('App 分集请求超时'), { code: 'ETIMEDOUT' });
        }
        throw signal.reason || Object.assign(new Error('App 分集请求已取消'), { code: 'ERR_CANCELED' });
    };

    const device = await getPlaybackDevice(execRequestJson, signal);
    const devKey = deviceKey(device);
    const preferred = preferredDetailApiByDevice.get(devKey);
    const candidates = preferred && DETAIL_APIS.includes(preferred)
        ? [preferred, ...DETAIL_APIS.filter(api => api !== preferred)]
        : DETAIL_APIS;

    const tryDetailEndpoints = async (endpoints) => {
        let lastError = null;
        let allEmpty = true;
        let skipPreload = false;
        let loggedRetry = false;
        for (let i = 0; i < endpoints.length; i += 1) {
            const apiBase = endpoints[i];
            if (skipPreload && apiBase.includes('/preload/v1')) continue;
            checkAborted();
            if (deadline - Date.now() <= 0) break;
            try {
                const signed = detailRequest(sid, device, apiBase);
                const resp = await execRequestJson(
                    signed.url,
                    { method: 'POST', headers: signed.headers, data: signed.body, identity: device, attemptTimeoutMs: 4500 },
                    deadline,
                    signal
                );
                const detail = parseAppSeriesDetail(resp, sid);
                rememberDetailApi(devKey, apiBase);
                return { detail, lastError: null, allEmpty: false };
            } catch (err) {
                checkAborted();
                if (err.code === 'BUSINESS_REJECTED') throw err;
                lastError = err;
                if (err.code === 'EMPTY_RESPONSE') {
                    const hasMore = endpoints.slice(i + 1).some(next => !(skipPreload && next.includes('/preload/v1')));
                    if (hasMore && !loggedRetry) {
                        loggedRetry = true;
                        logger.warn('AppSource', '分集详情接口返回空响应，尝试备用节点重试...');
                    }
                } else {
                    allEmpty = false;
                    if (apiBase.includes('/preload/v1')) skipPreload = true;
                }
            }
        }
        return { detail: null, lastError, allEmpty };
    };

    let attempt = await tryDetailEndpoints(candidates);
    if (!attempt.detail && attempt.allEmpty && device?.created_at
        && (Date.now() - device.created_at < FRESH_DEVICE_SYNC_WINDOW_MS)
        && (deadline - Date.now() > FRESH_DEVICE_RETRY_DELAY_MS + 1000)) {
        logger.info('AppSource', `新设备刚完成注册可能仍在跨集群同步中，等待 ${FRESH_DEVICE_RETRY_DELAY_MS}ms 后重试分集详情接口...`);
        try {
            await sleepWithSignal(FRESH_DEVICE_RETRY_DELAY_MS, signal);
        } catch (err) {
            checkAborted();
            throw err;
        }
        attempt = await tryDetailEndpoints([DETAIL_APIS[3], DETAIL_APIS[0]]);
    }

    if (attempt.detail) return attempt.detail;
    throw attempt.lastError || Object.assign(new Error('App 分集列表为空'), { code: 'MISSING_MODEL' });
}

module.exports = { fetchAppPlayUrl, fetchAppSeriesDetail, detailRequest, parseAppSeriesDetail, DETAIL_APIS, V5_SINGLE_APIS, clearEntryCache, isHevcCodec, signedSearchRequest, signedMetadataRequest, signedAccountRequest, ACCOUNT_API_ALLOWLIST, parseSearchInteger, requestJson, playbackRequest, singleVideoModelRequest, shortplayRequest, SEARCH_API, SEARCH_UA };
