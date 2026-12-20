const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  createRecommendService,
  parseRecommendCards,
  extractRecommendTags,
  extractCardBadges,
  TAB_API,
  CELL_CHANGE_API,
  DEFAULT_CELL_ID,
} = require('../../src/server/native/hongguo-recommend');
const { ACCOUNT_API_ALLOWLIST, signedMetadataRequest, signedAccountRequest } = require('../../src/server/native/app-source');
const fs = require('node:fs');
const vm = require('node:vm');
const { startServer } = require('../../src/server');
const dramaService = require('../../src/server/services/dramaService');
const storeService = require('../../src/server/services/storeService');

function client(fetch, overrides = {}) {
  let state;
  const mounted = [];
  vm.runInNewContext(fs.readFileSync(require.resolve('../../src/client/js/app.js'), 'utf8'), {
    Vue: {
      ref: value => ({ value }),
      computed: fn => ({ get value() { return fn(); } }),
      nextTick: async fn => { if (fn) fn(); },
      watch() {},
      onMounted(fn) { mounted.push(fn); },
      onUnmounted() {},
      createApp: options => ({ mount() { state = options.setup(); } }),
    },
    navigator: { userAgent: '' },
    document: { documentElement: { classList: { add() {} } } },
    fetch, console, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    window: { addEventListener() {}, removeEventListener() {} },
    ...overrides,
  });
  state.mountForTest = () => mounted.forEach(fn => fn());
  return state;
}
const response = data => ({ ok: true, json: async () => data });

function makeVideo(id, title, extra = {}) {
  return {
    series_id: String(id),
    title,
    content_type: extra.content_type ?? 1,
    episode_cnt: extra.episode_cnt ?? 60,
    cover: extra.cover ?? 'https://p3-novel.byteimg.com/novel-pic/abc.jpeg',
    video_desc: extra.video_desc ?? `${title}简介`,
    sub_title_list: extra.sub_title_list,
    recommend_reason_list: extra.recommend_reason_list,
    category_schema: extra.category_schema,
  };
}

function makeTabPayload(videos, { sessionId = 'sid-1', nextOffset = videos.length, cellId = DEFAULT_CELL_ID, bottomUnlimited = true } = {}) {
  return {
    code: 0,
    data: {
      tab_item: [
        {
          tab_type: 8,
          title: '找剧',
          session_id: sessionId,
          next_offset: 1,
          client_template: 12,
          bottom_unlimited: bottomUnlimited,
          cell_data: [
            {
              cell_id: cellId,
              cell_id_str: cellId,
              use_recommend: true,
              next_offset: nextOffset,
              cell_data: [
                { cell_id: 'banner-1', book_hot_content_data: {} }, // 非短剧推广位，应自动过滤
                ...videos.map(v => ({ video_data: v })),
              ],
            },
          ],
        },
      ],
    },
  };
}

function makeChangePayload(videos, { sessionId = 'sid-1', nextOffset = 15, hasMore = true } = {}) {
  return {
    code: 0,
    data: {
      has_more: hasMore,
      next_offset: nextOffset,
      session_id: sessionId,
      cell_view: {
        cell_id: DEFAULT_CELL_ID,
        cell_data: videos.map(v => ({ video_data: v })),
      },
    },
  };
}

test('allowlists include official bookmall recommendation paths for both account and metadata signing', () => {
  assert.ok(ACCOUNT_API_ALLOWLIST.includes(TAB_API));
  assert.ok(ACCOUNT_API_ALLOWLIST.includes(CELL_CHANGE_API));
  const metaReq = signedMetadataRequest(TAB_API, { tab_type: '8' }, null);
  assert.match(metaReq.url, /\/reading\/bookapi\/bookmall\/tab\/v\?/);
  const accReq = signedAccountRequest(TAB_API, { tab_type: '8' }, {
    device_id: '1234567890123',
    iid: '2345678901234',
    cdid: '11111111-2222-3333-4444-555555555555',
  });
  assert.match(accReq.url, /\/reading\/bookapi\/bookmall\/tab\/v\?/);
});

