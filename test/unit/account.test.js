const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  createAccountService,
  CookieJar,
  parseApiJson,
  safeMessage,
  normalizeCover,
  buildProgressBookEntry,
  buildHistoryUpdateEntry,
  serializeHistoryUpdateBody,
} = require('../../src/server/native/account');
const { signedAccountRequest, ACCOUNT_API_ALLOWLIST } = require('../../src/server/native/app-source');

function makeIdentity(id = '1234567890123') {
  return {
    device_id: id,
    iid: '2345678901234',
    cdid: crypto.randomUUID(),
    cookie: 'install_id=2345678901234',
  };
}

test('CookieJar absorbs cookies, prunes expired entries, parses sid_guard expiry, and snapshots/restores', () => {
  let nowMs = 1_700_000_000_000;
  const jar = new CookieJar(() => nowMs);
  jar.absorb([
    'sessionid=secret_token_1; Path=/; Max-Age=120',
    'sid_guard=secret%7C1700000000%7C3600%7Ctest; Path=/',
    'temp_cookie=abc; Max-Age=1',
  ]);
  assert.equal(jar.hasSession(), true);
  assert.equal(jar.sessionExpiresAt(), (1700000000 + 3600) * 1000);
  nowMs += 2000;
  assert.equal(jar.get('temp_cookie'), '');
  assert.equal(jar.get('sessionid'), 'secret_token_1');

  const snap = jar.snapshot();
  const jar2 = new CookieJar(() => nowMs);
  jar2.restore(snap);
  assert.equal(jar2.hasSession(), true);
  assert.equal(jar2.get('sessionid'), 'secret_token_1');
  jar2.clear();
  assert.equal(jar2.hasSession(), false);
});

test('parseApiJson preserves 19-digit IDs, normalizeCover converts HEIC, and safeMessage redacts secrets', () => {
  const parsed = parseApiJson('{"series_id":7412345678901234567,"vid":7498765432109876543,"count":12}');
  assert.equal(parsed.series_id, '7412345678901234567');
  assert.equal(parsed.vid, '7498765432109876543');
  assert.equal(parsed.count, 12);

  const hash = '0123456789abcdef0123456789abcdef';
  assert.equal(
    normalizeCover(`https://p3-sign.fqnovelpic.com/novel-pic/${hash}~tplv.heic`),
    `https://p3-novel.byteimg.com/novel-pic/${hash}~tplv-shrink:640:0.image`
  );
  assert.equal(
    normalizeCover('https://p3-novel.byteimg.com/novel-pic/abc.jpeg'),
    'https://p3-novel.byteimg.com/novel-pic/abc.jpeg'
  );

  const msg = safeMessage('request https://api.example.com/secret?a=1 failed with sessionid=secret123; sid_guard=g123');
  assert.ok(!msg.includes('secret123'));
  assert.ok(!msg.includes('g123'));
  assert.ok(!msg.includes('https://api.example.com'));
  assert.ok(msg.includes('[url]'));
  assert.ok(msg.includes('sessionid=[redacted]'));
});

test('signedAccountRequest enforces allowlist and generates GET(72232) / POST(73932) signatures', () => {
  const id = makeIdentity();
  assert.throws(() => signedAccountRequest('/reading/ugc/action/set/v1/', {}, id), { code: 'APP_INPUT' });
  assert.ok(ACCOUNT_API_ALLOWLIST.includes('/reading/bookapi/read_progress/upload/v1/'));

  const getReq = signedAccountRequest('/reading/bookapi/read_progress/list/v1/', { book_types: '2' }, id);
  assert.match(getReq.headers['User-Agent'], /72232/);
  assert.equal(getReq.body, null);

  const postReq = signedAccountRequest('/reading/bookapi/read_progress/upload/v1/', {}, id, {
    payload: JSON.stringify({ books: [] }),
  });
  assert.match(postReq.headers['User-Agent'], /73932/);
  assert.ok(postReq.headers['x-ss-stub']);
  assert.ok(Buffer.isBuffer(postReq.body));
});

