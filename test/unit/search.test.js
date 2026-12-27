const { test } = require('node:test');
const assert = require('node:assert/strict');
const web = require('../../src/server/native/hongguo-search');
const app = require('../../src/server/native/hongguo-app-search');
const Service = require('../../src/server/services/dramaService').constructor;

function webDrama(id, title, metadata = {}) {
  return { name: title, video_data: { series_id: id, series_title: title, ...metadata } };
}

test('website search removes unrelated recommendations but keeps title, cast and genre matches', () => {
  const payload = { searchList: [
    webDrama('123456', '离婚以后'),
    webDrama('123457', '一生相伴', { series_intro: '离婚后的故事' }),
    webDrama('123458', '都市生活', { category_list: [{ name: '离婚' }] }),
    webDrama('123459', '重逢', { celebrities: [{ nickname: '离婚' }] }),
    webDrama('123460', '无关的推荐'),
  ], totalCount: 30, pageNum: 2, hasMore: true };
  const result = web.parseSearchResponse(payload, { keyword: '离婚' });
  assert.deepEqual(result.results.map(item => item.series_id), ['123456', '123457', '123458', '123459']);
  assert.equal(result.page, 2);
  assert.equal(result.hasMore, true);
});

test('unmatched recommendations produce a cached empty search without triggering App fallback', async t => {
  const originalWeb = web.searchHongguo, originalApp = app.searchApp;
  t.after(() => { web.searchHongguo = originalWeb; app.searchApp = originalApp; web.clearSearchCache(); });
  let requests = 0, appCalls = 0;
  const options = { retries: 0, request: async () => {
    requests++;
    return { searchList: [webDrama('123456', '无关推荐')], pageNum: 1, totalCount: '183', hasMore: true };
  } };
  web.clearSearchCache();
  web.searchHongguo = (keyword, pageOptions) => originalWeb(keyword, { ...options, ...pageOptions });
  app.searchApp = async () => { appCalls++; throw new Error('must not replace empty results'); };
  const service = new Service();
  for (let i = 0; i < 2; i++) {
    const result = await service.search('zzzxqv987654321');
    assert.deepEqual(result.results, []);
    assert.equal(result.total, 0);
    assert.equal(result.hasMore, false);
    assert.equal(result.error, undefined);
  }
  assert.equal(requests, 1);
  assert.equal(appCalls, 0);
});

test('unrecognizable website entries remain format failures rather than no-match results', () => {
  assert.throws(() => web.parseSearchResponse({ searchList: [{ unknown: true }] }, { keyword: '离婚' }),
    error => error.kind === 'format' && error.fallback === true);
});

test('App search fallback also suppresses unrelated recommendations', () => {
  const payload = { search_tabs: [{ tab_type: 11, has_more: true, data: [
    { video_data: [{ series_id: '123456', title: '重逢', celebrities: [{ nickname: '代高政' }] }] },
    { video_data: [{ series_id: '123457', title: '无关推荐' }] },
  ] }] };
  const matched = app.parseSearchPayload(payload, { keyword: '代高政' });
  assert.deepEqual(matched.results.map(item => item.series_id), ['123456']);
  assert.equal(matched.hasMore, true);
  const empty = app.parseSearchPayload(payload, { keyword: 'zzzxqv987654321', page: 2 });
  assert.deepEqual(empty.results, []);
  assert.equal(empty.page, 2);
  assert.equal(empty.hasMore, false);
  assert.equal(empty.nextPage, null);
});

test('search relevance normalizes width and case and does not match unrelated IDs or URLs', () => {
  const payload = { searchList: [webDrama('123456', 'ＡＩ 都市故事', {
    series_cover: 'https://example.com/zzzxqv987654321', category_list: [{ name: '爱情' }],
  })] };
  assert.equal(web.parseSearchResponse(payload, { keyword: 'ai 爱情' }).results.length, 1);
  assert.equal(web.parseSearchResponse(payload, { keyword: '123456' }).results.length, 0);
  assert.equal(web.parseSearchResponse(payload, { keyword: 'zzzxqv987654321' }).results.length, 0);
});

