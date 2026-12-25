const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Store = require('../../src/server/services/storeService').constructor;

test('store persists atomically, rejects invalid progress, and propagates write failures', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const item = { series_id: '123', position_sec: 12, episode_index: 2 };
  await store.updateProgress(item);
  await store.toggleFavorite(item);
  const reloaded = new Store(dir);
  assert.equal(reloaded.getSeriesProgress('123').position_sec, 12);
  assert.equal(reloaded.isFavorite('123'), true);
  assert.equal(reloaded.isFavorite('toString'), false);
  for (const bad of [{ series_id: '__proto__' }, { ...item, position_sec: -1 }, { ...item, duration_sec: Infinity }]) {
    assert.throws(() => store.updateProgress(bad));
  }
  const original = fs.readFileSync(store.dataFile, 'utf8');
  const rename = store.rename;
  store.rename = async () => { throw new Error('disk failed'); };
  await assert.rejects(store.updateProgress({ ...item, position_sec: 33 }), /disk failed/);
  store.rename = rename;
  assert.equal(store.getSeriesProgress('123').position_sec, 12);
  assert.equal(fs.readFileSync(store.dataFile, 'utf8'), original);
});

test('store serializes writes, retries Windows locks and recovers a corrupt primary from backup', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-backup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const originalRename = fs.promises.rename;
  let locks = 0;
  fs.promises.rename = async (...args) => {
    if (args[1] === store.dataFile && locks++ < 2) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    return originalRename(...args);
  };
  t.after(() => { fs.promises.rename = originalRename; });
  await Promise.all([store.updateProgress({ series_id: '1' }), store.updateProgress({ series_id: '2' })]);
  assert.ok(locks >= 3);
  assert.equal(store.getHistory().length, 2);
  fs.writeFileSync(store.dataFile, '{broken');
  const recovered = new Store(dir);
  assert.equal(recovered.getHistory().length, 1);
  await recovered.updateProgress({ series_id: '3' });
  assert.equal(new Store(dir).getHistory().length, 2);
});

test('multiple store instances sharing dataDir do not overwrite each other history or favorites', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-multi-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Two instances started with empty directory (e.g. two server processes)
  const storeA = new Store(dir);
  const storeB = new Store(dir);

  // Store A writes progress for series 100
  await storeA.updateProgress({ series_id: '100', series_title: '剧目A', position_sec: 14 });

  // Store B toggles favorite for series 200
  await storeB.toggleFavorite({ series_id: '200', series_title: '剧目B' });

  // Verify that storeB did not overwrite storeA's history
  const storeC = new Store(dir);
  assert.equal(storeC.getSeriesProgress('100')?.position_sec, 14);
  assert.equal(storeC.isFavorite('200'), true);
  assert.equal(storeA.isFavorite('200'), true);
  assert.equal(storeB.getSeriesProgress('100')?.position_sec, 14);
});

test('search history is bounded, deduplicated, persistent and removable', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-search-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  await store.updateProgress({ series_id: '123', position_sec: 9 });
  for (let i = 0; i < 12; i++) await store.updateSearchHistory('add', `剧集${i}`);
  await store.updateSearchHistory('add', ' 剧集5 ');
  let reloaded = new Store(dir);
  assert.equal(reloaded.getSearchHistory().length, 10);
  assert.equal(reloaded.getSearchHistory()[0], '剧集5');
  assert.equal(reloaded.getSearchHistory().filter(x => x === '剧集5').length, 1);
  assert.equal(reloaded.getSeriesProgress('123').position_sec, 9);
  await reloaded.updateSearchHistory('remove', '剧集5');
  assert.ok(!reloaded.getSearchHistory().includes('剧集5'));
  await reloaded.updateSearchHistory('clear');
  assert.deepEqual(new Store(dir).getSearchHistory(), []);
  assert.throws(() => store.updateSearchHistory('add', '  '));
});

test('player preferences persist with existing data and reject invalid values', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-prefs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  await store.updateProgress({ series_id: '123', position_sec: 8 });
  await store.updatePreferences({ volume: 0, isMuted: true, danmakuEnabled: false, danmakuRows: 5, danmakuOpacity: 0.4, danmakuLikesPriority: true, playbackRate: '1.5', fitMode: 'cover' });
  await store.updatePreferences({ volume: 0.5 });
  const loaded = new Store(dir);
  assert.equal(loaded.getPreferences().volume, 0.5);
  assert.equal(loaded.getPreferences().danmakuEnabled, false);
  assert.equal(loaded.getPreferences().danmakuLikesPriority, true);
  assert.equal(loaded.getPreferences().fitMode, 'cover');
  assert.equal(loaded.getSeriesProgress('123').position_sec, 8);
  assert.throws(() => loaded.updatePreferences({ volume: 2 }));
  assert.throws(() => loaded.updatePreferences({ danmakuLikesPriority: 'not-a-bool' }));
  assert.throws(() => loaded.updatePreferences({ arbitrary: true }));
});