test('parseRecommendCards filters non-playable entries, normalizes HEIC covers, and extracts fallback tags', () => {
  const hash = '0123456789abcdef0123456789abcdef';
  const cards = parseRecommendCards([
    makeVideo('700001', '有效真人剧', {
      content_type: 1,
      cover: `https://p3-sign.fqnovelpic.com/novel-pic/${hash}~tplv.heic`,
      sub_title_list: [{ content: '2972万' }, { content: '都市' }],
      category_schema: JSON.stringify([{ name: '都市' }, { name: '逆袭' }, { name: '大男主' }]),
    }),
    makeVideo('700002', '有效漫剧', {
      content_type: 1004,
      recommend_reason_list: JSON.stringify({ sub_title_list: [{ content: '玄幻' }] }),
      category_schema: JSON.stringify([{ name: '修仙' }]),
    }),
    makeVideo('700003', '图文小说应被过滤', { content_type: 2 }),
    makeVideo('700004', '图文漫画应被过滤', { content_type: 5 }),
    makeVideo('700001', '重复剧目应去重', { content_type: 1 }),
    { series_id: 'invalid-id', title: '非法ID', content_type: 1 },
  ]);

  assert.equal(cards.length, 2);
  assert.equal(cards[0].series_id, '700001');
  assert.equal(cards[0].cover, `https://p3-novel.byteimg.com/novel-pic/${hash}~tplv-shrink:640:0.image`);
  assert.deepEqual(cards[0].tags, ['2972万', '都市', '逆袭', '大男主']);
  assert.equal(cards[1].series_id, '700002');
  assert.deepEqual(cards[1].tags, ['玄幻', '修仙']);
  assert.deepEqual(extractRecommendTags({ category_schema: 'not-json' }), []);
});

test('extractCardBadges parses official 爆剧/新剧 corner badges, ranking tags, milestone highlights, and heat text', () => {
  const hotRanked = extractCardBadges({
    tag_info: { text: '爆剧' },
    cover_tag_info_list: [
      { text: '爆剧', position: 1 },
      { text: 'AI', position: 4, tag_type: 'genre' },
    ],
    rec_text: '6420万热度',
    rec_tags: [
      { content: '漫剧热播榜 No.5', rec_type: 9 },
      { content: '热播榜 No.7', rec_type: 9 },
      { content: '点赞破100万', rec_type: 10 },
      { content: '热血', rec_type: 24 },
    ],
  });
  assert.equal(hotRanked.corner_badge, '爆剧');
  assert.equal(hotRanked.corner_badge_type, 'hot');
  assert.equal(hotRanked.genre_badge, 'AI');
  assert.equal(hotRanked.rank_tag, '热播榜 No.7');
  assert.equal(hotRanked.highlight_tag, '');
  assert.equal(hotRanked.heat_text, '6420万热度');

  const newMilestone = extractCardBadges({
    cover_tag_info_list: [{ text: '新剧', position: 1 }],
    recommend_reason_list: JSON.stringify({
      rec_tags: [
        { content: '评论破10万', rec_type: 10 },
        { content: '年代', rec_type: 24 },
      ],
    }),
  });
  assert.equal(newMilestone.corner_badge, '新剧');
  assert.equal(newMilestone.corner_badge_type, 'new');
  assert.equal(newMilestone.rank_tag, '');
  assert.equal(newMilestone.highlight_tag, '评论破10万');

  const tags = extractRecommendTags({
    rec_tags: [
      { content: '热播榜 No.7', rec_type: 9 },
      { content: '点赞破100万', rec_type: 10 },
      { content: '“金句”', rec_type: 23 },
      { content: '热血', rec_type: 24 },
    ],
  }, hotRanked);
  assert.deepEqual(tags, ['热血']);
});

test('logged-in account recommendation auto-chains first screen, paginates with dedupe, and resets cleanly', async () => {
  const apiCalls = [];
  let seq = 1;
  const service = createRecommendService({
    idGenerator: () => `cur-${seq++}`,
    getAccountService: () => ({
      status: () => ({ logged_in: true, expired: false, user: { user_id: 'u-100', name: '测试用户' } }),
      _apiRequest: async (apiPath, values) => {
        apiCalls.push({ apiPath, values });
        if (apiPath === TAB_API) {
          return makeTabPayload([
            makeVideo('101', '首屏剧1'),
            makeVideo('102', '首屏剧2'),
          ], { sessionId: 'acc-sid-1', nextOffset: 2 });
        }
        if (apiPath === CELL_CHANGE_API && values.offset === '2') {
          return makeChangePayload([
            makeVideo('102', '首屏重复应过滤'),
            makeVideo('103', '补齐剧3'),
            makeVideo('104', '补齐剧4'),
          ], { sessionId: 'acc-sid-1', nextOffset: 5, hasMore: true });
        }
        return makeChangePayload([
          makeVideo('104', '翻页重复应过滤'),
          makeVideo('105', '翻页新剧5'),
        ], { sessionId: 'acc-sid-1', nextOffset: 8, hasMore: false });
      },
    }),
  });

  const first = await service.fetchRecommendations({ refresh: true });
  assert.equal(first.success, true);
  assert.equal(first.personalized, true);
  assert.equal(first.user.name, '测试用户');
  assert.deepEqual(first.results.map(r => r.series_id), ['101', '102', '103', '104']);
  assert.equal(first.hasMore, true);
  assert.equal(first.cursor, 'cur-1');
  assert.equal(apiCalls.length, 2);
  assert.equal(apiCalls[0].apiPath, TAB_API);
  assert.equal(apiCalls[1].apiPath, CELL_CHANGE_API);

  const second = await service.fetchRecommendations({ cursor: first.cursor });
  assert.equal(second.success, true);
  assert.equal(second.personalized, true);
  assert.deepEqual(second.results.map(r => r.series_id), ['105']);
  assert.equal(second.hasMore, false);

  service.clearSessions();
  const expired = await service.fetchRecommendations({ cursor: first.cursor });
  assert.equal(expired.success, false);
  assert.equal(expired.code, 'CURSOR_EXPIRED');
});

