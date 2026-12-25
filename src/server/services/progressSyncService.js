// SPDX-License-Identifier: GPL-3.0-only
// 观看进度双向同步引擎：冲突合并 + 按需拉取 + 节流/关键时机上报 + 异常静默降级。
'use strict';

const logger = require('./logger');

const VALID_ID = /^\d{6,30}$/;
const TIMESTAMP_TIE_WINDOW_MS = 2000;
const EQUAL_POSITION_TOLERANCE_SEC = 1.5;
const TIE_POSITION_TOLERANCE_SEC = 0.5;
const PLAYBACK_THROTTLE_MS = 20000;
const PLAYBACK_MIN_DELTA_SEC = 2;
const IMMEDIATE_DEDUPE_MS = 2000;

function mergeWatchedIndexes(local, cloud, winnerEpisode) {
  const raw = [
    ...(Array.isArray(local?.watched_indexes) ? local.watched_indexes : []),
    Number(local?.episode_index),
    Number(cloud?.episode_index),
    Number(winnerEpisode),
  ];
  return [...new Set(raw.filter(index => Number.isInteger(index) && index > 0))].slice(0, 10000);
}

function compareProgressPosition(localEp, localPosSec, cloudEp, cloudPosSec) {
  if (cloudEp !== localEp) return cloudEp > localEp ? 'cloud' : 'local';
  if (Math.abs(cloudPosSec - localPosSec) <= TIE_POSITION_TOLERANCE_SEC) return 'equal';
  return cloudPosSec > localPosSec ? 'cloud' : 'local';
}

/**
 * 冲突合并纯函数：
 * 1) 单边存在直接胜出；
 * 2) 双边集数一致且秒数差 <= 1.5s 视为 equal；
 * 3) 时间戳均有效且差值 > 2000ms 时最新者胜出；
 * 4) 否则按集数更靠后 / 秒数更大者胜出；watched_indexes 始终做并集。
 */
