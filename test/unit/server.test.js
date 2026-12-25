const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('../../src/server');
const http = require('node:http');
const { EventEmitter } = require('node:events');

test('occupied preferred ports fall back without crashing or disturbing the existing service', async t => {
  const existing = http.createServer((req, res) => res.end('existing instance'));
  await new Promise(resolve => existing.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => existing.close(resolve)));
  const occupiedPort = existing.address().port;
  const { server, port } = await startServer(occupiedPort);
  t.after(() => new Promise(resolve => server.close(resolve)));
  assert.notEqual(port, occupiedPort);
  assert.equal(server.address().address, '127.0.0.1');
  assert.equal(server.address().port, port);
  assert.equal(await (await fetch(`http://127.0.0.1:${occupiedPort}`)).text(), 'existing instance');
  assert.equal((await fetch(`http://127.0.0.1:${port}`)).status, 200);
});

test('concurrent startup requests receive distinct listening servers', async t => {
  const first = await startServer(0);
  t.after(() => new Promise(resolve => first.server.close(resolve)));
  const others = await Promise.all([startServer(first.port), startServer(first.port)]);
  for (const { server } of others) t.after(() => new Promise(resolve => server.close(resolve)));
  assert.equal(new Set([first.port, ...others.map(result => result.port)]).size, 3);
  for (const { port } of others) assert.equal((await fetch(`http://127.0.0.1:${port}`)).status, 200);
});

test('startup rejects non-conflict and fallback bind failures without reading a null address', async t => {
  const original = http.createServer;
  t.after(() => { http.createServer = original; });
  for (const codes of [['EACCES'], ['EADDRINUSE', 'EACCES']]) {
    const ports = [];
    const attempts = [];
    http.createServer = () => {
      const server = new EventEmitter();
      server.address = () => { assert.fail('failed servers have no listening address'); };
      server.listen = (port, host) => {
        ports.push(port);
        assert.equal(host, '127.0.0.1');
        const code = codes[attempts.length - 1];
        queueMicrotask(() => server.emit('error', Object.assign(new Error('bind failed'), { code })));
      };
      attempts.push(server);
      return server;
    };
    await assert.rejects(startServer(8899), error => error.code === 'EACCES');
    assert.deepEqual(ports, codes.length === 1 ? [8899] : [8899, 0]);
    for (const server of attempts) assert.equal(server.listenerCount('listening'), 0);
  }
});

test('loopback API blocks foreign origins and hosts and returns JSON errors', async t => {
  const { server, port } = await startServer(0);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${port}`;
  const home = await fetch(base);
  assert.equal(home.headers.get('x-frame-options'), 'DENY');
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.match(home.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal((await fetch(`${base}/api/history`)).status, 401);
  assert.equal((await fetch(`${base}/API/history`)).status, 401);
  assert.equal((await fetch(`${base}/Api/History`)).status, 401);
  const rawSetCookie = home.headers.get('set-cookie');
  const Cookie = rawSetCookie.split(';')[0];
  const apiFetch = (url, options = {}) => fetch(url, { ...options, headers: { Cookie, ...options.headers } });
  assert.equal((await apiFetch(`${base}/api/history`)).status, 200);
  assert.equal((await apiFetch(`${base}/API/history`)).status, 200);
  assert.equal((await apiFetch(`${base}/api/history`, { headers: { Origin: base } })).status, 200);
  for (const headers of [{ Origin: 'https://evil.example' }, { Host: `evil.example:${port}` }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    const status = await new Promise((resolve, reject) => {
      http.get(`${base}/api/history`, { headers }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    assert.equal(status, 403, JSON.stringify(headers));
  }
  const missing = await apiFetch(`${base}/api/missing`);
  assert.equal(missing.status, 404);
  assert.equal(typeof (await missing.json()).error, 'string');
  assert.equal((await apiFetch(`${base}/api/progress`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 400);
});

test('API exceptions do not expose filesystem or upstream request details', async t => {
  const service = require('../../src/server/services/dramaService');
  const original = service.getSeriesDetail;
  service.getSeriesDetail = async () => { throw new Error('secret /private/data/file.json?auth=private'); };
  t.after(() => { service.getSeriesDetail = original; });
  const { server, port } = await startServer(0);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${port}`;
  const home = await fetch(base);
  const response = await fetch(`${base}/api/series/1`, { headers: { Cookie: home.headers.get('set-cookie').split(';')[0] } });
  assert.equal(response.status, 500);
  assert.equal((await response.json()).error, '操作失败，请稍后重试');
});