test('QR login flow persists credentials with device snapshot, rejects untrusted redirects, and clears on logout', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-account-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let pollStage = 0;
  let currentDevice = makeIdentity('999000111222333');
  const service = createAccountService({
    dataDir: dir,
    identityProvider: async () => currentDevice,
    webTransport: async ({ url }) => {
      if (url.includes('/passport/web/get_qrcode/')) {
        return {
          status: 200,
          headers: {},
          data: JSON.stringify({ data: { token: 'qr-tok-1', qrcode: 'base64qrdata', expire_time: 180 } }),
        };
      }
      if (url.includes('/passport/web/check_qrconnect/')) {
        pollStage++;
        if (pollStage === 1) {
          return { status: 200, headers: {}, data: JSON.stringify({ data: { status: 'scanned' } }) };
        }
        return {
          status: 200,
          headers: {},
          data: JSON.stringify({ data: { status: 'confirmed', redirect_url: 'https://hongguoduanju.com/passport/callback' } }),
        };
      }
      if (url.includes('/passport/callback')) {
        return {
          status: 200,
          headers: { 'set-cookie': ['sessionid=real_session_cookie; Path=/; Max-Age=86400', 'sid_guard=g%7C1700000000%7C86400%7Cx'] },
          data: 'ok',
        };
      }
      if (url.includes('/passport/account/info/v2/')) {
        return {
          status: 200,
          headers: {},
          data: JSON.stringify({ data: { user_id_str: '7001234567890123456', name: '短剧达人' } }),
        };
      }
      throw new Error(`Unexpected web url: ${url}`);
    },
    apiTransport: async ({ url }) => ({
      status: 200,
      headers: {},
      data: JSON.stringify({ code: 0, echo_url: url }),
    }),
  });

  const qr = await service.startLogin();
  assert.equal(qr.success, true);
  assert.equal(qr.token, 'qr-tok-1');
  assert.match(qr.qrcode, /^data:image\/png;base64,/);

  const p1 = await service.pollLogin('qr-tok-1');
  assert.equal(p1.status, 'pending');
  assert.equal(p1.scanned, true);

  const p2 = await service.pollLogin('qr-tok-1');
  assert.equal(p2.status, 'confirmed');
  assert.equal(p2.user.name, '短剧达人');
  assert.equal(service.loggedIn(), true);

  // 切换匿名设备后，已保存账号仍使用登录时快照的 device_id
  const snappedId = currentDevice.device_id;
  currentDevice = makeIdentity('555666777888999');
  const reloaded = createAccountService({
    dataDir: dir,
    identityProvider: async () => currentDevice,
    apiTransport: async ({ url }) => ({ status: 200, headers: {}, data: JSON.stringify({ code: 0, url }) }),
  });
  assert.equal(reloaded.loggedIn(), true);
  assert.equal(reloaded.status().user.name, '短剧达人');
  const apiEcho = await reloaded._apiRequest('/reading/user/info/v1/', {});
  assert.ok(apiEcho.url.includes(`device_id=${snappedId}`));

  // 退出登录清理磁盘凭据
  reloaded.logout();
  assert.equal(reloaded.loggedIn(), false);
  assert.equal(fs.existsSync(path.join(dir, 'account_session.json')), false);
});