function resolveProgressConflict(local, cloud) {
  if (!local && !cloud) return { winner: 'equal', merged: null };

  if (!local) {
    const episodeIndex = Math.max(1, Number(cloud.episode_index) || 1);
    const positionSec = Math.max(0, Number(cloud.position_ms || 0) / 1000);
    const durationSec = Math.max(0, Number(cloud.duration_ms || 0) / 1000);
    const watchedAt = Number(cloud.watched_at) || Date.now();
    return {
      winner: 'cloud',
      merged: {
        series_id: String(cloud.series_id),
        series_title: cloud.title || '',
        cover: cloud.cover || '',
        episode_index: episodeIndex,
        episode_count: Number(cloud.episode_count) || 0,
        vid: String(cloud.vid || ''),
        position_sec: positionSec,
        duration_sec: durationSec,
        watched_indexes: mergeWatchedIndexes(null, cloud, episodeIndex),
        updated_at: watchedAt,
        sync_pending: false,
        synced_at: watchedAt,
      },
    };
  }

  if (!cloud) {
    const episodeIndex = Math.max(1, Number(local.episode_index) || 1);
    return {
      winner: 'local',
      merged: {
        ...local,
        episode_index: episodeIndex,
        watched_indexes: mergeWatchedIndexes(local, null, episodeIndex),
      },
    };
  }

  const localEp = Math.max(1, Number(local.episode_index) || 1);
  const cloudEp = Math.max(1, Number(cloud.episode_index) || 1);
  const localPosSec = Math.max(0, Number(local.position_sec) || 0);
  const cloudPosSec = Math.max(0, Number(cloud.position_ms || 0) / 1000);
  const cloudDurSec = Math.max(0, Number(cloud.duration_ms || 0) / 1000);
  const localTs = Number(local.updated_at) || 0;
  const cloudTs = Number(cloud.watched_at) || 0;

  let winner;
  if (localEp === cloudEp && Math.abs(localPosSec - cloudPosSec) <= EQUAL_POSITION_TOLERANCE_SEC) {
    winner = 'equal';
  } else if (localTs > 0 && cloudTs > 0 && Math.abs(localTs - cloudTs) > TIMESTAMP_TIE_WINDOW_MS) {
    winner = cloudTs > localTs ? 'cloud' : 'local';
  } else {
    winner = compareProgressPosition(localEp, localPosSec, cloudEp, cloudPosSec);
  }

  const watchedIndexes = mergeWatchedIndexes(local, cloud, winner === 'cloud' ? cloudEp : localEp);
  const baseMeta = {
    series_id: String(local.series_id || cloud.series_id),
    series_title: (winner === 'cloud' ? (cloud.title || local.series_title) : (local.series_title || cloud.title)) || '',
    cover: (winner === 'cloud' ? (cloud.cover || local.cover) : (local.cover || cloud.cover)) || '',
    episode_count: Math.max(Number(local.episode_count) || 0, Number(cloud.episode_count) || 0),
    watched_indexes: watchedIndexes,
  };

  if (winner === 'cloud') {
    const nextTs = Math.max(localTs, cloudTs) || Date.now();
    return {
      winner: 'cloud',
      merged: {
        ...baseMeta,
        episode_index: cloudEp,
        vid: String(cloud.vid || (localEp === cloudEp ? local.vid : '') || ''),
        position_sec: cloudPosSec,
        duration_sec: cloudDurSec || Number(local.duration_sec) || 0,
        updated_at: nextTs,
        sync_pending: false,
        synced_at: nextTs,
      },
    };
  }

  if (winner === 'equal') {
    const syncedTs = Math.max(localTs, cloudTs, Number(local.synced_at) || 0) || Date.now();
    return {
      winner: 'equal',
      merged: {
        ...local,
        ...baseMeta,
        episode_index: localEp,
        vid: String(local.vid || cloud.vid || ''),
        position_sec: localPosSec,
        duration_sec: Number(local.duration_sec) || cloudDurSec || 0,
        updated_at: localTs || cloudTs || syncedTs,
        sync_pending: false,
        synced_at: syncedTs,
      },
    };
  }

  return {
    winner: 'local',
    merged: {
      ...local,
      ...baseMeta,
      episode_index: localEp,
      vid: String(local.vid || ''),
      position_sec: localPosSec,
      duration_sec: Number(local.duration_sec) || 0,
      updated_at: localTs || Date.now(),
      sync_pending: local.sync_pending !== false,
      synced_at: Number(local.synced_at) || 0,
    },
  };
}

function isValidUploadTarget(item) {
  return Boolean(item && VALID_ID.test(String(item.series_id || '')) && VALID_ID.test(String(item.vid || '')));
}