test('servers on different ports isolate cookies via port-specific cookie names', async t => {
  const s1 = await startServer(0);
  t.after(() => new Promise(resolve => s1.server.close(resolve)));
  const s2 = await startServer(0);
  t.after(() => new Promise(resolve => s2.server.close(resolve)));

  const home1 = await fetch(`http://127.0.0.1:${s1.port}`);
  const home2 = await fetch(`http://127.0.0.1:${s2.port}`);

  const cookies1 = typeof home1.headers.getSetCookie === 'function' ? home1.headers.getSetCookie() : [home1.headers.get('set-cookie')];
  const portCookie1 = cookies1.find(c => c.startsWith(`player_session_${s1.port}=`))?.split(';')[0];
  assert.ok(portCookie1, `Must set port-specific cookie player_session_${s1.port}`);

  const cookies2 = typeof home2.headers.getSetCookie === 'function' ? home2.headers.getSetCookie() : [home2.headers.get('set-cookie')];
  const s2GenericToken = cookies2.find(c => c.startsWith('player_session='))?.split(';')[0];

  const browserCookieHeader = `${s2GenericToken}; ${portCookie1}`;
  const res1 = await fetch(`http://127.0.0.1:${s1.port}/api/history`, {
    headers: { Cookie: browserCookieHeader }
  });
  assert.equal(res1.status, 200);
});

test('system log diagnostics endpoints return 200 and open paths', async t => {
  const { server, port } = await startServer(0);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${port}`;
  const home = await fetch(base);
  const Cookie = home.headers.get('set-cookie').split(';')[0];
  const apiFetch = (url, opts = {}) => fetch(url, { ...opts, headers: { Cookie, ...opts.headers } });

  const getLogsRes = await apiFetch(`${base}/api/system/logs`);
  assert.equal(getLogsRes.status, 200);
  const logsData = await getLogsRes.json();
  assert.ok(logsData.logFile);
  assert.ok(logsData.logDir);

  const openDirRes = await apiFetch(`${base}/api/system/open-log-dir`, { method: 'POST' });
  assert.equal(openDirRes.status, 200);
  const openDirData = await openDirRes.json();
  assert.equal(openDirData.success, true);
  assert.ok(openDirData.logDir);

  const openFileRes = await apiFetch(`${base}/api/system/open-log-file`, { method: 'POST' });
  assert.equal(openFileRes.status, 200);
  const openFileData = await openFileRes.json();
  assert.equal(openFileData.success, true);
  assert.ok(openFileData.logFile);
});

test('all GitHub Actions workflow files are valid YAML', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const jsyaml = require('js-yaml');
  const workflowsDir = path.resolve(__dirname, '../../.github/workflows');
  if (fs.existsSync(workflowsDir)) {
    const files = fs.readdirSync(workflowsDir).filter(f => f.endsWith('.yml') || f.endsWith('.yaml'));
    assert.ok(files.length > 0, 'Must have at least one workflow file');
    for (const file of files) {
      const fullPath = path.join(workflowsDir, file);
      const content = fs.readFileSync(fullPath, 'utf8');
      const parsed = jsyaml.load(content);
      assert.ok(parsed && typeof parsed === 'object', `Workflow ${file} must parse into a YAML object`);
      assert.ok(parsed.name, `Workflow ${file} must have a name attribute`);
    }
  }
});

test('near-end prefetch endpoint requires a session and validates the episode', async t => {
  const service = require('../../src/server/services/streamService');
  const original = service.prefetch;
  const calls = [];
  service.prefetch = (...args) => calls.push(args);
  t.after(() => { service.prefetch = original; });
  const { server, port } = await startServer(0);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${base}/api/prefetch/123`, { method: 'POST' })).status, 401);
  const home = await fetch(base);
  const cookie = home.headers.get('set-cookie').split(';')[0];
  const options = { method: 'POST', headers: { Cookie: cookie } };
  assert.equal((await fetch(`${base}/api/prefetch/invalid`, options)).status, 400);
  assert.equal((await fetch(`${base}/api/prefetch/123`, options)).status, 202);
  assert.equal((await fetch(`${base}/api/prefetch/124?next_vids=125,126`, options)).status, 202);
  assert.deepEqual(calls, [
    ['123', 'auto', true, 45000, []],
    ['124', 'auto', true, 45000, ['125', '126']]
  ]);
});