test('unauthenticated users and expired sessions downgrade to official anonymous recommendations', async () => {
  let anonCalls = 0;
  const mockRequestJson = async () => {
    anonCalls++;
    return makeTabPayload(
      Array.from({ length: 12 }, (_, i) => makeVideo(String(200 + i), `通用推荐${i + 1}`)),
      { sessionId: 'anon-sid', nextOffset: 12 }
    );
  };

  // 1. 未登录
  const unauthService = createRecommendService({
    getAccountService: () => ({ status: () => ({ logged_in: false, expired: false, user: null }) }),
    requestJson: mockRequestJson,
  });
  const unauthRes = await unauthService.fetchRecommendations();
  assert.equal(unauthRes.success, true);
  assert.equal(unauthRes.personalized, false);
  assert.equal(unauthRes.fallback_reason, 'not_logged_in');
  assert.equal(unauthRes.need_relogin, false);
  assert.equal(unauthRes.results.length, 12);

  // 2. 已登录但上游 401/BUSINESS_REJECTED -> 自动降级通用推荐并提示重新扫码
  const expiredService = createRecommendService({
    getAccountService: () => ({
      status: () => ({ logged_in: true, expired: false, user: { user_id: 'u-2', name: '失效账号' } }),
      _apiRequest: async () => { throw Object.assign(new Error('auth rejected'), { code: 'BUSINESS_REJECTED', status: 401 }); },
    }),
    requestJson: mockRequestJson,
  });
  const expiredRes = await expiredService.fetchRecommendations();
  assert.equal(expiredRes.success, true);
  assert.equal(expiredRes.personalized, false);
  assert.equal(expiredRes.fallback_reason, 'auth_expired');
  assert.equal(expiredRes.need_relogin, true);
  assert.equal(expiredRes.results.length, 12);
  assert.equal(anonCalls, 2);
});

test('temporary account recommendation failure does not silently mask as anonymous and supports explicit fallback', async () => {
  let anonCalled = 0;
  const service = createRecommendService({
    getAccountService: () => ({
      status: () => ({ logged_in: true, expired: false, user: { user_id: 'u-3', name: '限流账号' } }),
      _apiRequest: async () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }); },
    }),
    requestJson: async () => {
      anonCalled++;
      return makeTabPayload(
        Array.from({ length: 12 }, (_, i) => makeVideo(String(300 + i), `兜底通用${i + 1}`)),
        { sessionId: 'anon-manual', nextOffset: 12 }
      );
    },
  });

  const failed = await service.fetchRecommendations({ mode: 'auto' });
  assert.equal(failed.success, false);
  assert.equal(failed.personalized, true);
  assert.equal(failed.need_relogin, false);
  assert.equal(failed.can_fallback_anonymous, true);
  assert.equal(anonCalled, 0, 'temporary account error must not silently downgrade');

  const manual = await service.fetchRecommendations({ mode: 'anonymous' });
  assert.equal(manual.success, true);
  assert.equal(manual.personalized, false);
  assert.equal(manual.fallback_reason, 'manual_anonymous');
  assert.equal(anonCalled, 1);
});