test('search forwards page options and preserves App pagination cursor', async t => {
  const originalWeb = web.searchHongguo, originalApp = app.searchApp;
  t.after(() => { web.searchHongguo = originalWeb; app.searchApp = originalApp; });
  const service = new Service();
  web.searchHongguo = async (_, options) => ({ success: true, results: [], page: options.page });
  assert.equal((await service.search('离婚', 3)).page, 3);
  web.searchHongguo = async () => { throw new Error('offline'); };
  const cursor = { search_id: 'abc', next_offset: 20 };
  app.searchApp = async (_, options) => {
    if (options.page === 2) assert.deepEqual(options.cursor, cursor);
    return { results: [{ series_id: '1' }], page: options.page, hasMore: true, cursor };
  };
  assert.equal((await service.search('离婚', 1)).page, 1);
  assert.equal((await service.search('离婚', 2)).page, 2);
  await assert.rejects(service.search(['bad']), /搜索词/);
  await assert.rejects(service.search('离婚', -1), /页码/);
});

test('catalog preserves terminal empty pages and never substitutes another category', async t => {
  const catalog = require('../../src/server/native/hongguo-app-catalog');
  const original = catalog.browseList;
  t.after(() => { catalog.browseList = original; });
  const service = new Service();
  catalog.browseList = async () => ({ success: true, results: [], page: 2, hasMore: false });
  assert.equal((await service.catalog({ page: 2, category: 'comic-drama' })).page, 2);
  catalog.browseList = async () => ({ success: false, error: 'upstream unavailable' });
  await assert.rejects(service.catalog({ category: 'comic-drama' }), /所选分类/);
});

test('App search extracts seasons from Lynx series cards, video_detail metadata, and converts novel-pic HEIC covers', () => {
  const heic = 'https://p3-reading-sign.fqnovelpic.com/novel-pic/66210fdc9bc48daab681953cc55f4372~tplv-81nmtwyey9-superreso-aifit:600:0.heic?x-expires=1803525872';
  const lynxPayload = {
    cell_name: '系列剧',
    cell_data: [
      {
        show_type: 531,
        video_data: [{
          series_id: '7674514303201840152',
          title: '谁让这个文盲修仙的第二季',
          episode_cnt: 127,
          cover: heic,
          category_schema: JSON.stringify([{ name: '反转' }, { name: '玄幻仙侠' }]),
        }],
      },
      {
        show_type: 531,
        video_data: [{
          series_id: '7681212396911741976',
          title: '谁让这个文盲修仙的第三季',
          episode_cnt: 121,
          cover: 'https://example.com/unknown.heic',
        }],
      },
    ],
  };
  const payload = {
    search_tabs: [{
      tab_type: 11,
      has_more: true,
      data: [
        {
          show_type: 369,
          video_data: [{
            series_id: '7668904735717477400',
            title: '谁让这个文盲修仙的',
            episode_cnt: 144,
            video_detail: { actor: '云知意,陈极', series_intro: '第一季简介' },
          }],
        },
        { show_type: 462, subscribe_items: [{ item_id_str: '7720262895140867097', name: '谁让这个文盲修仙的第九季' }] },
        { show_type: 612, cell_name: '系列剧', render_cell_type: 1, lynx_data: JSON.stringify(lynxPayload) },
        { show_type: 369, video_data: [{ series_id: '7719756167643155480', title: '万妖图录传第十六季' }] },
      ],
    }],
  };

  const res = app.parseSearchPayload(payload, { keyword: '谁让这个文盲修仙的' });
  assert.deepEqual(
    res.results.map(item => [item.series_id, item.series_title]),
    [
      ['7668904735717477400', '谁让这个文盲修仙的'],
      ['7674514303201840152', '谁让这个文盲修仙的第二季'],
      ['7681212396911741976', '谁让这个文盲修仙的第三季'],
    ],
  );
  assert.equal(
    res.results[1].cover,
    'https://p3-novel.byteimg.com/novel-pic/66210fdc9bc48daab681953cc55f4372~tplv-shrink:640:0.image',
  );
  assert.deepEqual(res.results[1].tags, ['反转', '玄幻仙侠']);
  assert.equal(res.results[2].cover, '');

  const actorRes = app.parseSearchPayload(payload, { keyword: '云知意' });
  assert.deepEqual(actorRes.results.map(item => item.series_id), ['7668904735717477400']);
});

