// Registered, signed App search; the caller chooses website/new-release fallback.
const { signedSearchRequest, signedMetadataRequest, parseSearchInteger, requestJson } = require('./app-source');
const { getPlaybackDevice } = require('./playback-device');
const { matchesSearchKeyword } = require('./search-relevance');

const SEARCH_TAB = 11;
const PLAN_API = '/reading/bookapi/plan/v';
const DEFAULT_TIMEOUT_MS = 8000;
const PLAN_REQUEST_TIMEOUT_MS = 3500;
const MIN_PLAN_BUDGET_MS = 1500;
const MAX_PLAN_CARDS = 2;
const MAX_PLAN_PAGES = 2;

function appError(message, code) {
  return Object.assign(new Error(message), { code });
}

function cleanTitle(value) {
  return String(value || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
}

function appCover(value) {
  const url = String(value || '').trim();
  if (!/^https?:\/\//i.test(url)) return '';
  if (!/\.heic(?:\?|$)/i.test(url)) return url;
  // Convert known ByteDance novel-pic HEIC URLs to the verified public JPEG variant;
  // leave unknown HEIC hosts blank rather than rendering broken cards in Chromium.
  try {
    const parsed = new URL(url);
    if (['http:', 'https:'].includes(parsed.protocol) &&
        /(^|\.)(fqnovelpic\.com|byteimg\.com)$/i.test(parsed.hostname) &&
        parsed.pathname.startsWith('/novel-pic/') &&
        parsed.pathname.includes('~')) {
      return `https://p3-novel.byteimg.com${parsed.pathname.split('~', 1)[0]}~tplv-shrink:640:0.image`;
    }
  } catch (_) {}
  return '';
}

function parseLynxData(value) {
  if (!value) return null;
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function extractPlanParams(cell, lynxData, keyword = '') {
  const cellUrl = typeof cell?.cell_url === 'string' && cell.cell_url
    ? cell.cell_url
    : (typeof lynxData?.cell_url === 'string' ? lynxData.cell_url : '');
  if (!cellUrl) return null;
  try {
    const outer = new URL(cellUrl);
    const innerRaw = outer.searchParams.get('url');
    const target = innerRaw ? new URL(innerRaw) : outer;
    const from = String(target.searchParams.get('from') || '').trim();
    const stickIds = String(target.searchParams.get('stick_ids') || '').trim();
    if (!/^same_ip(?:_[a-z]+)*_land_page$/i.test(from) || !/^\d+(?:,\d+)*$/.test(stickIds)) {
      return null;
    }
    const rawBookId = target.searchParams.get('book_id') || cell?.book_id || lynxData?.book_id || '';
    const bookId = /^\d{1,30}$/.test(String(rawBookId).trim()) ? String(rawBookId).trim() : '';
    const query = String(target.searchParams.get('query') || keyword || '').slice(0, 80);
    return {
      scene: '10',
      from,
      stick_ids: stickIds,
      offset: '0',
      query,
      book_id: bookId,
      session_id: '',
    };
  } catch (_) {
    return null;
  }
}

function planCacheKey(params) {
  return `${params.from}|${params.stick_ids}|${params.book_id}`;
}

function extractTags(video, detail) {
  const tags = [];
  const push = (label) => {
    const text = cleanTitle(label);
    if (text && !tags.includes(text) && tags.length < 4) tags.push(text);
  };
  const list = Array.isArray(video?.tags) ? video.tags
    : Array.isArray(video?.category_list) ? video.category_list : [];
  for (const item of list) {
    push(typeof item === 'string' ? item : item?.name || item?.tag_name || item?.title || item?.content);
  }
  if (!tags.length) {
    const schemaRaw = video?.category_schema || detail?.category_schema;
    if (typeof schemaRaw === 'string' && schemaRaw.trim().startsWith('[')) {
      try {
        const parsed = JSON.parse(schemaRaw);
        if (Array.isArray(parsed)) {
          for (const item of parsed) push(item?.name || item?.tag_name);
        }
      } catch (_) {}
    }
  }
  if (!tags.length && Array.isArray(video?.sub_title_list)) {
    for (const item of video.sub_title_list) {
      push(typeof item === 'string' ? item : item?.content || item?.name || item?.title);
    }
  }
  return tags;
}

function videoItemsOf(node) {
  if (!node || typeof node !== 'object') return [];
  const raw = Array.isArray(node.video_data) ? node.video_data
    : (node.video_data && typeof node.video_data === 'object' ? [node.video_data] : []);
  return raw.filter(item => item && typeof item === 'object' && /^\d{1,30}$/.test(String(item.series_id || '')));
}

function collectDramaEntries(cell, entries, depth = 0) {
  if (!cell || typeof cell !== 'object' || depth > 3) return;
  const videos = videoItemsOf(cell);
  for (const video of videos) {
    entries.push({ cell, video, siblingCount: videos.length });
  }
  if (Array.isArray(cell.cell_data)) {
    for (const sub of cell.cell_data) collectDramaEntries(sub, entries, depth + 1);
  }
  const lynxData = parseLynxData(cell.lynx_data);
  if (lynxData) {
    const lynxVideos = videoItemsOf(lynxData);
    for (const video of lynxVideos) {
      entries.push({ cell: lynxData, video, siblingCount: lynxVideos.length });
    }
    if (Array.isArray(lynxData.cell_data)) {
      for (const sub of lynxData.cell_data) collectDramaEntries(sub, entries, depth + 1);
    }
  }
}

async function defaultRequest(signed, deadline) {
  const remaining = Math.max(1, deadline - Date.now());
  try {
    return await requestJson(signed.url, { method: 'GET', headers: signed.headers }, deadline, AbortSignal.timeout(remaining));
  } catch (error) {
    const code = error.code === 'ETIMEDOUT' || error.name === 'AbortError' || error.name === 'TimeoutError' ? 'APP_TIMEOUT'
      : /未返回有效数据|空响应/i.test(error.message) ? 'APP_EMPTY'
      : error.code || 'APP_NETWORK';
    throw appError(code === 'APP_TIMEOUT' ? 'App 搜索超时' : 'App 搜索暂不可用', code);
  }
}

async function fetchExpandedSeriesCells(params, budget, fetcher) {
  const collected = [];
  let offset = 0;
  let sessionId = '';
  for (let pageIdx = 0; pageIdx < MAX_PLAN_PAGES; pageIdx++) {
    const remaining = budget - Date.now();
    if (remaining < MIN_PLAN_BUDGET_MS) break;
    const reqDeadline = Date.now() + Math.min(PLAN_REQUEST_TIMEOUT_MS, remaining);
    const signed = signedMetadataRequest(PLAN_API, {
      ...params,
      offset: String(offset),
      session_id: sessionId,
    });
    const payload = await fetcher(signed, reqDeadline);
    if (!payload || typeof payload !== 'object' || Number(payload.code ?? 0) !== 0) break;
    const block = Array.isArray(payload.data) ? payload.data[0] : null;
    const cells = Array.isArray(block?.cell_data) ? block.cell_data : [];
    if (cells.length) collected.push(...cells);
    const nextOffset = parseSearchInteger(block?.next_offset);
    if (block?.has_more !== true || nextOffset === null || nextOffset <= offset) break;
    offset = nextOffset;
    sessionId = String(block?.session_id || sessionId || '');
  }
  return collected;
}

function collectPlanTargets(payload, keyword) {
  const tabs = Array.isArray(payload?.search_tabs) ? payload.search_tabs : payload?.data?.search_tabs;
  if (!Array.isArray(tabs)) return [];
  const tab = tabs.find(item => Number(item?.tab_type) === SEARCH_TAB);
  if (!tab || !Array.isArray(tab.data)) return [];
  const seen = new Set();
  const targets = [];
  for (const cell of tab.data) {
    const lynxData = parseLynxData(cell?.lynx_data);
    const params = extractPlanParams(cell, lynxData, keyword);
    if (!params) continue;
    const key = planCacheKey(params);
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ key, params });
    if (targets.length >= MAX_PLAN_CARDS) break;
  }
  return targets;
}

function parseSearchPayload(payload, { page = 1, keyword = '', expandedSeries = null } = {}) {
  page = parseSearchInteger(page);
  if (page === null || page < 1 || page > 50) throw appError('App 搜索页码需为 1 至 50 的整数', 'APP_INPUT');
  if (!payload || typeof payload !== 'object') throw appError('App 搜索返回空响应', 'APP_EMPTY');
  if (Number(payload.code ?? 0) !== 0) throw appError('App 搜索返回业务错误', 'APP_BUSINESS');
  const tabs = Array.isArray(payload.search_tabs) ? payload.search_tabs : payload.data?.search_tabs;
  if (!Array.isArray(tabs)) throw appError('App 搜索数据结构异常', 'APP_SCHEMA');
  const tab = tabs.find(item => Number(item?.tab_type) === SEARCH_TAB);
  if (!tab) throw appError('App 搜索暂未返回短剧结果', 'APP_TAB_MISSING');
  const seen = new Set(), results = [];
  for (const cell of Array.isArray(tab.data) ? tab.data : []) {
    const entries = [];
    collectDramaEntries(cell, entries);
    if (expandedSeries instanceof Map && expandedSeries.size > 0) {
      const lynxData = parseLynxData(cell?.lynx_data);
      const planParams = extractPlanParams(cell, lynxData, keyword);
      if (planParams) {
        const extraCells = expandedSeries.get(planCacheKey(planParams));
        if (Array.isArray(extraCells)) {
          for (const extraCell of extraCells) collectDramaEntries(extraCell, entries);
        }
      }
    }
    // Header/ad/search-suggestion/book/post cells have no video_data; their book_id is not a drama.
    for (const { cell: ownerCell, video, siblingCount } of entries) {
      const seriesId = String(video.series_id);
      const detail = video?.video_detail && typeof video.video_detail === 'object' ? video.video_detail : null;
      const cellHighlightTitle = siblingCount === 1 ? ownerCell?.search_high_light?.title?.text : '';
      const cellFallbackTitle = siblingCount === 1 ? ownerCell?.cell_name : '';
      const title = cleanTitle(cellHighlightTitle || video.title || detail?.series_title || cellFallbackTitle || '');
      if (!title || seen.has(seriesId)) continue;
      seen.add(seriesId);
      const tags = extractTags(video, detail);
      if (!matchesSearchKeyword(
        keyword,
        title,
        detail?.series_title,
        video?.series_intro,
        video?.video_desc,
        detail?.series_intro,
        ownerCell?.series_intro,
        tags,
        video?.tags,
        video?.category_list,
        video?.celebrities,
        detail?.celebrities,
        detail?.actor,
        detail?.role,
        ownerCell?.search_high_light,
      )) continue;
      results.push({
        series_id: seriesId,
        series_title: title,
        cover: appCover(video?.cover || detail?.series_cover),
        episode_count: Number(video?.episode_cnt ?? video?.episode_count ?? detail?.episode_cnt ?? 0) || 0,
        tags,
        description: cleanTitle(video?.series_intro || video?.video_desc || detail?.series_intro || ownerCell?.series_intro || ''),
        source: 'hongguo',
        url: `https://hongguoduanju.com/detail?series_id=${seriesId}`,
      });
    }
  }
  const hasMore = results.length > 0 && tab.has_more === true && page < 50;
  return {
    success: true,
    results,
    page,
    total: 0,
    totalPages: 0,
    hasMore,
    nextPage: hasMore ? page + 1 : null,
    channel: 'app',
    cursor: {
      search_id: String(tab.search_id || ''),
      passback: String(tab.passback || ''),
      next_offset: parseSearchInteger(tab.next_offset),
    },
  };
}

async function searchApp(keyword, { page = 1, cursor = null, deadline = 0, request = defaultRequest, planRequest = null } = {}) {
  const kw = cleanTitle(keyword);
  if (!kw || kw.length > 80) throw appError('App 搜索词无效', 'APP_INPUT');
  const pg = parseSearchInteger(page);
  if (pg === null || pg < 1 || pg > 50) throw appError('App 搜索页码需为 1 至 50 的整数', 'APP_INPUT');
  if (pg > 1 && !cursor?.search_id && !cursor?.passback && parseSearchInteger(cursor?.next_offset) === null) {
    throw appError('App 搜索游标已失效，请重新搜索', 'APP_CURSOR');
  }
  const budget = Number(deadline) > 0 ? deadline : Date.now() + DEFAULT_TIMEOUT_MS;
  if (budget <= Date.now()) throw appError('App 搜索超时', 'APP_TIMEOUT');
  const identity = await getPlaybackDevice(requestJson);
  if (budget <= Date.now()) throw appError('App 搜索超时', 'APP_TIMEOUT');
  const signed = signedSearchRequest({ keyword: kw, page: pg, cursor, identity });
  const payload = await request(signed, budget);

  let expandedSeries = null;
  const planFetcher = typeof planRequest === 'function'
    ? planRequest
    : (request === defaultRequest ? defaultRequest : null);
  if (pg === 1 && planFetcher && budget - Date.now() >= MIN_PLAN_BUDGET_MS) {
    const targets = collectPlanTargets(payload, kw);
    if (targets.length > 0) {
      const settled = await Promise.allSettled(
        targets.map(async ({ key, params }) => [key, await fetchExpandedSeriesCells(params, budget, planFetcher)]),
      );
      const map = new Map();
      for (const item of settled) {
        if (item.status === 'fulfilled' && Array.isArray(item.value[1]) && item.value[1].length > 0) {
          map.set(item.value[0], item.value[1]);
        }
      }
      if (map.size > 0) expandedSeries = map;
    }
  }

  return parseSearchPayload(payload, { page: pg, keyword: kw, expandedSeries });
}

module.exports = { searchApp, parseSearchPayload, cleanTitle, appCover, extractPlanParams, DEFAULT_TIMEOUT_MS };
