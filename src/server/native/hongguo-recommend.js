// SPDX-License-Identifier: GPL-3.0-only
// 红果官方推荐流服务：支持登录账号个性化推荐与匿名官方通用推荐双通道。
'use strict';

const { randomUUID } = require('node:crypto');
const logger = require('../services/logger');
const appSource = require('./app-source');
const { cleanTitle } = require('./hongguo-app-search');
const { catalogCover } = require('./hongguo-app-catalog');

const SITE = 'https://hongguoduanju.com';
const TAB_API = '/reading/bookapi/bookmall/tab/v';
const CELL_CHANGE_API = '/reading/bookapi/bookmall/cell/change/v';
const RECOMMEND_TAB_TYPE = '8'; // 官方剧场首页「找剧」推荐流
const DEFAULT_CELL_ID = '6952850996422770718';
const DEFAULT_CLIENT_TEMPLATE = '12';
const PLAYABLE_CONTENT_TYPES = [1, 1004]; // 1: 真人短剧, 1004: 漫剧/AI短剧
const MIN_INITIAL_BATCH = 12;
const TIMEOUT_MS = 12000;
const SESSION_TTL_MS = 10 * 60 * 1000;
const MAX_SESSIONS = 24;
const MAX_SEEN_IDS = 1000;

const str = value => (value === null || value === undefined ? '' : String(value)).trim();