test('device API returns current device and supports manual reset to rotate device ID', async t => {
  const appSource = require('../../src/server/native/app-source');
  const originalRequest = appSource.requestJson;
  let registerSeq = 1;
  appSource.requestJson = async (url) => {
    if (url.includes('device_register')) {
      const id = String(800000000000000 + registerSeq++);
      const res = { device_id_str: id, install_id_str: id, code: 0 };
      Object.defineProperty(res, '_headers', {
        value: { 'set-cookie': [`install_id=${id}; Path=/`] },
        enumerable: false
      });
      return res;
    }
    return { code: 0 };
  };
  t.after(() => { appSource.requestJson = originalRequest; });

  const { server, port } = await startServer(0);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${port}`;
  const home = await fetch(base);
  const cookie = home.headers.get('set-cookie').split(';')[0];
  const options = { headers: { Cookie: cookie } };

  // 1. GET /api/device
  const getRes = await fetch(`${base}/api/device`, options);
  assert.equal(getRes.status, 200);
  const initialDevice = await getRes.json();
  assert.equal(initialDevice.success, true);
  assert.ok(/^\d{10,30}$/.test(initialDevice.device_id));

  // 2. POST /api/device/reset
  const resetRes = await fetch(`${base}/api/device/reset`, { method: 'POST', ...options });
  assert.equal(resetRes.status, 200);
  const resetData = await resetRes.json();
  assert.equal(resetData.success, true);
  assert.ok(/^\d{10,30}$/.test(resetData.device.device_id));
  assert.notEqual(resetData.device.device_id, initialDevice.device_id);

  // 3. Subsequent GET /api/device should return the new device
  const afterRes = await fetch(`${base}/api/device`, options);
  const afterDevice = await afterRes.json();
  assert.equal(afterDevice.device_id, resetData.device.device_id);
});

test('device reset clears playback channel EMPTY_RESPONSE cooldown immediately', async t => {
  const appSource = require('../../src/server/native/app-source');
  const { getPlaybackDevice } = require('../../src/server/native/playback-device');
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  getPlaybackDevice.reset();
  let registerSeq = 1;
  let allowPlayback = false;
  let playbackAttempts = 0;

  appSource.requestJson = async (url) => {
    if (url.includes('device_register')) {
      const id = String(810000000000000 + registerSeq++);
      const res = { device_id_str: id, install_id_str: id, code: 0 };
      Object.defineProperty(res, '_headers', {
        value: { 'set-cookie': [`install_id=${id}; Path=/`] },
        enumerable: false
      });
      return res;
    }
    playbackAttempts++;
    if (!allowPlayback) {
      throw Object.assign(new Error('App upstream returned empty response'), { code: 'EMPTY_RESPONSE' });
    }
    return {
      code: 0,
      data: {
        '40100': {
          video_model: JSON.stringify({
            video_list: [{
              definition: '1080p',
              codec_type: 'bytevc1',
              main_url: 'https://qznovelvod.com/video_40100.mp4',
              vwidth: 1080,
              vheight: 1920,
              encrypt_info: { encrypt: false }
            }]
          })
        }
      }
    };
  };
  t.after(() => {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
    getPlaybackDevice.reset();
  });

  const { server, port } = await startServer(0);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${port}`;
  const home = await fetch(base);
  const cookie = home.headers.get('set-cookie').split(';')[0];
  const options = { headers: { Cookie: cookie } };

  await assert.rejects(appSource.fetchAppPlayUrl('40100'), { code: 'EMPTY_RESPONSE' });
  playbackAttempts = 0;
  await assert.rejects(appSource.fetchAppPlayUrl('40100'), err => err.code === 'EMPTY_RESPONSE' && err.cooldown === true);
  assert.equal(playbackAttempts, 0, 'cooldown should skip upstream before device reset');

  allowPlayback = true;
  const resetRes = await fetch(`${base}/api/device/reset`, { method: 'POST', ...options });
  assert.equal(resetRes.status, 200);

  const play = await appSource.fetchAppPlayUrl('40100');
  assert.equal(play.url, 'https://qznovelvod.com/video_40100.mp4');
  assert.ok(playbackAttempts > 0, 'device reset should clear playback cooldown so upstream is queried');
});