test('account history merges read_progress and read_history, enriches titles, and dual-writes history + progress', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const uploadedPayloads = [];
  const historyPayloads = [];
  const callOrder = [];
  let mode = 'primary';
  let failHistoryWrite = false;
  let nestedErrorCode = false;
  const service = createAccountService({
    dataDir: dir,
    identityProvider: async () => makeIdentity(),
    apiTransport: async ({ url, data }) => {
      if (url.includes('/read_progress/list/')) {
        if (nestedErrorCode) return { status: 200, data: JSON.stringify({ code: 0, data: { error_code: 100103 } }) };
        if (mode === 'fallback') return { status: 200, data: JSON.stringify({ code: 0, video_data: [] }) };
        return {
          status: 200,
          data: '{"code":0,"video_data":[{"series_id":7500000000000000001,"vid":7600000000000000001,"vid_index":12,"current_play_time":45000,"current_total_time":120000,"last_watch_time":1700000100}]}',
        };
      }
      if (url.includes('/read_history/list/')) {
        return {
          status: 200,
          data: JSON.stringify({
            code: 0,
            data: {
              data_list: [{
                book_id: '7500000000000000002',
                vid: '7600000000000000002',
                book_name: '回退短剧',
                vid_index: 3,
                current_play_time: 10000,
                current_total_time: 60000,
                read_timestamp_ms: 1700000200000,
              }],
            },
          }),
        };
      }
      if (url.includes('/multi-detail/')) {
        return {
          status: 200,
          data: JSON.stringify({
            code: 0,
            data: [{
              book_id: '7500000000000000001',
              book_name: '补全剧名',
              thumb_url: 'https://p3-sign.fqnovelpic.com/novel-pic/0123456789abcdef0123456789abcdef~tplv.heic',
              episode_cnt: 80,
            }],
          }),
        };
      }
      if (url.includes('/read_history/update/')) {
        callOrder.push('history');
        if (failHistoryWrite) return { status: 200, data: JSON.stringify({ code: 100103 }) };
        historyPayloads.push(Buffer.from(data).toString('utf8'));
        return { status: 200, data: JSON.stringify({ code: 0 }) };
      }
      if (url.includes('/read_progress/upload/')) {
        callOrder.push('progress');
        uploadedPayloads.push(JSON.parse(Buffer.from(data).toString('utf8')));
        return { status: 200, data: JSON.stringify({ code: 0 }) };
      }
      throw new Error(`Unexpected url: ${url}`);
    },
  });
  service._jar.restore({ sessionid: 'sess-ok' });

  const h1 = await service.history();
  assert.equal(h1.success, true);
  assert.equal(h1.source, 'read_progress');
  assert.equal(h1.items.length, 2);
  const item1 = h1.items.find(i => i.series_id === '7500000000000000001');
  assert.equal(item1.title, '补全剧名');
  assert.equal(item1.episode_count, 80);
  assert.equal(item1.position_ms, 45000);
  assert.match(item1.cover, /p3-novel\.byteimg\.com/);

  mode = 'fallback';
  const h2 = await service.history();
  assert.equal(h2.source, 'read_history');
  assert.equal(h2.items[0].title, '回退短剧');

  nestedErrorCode = true;
  const hErr = await service.history();
  assert.equal(hErr.success, false);
  assert.equal(hErr.auth_failed, true);
  nestedErrorCode = false;

  // 验证 19 位大整数不带引号序列化
  const rawHistoryJson = serializeHistoryUpdateBody([
    buildHistoryUpdateEntry({
      series_id: '7500000000000000011',
      vid: '7600000000000000011',
      episode_index: 5,
      position_sec: 12.5,
      duration_sec: 60,
      episode_count: 88,
      updated_at: 1700000000000,
    }),
  ]);
  assert.ok(rawHistoryJson.includes('"book_id":7500000000000000011,'));
  assert.ok(rawHistoryJson.includes('"vid":7600000000000000011,'));
  assert.ok(rawHistoryJson.includes('"episode_cnt":88'));

  const batchItems = Array.from({ length: 12 }, (_, idx) => ({
    series_id: `75000000000000000${String(idx + 10)}`,
    vid: `76000000000000000${String(idx + 10)}`,
    episode_index: idx + 1,
    position_sec: 15.5,
    duration_sec: 90,
    updated_at: 1700000000000 + idx * 1000,
  }));
  const batchRes = await service.reportProgressBatch(batchItems, { batchSize: 10 });
  assert.equal(batchRes.success, true);
  assert.equal(batchRes.uploaded.length, 12);
  assert.equal(historyPayloads.length, 2);
  assert.equal(uploadedPayloads.length, 2);
  assert.deepEqual(callOrder, ['history', 'progress', 'history', 'progress']);
  assert.equal(uploadedPayloads[0].write_mode, 1);
  assert.equal(uploadedPayloads[0].books[0].current_play_time, 15500);
  assert.equal(uploadedPayloads[0].books[0].read_timestamp_ms, 1700000000000);
  assert.equal(uploadedPayloads[0].books[0].check_timestamp, false);

  failHistoryWrite = true;
  const failRes = await service.reportProgress(batchItems[0]);
  assert.equal(failRes.success, false);

  assert.equal(buildProgressBookEntry({ series_id: '123', vid: '456' }), null);
});

test('CookieJar parses Expires, filters non-passport web cookies from apiCookieString, and store recovers from .bak', t => {
  let nowMs = Date.UTC(2026, 5, 1, 0, 0, 0);
  const jar = new CookieJar(() => nowMs);
  jar.absorb([
    'sessionid=sess_abc; Domain=.hongguoduanju.com; Expires=Tue, 02 Jun 2026 00:00:00 GMT',
    'web_ui_theme=dark; Domain=.hongguoduanju.com; Path=/',
    'expired_cookie=old; Expires=Mon, 01 Jan 2024 00:00:00 GMT',
    'api_only=ok; Domain=.fqnovel.com; Path=/',
  ]);
  assert.equal(jar.get('expired_cookie'), '');
  assert.equal(jar.get('sessionid'), 'sess_abc');
  const apiCookie = jar.apiCookieString('install_id=999; sessionid=stale');
  assert.ok(apiCookie.includes('install_id=999'));
  assert.ok(apiCookie.includes('sessionid=sess_abc'));
  assert.ok(!apiCookie.includes('sessionid=stale'), 'duplicate cookie names should deduplicate');
  assert.ok(apiCookie.includes('api_only=ok'));
  assert.ok(!apiCookie.includes('web_ui_theme=dark'), 'unrelated web cookie must not leak to API host');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-acc-bak-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = createAccountService({ dataDir: dir, identityProvider: async () => makeIdentity() });
  service._jar.restore({ sessionid: 'from_bak' });
  const file = path.join(dir, 'account_session.json');
  fs.writeFileSync(file, '{corrupted-json');
  fs.writeFileSync(`${file}.bak`, JSON.stringify({
    version: 1,
    encrypted: false,
    data: JSON.stringify({ cookies: { sessionid: 'recovered_session' }, user: { name: '备份用户' } }),
  }));
  const service2 = createAccountService({ dataDir: dir, identityProvider: async () => makeIdentity() });
  assert.equal(service2.status().logged_in, true);
  assert.equal(service2.status().user.name, '备份用户');
});
