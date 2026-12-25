const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Store = require('../../src/server/services/storeService').constructor;
const {
  createProgressSyncService,
  resolveProgressConflict,
} = require('../../src/server/services/progressSyncService');

function makeSeriesId(n) {
  return `750000000000000${String(n).padStart(4, '0')}`;
}
function makeVid(n) {
  return `760000000000000${String(n).padStart(4, '0')}`;
}

test('resolveProgressConflict handles cloud-only, local-only, timestamp priority, tie-breaker, and equal tolerance', () => {
  const sid = makeSeriesId(1);
  const vid = makeVid(1);

  const cloudOnly = resolveProgressConflict(null, {
    series_id: sid, vid, title: '剧A', episode_index: 5, position_ms: 23000, duration_ms: 90000, watched_at: 10000,
  });
  assert.equal(cloudOnly.winner, 'cloud');
  assert.equal(cloudOnly.merged.episode_index, 5);
  assert.equal(cloudOnly.merged.position_sec, 23);
  assert.deepEqual(cloudOnly.merged.watched_indexes, [5]);

  // 云端更新时间显著晚于本地（即使本地集数更大，例如用户在手机回看第 2 集）
  const cloudNewer = resolveProgressConflict(
    { series_id: sid, vid, episode_index: 8, position_sec: 10, updated_at: 50_000, watched_indexes: [1, 8] },
    { series_id: sid, vid, episode_index: 2, position_ms: 30_000, duration_ms: 80_000, watched_at: 80_000 }
  );
  assert.equal(cloudNewer.winner, 'cloud');
  assert.equal(cloudNewer.merged.episode_index, 2);
  assert.equal(cloudNewer.merged.position_sec, 30);
  assert.deepEqual(cloudNewer.merged.watched_indexes, [1, 8, 2]);

  // 本地更新时间显著晚于云端
  const localNewer = resolveProgressConflict(
    { series_id: sid, vid, episode_index: 9, position_sec: 44, updated_at: 120_000, watched_indexes: [9] },
    { series_id: sid, vid, episode_index: 4, position_ms: 12_000, duration_ms: 80_000, watched_at: 80_000 }
  );
  assert.equal(localNewer.winner, 'local');
  assert.equal(localNewer.merged.episode_index, 9);

  // 时间戳缺失或差 <= 2000ms 时按集数/秒数更大胜出
  const tieForward = resolveProgressConflict(
    { series_id: sid, vid, episode_index: 3, position_sec: 15, updated_at: 100_000 },
    { series_id: sid, vid, episode_index: 3, position_ms: 38_000, watched_at: 99_000 }
  );
  assert.equal(tieForward.winner, 'cloud');
  assert.equal(tieForward.merged.position_sec, 38);

  // 同集且秒数差 <= 1.5s 视为 equal
  const equalCase = resolveProgressConflict(
    { series_id: sid, vid, episode_index: 6, position_sec: 20.5, updated_at: 50_000 },
    { series_id: sid, vid, episode_index: 6, position_ms: 21_500, watched_at: 90_000 }
  );
  assert.equal(equalCase.winner, 'equal');
});