function createProgressSyncService(options = {}) {
  const accountService = options.accountService || require('../native/account').getAccountService();
  const storeService = options.storeService || require('./storeService');
  const now = options.now || Date.now;

  let syncing = false;
  let lastSyncAt = 0;
  let lastPullAt = 0;
  let lastError = '';
  let lastNotice = '';
  let lastSummary = null;
  let needRelogin = false;
  let inFlightSync = null;
  let inFlightMerge = null;
  const lastUploadedBySeries = new Map();
  const inFlightUploads = new Set();
  const seriesUploadChains = new Map(); // seriesId -> { active: Promise, pending: { progress, immediate } | null }

  function recordLastUploaded(sid, entry) {
    lastUploadedBySeries.delete(sid);
    lastUploadedBySeries.set(sid, entry);
    while (lastUploadedBySeries.size > 500) {
      lastUploadedBySeries.delete(lastUploadedBySeries.keys().next().value);
    }
  }

  async function raceWithTimeout(promise, timeoutMs, fallbackValue = undefined) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise(resolve => {
          timer = setTimeout(() => resolve(fallbackValue), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function getStatus() {
    return {
      syncing,
      last_sync_at: lastSyncAt,
      last_pull_at: lastPullAt,
      last_error: lastError,
      last_notice: lastNotice,
      last_summary: lastSummary,
      need_relogin: needRelogin,
      pending_count: typeof storeService.getPendingSyncCount === 'function' ? storeService.getPendingSyncCount() : 0,
    };
  }

  async function pullAndMergeLocal({ timeoutMs = 10000, enrich = true } = {}) {
    const cloudRes = await accountService.history({ timeoutMs, enrich });
    if (!cloudRes?.success) {
      const authInvalid = Boolean(cloudRes?.need_login || cloudRes?.auth_failed);
      if (authInvalid) {
        needRelogin = true;
        lastError = cloudRes?.notice || '登录态已失效，请重新扫码登录';
      } else {
        lastError = cloudRes?.notice || cloudRes?.error || '云端记录拉取失败';
      }
      return {
        success: false,
        need_relogin: authInvalid,
        notice: lastError,
        toPush: [],
        mergedCount: 0,
        skippedNoVid: 0,
      };
    }

    needRelogin = false;
    lastPullAt = now();
    const localList = storeService.getHistory();
    const deletedMap = typeof storeService.getDeletedHistory === 'function' ? storeService.getDeletedHistory() : Object.create(null);
    const localMap = new Map(localList.map(item => [String(item.series_id), item]));
    const cloudMap = new Map((cloudRes.items || []).map(item => [String(item.series_id), item]));
    const allIds = new Set([...localMap.keys(), ...cloudMap.keys()]);

    const toMergeEntries = [];
    const cloudWinIds = new Set();
    const toPush = [];
    let skippedNoVid = 0;

    for (const sid of allIds) {
      const local = localMap.get(sid) || null;
      const cloud = cloudMap.get(sid) || null;
      // 若本地已删除该剧且云端记录并未比删除时间更新，则跳过合并防止复活
      if (!local && cloud) {
        const deletedAt = Number(deletedMap[sid]) || 0;
        const cloudAt = Number(cloud.watched_at) || 0;
        if (deletedAt > 0 && cloudAt <= deletedAt) {
          continue;
        }
      }
      const { winner, merged } = resolveProgressConflict(local, cloud);
      if (winner === 'cloud') {
        cloudWinIds.add(sid);
        toMergeEntries.push({
          record: merged,
          expectedLocalUpdatedAt: local ? (Number(local.updated_at) || 0) : undefined,
        });
      } else if (winner === 'equal' && local) {
        const needsLocalUpdate = Boolean(
          local.sync_pending ||
          (!local.series_title && merged.series_title) ||
          (!local.cover && merged.cover) ||
          (!local.vid && merged.vid) ||
          (!local.episode_count && merged.episode_count) ||
          ((merged.watched_indexes?.length || 0) > (local.watched_indexes?.length || 0))
        );
        if (needsLocalUpdate) {
          toMergeEntries.push({
            record: merged,
            expectedLocalUpdatedAt: Number(local.updated_at) || 0,
          });
        }
      } else if (winner === 'local' && merged) {
        if (cloud && (
          merged.watched_indexes.length > (local?.watched_indexes?.length || 0) ||
          (!local?.series_title && merged.series_title) ||
          (!local?.cover && merged.cover) ||
          (!local?.episode_count && merged.episode_count)
        )) {
          toMergeEntries.push({
            record: merged,
            expectedLocalUpdatedAt: Number(local?.updated_at) || 0,
          });
        }
        if (isValidUploadTarget(merged)) {
          const alreadySyncedOnlyLocal = Boolean(
            !cloud &&
            local &&
            local.sync_pending === false &&
            (Number(local.synced_at) || 0) >= (Number(local.updated_at) || 0)
          );
          toPush.push({ ...merged, _alreadySyncedOnlyLocal: alreadySyncedOnlyLocal });
        } else if (local) {
          skippedNoVid++;
        }
      }
    }

    const applied = toMergeEntries.length
      ? await storeService.applyCloudMergedHistory(toMergeEntries)
      : [];
    const pulledMergedCount = applied.filter(sid => cloudWinIds.has(sid)).length;

    toPush.sort((a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0));

    return {
      success: true,
      need_relogin: false,
      notice: '',
      toPush,
      mergedCount: pulledMergedCount,
      skippedNoVid,
    };
  }

  function selectPushCandidates(toPush, mode, pushLimit) {
    if (mode === 'full_push') return toPush;
    const pendingItems = [];
    const regularItems = [];
    for (const item of toPush) {
      if (item._alreadySyncedOnlyLocal) continue;
      if (item.sync_pending === true) pendingItems.push(item);
      else regularItems.push(item);
    }
    const remainingBudget = Math.max(0, Number(pushLimit) || 0);
    return [...pendingItems, ...regularItems.slice(0, remainingBudget)];
  }

  async function runSync({ mode = 'auto', pushLimit = 20, timeoutMs = 10000 } = {}) {
    if (!accountService.loggedIn()) {
      return { success: false, skipped: true, reason: 'not_logged_in', sync: getStatus() };
    }
    syncing = true;
    try {
      // 等待在途单条进度上报完成，避免双向拉取读到旧云端状态造成陈旧合并或重复上传
      if (inFlightUploads.size > 0) {
        await raceWithTimeout(Promise.allSettled([...inFlightUploads]), Math.min(2000, timeoutMs));
      }
      const pullResult = await pullAndMergeLocal({ timeoutMs });
      if (!pullResult.success) {
        return {
          success: false,
          need_relogin: pullResult.need_relogin,
          notice: pullResult.notice,
          sync: getStatus(),
        };
      }

      const candidates = selectPushCandidates(pullResult.toPush, mode, pushLimit);
      let uploadedCount = 0;
      let failedCount = 0;

      if (candidates.length > 0) {
        const uploadRes = await accountService.reportProgressBatch(candidates, { timeoutMs });
        if (uploadRes.uploaded.length > 0) {
          const syncedAt = now();
          await storeService.markProgressSynced(uploadRes.uploaded, syncedAt);
          for (const item of uploadRes.uploaded) {
            recordLastUploaded(String(item.series_id), {
              at: syncedAt,
              episodeIndex: Number(item.episode_index) || 1,
              positionSec: Number(item.position_sec) || 0,
            });
          }
        }
        uploadedCount = uploadRes.uploaded.length;
        failedCount = uploadRes.failed.length;
        if (uploadRes.auth_failed) {
          needRelogin = true;
          lastError = '登录态已失效，请重新扫码登录';
        }
      }

      if (!needRelogin) {
        lastError = failedCount > 0 ? `有 ${failedCount} 条进度暂未上传成功，稍后自动重试` : '';
        lastSyncAt = now();
      }
      lastSummary = {
        mode,
        pulled_merged: pullResult.mergedCount,
        pushed: uploadedCount,
        failed: failedCount,
        skipped_no_vid: pullResult.skippedNoVid,
        at: now(),
      };
      lastNotice = `已合并 ${pullResult.mergedCount} 部云端记录，上传 ${uploadedCount} 部本地进度`;
      logger.info('ProgressSync', `双向同步完成: mode=${mode}, pulled=${pullResult.mergedCount}, pushed=${uploadedCount}, failed=${failedCount}, need_relogin=${needRelogin}`);

      return {
        success: !needRelogin && failedCount === 0,
        need_relogin: needRelogin,
        notice: lastError || lastNotice,
        summary: lastSummary,
        sync: getStatus(),
      };
    } catch (error) {
      logger.warn('ProgressSync', `双向同步异常: ${error.message}`);
      lastError = '同步暂时失败，已保留本地进度';
      return { success: false, notice: lastError, sync: getStatus() };
    } finally {
      syncing = false;
    }
  }

  async function syncBidirectional(opts = {}) {
    const mode = opts.mode || 'auto';
    if (!accountService.loggedIn()) {
      return { success: false, skipped: true, reason: 'not_logged_in', sync: getStatus() };
    }
    if (inFlightSync) {
      if (mode === 'auto') return inFlightSync;
      await inFlightSync.catch(() => {});
    }
    const task = runSync(opts).finally(() => {
      if (inFlightSync === task) inFlightSync = null;
    });
    inFlightSync = task;
    return task;
  }

  async function syncForSeriesOpen(_seriesId, { timeoutMs = 600, cacheTtlMs = 15000 } = {}) {
    if (!accountService.loggedIn() || needRelogin) return { skipped: true };
    if (lastPullAt > 0 && now() - lastPullAt < cacheTtlMs) return { skipped: true, cached: true };
    if (inFlightSync) {
      await raceWithTimeout(inFlightSync.catch(() => {}), timeoutMs);
      return { joined: true };
    }
    if (inFlightMerge) {
      await raceWithTimeout(inFlightMerge.catch(() => {}), timeoutMs);
      return { joined: true };
    }
    const task = (async () => {
      try {
        // 开剧已有剧集详情，跳过冗余的 multi-detail 标题补全，加快云端进度对齐
        const result = await pullAndMergeLocal({ timeoutMs: Math.max(timeoutMs, 2500), enrich: false });
        if (result.success && !needRelogin) {
          lastSyncAt = lastSyncAt || now();
        }
        return result;
      } catch (error) {
        logger.warn('ProgressSync', `开剧核对云端进度失败（已兜底本地）: ${error.message}`);
        return { success: false };
      }
    })().finally(() => {
      if (inFlightMerge === task) inFlightMerge = null;
    });
    inFlightMerge = task;
    await raceWithTimeout(task, timeoutMs);
    return { checked: true };
  }

  async function syncForHistoryView({ cooldownMs = 30000, timeoutMs = 2500 } = {}) {
    if (!accountService.loggedIn() || needRelogin) return { skipped: true };
    const pendingCount = typeof storeService.getPendingSyncCount === 'function' ? storeService.getPendingSyncCount() : 0;
    if (pendingCount === 0 && lastPullAt > 0 && now() - lastPullAt < cooldownMs) {
      return { skipped: true, cached: true };
    }
    try {
      return await syncBidirectional({ mode: 'auto', pushLimit: 20, timeoutMs });
    } catch (error) {
      logger.warn('ProgressSync', `观影历史自动同步失败: ${error.message}`);
      return { success: false };
    }
  }

  function shouldUploadProgress(progress, immediate) {
    if (!isValidUploadTarget(progress)) return false;
    const sid = String(progress.series_id);
    const prev = lastUploadedBySeries.get(sid);
    if (!prev) return true;
    const ep = Number(progress.episode_index) || 1;
    const pos = Number(progress.position_sec) || 0;
    const elapsed = now() - prev.at;
    if (immediate) {
      if (prev.episodeIndex === ep && Math.abs(pos - prev.positionSec) < TIE_POSITION_TOLERANCE_SEC && elapsed < IMMEDIATE_DEDUPE_MS) {
        return false;
      }
      return true;
    }
    if (elapsed < PLAYBACK_THROTTLE_MS) return false;
    if (prev.episodeIndex === ep && Math.abs(pos - prev.positionSec) < PLAYBACK_MIN_DELTA_SEC) return false;
    return true;
  }

  function onLocalProgressSaved(progress, { immediate = false } = {}) {
    if (!accountService.loggedIn() || needRelogin) return Promise.resolve({ skipped: true });
    if (!shouldUploadProgress(progress, immediate)) return Promise.resolve({ throttled: true });

    const sid = String(progress.series_id);
    const uploadSingle = async (item) => {
      try {
        const result = await accountService.reportProgress({
          seriesId: sid,
          vid: String(item.vid),
          episodeIndex: item.episode_index,
          positionSec: item.position_sec,
          durationSec: item.duration_sec,
          episodeCount: item.episode_count,
          updatedAt: item.updated_at,
        });
        if (result?.success) {
          const syncedAt = now();
          needRelogin = false;
          lastError = '';
          lastSyncAt = syncedAt;
          recordLastUploaded(sid, {
            at: syncedAt,
            episodeIndex: Number(item.episode_index) || 1,
            positionSec: Number(item.position_sec) || 0,
          });
          await storeService.markProgressSynced([item], syncedAt).catch(() => {});
          return { success: true };
        }
        if (result?.need_login || result?.auth_failed) {
          needRelogin = true;
          lastError = '登录态已失效，请重新扫码登录';
        }
        return { success: false };
      } catch (error) {
        logger.warn('ProgressSync', `单条进度上报异常: ${error.message}`);
        return { success: false };
      }
    };

    // 按 series_id 串行化并合并最新状态，避免连续 seek/切集/暂停并发请求乱序覆盖云端新进度
    const existing = seriesUploadChains.get(sid);
    if (existing) {
      existing.pending = progress;
      return existing.active;
    }

    const state = { active: null, pending: progress };
    const runner = (async () => {
      let lastRes = { skipped: true };
      while (state.pending) {
        const nextItem = state.pending;
        state.pending = null;
        if (!accountService.loggedIn() || needRelogin) {
          lastRes = { skipped: true };
          break;
        }
        lastRes = await uploadSingle(nextItem);
      }
      return lastRes;
    })().finally(() => {
      inFlightUploads.delete(runner);
      if (seriesUploadChains.get(sid) === state) seriesUploadChains.delete(sid);
    });

    state.active = runner;
    seriesUploadChains.set(sid, state);
    inFlightUploads.add(runner);
    return runner;
  }

  async function flushPending({ timeoutMs = 1500 } = {}) {
    if (!accountService.loggedIn() || needRelogin) return { skipped: true };
    const work = (async () => {
      if (inFlightUploads.size > 0) {
        await Promise.allSettled([...inFlightUploads]);
      }
      const pending = storeService.getHistory()
        .filter(item => item && item.sync_pending === true && isValidUploadTarget(item))
        .slice(0, 10);
      if (pending.length > 0) {
        const res = await accountService.reportProgressBatch(pending, { timeoutMs });
        if (res.uploaded.length > 0) {
          await storeService.markProgressSynced(res.uploaded, now()).catch(() => {});
        }
      }
      return { flushed: true };
    })();
    await raceWithTimeout(work.catch(() => {}), timeoutMs);
    return { done: true };
  }

  function onLogout() {
    syncing = false;
    lastSyncAt = 0;
    lastPullAt = 0;
    lastError = '';
    lastNotice = '';
    lastSummary = null;
    needRelogin = false;
    inFlightSync = null;
    inFlightMerge = null;
    lastUploadedBySeries.clear();
    seriesUploadChains.clear();
  }

  return {
    syncBidirectional,
    syncForSeriesOpen,
    syncForHistoryView,
    onLocalProgressSaved,
    flushPending,
    onLogout,
    getStatus,
  };
}

let singleton = null;
function getProgressSyncService() {
  if (!singleton) singleton = createProgressSyncService();
  return singleton;
}

function resetProgressSyncService() {
  singleton = null;
}

module.exports = {
  createProgressSyncService,
  getProgressSyncService,
  resetProgressSyncService,
  resolveProgressConflict,
  TIMESTAMP_TIE_WINDOW_MS,
  EQUAL_POSITION_TOLERANCE_SEC,
  PLAYBACK_THROTTLE_MS,
};