test('searchApp expands multi-season Lynx series cards via plan API and falls back cleanly on error', async t => {
  const { getPlaybackDevice } = require('../../src/server/native/playback-device');
  getPlaybackDevice.reset();
  t.after(() => getPlaybackDevice.reset());
  await getPlaybackDevice(async () => ({
    code: 0,
    device_id_str: '987654321012345',
    install_id_str: '123456789012345',
  }));
  const cellUrl = 'dragon8662://lynxview?url=' + encodeURIComponent(
    'sslocal://lynxview?from=same_ip_same_series_land_page&stick_ids=7668904735717477400,7674514303201840152&card_type=same_screenplay',
  );
  const searchPayload = {
    search_tabs: [{
      tab_type: 11,
      has_more: true,
      search_id: 'sid-1',
      passback: '6',
      next_offset: 6,
      data: [
        { video_data: [{ series_id: '7668904735717477400', title: '谁让这个文盲修仙的', episode_cnt: 144 }] },
        {
          show_type: 612,
          cell_name: '系列剧',
          book_id: '117',
          cell_url: cellUrl,
          lynx_data: JSON.stringify({
            cell_url: cellUrl,
            book_id: '117',
            cell_data: [
              { video_data: [{ series_id: '7674514303201840152', title: '谁让这个文盲修仙的第二季', episode_cnt: 127 }] },
            ],
          }),
        },
      ],
    }],
  };

  let planCalls = 0;
  const expanded = await app.searchApp('谁让这个文盲修仙的', {
    page: 1,
    request: async () => searchPayload,
    planRequest: async (signed) => {
      planCalls++;
      assert.match(signed.url, /\/reading\/bookapi\/plan\/v\?/);
      if (planCalls === 1) {
        return {
          code: 0,
          data: [{
            has_more: true,
            next_offset: 12,
            session_id: 'plan-sess-1',
            cell_data: [
              { video_data: [{ series_id: '7674514303201840152', title: '谁让这个文盲修仙的第二季', episode_cnt: 127 }] },
              { video_data: [{ series_id: '7696095984266251326', title: '谁让这个文盲修仙的第五季', episode_cnt: 184 }] },
            ],
          }],
        };
      }
      return {
        code: 0,
        data: [{
          has_more: false,
          next_offset: 24,
          cell_data: [
            { video_data: [{ series_id: '7717982127119141950', title: '谁让这个文盲修仙的第八季', episode_cnt: 176 }] },
          ],
        }],
      };
    },
  });
  assert.equal(planCalls, 2);
  assert.deepEqual(expanded.results.map(item => item.series_title), [
    '谁让这个文盲修仙的',
    '谁让这个文盲修仙的第二季',
    '谁让这个文盲修仙的第五季',
    '谁让这个文盲修仙的第八季',
  ]);

  const degraded = await app.searchApp('谁让这个文盲修仙的', {
    page: 1,
    request: async () => searchPayload,
    planRequest: async () => { throw new Error('plan unavailable'); },
  });
  assert.deepEqual(degraded.results.map(item => item.series_title), [
    '谁让这个文盲修仙的',
    '谁让这个文盲修仙的第二季',
  ]);
});