test('GET /api/recommend enforces session cookie and overlays local watched_index without reordering', async t => {
  const originalGetRecommend = dramaService.getRecommendations;
  const originalProgress = storeService.getSeriesProgress.bind(storeService);
  dramaService.getRecommendations = async () => ({
    success: true,
    personalized: true,
    fallback_reason: '',
    need_relogin: false,
    notice: '',
    results: [
      { series_id: '880001', series_title: '未看剧' },
      { series_id: '880002', series_title: '已看剧' },
    ],
    hasMore: true,
    cursor: 'cur-route-1',
  });
  storeService.getSeriesProgress = sid => (sid === '880002' ? { series_id: '880002', episode_index: 9 } : null);
  t.after(() => {
    dramaService.getRecommendations = originalGetRecommend;
    storeService.getSeriesProgress = originalProgress;
  });

  const { server, port } = await startServer(0);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${base}/api/recommend`)).status, 401);

  const home = await fetch(base);
  const Cookie = home.headers.get('set-cookie').split(';')[0];
  const badCursor = await fetch(`${base}/api/recommend?cursor=${'x'.repeat(205)}`, { headers: { Cookie } });
  assert.equal(badCursor.status, 400);

  const okRes = await fetch(`${base}/api/recommend?refresh=1`, { headers: { Cookie } });
  assert.equal(okRes.status, 200);
  const data = await okRes.json();
  assert.equal(data.results[0].series_id, '880001');
  assert.equal(data.results[0].watched_index, undefined);
  assert.equal(data.results[1].series_id, '880002');
  assert.equal(data.results[1].watched_index, 9);
});

test('client defaults to recommend tab, supports load-more dedupe, manual fallback, and preserves list on closeTheater', async () => {
  const urls = [];
  let failOnce = false;
  const state = client(async url => {
    urls.push(url);
    if (url.startsWith('/api/recommend?refresh=1&mode=auto')) {
      if (failOnce) {
        return response({
          success: false,
          personalized: true,
          can_fallback_anonymous: true,
          error: '账号推荐请求超时，请稍后重试',
        });
      }
      return response({
        success: true,
        personalized: true,
        fallback_reason: '',
        need_relogin: false,
        user: { user_id: 'u1', name: '张三' },
        results: [
          { series_id: '9001', series_title: '推荐剧1' },
          { series_id: '9002', series_title: '推荐剧2', watched_index: 3 },
        ],
        hasMore: true,
        cursor: 'c1',
      });
    }
    if (url.startsWith('/api/recommend?cursor=c1')) {
      return response({
        success: true,
        personalized: true,
        results: [
          { series_id: '9002', series_title: '重复剧2' },
          { series_id: '9003', series_title: '推荐剧3' },
        ],
        hasMore: false,
        cursor: 'c1',
      });
    }
    if (url.startsWith('/api/recommend?refresh=1&mode=anonymous')) {
      return response({
        success: true,
        personalized: false,
        fallback_reason: 'manual_anonymous',
        results: [{ series_id: '9101', series_title: '通用剧1' }],
        hasMore: false,
        cursor: '',
      });
    }
    return response([]);
  });

  assert.equal(state.currentTab.value, 'recommend');
  await state.loadCatalog();
  assert.deepEqual(Array.from(state.currentDramas.value, d => d.series_id), ['9001', '9002']);
  assert.equal(state.recommendMeta.value.personalized, true);
  assert.equal(state.hasMore.value, true);

  await state.loadMoreRecommend();
  assert.deepEqual(Array.from(state.currentDramas.value, d => d.series_id), ['9001', '9002', '9003']);
  assert.equal(state.hasMore.value, false);

  // 退出播放返回推荐页时原地更新已看集数且不重新请求 /api/recommend
  const countBeforeClose = urls.length;
  state.activeSeries.value = { series_id: '9001', series_title: '推荐剧1' };
  state.activeEpisodeIndex.value = 5;
  state.viewMode.value = 'theater';
  state.closeTheater();
  assert.equal(urls.length, countBeforeClose);
  assert.equal(state.currentDramas.value[0].watched_index, 5);

  // 临时失败不静默降级，支持手动切换通用推荐
  failOnce = true;
  await state.refreshRecommend('auto');
  assert.equal(state.recommendCanFallbackAnonymous.value, true);
  assert.match(state.catalogError.value, /超时/);

  await state.refreshRecommend('anonymous');
  assert.equal(state.catalogError.value, null);
  assert.equal(state.recommendMeta.value.fallback_reason, 'manual_anonymous');
  assert.deepEqual(Array.from(state.currentDramas.value, d => d.series_id), ['9101']);

  state.switchTab('hot-drama');
  state.goHome();
  assert.equal(state.currentTab.value, 'recommend');
});