function safeJsonParse(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function extractRecTagItems(video) {
  const rawList = [];
  if (Array.isArray(video?.rec_tags)) rawList.push(...video.rec_tags);
  const reasonObj = safeJsonParse(video?.recommend_reason_list);
  if (Array.isArray(reasonObj?.rec_tags)) rawList.push(...reasonObj.rec_tags);
  return rawList;
}

function classifyCornerBadgeType(text) {
  if (!text) return '';
  if (/爆/.test(text)) return 'hot';
  if (/新/.test(text)) return 'new';
  return 'default';
}

function extractCardBadges(video) {
  const coverTags = Array.isArray(video?.cover_tag_info_list) ? video.cover_tag_info_list : [];
  const primaryCoverTag = coverTags.find(item => Number(item?.position) === 1 && cleanTitle(item?.text));
  const cornerBadge = cleanTitle(video?.tag_info?.text || primaryCoverTag?.text);
  const cornerBadgeType = classifyCornerBadgeType(cornerBadge);

  const genreCoverTag = coverTags.find(item => (
    (item?.tag_type === 'genre' || Number(item?.position) === 4) &&
    cleanTitle(item?.text) &&
    cleanTitle(item?.text) !== cornerBadge
  ));
  const genreBadge = cleanTitle(genreCoverTag?.text);

  const recTagItems = extractRecTagItems(video);
  const rankCandidates = [];
  let highlightTag = '';
  for (const item of recTagItems) {
    const content = cleanTitle(item?.content);
    if (!content) continue;
    const recType = Number(item?.rec_type);
    if (recType === 9 || /榜.*(?:no\.?\s*\d+|第\s*\d+\s*名)/i.test(content)) {
      rankCandidates.push(content);
    } else if (!highlightTag && recType === 10) {
      highlightTag = content;
    }
  }

  // 若同时命中多个榜单，优先展示综合热播榜/主榜或更简短直观的排名标签
  const rankTag = rankCandidates.find(text => /^热播榜\s*(?:no\.?|第)/i.test(text))
    || rankCandidates.find(text => !text.includes('·'))
    || rankCandidates[0]
    || '';

  const heatText = cleanTitle(video?.rec_text);

  return {
    corner_badge: cornerBadge,
    corner_badge_type: cornerBadgeType,
    genre_badge: genreBadge,
    rank_tag: rankTag,
    highlight_tag: rankTag ? '' : highlightTag,
    heat_text: heatText,
  };
}

function extractRecommendTags(video, badges = null) {
  const tags = [];
  const seen = new Set();
  if (badges?.rank_tag) seen.add(badges.rank_tag);
  if (badges?.highlight_tag) seen.add(badges.highlight_tag);
  if (badges?.heat_text) seen.add(badges.heat_text);

  const pushTag = raw => {
    const text = cleanTitle(raw);
    if (!text || seen.has(text)) return;
    seen.add(text);
    tags.push(text);
  };

  for (const item of extractRecTagItems(video)) {
    const recType = Number(item?.rec_type);
    if (recType === 9 || recType === 10 || recType === 23) continue;
    pushTag(item?.content);
  }

  if (Array.isArray(video?.sub_title_list)) {
    for (const item of video.sub_title_list) pushTag(item?.content);
  }

  const reasonObj = safeJsonParse(video?.recommend_reason_list);
  if (Array.isArray(reasonObj?.sub_title_list)) {
    for (const item of reasonObj.sub_title_list) pushTag(item?.content);
  }

  const categories = safeJsonParse(video?.category_schema);
  if (Array.isArray(categories)) {
    for (const item of categories) pushTag(item?.name);
  }

  return tags.slice(0, 4);
}

function extractVideosFromCellData(cellData) {
  if (!Array.isArray(cellData)) return [];
  const rows = [];
  for (const entry of cellData) {
    if (!entry || typeof entry !== 'object') continue;
    if (Array.isArray(entry.video_data)) {
      rows.push(...entry.video_data);
    } else if (entry.video_data && typeof entry.video_data === 'object') {
      rows.push(entry.video_data);
    }
  }
  return rows;
}

function parseRecommendCards(rows, excludeIds = null) {
  const seen = new Set();
  const results = [];
  for (const video of Array.isArray(rows) ? rows : []) {
    if (!video || typeof video !== 'object') continue;
    const rawId = video.series_id;
    if (typeof rawId === 'number' && !Number.isSafeInteger(rawId)) continue;
    const id = str(rawId);
    const title = cleanTitle(video.title || video.series_title || video.series_name);
    if (!/^\d{1,30}$/.test(id) || !title) continue;
    if (!PLAYABLE_CONTENT_TYPES.includes(Number(video.content_type))) continue;
    if (seen.has(id) || (excludeIds && excludeIds.has(id))) continue;
    seen.add(id);

    const badges = extractCardBadges(video);
    results.push({
      series_id: id,
      series_title: title,
      cover: catalogCover(video.cover),
      episode_count: appSource.parseSearchInteger(video.episode_cnt) || 0,
      description: cleanTitle(video.video_desc || video.series_intro),
      tags: extractRecommendTags(video, badges),
      ...badges,
      completion_status: 'unknown',
      source: 'hongguo',
      url: `${SITE}/detail?series_id=${id}`,
    });
  }
  return results;
}

function resolveCellId(cell) {
  const fromStr = str(cell?.cell_id_str);
  if (/^\d{6,30}$/.test(fromStr)) return fromStr;
  const raw = cell?.cell_id;
  if (typeof raw === 'string' && /^\d{6,30}$/.test(raw.trim())) return raw.trim();
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return String(raw);
  return DEFAULT_CELL_ID;
}

function parseTabResponse(payload) {
  if (!payload || typeof payload !== 'object' || !Object.hasOwn(payload, 'code')) {
    throw Object.assign(new Error('官方推荐接口返回异常数据'), { code: 'RECOMMEND_SCHEMA' });
  }
  if (Number(payload.code) !== 0) {
    throw Object.assign(new Error(`官方推荐接口返回业务错误 (code=${payload.code})`), {
      code: 'BUSINESS_REJECTED',
      businessCode: Number(payload.code),
    });
  }
  const tabItems = payload.data?.tab_item;
  if (!Array.isArray(tabItems) || tabItems.length === 0) {
    throw Object.assign(new Error('官方推荐接口缺少频道数据'), { code: 'RECOMMEND_SCHEMA' });
  }
  const tab = tabItems.find(item => String(item?.tab_type) === RECOMMEND_TAB_TYPE)
    || tabItems.find(item => Array.isArray(item?.cell_data) && item.cell_data.length > 0);
  if (!tab || !Array.isArray(tab.cell_data) || tab.cell_data.length === 0) {
    throw Object.assign(new Error('官方推荐接口未返回推荐模块'), { code: 'RECOMMEND_SCHEMA' });
  }

  const recommendCell = tab.cell_data.find(cell => cell?.use_recommend === true && Array.isArray(cell?.cell_data))
    || tab.cell_data.find(cell => Array.isArray(cell?.cell_data))
    || tab.cell_data[0];

  const rows = extractVideosFromCellData(recommendCell?.cell_data);
  const results = parseRecommendCards(rows);
  const sessionId = str(tab.session_id || recommendCell?.session_id);
  const nextOffset = appSource.parseSearchInteger(recommendCell?.next_offset ?? tab.next_offset);
  const cellId = resolveCellId(recommendCell);
  const clientTemplate = str(tab.client_template ?? DEFAULT_CLIENT_TEMPLATE) || DEFAULT_CLIENT_TEMPLATE;
  const hasMore = Boolean(sessionId && nextOffset !== null && nextOffset > 0 && (tab.bottom_unlimited === true || tab.has_more === true || recommendCell?.has_more === true || results.length > 0));

  return {
    results,
    sessionId,
    nextOffset: nextOffset ?? results.length,
    cellId,
    clientTemplate,
    hasMore,
  };
}

function parseCellChangeResponse(payload, fallbackSessionId, excludeIds = null) {
  if (!payload || typeof payload !== 'object' || !Object.hasOwn(payload, 'code')) {
    throw Object.assign(new Error('官方推荐翻页返回异常数据'), { code: 'RECOMMEND_SCHEMA' });
  }
  if (Number(payload.code) !== 0) {
    throw Object.assign(new Error(`官方推荐翻页返回业务错误 (code=${payload.code})`), {
      code: 'BUSINESS_REJECTED',
      businessCode: Number(payload.code),
    });
  }
  const data = payload.data;
  const view = data?.cell_view;
  if (!view || !Array.isArray(view.cell_data)) {
    throw Object.assign(new Error('官方推荐翻页缺少列表数据'), { code: 'RECOMMEND_SCHEMA' });
  }
  const rows = extractVideosFromCellData(view.cell_data);
  const results = parseRecommendCards(rows, excludeIds);
  const rawHasMore = data.has_more ?? view.has_more;
  const nextOffset = appSource.parseSearchInteger(data.next_offset ?? view.next_offset);
  const sessionId = str(data.session_id ?? view.session_id) || fallbackSessionId;
  const hasMore = rawHasMore === true && nextOffset !== null && nextOffset > 0 && Boolean(sessionId);

  return {
    results,
    sessionId,
    nextOffset,
    hasMore,
  };
}

function isAuthExpiredError(error) {
  return error?.status === 401 || error?.status === 403 || error?.code === 'BUSINESS_REJECTED';
}

function friendlyUpstreamError(error, isAccount) {
  const prefix = isAccount ? '账号推荐' : '官方推荐';
  if (/TIMEOUT|ETIMEDOUT|ECONNABORTED/.test(String(error?.code || ''))) {
    return `${prefix}请求超时，请稍后重试`;
  }
  if (error?.code === 'EMPTY_RESPONSE') {
    return `${prefix}暂不可用（上游返回空响应），请稍后重试`;
  }
  return `${prefix}加载失败，请稍后重试`;
}

function createRecommendService(options = {}) {
  const now = options.now || Date.now;
  const idGenerator = options.idGenerator || randomUUID;
  const getAccountService = options.getAccountService || (() => require('./account').getAccountService());
  const signedMetadataRequest = options.signedMetadataRequest || appSource.signedMetadataRequest;
  const requestJson = options.requestJson || ((...args) => appSource.requestJson(...args));

  const sessions = new Map();

  function pruneSessions() {
    const current = now();
    for (const [token, state] of sessions) {
      if (state.expiresAt <= current) sessions.delete(token);
    }
    while (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      sessions.delete(oldest);
    }
  }

  function clearSessions() {
    sessions.clear();
  }

  async function requestAnonymous(apiPath, values, timeoutMs) {
    const controller = new AbortController();
    const deadline = now() + timeoutMs;
    const timer = setTimeout(() => controller.abort(Object.assign(new Error('推荐请求超时'), { name: 'TimeoutError' })), timeoutMs);
    try {
      const signed = signedMetadataRequest(apiPath, values, null);
      return await requestJson(signed.url, { method: 'GET', headers: signed.headers }, deadline, controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  async function requestAccount(account, apiPath, values, timeoutMs) {
    return account._apiRequest(apiPath, values, { timeoutMs });
  }

  async function loadInitialBatch(channel, account, timeoutMs) {
    const tabValues = {
      tab_type: RECOMMEND_TAB_TYPE,
      gender: '2',
      is_first_enter: '1',
      need_personal_recommend: '1',
      offset: '0',
      limit: '20',
    };
    const tabPayload = channel === 'account'
      ? await requestAccount(account, TAB_API, tabValues, timeoutMs)
      : await requestAnonymous(TAB_API, tabValues, timeoutMs);

    const parsed = parseTabResponse(tabPayload);
    const seenIds = new Set(parsed.results.map(item => item.series_id));
    let combined = [...parsed.results];
    let sessionId = parsed.sessionId;
    let nextOffset = parsed.nextOffset;
    let hasMore = parsed.hasMore;

    // 移动端首页首屏一般返回 6 条，桌面端自动顺带补拉一批 cell/change 凑足首屏（约 15 条）。
    if (combined.length < MIN_INITIAL_BATCH && hasMore && sessionId && nextOffset > 0) {
      try {
        const changeValues = buildCellChangeParams({
          cellId: parsed.cellId,
          clientTemplate: parsed.clientTemplate,
          offset: nextOffset,
          sessionId,
        });
        const changePayload = channel === 'account'
          ? await requestAccount(account, CELL_CHANGE_API, changeValues, timeoutMs)
          : await requestAnonymous(CELL_CHANGE_API, changeValues, timeoutMs);
        const page2 = parseCellChangeResponse(changePayload, sessionId, seenIds);
        for (const item of page2.results) {
          seenIds.add(item.series_id);
          combined.push(item);
        }
        sessionId = page2.sessionId;
        if (page2.nextOffset !== null && page2.nextOffset > nextOffset) {
          nextOffset = page2.nextOffset;
        }
        hasMore = page2.hasMore;
      } catch (err) {
        logger.warn('Recommend', `首屏补充推荐批次失败（保留首批 ${combined.length} 条）: ${err.message}`);
      }
    }

    return {
      results: combined,
      sessionId,
      cellId: parsed.cellId,
      clientTemplate: parsed.clientTemplate,
      nextOffset,
      hasMore,
      seenIds,
    };
  }

  function buildCellChangeParams({ cellId, clientTemplate, offset, sessionId }) {
    return {
      tab_type: RECOMMEND_TAB_TYPE,
      client_req_type: '2',
      client_template: String(clientTemplate || DEFAULT_CLIENT_TEMPLATE),
      category_id: '0',
      limit: '20',
      cell_sub_id: '0',
      gender: '2',
      cell_id: String(cellId || DEFAULT_CELL_ID),
      selected_items: 'all',
      sub_selected_items: '',
      offset: String(offset),
      session_id: String(sessionId || ''),
      filter_ids: '',
      unlimited_selector_change_type: '0',
    };
  }

  function saveSession(sessionData) {
    pruneSessions();
    const token = idGenerator();
    sessions.set(token, {
      ...sessionData,
      expiresAt: now() + SESSION_TTL_MS,
    });
    return token;
  }

  function trimSeenIds(seenIds) {
    if (seenIds.size <= MAX_SEEN_IDS) return;
    const excess = seenIds.size - MAX_SEEN_IDS;
    let removed = 0;
    for (const id of seenIds) {
      seenIds.delete(id);
      if (++removed >= excess) break;
    }
  }

  async function fetchRecommendations({ cursor = '', refresh = false, mode = 'auto', timeoutMs = TIMEOUT_MS } = {}) {
    pruneSessions();
    const normalizedMode = mode === 'anonymous' ? 'anonymous' : 'auto';
    const account = getAccountService();
    const accountStatus = typeof account?.status === 'function' ? account.status() : { logged_in: false, expired: false, user: null };
    const isLoggedIn = Boolean(accountStatus?.logged_in);
    const isLocallyExpired = Boolean(isLoggedIn && accountStatus?.expired);
    const userKey = isLoggedIn ? str(accountStatus?.user?.user_id || 'logged_in') : '';

    // 1. 续拉下一页（携带游标且非刷新）
    const cleanCursor = str(cursor);
    if (cleanCursor && !refresh) {
      const state = sessions.get(cleanCursor);
      if (!state || state.expiresAt <= now()) {
        sessions.delete(cleanCursor);
        return {
          success: false,
          code: 'CURSOR_EXPIRED',
          error: '推荐会话已过期，请点击“刷新推荐”重新加载',
          results: [],
          hasMore: false,
        };
      }
      // 如果账号状态已变化（比如刚登录或刚退出），不允许续拉旧通道游标
      if (state.channel === 'account' && (!isLoggedIn || isLocallyExpired || state.userKey !== userKey)) {
        sessions.delete(cleanCursor);
        return {
          success: false,
          code: 'CURSOR_EXPIRED',
          need_relogin: isLocallyExpired,
          error: isLocallyExpired ? '登录态已过期，请重新扫码登录或刷新推荐' : '账号状态已变化，请刷新推荐',
          results: [],
          hasMore: false,
        };
      }
      if (!state.hasMore || !state.sessionId || state.nextOffset === null) {
        return {
          success: true,
          personalized: state.channel === 'account',
          fallback_reason: state.fallbackReason || '',
          need_relogin: Boolean(state.needRelogin),
          notice: state.notice || '',
          user: state.channel === 'account' ? (accountStatus.user || null) : null,
          results: [],
          hasMore: false,
          cursor: cleanCursor,
        };
      }

      const changeValues = buildCellChangeParams({
        cellId: state.cellId,
        clientTemplate: state.clientTemplate,
        offset: state.nextOffset,
        sessionId: state.sessionId,
      });

      try {
        const payload = state.channel === 'account'
          ? await requestAccount(account, CELL_CHANGE_API, changeValues, timeoutMs)
          : await requestAnonymous(CELL_CHANGE_API, changeValues, timeoutMs);
        const page = parseCellChangeResponse(payload, state.sessionId, state.seenIds);
        for (const item of page.results) state.seenIds.add(item.series_id);
        trimSeenIds(state.seenIds);
        state.sessionId = page.sessionId;
        if (page.nextOffset !== null && page.nextOffset > state.nextOffset) {
          state.nextOffset = page.nextOffset;
        }
        state.hasMore = page.hasMore;
        state.expiresAt = now() + SESSION_TTL_MS;
        return {
          success: true,
          personalized: state.channel === 'account',
          fallback_reason: state.fallbackReason || '',
          need_relogin: Boolean(state.needRelogin),
          notice: state.notice || '',
          user: state.channel === 'account' ? (accountStatus.user || null) : null,
          results: page.results,
          hasMore: state.hasMore,
          cursor: cleanCursor,
        };
      } catch (err) {
        const isAccount = state.channel === 'account';
        const authFailed = isAccount && isAuthExpiredError(err);
        logger.warn('Recommend', `加载更多推荐失败 (channel=${state.channel}): ${err.message}`);
        return {
          success: false,
          personalized: isAccount,
          need_relogin: authFailed,
          can_fallback_anonymous: isAccount,
          code: err.code || 'RECOMMEND_NETWORK',
          error: authFailed ? '登录态已失效，请重新扫码或切换通用推荐' : friendlyUpstreamError(err, isAccount),
          results: [],
          hasMore: false,
        };
      }
    }

    // 2. 首次加载或刷新
    const runAnonymous = async ({ fallbackReason, needRelogin, notice }) => {
      try {
        const batch = await loadInitialBatch('anonymous', null, timeoutMs);
        const nextCursor = batch.hasMore ? saveSession({
          channel: 'anonymous',
          userKey: '',
          fallbackReason,
          needRelogin,
          notice,
          sessionId: batch.sessionId,
          cellId: batch.cellId,
          clientTemplate: batch.clientTemplate,
          nextOffset: batch.nextOffset,
          hasMore: batch.hasMore,
          seenIds: batch.seenIds,
        }) : '';
        return {
          success: true,
          personalized: false,
          fallback_reason: fallbackReason,
          need_relogin: needRelogin,
          notice,
          user: null,
          results: batch.results,
          hasMore: batch.hasMore,
          cursor: nextCursor,
        };
      } catch (err) {
        logger.warn('Recommend', `匿名官方推荐加载失败: ${err.message}`);
        return {
          success: false,
          personalized: false,
          need_relogin: needRelogin,
          can_fallback_anonymous: false,
          code: err.code || 'RECOMMEND_NETWORK',
          error: friendlyUpstreamError(err, false),
          results: [],
          hasMore: false,
        };
      }
    };

    if (normalizedMode === 'anonymous') {
      return runAnonymous({
        fallbackReason: 'manual_anonymous',
        needRelogin: false,
        notice: '当前正在查看官方通用推荐',
      });
    }

    if (!isLoggedIn) {
      return runAnonymous({
        fallbackReason: 'not_logged_in',
        needRelogin: false,
        notice: '登录后可获取账号个性化推荐，当前展示官方通用推荐',
      });
    }

    if (isLocallyExpired) {
      return runAnonymous({
        fallbackReason: 'auth_expired',
        needRelogin: true,
        notice: '红果账号登录态已过期，当前展示官方通用推荐',
      });
    }

    try {
      const batch = await loadInitialBatch('account', account, timeoutMs);
      const nextCursor = batch.hasMore ? saveSession({
        channel: 'account',
        userKey,
        fallbackReason: '',
        needRelogin: false,
        notice: '',
        sessionId: batch.sessionId,
        cellId: batch.cellId,
        clientTemplate: batch.clientTemplate,
        nextOffset: batch.nextOffset,
        hasMore: batch.hasMore,
        seenIds: batch.seenIds,
      }) : '';
      logger.info('Recommend', `获取账号个性化推荐成功: count=${batch.results.length}, hasMore=${batch.hasMore}`);
      return {
        success: true,
        personalized: true,
        fallback_reason: '',
        need_relogin: false,
        notice: '',
        user: accountStatus.user || null,
        results: batch.results,
        hasMore: batch.hasMore,
        cursor: nextCursor,
      };
    } catch (err) {
      if (isAuthExpiredError(err)) {
        logger.warn('Recommend', `账号推荐鉴权失效，自动降级为官方通用推荐: ${err.message}`);
        return runAnonymous({
          fallbackReason: 'auth_expired',
          needRelogin: true,
          notice: '红果账号登录态已失效，当前展示官方通用推荐',
        });
      }
      logger.warn('Recommend', `账号个性化推荐临时失败（不静默降级）: ${err.message}`);
      return {
        success: false,
        personalized: true,
        need_relogin: false,
        can_fallback_anonymous: true,
        code: err.code || 'RECOMMEND_NETWORK',
        error: friendlyUpstreamError(err, true),
        results: [],
        hasMore: false,
      };
    }
  }

  return {
    fetchRecommendations,
    clearSessions,
  };
}

let singleton = null;
function getRecommendService() {
  if (!singleton) singleton = createRecommendService();
  return singleton;
}

function resetRecommendService() {
  if (singleton) singleton.clearSessions();
  singleton = null;
}

module.exports = {
  createRecommendService,
  getRecommendService,
  resetRecommendService,
  parseRecommendCards,
  extractRecommendTags,
  extractCardBadges,
  parseTabResponse,
  parseCellChangeResponse,
  TAB_API,
  CELL_CHANGE_API,
  RECOMMEND_TAB_TYPE,
  DEFAULT_CELL_ID,
};