test('syncBidirectional merges cloud updates, caps initial auto push at 20 items, and supports full_push', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);

  // 写入 25 条本地有 vid 历史 + 1 条无 vid 历史 + 1 条将被云端更新的记录
  for (let i = 1; i <= 25; i++) {
    await store.updateProgress({
      series_id: makeSeriesId(i),
      series_title: `本地剧${i}`,
      vid: makeVid(i),
      episode_index: i,
      position_sec: 12,
      updated_at: 1_700_000_000_000 + i * 1000,
      sync_pending: false,
    });
  }
  await store.updateProgress({
    series_id: makeSeriesId(99),
    series_title: '无vid历史',
    vid: '',
    episode_index: 2,
    position_sec: 5,
    updated_at: 1_700_000_999_000,
  });

  const uploaded = [];
  const fakeAccount = {
    loggedIn: () => true,
    async history() {
      return {
        success: true,
        items: [
          {
            series_id: makeSeriesId(1),
            vid: makeVid(101),
            title: '本地剧1',
            episode_index: 15,
            position_ms: 42_000,
            duration_ms: 90_000,
            watched_at: 1_700_005_000_000,
          },
          {
            series_id: makeSeriesId(200),
            vid: makeVid(200),
            title: '手机新看剧',
            episode_index: 7,
            position_ms: 19_000,
            duration_ms: 60_000,
            watched_at: 1_700_006_000_000,
          },
        ],
      };
    },
    async reportProgressBatch(items) {
      uploaded.push(...items.map(i => i.series_id));
      return { success: true, uploaded: items, failed: [], auth_failed: false };
    },
    async reportProgress() {
      return { success: true };
    },
  };

  const sync = createProgressSyncService({ accountService: fakeAccount, storeService: store });
  const res1 = await sync.syncBidirectional({ mode: 'auto', pushLimit: 20 });
  assert.equal(res1.success, true);
  assert.equal(res1.summary.pulled_merged, 2);
  assert.equal(res1.summary.pushed, 20);
  assert.equal(res1.summary.skipped_no_vid, 1);

  assert.equal(store.getSeriesProgress(makeSeriesId(1)).episode_index, 15);
  assert.equal(store.getSeriesProgress(makeSeriesId(200)).episode_index, 7);

  // 第二次 manual 把剩余 4 条从未同步过的老记录补齐，第三次 manual 则不再重复推送（0 条）
  uploaded.length = 0;
  const resRemainder = await sync.syncBidirectional({ mode: 'manual', pushLimit: 20 });
  assert.equal(resRemainder.success, true);
  assert.equal(uploaded.length, 4);

  uploaded.length = 0;
  const resRepeat = await sync.syncBidirectional({ mode: 'manual', pushLimit: 20 });
  assert.equal(resRepeat.success, true);
  assert.equal(uploaded.length, 0);

  // full_push 推送全部本地领先/未在云端窗口的条目
  uploaded.length = 0;
  const res2 = await sync.syncBidirectional({ mode: 'full_push' });
  assert.equal(res2.success, true);
  assert.equal(uploaded.length, 24);
});

test('onLocalProgressSaved throttles periodic saves, pushes immediate saves, and degrades on auth failure', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-upload-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);

  let clock = 1_700_000_000_000;
  let shouldFailAuth = false;
  const calls = [];
  const fakeAccount = {
    loggedIn: () => true,
    async history() { return { success: true, items: [] }; },
    async reportProgress(item) {
      calls.push(item);
      if (shouldFailAuth) return { success: false, auth_failed: true };
      return { success: true };
    },
    async reportProgressBatch(items) {
      return { success: true, uploaded: items, failed: [], auth_failed: false };
    },
  };

  const sync = createProgressSyncService({
    accountService: fakeAccount,
    storeService: store,
    now: () => clock,
  });

  const sid = makeSeriesId(10);
  const vid = makeVid(10);
  const p1 = await store.updateProgress({ series_id: sid, vid, episode_index: 1, position_sec: 10, updated_at: clock });
  await sync.onLocalProgressSaved(p1, { immediate: false });
  assert.equal(calls.length, 1);
  assert.equal(store.getSeriesProgress(sid).sync_pending, false);

  // 4 秒后的周期保存被 20s 节流拦截
  clock += 4000;
  const p2 = await store.updateProgress({ series_id: sid, vid, episode_index: 1, position_sec: 14, updated_at: clock });
  const r2 = await sync.onLocalProgressSaved(p2, { immediate: false });
  assert.equal(r2.throttled, true);
  assert.equal(calls.length, 1);

  // 暂停/退出触发 immediate: true 立即上报
  clock += 500;
  const p3 = await store.updateProgress({ series_id: sid, vid, episode_index: 1, position_sec: 18, updated_at: clock });
  await sync.onLocalProgressSaved(p3, { immediate: true });
  assert.equal(calls.length, 2);

  // 鉴权失败后标记 need_relogin 并保留 sync_pending，本地仍可继续保存
  clock += 25000;
  shouldFailAuth = true;
  const p4 = await store.updateProgress({ series_id: sid, vid, episode_index: 2, position_sec: 5, updated_at: clock });
  await sync.onLocalProgressSaved(p4, { immediate: true });
  assert.equal(sync.getStatus().need_relogin, true);
  assert.equal(store.getSeriesProgress(sid).sync_pending, true);

  // 退出账号清空同步状态，保留本地观影历史
  sync.onLogout();
  assert.equal(sync.getStatus().need_relogin, false);
  assert.equal(store.getSeriesProgress(sid).episode_index, 2);
});