test('store merges cloud history without overwriting newer local updates and tracks pending sync count', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-sync-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);

  await store.updateProgress({
    series_id: '7500000000000000010',
    series_title: '本地剧集',
    episode_index: 3,
    episode_count: 60,
    vid: '7600000000000000010',
    position_sec: 20,
    updated_at: 1000,
  });
  await store.updateProgress({
    series_id: '7500000000000000020',
    series_title: '较新本地剧',
    episode_index: 8,
    vid: '7600000000000000020',
    position_sec: 55,
    updated_at: 5000,
  });
  assert.equal(store.getPendingSyncCount(), 2);

  const applied = await store.applyCloudMergedHistory([
    {
      expectedLocalUpdatedAt: 1000,
      record: {
        series_id: '7500000000000000010',
        series_title: '本地剧集',
        episode_index: 5,
        vid: '7600000000000000010',
        position_sec: 30,
        watched_indexes: [3, 5],
        updated_at: 3000,
        sync_pending: false,
        synced_at: 3000,
      },
    },
    {
      // 模拟异步拉取期间本地已经比预期更新：必须跳过覆盖
      expectedLocalUpdatedAt: 2000,
      record: {
        series_id: '7500000000000000020',
        episode_index: 2,
        position_sec: 5,
        updated_at: 2500,
        sync_pending: false,
      },
    },
  ]);

  assert.deepEqual(applied, ['7500000000000000010']);
  assert.equal(store.getSeriesProgress('7500000000000000010').episode_index, 5);
  assert.equal(store.getSeriesProgress('7500000000000000010').episode_count, 60);
  assert.equal(store.getSeriesProgress('7500000000000000020').episode_index, 8);
  assert.equal(store.getPendingSyncCount(), 1);

  await store.markProgressSynced([{ series_id: '7500000000000000020', updated_at: 5000 }], 6000);
  assert.equal(store.getPendingSyncCount(), 0);
  assert.equal(store.getSeriesProgress('7500000000000000020').synced_at, 6000);
});

test('store supports local history deletion tombstones, batch progress lookup, and input sanitization', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-tombstone-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);

  await store.updateProgress({
    series_id: '7500000000000000101',
    series_title: '测试短剧A',
    cover: 'javascript:alert(1)',
    episode_index: 2,
    position_sec: 15,
    updated_at: 1000,
  });
  await store.updateProgress({
    series_id: '7500000000000000102',
    series_title: '测试短剧B',
    cover: 'https://img.example/b.jpg',
    episode_index: 4,
    position_sec: 22,
    updated_at: 2000,
  });

  // Invalid javascript: cover must be stripped
  assert.equal(store.getSeriesProgress('7500000000000000101').cover, '');
  assert.equal(store.getSeriesProgress('7500000000000000102').cover, 'https://img.example/b.jpg');

  // Batch lookup
  const batchMap = store.getSeriesProgressMap(['7500000000000000101', '7500000000000000102', '999999']);
  assert.equal(batchMap.size, 2);
  assert.equal(batchMap.get('7500000000000000102').episode_index, 4);

  // Remove one item with tombstone at ts=5000
  const rmRes = await store.removeHistoryItem('7500000000000000101', 5000);
  assert.equal(rmRes.removed, true);
  assert.equal(store.getSeriesProgress('7500000000000000101'), null);

  // Cloud merge with older timestamp (4000 <= 5000) must NOT resurrect the deleted item
  const appliedOld = await store.applyCloudMergedHistory([
    {
      record: {
        series_id: '7500000000000000101',
        series_title: '测试短剧A',
        episode_index: 3,
        position_sec: 10,
        updated_at: 4000,
      },
    },
  ]);
  assert.deepEqual(appliedOld, []);
  assert.equal(store.getSeriesProgress('7500000000000000101'), null);

  // Cloud merge with newer timestamp (6000 > 5000, e.g. user re-watched on phone) restores cleanly
  const appliedNew = await store.applyCloudMergedHistory([
    {
      record: {
        series_id: '7500000000000000101',
        series_title: '测试短剧A',
        episode_index: 5,
        position_sec: 20,
        updated_at: 6000,
      },
    },
  ]);
  assert.deepEqual(appliedNew, ['7500000000000000101']);
  assert.equal(store.getSeriesProgress('7500000000000000101').episode_index, 5);

  // Clear all history records tombstones for every cleared series
  const cleared = await store.clearHistory(9000);
  assert.equal(cleared.cleared, 2);
  assert.equal(store.getHistory().length, 0);
  assert.equal(store.getDeletedHistory()['7500000000000000102'], 9000);
});