test('account & sync endpoints require session, validate inputs, and coordinate /api/series and /api/history', async t => {
  const accountModule = require('../../src/server/native/account');
  const syncModule = require('../../src/server/services/progressSyncService');
  const dramaService = require('../../src/server/services/dramaService');
  const storeService = require('../../src/server/services/storeService');

  accountModule.resetAccountService();
  syncModule.resetProgressSyncService();
  const originalGetDetail = dramaService.getSeriesDetail;
  const originalAccountGet = accountModule.getAccountService;
  const originalSyncGet = syncModule.getProgressSyncService;

  const seriesId = '7500000000000001111';
  const vid = '7600000000000001111';
  let uploadCalls = 0;
  const fakeAccount = {
    loggedIn: () => true,
    status: () => ({ success: true, logged_in: true, user: { user_id: 'u1', name: '测试号' }, expires_at: 0, expired: false, storage_encrypted: false, notice: '' }),
    startLogin: async () => ({ success: true, token: 'tok1', qrcode: 'data:image/png;base64,AA==' }),
    pollLogin: async () => ({ success: true, status: 'pending', scanned: false }),
    logout: () => ({ success: true }),
    profile: async () => ({ success: true, anonymous: false, user: { user_id: 'u1', name: '测试号' } }),
    history: async () => ({
      success: true,
      items: [{ series_id: seriesId, vid, title: '同步短剧', episode_index: 4, episode_count: 30, position_ms: 21000, duration_ms: 90000, watched_at: Date.now() + 10000 }],
    }),
    reportProgress: async () => { uploadCalls++; return { success: true }; },
    reportProgressBatch: async items => ({ success: true, uploaded: items, failed: [], auth_failed: false }),
  };
  const fakeSync = syncModule.createProgressSyncService({ accountService: fakeAccount, storeService });
  accountModule.getAccountService = () => fakeAccount;
  syncModule.getProgressSyncService = () => fakeSync;
  dramaService.getSeriesDetail = async id => ({ series_id: id, series_title: '同步短剧', total: 30, episodes: [{ vid, vid_index: 4 }] });

  t.after(() => {
    dramaService.getSeriesDetail = originalGetDetail;
    accountModule.getAccountService = originalAccountGet;
    syncModule.getProgressSyncService = originalSyncGet;
    accountModule.resetAccountService();
    syncModule.resetProgressSyncService();
  });

  const { server, port } = await startServer(0);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${port}`;

  assert.equal((await fetch(`${base}/api/account/status`)).status, 401);

  const home = await fetch(base);
  const Cookie = home.headers.get('set-cookie').split(';')[0];
  const apiFetch = (url, opts = {}) => fetch(url, { ...opts, headers: { Cookie, ...opts.headers } });

  const statusRes = await apiFetch(`${base}/api/account/status`);
  assert.equal(statusRes.status, 200);
  const statusData = await statusRes.json();
  assert.equal(statusData.logged_in, true);
  assert.ok(statusData.sync);

  assert.equal((await apiFetch(`${base}/api/account/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'invalid' }),
  })).status, 400);

  // 打开剧集并发核对云端进度并注入 saved_progress
  const detailRes = await apiFetch(`${base}/api/series/${seriesId}`);
  assert.equal(detailRes.status, 200);
  const detailData = await detailRes.json();
  assert.equal(detailData.saved_progress.episode_index, 4);
  assert.equal(detailData.saved_progress.position_sec, 21);

  // /api/history 仍保持返回纯数组
  const histRes = await apiFetch(`${base}/api/history`);
  assert.equal(histRes.status, 200);
  const histData = await histRes.json();
  assert.ok(Array.isArray(histData));
  assert.ok(histData.some(item => item.series_id === seriesId));

  // /api/progress 异步触发云端上报且不阻塞返回
  const progRes = await apiFetch(`${base}/api/progress`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ series_id: seriesId, vid, episode_index: 4, position_sec: 48, sync_immediate: true }),
  });
  assert.equal(progRes.status, 200);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(uploadCalls, 1);

  // /api/stream/:vid validates vid format before acquiring stream slot
  assert.equal((await apiFetch(`${base}/api/stream/not-a-vid`)).status, 400);

  // DELETE /api/history/:seriesId and DELETE /api/history
  const delOne = await apiFetch(`${base}/api/history/${seriesId}`, { method: 'DELETE' });
  assert.equal(delOne.status, 200);
  const delData = await delOne.json();
  assert.equal(delData.removed, true);
  assert.equal((await apiFetch(`${base}/api/history/bad-id`, { method: 'DELETE' })).status, 400);
  const delAll = await apiFetch(`${base}/api/history`, { method: 'DELETE' });
  assert.equal(delAll.status, 200);
});