test('syncForSeriesOpen uses cache TTL and safely swallows errors; flushPending is bounded', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-open-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);

  let clock = 1_700_000_000_000;
  let historyCalls = 0;
  const fakeAccount = {
    loggedIn: () => true,
    async history() {
      historyCalls++;
      if (historyCalls === 2) throw new Error('network down');
      return { success: true, items: [] };
    },
    async reportProgressBatch() {
      await new Promise(resolve => setTimeout(resolve, 200));
      return { success: true, uploaded: [], failed: [] };
    },
  };
  const sync = createProgressSyncService({
    accountService: fakeAccount,
    storeService: store,
    now: () => clock,
  });

  await sync.syncForSeriesOpen(makeSeriesId(1), { timeoutMs: 1500, cacheTtlMs: 15000 });
  assert.equal(historyCalls, 1);

  clock += 5000;
  const cached = await sync.syncForSeriesOpen(makeSeriesId(1), { timeoutMs: 1500, cacheTtlMs: 15000 });
  assert.equal(cached.cached, true);
  assert.equal(historyCalls, 1);

  clock += 20000;
  await sync.syncForSeriesOpen(makeSeriesId(1), { timeoutMs: 1500, cacheTtlMs: 15000 });
  assert.equal(historyCalls, 2);

  await store.updateProgress({ series_id: makeSeriesId(5), vid: makeVid(5), episode_index: 1, position_sec: 10 });
  const t0 = Date.now();
  await sync.flushPending({ timeoutMs: 50 });
  assert.ok(Date.now() - t0 < 180);
});

test('onLocalProgressSaved serializes per-series uploads and tombstones prevent cloud resurrection', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-serial-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const sid = makeSeriesId(77);
  const vid = makeVid(77);

  let clock = 1_700_000_000_000;
  const uploadedPositions = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  let lastEnrichArg = null;
  const fakeAccount = {
    loggedIn: () => true,
    async history(opts = {}) {
      lastEnrichArg = opts.enrich;
      return {
        success: true,
        items: [
          {
            series_id: sid,
            title: '已删除短剧',
            episode_index: 2,
            vid,
            position_ms: 15000,
            duration_ms: 60000,
            watched_at: clock - 5000,
          },
        ],
      };
    },
    async reportProgress(item) {
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await new Promise(resolve => setTimeout(resolve, 20));
      uploadedPositions.push(item.positionSec);
      inFlight--;
      return { success: true };
    },
    async reportProgressBatch() {
      return { success: true, uploaded: [], failed: [] };
    },
  };
  const sync = createProgressSyncService({
    accountService: fakeAccount,
    storeService: store,
    now: () => clock,
  });

  // Rapid immediate saves on the same series must serialize & coalesce to latest state
  const p1 = await store.updateProgress({ series_id: sid, vid, episode_index: 1, position_sec: 10, updated_at: clock });
  const p2 = await store.updateProgress({ series_id: sid, vid, episode_index: 1, position_sec: 25, updated_at: clock + 100 });
  const p3 = await store.updateProgress({ series_id: sid, vid, episode_index: 1, position_sec: 48, updated_at: clock + 200 });
  const t1 = sync.onLocalProgressSaved(p1, { immediate: true });
  const t2 = sync.onLocalProgressSaved(p2, { immediate: true });
  const t3 = sync.onLocalProgressSaved(p3, { immediate: true });
  await Promise.all([t1, t2, t3]);
  assert.equal(maxConcurrent, 1, 'same-series uploads must not overlap out of order');
  assert.deepEqual(uploadedPositions, [10, 48], 'intermediate stale save should coalesce into latest');

  // Local delete with tombstone prevents older cloud record from resurrecting on series open
  await store.removeHistoryItem(sid, clock);
  await sync.syncForSeriesOpen(sid, { cacheTtlMs: 0 });
  assert.equal(lastEnrichArg, false, 'syncForSeriesOpen should skip redundant multi-detail enrich');
  assert.equal(store.getSeriesProgress(sid), null, 'deleted series must not be resurrected by older cloud state');
});
