// SPDX-License-Identifier: GPL-3.0-only
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('node:crypto');

const MAX_HISTORY_ENTRIES = 1000;
const MAX_DELETED_TOMBSTONES = 500;

function sanitizeText(value, maxLen = 300) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, maxLen);
}

function sanitizeCoverUrl(value) {
  const text = sanitizeText(value, 2048);
  if (!text) return '';
  if (/^https?:\/\//i.test(text) || text.startsWith('/')) return text;
  return '';
}

function sanitizeVid(value) {
  const text = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  return /^\d{1,30}$/.test(text) ? text : '';
}

function pruneRecordMap(map, limit, timeSelector) {
  const entries = Object.entries(map);
  if (entries.length <= limit) return map;
  entries.sort((a, b) => (timeSelector(b[1]) || 0) - (timeSelector(a[1]) || 0));
  const next = Object.create(null);
  for (const [k, v] of entries.slice(0, limit)) next[k] = v;
  return next;
}

class StoreService {
  constructor(dataDir = process.env.HONGGUO_DATA_DIR || path.join(__dirname, '../../../data')) {
    this.dataDir = dataDir;
    this.dataFile = path.join(this.dataDir, 'user_data.json');
    this.state = {
      history: Object.create(null), // series_id -> { series_id, series_title, cover, episode_index, vid, position_sec, duration_sec, updated_at }
      deletedHistory: Object.create(null), // series_id -> deletedAtMs (本地墓碑时间戳，防止云端拉取复活已删记录)
      searchHistory: [],
      preferences: {},
      favorites: Object.create(null) // series_id -> { series_id, series_title, cover, updated_at }
    };
    this.pending = Promise.resolve();
    this.lastLoadedMtime = 0;
    this.init();
  }

  _normalizeDeletedHistory(raw) {
    const out = Object.create(null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [sid, ts] of Object.entries(raw)) {
      const num = Number(ts);
      if (/^\d{1,30}$/.test(sid) && Number.isFinite(num) && num > 0) {
        out[sid] = Math.round(num);
      }
    }
    return pruneRecordMap(out, MAX_DELETED_TOMBSTONES, v => v);
  }

  readDiskState() {
    for (const file of [this.dataFile, `${this.dataFile}.bak`]) {
      if (!fs.existsSync(file)) continue;
      try {
        const stats = fs.statSync(file);
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && ['history', 'favorites'].every(field => parsed[field] && typeof parsed[field] === 'object' && !Array.isArray(parsed[field]))) {
          return {
            history: Object.assign(Object.create(null), parsed.history),
            deletedHistory: this._normalizeDeletedHistory(parsed.deletedHistory),
            favorites: Object.assign(Object.create(null), parsed.favorites),
            searchHistory: Array.isArray(parsed.searchHistory) ? parsed.searchHistory.filter(x => typeof x === 'string').slice(0, 10) : [],
            preferences: this.validPreferences(parsed.preferences),
            mtimeMs: stats.mtimeMs
          };
        }
      } catch {}
    }
    return null;
  }

  reloadDiskStateIfNeeded() {
    try {
      if (!fs.existsSync(this.dataFile)) return;
      const stat = fs.statSync(this.dataFile);
      if (stat.mtimeMs !== this.lastLoadedMtime) {
        const disk = this.readDiskState();
        if (disk) {
          this.state = {
            history: disk.history,
            deletedHistory: disk.deletedHistory,
            favorites: disk.favorites,
            searchHistory: disk.searchHistory,
            preferences: disk.preferences
          };
          this.lastLoadedMtime = disk.mtimeMs;
          this.loadError = null;
        }
      }
    } catch {}
  }

  init() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    for (const file of [this.dataFile, `${this.dataFile}.bak`]) {
      if (!fs.existsSync(file)) continue;
      try {
        const stats = fs.statSync(file);
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!parsed || ['history', 'favorites'].some(field => !parsed[field] || typeof parsed[field] !== 'object' || Array.isArray(parsed[field]))) throw new Error('Invalid user data');
        for (const field of ['history', 'favorites']) this.state[field] = Object.assign(Object.create(null), parsed[field]);
        this.state.deletedHistory = this._normalizeDeletedHistory(parsed.deletedHistory);
        this.state.searchHistory = Array.isArray(parsed.searchHistory) ? parsed.searchHistory.filter(x => typeof x === 'string').slice(0, 10) : [];
        this.state.preferences = this.validPreferences(parsed.preferences);
        this.lastLoadedMtime = stats.mtimeMs;
        this.loadError = null;
        return;
      } catch (error) {
        this.loadError = error;
      }
    }
  }

  async rename(source, destination) {
    for (let attempt = 0; ; attempt++) {
      try { return await fs.promises.rename(source, destination); }
      catch (error) {
        if (!['EBUSY', 'EPERM', 'EACCES'].includes(error.code) || attempt >= 3) throw error;
        await new Promise(resolve => setTimeout(resolve, 25 * (2 ** attempt)));
      }
    }
  }

  async save(nextState) {
    if (this.loadError) throw new Error('用户数据损坏且无可用备份，请备份数据文件后修复');
    await fs.promises.mkdir(this.dataDir, { recursive: true });
    const tempFile = `${this.dataFile}.${randomUUID()}.tmp`;
    const backupTemp = `${tempFile}.bak`;
    try {
      await fs.promises.writeFile(tempFile, JSON.stringify(nextState, null, 2), { encoding: 'utf8', mode: 0o600 });
      // 直接复用已有主文件做原子备份，避免重复序列化整份 state
      let hasExisting = false;
      try {
        await fs.promises.copyFile(this.dataFile, backupTemp);
        await fs.promises.chmod(backupTemp, 0o600).catch(() => {});
        hasExisting = true;
      } catch (_) {}
      if (!hasExisting) {
        await fs.promises.writeFile(backupTemp, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600 });
      }
      await this.rename(backupTemp, `${this.dataFile}.bak`);
      await this.rename(tempFile, this.dataFile);
      this.state = nextState;
      try {
        const stat = await fs.promises.stat(this.dataFile);
        this.lastLoadedMtime = stat.mtimeMs;
      } catch {}
    } finally {
      await Promise.allSettled([tempFile, backupTemp].map(file => fs.promises.rm(file, { force: true })));
    }
  }

  mutate(update) {
    const task = this.pending.catch(() => {}).then(async () => {
      this.reloadDiskStateIfNeeded();
      const { state, result } = update(this.state);
      await this.save(state);
      return result;
    });
    this.pending = task;
    return task;
  }

  validateSeries(item) {
    if (!item || typeof item.series_id !== 'string' || !/^\d{1,30}$/.test(item.series_id)) {
      throw Object.assign(new Error('无效的 series_id'), { status: 400 });
    }
  }

  validPreferences(value) {
    const valid = {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) return valid;
    if (typeof value.danmakuEnabled === 'boolean') valid.danmakuEnabled = value.danmakuEnabled;
    if (['fast', 'medium', 'slow'].includes(value.danmakuSpeed)) valid.danmakuSpeed = value.danmakuSpeed;
    if ([1, 3, 5].includes(value.danmakuRows)) valid.danmakuRows = value.danmakuRows;
    if (typeof value.danmakuOpacity === 'number' && Number.isFinite(value.danmakuOpacity) && value.danmakuOpacity >= 0.1 && value.danmakuOpacity <= 1) valid.danmakuOpacity = value.danmakuOpacity;
    if (typeof value.danmakuLikesPriority === 'boolean') valid.danmakuLikesPriority = value.danmakuLikesPriority;
    if (typeof value.volume === 'number' && Number.isFinite(value.volume) && value.volume >= 0 && value.volume <= 1) valid.volume = value.volume;
    if (typeof value.isMuted === 'boolean') valid.isMuted = value.isMuted;
    if (['0.75', '1.0', '1.25', '1.5', '2.0'].includes(value.playbackRate)) valid.playbackRate = value.playbackRate;
    if (['contain', 'cover'].includes(value.fitMode)) valid.fitMode = value.fitMode;
    if (typeof value.autoCheckUpdates === 'boolean') valid.autoCheckUpdates = value.autoCheckUpdates;
    if (typeof value.skippedVersion === 'string') {
      const trimmed = value.skippedVersion.trim();
      if (trimmed === '' || /^v?\d+\.\d+\.\d+$/.test(trimmed)) {
        valid.skippedVersion = trimmed.replace(/^v/, '');
      }
    }
    return valid;
  }

  getPreferences() {
    this.reloadDiskStateIfNeeded();
    return { ...this.state.preferences };
  }

  updatePreferences(value) {
    const valid = this.validPreferences(value);
    if (!Object.keys(valid).length || Object.keys(valid).length !== Object.keys(value || {}).length) {
      throw Object.assign(new Error('无效的播放器设置'), { status: 400 });
    }
    return this.mutate(state => {
      const preferences = { ...state.preferences, ...valid };
      return { state: { ...state, preferences }, result: preferences };
    });
  }

  getSearchHistory() {
    this.reloadDiskStateIfNeeded();
    return [...this.state.searchHistory];
  }

  updateSearchHistory(action, value) {
    if (!['add', 'remove', 'clear'].includes(action) ||
        (action !== 'clear' && (typeof value !== 'string' || !value.trim() || value.trim().length > 200))) {
      throw Object.assign(new Error('无效的搜索历史'), { status: 400 });
    }
    const keyword = action === 'clear' ? '' : value.trim();
    return this.mutate(state => {
      const remaining = state.searchHistory.filter(item => item !== keyword);
      const searchHistory = action === 'clear' ? [] : action === 'add' ? [keyword, ...remaining].slice(0, 10) : remaining;
      return { state: { ...state, searchHistory }, result: searchHistory };
    });
  }

  /**
   * 记录/更新播放进度
   */
  updateProgress(item) {
    this.validateSeries(item);
    for (const field of ['episode_index', 'position_sec', 'duration_sec']) {
      const value = item[field];
      if (value !== undefined && (!Number.isFinite(value) || value < 0 || (field === 'episode_index' && (!Number.isInteger(value) || value < 1)))) {
        throw Object.assign(new Error(`无效的 ${field}`), { status: 400 });
      }
    }
    const sid = String(item.series_id);
    const updatedAt = Number.isFinite(Number(item.updated_at)) && Number(item.updated_at) > 0
      ? Math.round(Number(item.updated_at))
      : Date.now();
    const episodeCount = Number.isInteger(Number(item.episode_count)) && Number(item.episode_count) > 0
      ? Number(item.episode_count)
      : 0;
    const cleanTitle = sanitizeText(item.series_title);
    const cleanCover = sanitizeCoverUrl(item.cover);
    const cleanVid = sanitizeVid(item.vid);
    return this.mutate(state => {
      const prev = Object.hasOwn(state.history, sid) ? state.history[sid] : null;
      const prevWatched = Array.isArray(prev?.watched_indexes) ? prev.watched_indexes : [];
      const nextWatched = Array.isArray(item.watched_indexes) ? item.watched_indexes : prevWatched;
      const progress = {
        series_id: sid,
        series_title: cleanTitle || prev?.series_title || '',
        cover: cleanCover || prev?.cover || '',
        episode_index: Number(item.episode_index) || 1,
        episode_count: episodeCount || Number(prev?.episode_count) || 0,
        vid: cleanVid || prev?.vid || '',
        position_sec: Number(item.position_sec) || 0,
        duration_sec: Number(item.duration_sec) || 0,
        watched_indexes: [...new Set(nextWatched.filter(index => Number.isInteger(index) && index > 0))].slice(0, 10000),
        updated_at: updatedAt,
        sync_pending: item.sync_pending !== false,
        synced_at: Number.isFinite(Number(item.synced_at)) && Number(item.synced_at) > 0
          ? Math.round(Number(item.synced_at))
          : (Number(prev?.synced_at) || 0),
      };
      const nextHistory = pruneRecordMap(
        Object.assign(Object.create(null), state.history, { [sid]: progress }),
        MAX_HISTORY_ENTRIES,
        r => Number(r?.updated_at) || 0
      );
      let deletedHistory = state.deletedHistory || Object.create(null);
      if (Object.hasOwn(deletedHistory, sid) && updatedAt > deletedHistory[sid]) {
        deletedHistory = Object.assign(Object.create(null), deletedHistory);
        delete deletedHistory[sid];
      }
      return { state: { ...state, history: nextHistory, deletedHistory }, result: progress };
    });
  }

  /**
   * 仅删除单条本地观影历史，并记录本地墓碑时间戳（不触碰手机端云记录，防下次同步复活）
   */
  removeHistoryItem(seriesId, deletedAt = Date.now()) {
    const sid = String(seriesId || '');
    if (!/^\d{1,30}$/.test(sid)) {
      throw Object.assign(new Error('无效的 series_id'), { status: 400 });
    }
    const ts = Number.isFinite(Number(deletedAt)) && Number(deletedAt) > 0 ? Math.round(Number(deletedAt)) : Date.now();
    return this.mutate(state => {
      const history = Object.assign(Object.create(null), state.history);
      const existed = Object.hasOwn(history, sid);
      delete history[sid];
      const deletedHistory = pruneRecordMap(
        Object.assign(Object.create(null), state.deletedHistory || Object.create(null), { [sid]: ts }),
        MAX_DELETED_TOMBSTONES,
        v => v
      );
      return { state: { ...state, history, deletedHistory }, result: { removed: existed, series_id: sid } };
    });
  }

  /**
   * 清空全部本地观影历史，并为现有每条记录打上墓碑时间戳
   */
  clearHistory(deletedAt = Date.now()) {
    const ts = Number.isFinite(Number(deletedAt)) && Number(deletedAt) > 0 ? Math.round(Number(deletedAt)) : Date.now();
    return this.mutate(state => {
      const nextDeleted = Object.assign(Object.create(null), state.deletedHistory || Object.create(null));
      const removedIds = Object.keys(state.history);
      for (const sid of removedIds) {
        nextDeleted[sid] = Math.max(Number(nextDeleted[sid]) || 0, ts);
      }
      const deletedHistory = pruneRecordMap(nextDeleted, MAX_DELETED_TOMBSTONES, v => v);
      return {
        state: { ...state, history: Object.create(null), deletedHistory },
        result: { cleared: removedIds.length },
      };
    });
  }

  getDeletedHistory() {
    this.reloadDiskStateIfNeeded();
    return Object.assign(Object.create(null), this.state.deletedHistory || Object.create(null));
  }

  /**
   * 原子写入云端合并后的观影历史，若异步拉取期间本地已产生更新的进度或存在更新的本地删除墓碑则跳过覆盖。
   */
  applyCloudMergedHistory(entries = []) {
    if (!Array.isArray(entries) || entries.length === 0) return Promise.resolve([]);
    return this.mutate(state => {
      const history = Object.assign(Object.create(null), state.history);
      const deletedHistory = Object.assign(Object.create(null), state.deletedHistory || Object.create(null));
      const applied = [];
      for (const entry of entries) {
        const record = entry?.record;
        if (!record || typeof record.series_id !== 'string' || !/^\d{1,30}$/.test(record.series_id)) continue;
        const sid = record.series_id;
        const recordUpdatedAt = Number(record.updated_at) || Date.now();
        const deletedAt = Object.hasOwn(deletedHistory, sid) ? Number(deletedHistory[sid]) || 0 : 0;
        if (deletedAt > 0 && recordUpdatedAt <= deletedAt) {
          continue;
        }
        const current = Object.hasOwn(history, sid) ? history[sid] : null;
        const expected = entry.expectedLocalUpdatedAt;
        if (current && expected !== undefined && (Number(current.updated_at) || 0) > expected) {
          continue;
        }
        if (deletedAt > 0 && recordUpdatedAt > deletedAt) {
          delete deletedHistory[sid];
        }
        const mergedWatched = [
          ...(Array.isArray(current?.watched_indexes) ? current.watched_indexes : []),
          ...(Array.isArray(record.watched_indexes) ? record.watched_indexes : []),
        ];
        history[sid] = {
          series_id: sid,
          series_title: sanitizeText(record.series_title) || current?.series_title || '',
          cover: sanitizeCoverUrl(record.cover) || current?.cover || '',
          episode_index: Number(record.episode_index) || 1,
          episode_count: Number(record.episode_count) || Number(current?.episode_count) || 0,
          vid: sanitizeVid(record.vid) || current?.vid || '',
          position_sec: Number(record.position_sec) || 0,
          duration_sec: Number(record.duration_sec) || 0,
          watched_indexes: [...new Set(mergedWatched.filter(index => Number.isInteger(index) && index > 0))].slice(0, 10000),
          updated_at: recordUpdatedAt,
          sync_pending: Boolean(record.sync_pending),
          synced_at: Number(record.synced_at) || 0,
        };
        applied.push(sid);
      }
      const prunedHistory = pruneRecordMap(history, MAX_HISTORY_ENTRIES, r => Number(r?.updated_at) || 0);
      return { state: { ...state, history: prunedHistory, deletedHistory }, result: applied };
    });
  }

  /**
   * 将成功同步到云端的条目标记为已同步；若上传期间本地又产生了更新的进度则保留 sync_pending。
   */
  markProgressSynced(items = [], syncedAt = Date.now()) {
    if (!Array.isArray(items) || items.length === 0) return Promise.resolve([]);
    return this.mutate(state => {
      const history = Object.assign(Object.create(null), state.history);
      const marked = [];
      for (const item of items) {
        const sid = String(item?.series_id || '');
        if (!sid || !Object.hasOwn(history, sid)) continue;
        const current = history[sid];
        const uploadedAt = Number(item?.updated_at) || 0;
        if (uploadedAt > 0 && (Number(current.updated_at) || 0) > uploadedAt) {
          continue;
        }
        history[sid] = {
          ...current,
          sync_pending: false,
          synced_at: syncedAt,
        };
        marked.push(sid);
      }
      return { state: { ...state, history }, result: marked };
    });
  }

  /**
   * 统计本地待同步（含有效 vid 且 sync_pending === true）的历史条目数量
   */
  getPendingSyncCount() {
    this.reloadDiskStateIfNeeded();
    return Object.values(this.state.history).filter(
      item => item && item.sync_pending === true && /^\d{6,30}$/.test(String(item.vid || ''))
    ).length;
  }

  /**
   * 获取观影历史（按更新时间倒序）
   */
  getHistory() {
    this.reloadDiskStateIfNeeded();
    return Object.values(this.state.history).sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  }

  /**
   * 批量读取多部剧集进度（仅执行一次磁盘 mtime 检查，避免循环触发 20 次 statSync）
   */
  getSeriesProgressMap(seriesIds = []) {
    const map = new Map();
    if (!Array.isArray(seriesIds)) return map;
    // 兼容单测直接覆写实例上的 storeService.getSeriesProgress
    if (Object.hasOwn(this, 'getSeriesProgress')) {
      for (const rawId of seriesIds) {
        const sid = String(rawId || '');
        const progress = sid ? this.getSeriesProgress(sid) : null;
        if (progress) map.set(sid, progress);
      }
      return map;
    }
    this.reloadDiskStateIfNeeded();
    for (const rawId of seriesIds) {
      const sid = String(rawId || '');
      if (sid && Object.hasOwn(this.state.history, sid)) {
        map.set(sid, this.state.history[sid]);
      }
    }
    return map;
  }

  /**
   * 获取单部剧集存储的历史进度
   */
  getSeriesProgress(seriesId) {
    if (!seriesId) return null;
    this.reloadDiskStateIfNeeded();
    return Object.hasOwn(this.state.history, String(seriesId)) ? this.state.history[String(seriesId)] : null;
  }

  /**
   * 切换收藏状态
   */
  toggleFavorite(series) {
    this.validateSeries(series);
    const sid = String(series.series_id);
    const cleanTitle = sanitizeText(series.series_title);
    const cleanCover = sanitizeCoverUrl(series.cover);
    return this.mutate(state => {
      const favorites = Object.assign(Object.create(null), state.favorites);
      const exists = Object.hasOwn(favorites, sid);
      if (exists) delete favorites[sid];
      else favorites[sid] = {
        series_id: sid, series_title: cleanTitle, cover: cleanCover,
        episode_count: Number(series.episode_count || series.total) || 0, updated_at: Date.now()
      };
      return { state: { ...state, favorites }, result: !exists };
    });
  }

  /**
   * 获取所有收藏
   */
  getFavorites() {
    this.reloadDiskStateIfNeeded();
    return Object.values(this.state.favorites).sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  }

  /**
   * 判断单剧是否已收藏
   */
  isFavorite(seriesId) {
    this.reloadDiskStateIfNeeded();
    return Object.hasOwn(this.state.favorites, String(seriesId));
  }
}

module.exports = new StoreService();
