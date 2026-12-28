const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
function client(fetch, overrides = {}) {
  let state;
  const mounted = [];
  vm.runInNewContext(fs.readFileSync(require.resolve('../../src/client/js/app.js'), 'utf8'), {
    Vue: { ref: value => ({ value }), computed: fn => ({ get value() { return fn(); } }),
      nextTick: async fn => { if (fn) fn(); }, watch() {}, onMounted(fn) { mounted.push(fn); }, onUnmounted() {},
      createApp: options => ({ mount() { state = options.setup(); } }) },
    navigator: { userAgent: '' }, document: { documentElement: { classList: { add() {} } } },
    fetch, console, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {}, window: { addEventListener() {}, removeEventListener() {} }, ...overrides
  });
  state.mountForTest = () => mounted.forEach(fn => fn());
  return state;
}
const response = data => ({ ok: true, json: async () => data });

test('late catalog responses cannot replace the active tab; search pagination keeps keyword', async () => {
  const requests = [];
  const state = client(url => url === '/api/search-history' ? Promise.resolve(response([])) : new Promise(resolve => requests.push({ url, resolve })));
  const first = state.loadCatalog();
  state.switchTab('favorites');
  requests[1].resolve(response([{ series_id: '2' }]));
  await new Promise(resolve => setImmediate(resolve));
  requests[0].resolve(response({ results: [{ series_id: '1' }] }));
  await first;
  assert.equal(state.currentDramas.value[0].series_id, '2');
  state.searchKeyword.value = '离婚';
  const search = state.handleSearch();
  requests[2].resolve(response({ results: [], hasMore: true }));
  await search;
  state.changePage(1);
  assert.match(requests[3].url, /keyword=.*&page=2$/);
  requests[3].resolve(response({ results: [], hasMore: false }));
});

module.exports = { client, response };

test('search from saved lists enters search mode and keeps paging independent of draft input', async () => {
  for (const tab of ['history', 'favorites']) {
    const requests = [];
    const state = client(async url => {
      requests.push(url);
      return response(url.startsWith('/api/search')
        ? { results: [{ series_id: '123' }], hasMore: true }
        : []);
    });
    state.switchTab(tab);
    state.searchKeyword.value = '离婚';
    await state.handleSearch();
    assert.equal(state.currentTab.value, 'search');
    assert.equal(state.hasMore.value, true);
    state.searchKeyword.value = '';
    state.changePage(1);
    assert.equal(requests.at(-1), '/api/search?keyword=%E7%A6%BB%E5%A9%9A&page=2');
    state.switchTab(tab);
    assert.equal(state.currentPage.value, 1);
    assert.equal(requests.at(-1), `/api/${tab}`);
  }
});

test('switching series and episodes resets progress and canplay preserves a user pause', async () => {
  const saved = [];
  const series = id => ({ series_id: id, episodes: [{ vid: `${id}1`, vid_index: 1 }, { vid: `${id}2`, vid_index: 2 }] });
  const state = client(async (url, options) => {
    if (url === '/api/progress') { saved.push(JSON.parse(options.body)); return response({}); }
    return response(series(url.split('/').pop()));
  });
  await state.openTheater({ series_id: '1' });
  let plays = 0;
  const video = { duration: 100, currentTime: 42, buffered: { length: 0 }, paused: true,
    pause() {}, play() { plays++; return Promise.resolve(); } };
  state.videoEl.value = video;
  state.onLoadedMetadata();
  state.onTimeUpdate();
  state.switchEpisode({ vid_index: 2 });
  assert.equal(saved[0].episode_index, 1);
  assert.equal(saved[0].position_sec, 42);
  state.onPause(); // metadata is not ready for the new episode
  assert.equal(saved.length, 1);
  assert.equal(state.duration.value, 0);
  const before = plays;
  state.onCanPlay();
  assert.equal(plays, before);
  await state.openTheater({ series_id: '2' });
  assert.equal(state.currentTime.value, 0);
  assert.equal(saved.length, 1);
});

test('a pending drama detail cannot reopen theater after navigating away', async () => {
  let resolveDetail;
  const state = client(url => url.startsWith('/api/series/')
    ? new Promise(resolve => { resolveDetail = resolve; }) : Promise.resolve(response([])));
  const opening = state.openTheater({ series_id: '1' });
  state.switchTab('history');
  resolveDetail(response({ series_id: '1', episodes: [{ vid: '1', vid_index: 1 }] }));
  await opening;
  assert.equal(state.viewMode.value, 'catalog');
});

test('favoriting a long series sends metadata without its full episode list', async () => {
  let body;
  const state = client(async (url, options) => { body = JSON.parse(options.body); return response({ is_favorite: true }); });
  state.activeSeries.value = { series_id: '123', total: 1000, episodes: Array(1000).fill({ title: 'x'.repeat(1000) }) };
  await state.toggleFavCurrent();
  assert.equal(body.episode_count, 1000);
  assert.equal(body.episodes, undefined);
  assert.ok(JSON.stringify(body).length < 1024);
});

test('fullscreen Escape preserves theater and select keys do not switch episodes', () => {
  const listeners = {};
  let exits = 0;
  const doc = { documentElement: { classList: { add() {} } }, fullscreenElement: {}, exitFullscreen: async () => { exits++; } };
  const state = client(async () => response([]), { document: doc, window: { addEventListener: (name, fn) => { listeners[name] = fn; } } });
  state.mountForTest(); state.viewMode.value = 'theater';
  listeners.keydown({ target: { tagName: 'DIV' }, code: 'Escape', key: 'Escape' });
  assert.equal(exits, 1); assert.equal(state.viewMode.value, 'theater');
  state.activeEpisodeIndex.value = 1;
  state.activeEpisodes.value = [{ vid_index: 1 }, { vid_index: 2 }];
  listeners.keydown({ target: { tagName: 'SELECT' }, code: 'ArrowDown', key: 'ArrowDown' });
  assert.equal(state.activeEpisodeIndex.value, 1);
});

test('volume adjustment clears mute and resume hydrates only recorded watched episodes', async () => {
  const state = client(async () => response({ series_id: '1', episodes: [{ vid: '1', vid_index: 1 }], saved_progress: { watched_indexes: [1, 3], episode_index: 1 } }));
  await state.openTheater({ series_id: '1' });
  assert.equal(state.isEpisodeWatched(1), true); assert.equal(state.isEpisodeWatched(2), false);
  state.videoEl.value = { volume: 0, muted: true };
  state.volume.value = 0.5;
  state.changeVolume();
  assert.equal(state.videoEl.value.muted, false);
  assert.equal(state.isMuted.value, false);
  assert.equal(state.isBuffering.value, true);
});

test('scrubbing clamps positions and ignores playback time updates while dragging', () => {
  const state = client(async () => response([]));
  state.duration.value = 100;
  state.videoEl.value = { currentTime: 10 };
  state.startScrubbing({ target: {} });
  state.seekFromSlider({ target: { value: 150 } });
  assert.equal(state.videoEl.value.currentTime, 100);
  state.videoEl.value.currentTime = 30;
  state.onTimeUpdate();
  assert.equal(state.currentTime.value, 100);
  state.finishScrubbing();
  assert.equal(state.isScrubbing.value, false);
});

test('shortcuts work when focus is on buttons and range inputs, and ignore text inputs', () => {
  const listeners = {};
  let paused = true;
  let blurred = 0;
  let prevented = 0;
  const prevent = () => { prevented++; };
  const blur = () => { blurred++; };
  const video = {
    get paused() { return paused; },
    play: async () => { paused = false; },
    pause: () => { paused = true; },
    currentTime: 20
  };
  const state = client(async () => response([]), { window: { addEventListener: (name, fn) => { listeners[name] = fn; } } });
  state.mountForTest();
  state.viewMode.value = 'theater';
  state.videoEl.value = video;
  state.duration.value = 100;
  state.activeEpisodeIndex.value = 1;
  state.activeEpisodes.value = [{ vid_index: 1 }, { vid_index: 2 }, { vid_index: 3 }];

  // 1. When focus is on a button (e.g. Pause, Fullscreen), Space toggles play and prevents button activation
  listeners.keydown({ target: { tagName: 'BUTTON', blur }, code: 'Space', key: ' ', preventDefault: prevent });
  assert.equal(paused, false);
  assert.equal(prevented, 1);
  assert.equal(blurred, 1);

  // 2. ArrowDown / PageDown switches episode even if button is focused
  listeners.keydown({ target: { tagName: 'BUTTON', blur }, code: 'ArrowDown', key: 'ArrowDown', preventDefault: prevent });
  assert.equal(state.activeEpisodeIndex.value, 2);

  listeners.keydown({ target: { tagName: 'BUTTON', blur }, code: 'PageDown', key: 'PageDown', preventDefault: prevent });
  assert.equal(state.activeEpisodeIndex.value, 3);

  // 3. ArrowUp / PageUp switches to previous episode
  listeners.keydown({ target: { tagName: 'BUTTON', blur }, code: 'PageUp', key: 'PageUp', preventDefault: prevent });
  assert.equal(state.activeEpisodeIndex.value, 2);

  listeners.keydown({ target: { tagName: 'BUTTON', blur }, code: 'ArrowUp', key: 'ArrowUp', preventDefault: prevent });
  assert.equal(state.activeEpisodeIndex.value, 1);

  // 4. ArrowLeft / ArrowRight seeks video (+5s from 0 after episode switch)
  state.duration.value = 100;
  listeners.keydown({ target: { tagName: 'BUTTON', blur }, code: 'ArrowRight', key: 'ArrowRight', preventDefault: prevent });
  assert.equal(video.currentTime, 5);

  listeners.keydown({ target: { tagName: 'BUTTON', blur }, code: 'ArrowLeft', key: 'ArrowLeft', preventDefault: prevent });
  assert.equal(video.currentTime, 0);

  // 5. When focus is on a range slider (progress bar), Space toggles play
  listeners.keydown({ target: { tagName: 'INPUT', type: 'range', blur }, code: 'Space', key: ' ', preventDefault: prevent });
  assert.equal(paused, true);

  // 6. Pressing J toggles sidebarOpen
  assert.equal(state.sidebarOpen.value, true);
  listeners.keydown({ target: { tagName: 'BUTTON', blur }, code: 'KeyJ', key: 'j', preventDefault: prevent });
  assert.equal(state.sidebarOpen.value, false);
  listeners.keydown({ target: { tagName: 'BUTTON', blur }, code: 'KeyJ', key: 'J', preventDefault: prevent });
  assert.equal(state.sidebarOpen.value, true);

  // 7. When typing in a text input (e.g. search box), shortcuts are ignored
  listeners.keydown({ target: { tagName: 'INPUT', type: 'text' }, code: 'Space', key: ' ', preventDefault: prevent });
  assert.equal(paused, true); // not toggled
});

test('clicking controls blurs them and maintains focus on .player-container', () => {
  let focused = null;
  const container = {
    focus() { focused = container; }
  };
  const docListeners = {};
  const doc = {
    documentElement: { classList: { add() {} } },
    querySelector(selector) {
      if (selector === '.player-container') return container;
      return null;
    },
    addEventListener(name, fn) { docListeners[name] = fn; },
    removeEventListener() {}
  };
  const state = client(async () => response([]), {
    document: doc,
    window: { addEventListener() {}, removeEventListener() {} }
  });
  state.mountForTest();
  state.viewMode.value = 'theater';

  // Initially keep focus on player container
  state.keepPlayerFocus();
  assert.equal(focused, container);

  // When a button gets focusin, it should blur and restore container focus
  let buttonBlurred = false;
  const button = {
    tagName: 'BUTTON',
    blur() { buttonBlurred = true; },
    closest(sel) { return sel === 'button' ? button : null; }
  };
  focused = null;
  docListeners.focusin?.({ target: button });
  assert.equal(buttonBlurred, true);
  assert.equal(focused, container);

  // When a range slider gets focusin, it should blur and restore container focus
  let rangeBlurred = false;
  const range = {
    tagName: 'INPUT',
    type: 'range',
    blur() { rangeBlurred = true; }
  };
  focused = null;
  docListeners.focusin?.({ target: range });
  assert.equal(rangeBlurred, true);
  assert.equal(focused, container);
});

test('actor tab navigation, paging, profile modal and opening drama works', async () => {
  const requests = [];
  const state = client(async (url) => {
    requests.push(url);
    if (url.startsWith('/api/actors/ranking')) {
      return response({
        success: true,
        rank_date: '2026-10-29',
        has_more: true,
        actors: [
          { actor_id: '7123456789', name: '张三', rank: 1, score: '1000万人气' },
          { actor_id: '7123456790', name: '李四', rank: 2, score: '800万人气' }
        ]
      });
    }
    if (url.startsWith('/api/actors/7123456789/works')) {
      return response({
        success: true,
        works: [
          { series_id: 'series-101', series_title: '热血短剧', cover: 'https://img.test/cover.jpg' }
        ]
      });
    }
    if (url.startsWith('/api/actors/7123456789')) {
      return response({
        success: true,
        actor: {
          actor_id: '7123456789',
          name: '张三',
          intro: '青年演员',
          related_actors: [{ actor_id: '7123456799', name: '王五' }]
        }
      });
    }
    if (url.startsWith('/api/series/series-101')) {
      return response({
        series_id: 'series-101',
        series_title: '热血短剧',
        episodes: [{ vid: 'v101', vid_index: 1, title: '第1集' }]
      });
    }
    return response({ results: [], hasMore: false });
  });

  // 1. switchTab('actors')
  state.switchTab('actors');
  assert.equal(state.currentTab.value, 'actors');
  assert.equal(state.actorPage.value, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests[0], '/api/actors/ranking?page=1');
  assert.equal(state.actors.value.length, 2);
  assert.equal(state.actorRankDate.value, '2026-10-29');
  assert.equal(state.actorHasMore.value, true);

  // 2. changeActorPage(1)
  state.changeActorPage(1);
  assert.equal(state.actorPage.value, 2);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests[1], '/api/actors/ranking?page=2');

  // 3. openActorDetail
  const openPromise = state.openActorDetail(state.actors.value[0]);
  assert.equal(state.activeActor.value.name, '张三');
  assert.equal(state.loadingActorWorks.value, true);
  await openPromise;
  assert.equal(state.loadingActorWorks.value, false);
  assert.equal(state.activeActorDetail.value.intro, '青年演员');
  assert.equal(state.actorWorks.value.length, 1);
  assert.equal(state.actorWorks.value[0].series_title, '热血短剧');

  // 4. playActorWork transitions into theater and closes modal
  await state.playActorWork(state.actorWorks.value[0]);
  assert.equal(state.activeActor.value, null);
  assert.equal(state.viewMode.value, 'theater');
  assert.equal(state.activeSeries.value.series_id, 'series-101');

  // 5. Escape closes actor detail if open
  const listeners = {};
  const doc = { documentElement: { classList: { add() {} } } };
  const stateWithKeys = client(async () => response([]), {
    document: doc,
    window: { addEventListener: (name, fn) => { listeners[name] = fn; } }
  });
  stateWithKeys.mountForTest();
  stateWithKeys.activeActor.value = { actor_id: '7123456799', name: '王五' };
  let prevented = false;
  listeners.keydown({
    target: { tagName: 'DIV' },
    code: 'Escape',
    key: 'Escape',
    preventDefault: () => { prevented = true; }
  });
  assert.equal(prevented, true);
  assert.equal(stateWithKeys.activeActor.value, null);
});

test('switching actors discards stale responses to prevent overwriting active actor', async () => {
  const pendingRequests = new Map(); // url -> resolve
  const state = client(url => new Promise(resolve => {
    pendingRequests.set(url, resolve);
  }));

  // 1. Open Actor A
  const promiseA = state.openActorDetail({ actor_id: '1001', name: '演员A' });
  assert.equal(state.activeActor.value.name, '演员A');

  // 2. Immediately switch to Actor B before A responds
  const promiseB = state.openActorDetail({ actor_id: '1002', name: '演员B' });
  assert.equal(state.activeActor.value.name, '演员B');

  // 3. Resolve B's requests first
  pendingRequests.get('/api/actors/1002')(response({
    success: true,
    actor: { actor_id: '1002', name: '演员B', intro: 'B的真实简介' }
  }));
  pendingRequests.get('/api/actors/1002/works?count=20&offset=0')(response({
    success: true,
    works: [{ series_id: 'b-series', series_title: 'B的作品' }],
    total_count: 1
  }));
  await promiseB;

  assert.equal(state.activeActor.value.name, '演员B');
  assert.equal(state.activeActorDetail.value.name, '演员B');
  assert.equal(state.activeActorDetail.value.intro, 'B的真实简介');
  assert.equal(state.actorWorks.value[0].series_title, 'B的作品');

  // 4. Now let A's slow requests arrive late
  pendingRequests.get('/api/actors/1001')(response({
    success: true,
    actor: { actor_id: '1001', name: '演员A', intro: 'A的迟到简介' }
  }));
  pendingRequests.get('/api/actors/1001/works?count=20&offset=0')(response({
    success: true,
    works: [{ series_id: 'a-series', series_title: 'A的作品' }],
    total_count: 1
  }));
  await promiseA;

  // 5. Must NOT be overwritten by A!
  assert.equal(state.activeActor.value.name, '演员B');
  assert.equal(state.activeActorDetail.value.name, '演员B');
  assert.equal(state.activeActorDetail.value.intro, 'B的真实简介');
  assert.equal(state.actorWorks.value[0].series_title, 'B的作品');
});

test('actor works pagination loads batches and appends without duplicates', async () => {
  const state = client(async (url) => {
    if (url.includes('/api/actors/8888/works?count=20&offset=0')) {
      return response({
        success: true,
        total_count: 3,
        has_more: true,
        works: [
          { series_id: 's1', series_title: '作品1' },
          { series_id: 's2', series_title: '作品2' }
        ]
      });
    }
    if (url.includes('/api/actors/8888/works?count=20&offset=2')) {
      return response({
        success: true,
        total_count: 3,
        has_more: false,
        works: [
          { series_id: 's3', series_title: '作品3' }
        ]
      });
    }
    if (url.startsWith('/api/actors/8888')) {
      return response({
        success: true,
        actor: { actor_id: '8888', name: '多产演员' }
      });
    }
    return response({ results: [] });
  });

  await state.openActorDetail({ actor_id: '8888', name: '多产演员' });
  assert.equal(state.actorWorks.value.length, 2);
  assert.equal(state.actorWorksTotal.value, 3);
  assert.equal(state.actorWorksHasMore.value, true);

  // Load next batch
  await state.loadMoreActorWorks();
  assert.equal(state.actorWorks.value.length, 3);
  assert.equal(state.actorWorks.value[2].series_title, '作品3');
  assert.equal(state.actorWorksHasMore.value, false);
});

test('actor works failure displays error and retry recovers state', async () => {
  let shouldFail = true;
  const state = client(async (url) => {
    if (url.startsWith('/api/actors/9999/works')) {
      if (shouldFail) {
        return { ok: false, status: 502, json: async () => ({ success: false, error: '网络连接超时' }) };
      }
      return response({
        success: true,
        total_count: 1,
        has_more: false,
        works: [{ series_id: 's9', series_title: '重试成功的作品' }]
      });
    }
    return response({
      success: true,
      actor: { actor_id: '9999', name: '重试演员' }
    });
  });

  await state.openActorDetail({ actor_id: '9999', name: '重试演员' });
  assert.equal(state.loadingActorWorks.value, false);
  assert.ok(state.actorWorksError.value.includes('网络连接超时') || state.actorWorksError.value.includes('失败'));
  assert.equal(state.actorWorks.value.length, 0);

  // Retry loading works
  shouldFail = false;
  await state.retryLoadActorWorks();
  assert.equal(state.actorWorksError.value, '');
  assert.equal(state.actorWorks.value.length, 1);
  assert.equal(state.actorWorks.value[0].series_title, '重试成功的作品');
});

test('stale actor ranking responses do not overwrite current page after switching tabs or pages', async () => {
  const pendingRequests = new Map();
  const state = client(url => new Promise(resolve => {
    pendingRequests.set(url, resolve);
  }));

  // 1. Enter actors tab
  state.switchTab('actors');
  assert.equal(state.currentTab.value, 'actors');
  assert.equal(state.actorPage.value, 1);

  // Resolve page 1
  pendingRequests.get('/api/actors/ranking?page=1')(response({
    success: true,
    rank_date: '2026-10-29',
    has_more: true,
    actors: [{ actor_id: '1', name: '第1页演员1', rank: 1 }]
  }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.actors.value[0].name, '第1页演员1');

  // 2. Request page 2
  state.changeActorPage(1);
  assert.equal(state.actorPage.value, 2);
  const p2Resolve = pendingRequests.get('/api/actors/ranking?page=2');
  assert.ok(p2Resolve);

  // 3. While page 2 is pending, switch to 'hot-drama', then return to 'actors'
  state.switchTab('hot-drama');
  assert.equal(state.currentTab.value, 'hot-drama');
  state.switchTab('actors');
  assert.equal(state.currentTab.value, 'actors');
  assert.equal(state.actorPage.value, 1);

  // 4. Resolve the new page 1 request
  const newP1Resolve = pendingRequests.get('/api/actors/ranking?page=1');
  newP1Resolve(response({
    success: true,
    rank_date: '2026-10-29',
    has_more: true,
    actors: [{ actor_id: '1', name: '最新第1页演员', rank: 1 }]
  }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.actors.value[0].name, '最新第1页演员');

  // 5. Now the stale page 2 request finally arrives late!
  p2Resolve(response({
    success: true,
    rank_date: '2026-10-29',
    has_more: true,
    actors: [{ actor_id: '21', name: '迟到的第2页演员', rank: 21 }]
  }));
  await new Promise(resolve => setImmediate(resolve));

  // Must NOT overwrite page 1!
  assert.equal(state.actorPage.value, 1);
  assert.equal(state.actors.value[0].name, '最新第1页演员');
  assert.equal(state.actors.value[0].rank, 1);
});

test('switching actor gender reloads rankings with gender query and discards stale gender responses', async () => {
  const pendingRequests = new Map();
  const state = client(url => new Promise(resolve => {
    pendingRequests.set(url, resolve);
  }));

  state.switchTab('actors');
  assert.equal(state.actorGender.value, 'all');

  // Resolve initial 'all' request
  pendingRequests.get('/api/actors/ranking?page=1')(response({
    success: true,
    rank_date: '2026-10-29',
    has_more: true,
    actors: [{ actor_id: '1', name: '全部演员', rank: 1 }]
  }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.actors.value[0].name, '全部演员');

  // 1. Advance to page 2 of 'all'
  state.changeActorPage(1);
  assert.equal(state.actorPage.value, 2);

  // 2. Switch to 'male' -> must reset actorPage to 1 and request gender=male
  state.switchActorGender('male');
  assert.equal(state.actorGender.value, 'male');
  assert.equal(state.actorPage.value, 1);

  const maleReqKey = '/api/actors/ranking?page=1&limit=20&gender=male';
  const maleResolve = pendingRequests.get(maleReqKey);
  assert.ok(maleResolve, `Should have requested ${maleReqKey}`);

  // 3. While male request is in flight, switch to 'female'
  state.switchActorGender('female');
  assert.equal(state.actorGender.value, 'female');
  assert.equal(state.actorPage.value, 1);

  const femaleReqKey = '/api/actors/ranking?page=1&limit=20&gender=female';
  const femaleResolve = pendingRequests.get(femaleReqKey);
  assert.ok(femaleResolve, `Should have requested ${femaleReqKey}`);

  // 4. Male request finally arrives late!
  maleResolve(response({
    success: true,
    actors: [{ actor_id: 'm1', name: '男演员1', rank: 4 }]
  }));
  await new Promise(resolve => setImmediate(resolve));

  // Must NOT overwrite with male data!
  assert.notEqual(state.actors.value[0]?.name, '男演员1');

  // 5. Female response arrives
  femaleResolve(response({
    success: true,
    actors: [{ actor_id: 'f1', name: '女演员1', rank: 1 }]
  }));
  await new Promise(resolve => setImmediate(resolve));

  // Now active data is female
  assert.equal(state.actors.value[0].name, '女演员1');
  assert.equal(state.actorGender.value, 'female');
});

test('catalog loading failure sets catalogError and retrying clears it', async () => {
  let shouldFail = true;
  const state = client(async () => {
    if (shouldFail) return { ok: false, status: 503, json: async () => ({ error: '服务暂时不可用' }) };
    return response({ results: [{ series_id: '100', series_title: '成功剧目' }], hasMore: false });
  });

  await state.loadCatalog();
  assert.equal(state.currentDramas.value.length, 0);
  assert.match(state.catalogError.value, /加载失败 \(503\)/);

  // Now retry
  shouldFail = false;
  await state.loadCatalog();
  assert.equal(state.catalogError.value, null);
  assert.equal(state.currentDramas.value.length, 1);
  assert.equal(state.currentDramas.value[0].series_id, '100');
});

test('fullscreen auto-hide: controls hide when idle while playing, awaken on interaction, and stay visible when paused or scrubbing', async () => {
  let timerFn = null;
  let timerMs = 0;
  let timerCleared = false;

  const mockSetTimeout = (fn, ms) => {
    timerFn = fn;
    timerMs = ms;
    timerCleared = false;
    return 123;
  };
  const mockClearTimeout = () => {
    timerCleared = true;
    timerFn = null;
  };

  const bodyClasses = new Set();
  const state = client(async () => response([]), {
    setTimeout: mockSetTimeout,
    clearTimeout: mockClearTimeout,
    document: {
      fullscreenElement: null,
      documentElement: { classList: { add() {} } },
      body: {
        classList: {
          add: cls => bodyClasses.add(cls),
          remove: cls => bodyClasses.delete(cls),
          toggle: (cls, val) => {
            if (val) bodyClasses.add(cls);
            else bodyClasses.delete(cls);
          },
          contains: cls => bodyClasses.has(cls)
        }
      },
      addEventListener() {},
      removeEventListener() {}
    }
  });

  // Initially not fullscreen, not playing
  assert.equal(state.isFullscreen.value, false);
  assert.equal(state.isControlsHidden.value, false);
  assert.equal(bodyClasses.has('hide-cursor'), false);

  // 1. Enter fullscreen while playing
  state.isFullscreen.value = true;
  state.isPlaying.value = true;
  state.resetControlsTimer();

  assert.equal(timerMs, 2500, 'Controls timer should be set to 2.5s');
  assert.ok(typeof timerFn === 'function');
  assert.equal(state.isControlsHidden.value, false);
  assert.equal(bodyClasses.has('hide-cursor'), false);

  // Fire the timer -> controls should hide and hide-cursor class added
  timerFn();
  assert.equal(state.isControlsHidden.value, true, 'Controls should hide after timer fires');
  assert.equal(bodyClasses.has('hide-cursor'), true, 'Body must have hide-cursor class');

  // 2. User moves mouse / interacts -> resetControlsTimer awakens controls and restores cursor immediately
  state.resetControlsTimer();
  assert.equal(state.isControlsHidden.value, false, 'Controls should awaken on user interaction');
  assert.equal(bodyClasses.has('hide-cursor'), false, 'hide-cursor must be removed on user interaction');

  // Fire timer again
  state.resetControlsTimer();
  timerFn();
  assert.equal(bodyClasses.has('hide-cursor'), true);

  // Window mouse move also awakens controls
  state.handleWindowMouseMove();
  assert.equal(state.isControlsHidden.value, false);
  assert.equal(bodyClasses.has('hide-cursor'), false);

  // 3. User pauses video -> controls must not hide
  state.onPause();
  assert.equal(state.isControlsHidden.value, false);
  assert.equal(bodyClasses.has('hide-cursor'), false);
  assert.ok(timerCleared, 'Timer should be cleared when paused');

  // Calling resetControlsTimer while paused should not set a timer
  timerFn = null;
  state.resetControlsTimer();
  assert.equal(timerFn, null, 'Should not set hide timer while paused');

  // 4. User starts scrubbing -> controls must not hide
  state.isPlaying.value = true;
  state.startScrubbing({ target: {} });
  assert.equal(state.isScrubbing.value, true);
  state.resetControlsTimer();
  assert.equal(timerFn, null, 'Should not set hide timer while scrubbing');

  // Finish scrubbing -> resets timer
  state.finishScrubbing({});
  assert.equal(state.isScrubbing.value, false);
  assert.equal(timerMs, 2500);

  // 5. Exiting fullscreen clears timer and shows controls
  state.isFullscreen.value = false;
  state.clearControlsTimer();
  assert.ok(timerCleared);
  assert.equal(state.isControlsHidden.value, false);
  assert.equal(bodyClasses.has('hide-cursor'), false);
});

test('theater sidebar toggle button toggles state and updates responsive button UI', () => {
  const state = client(async () => response([]));
  state.mountForTest();
  assert.equal(state.sidebarOpen.value, true);

  // Toggle sidebar
  state.sidebarOpen.value = !state.sidebarOpen.value;
  assert.equal(state.sidebarOpen.value, false);

  // Toggle back
  state.sidebarOpen.value = !state.sidebarOpen.value;
  assert.equal(state.sidebarOpen.value, true);
});

test('index.html layout places favorite button to the left of sidebar-toggle-btn with state icons', () => {
  const path = require('node:path');
  const html = fs.readFileSync(path.resolve(__dirname, '../../src/client/index.html'), 'utf-8');
  assert.ok(html.includes('class="player-actions"'));
  
  const favIndex = html.indexOf('class="fav-action-btn"');
  const toggleIndex = html.indexOf('class="sidebar-toggle-btn"');
  assert.ok(favIndex !== -1 && toggleIndex !== -1, 'Both buttons must exist');
  assert.ok(favIndex < toggleIndex, 'Favorite button must be on the left, sidebar toggle on the right');
  
  assert.ok(html.includes('sidebar-toggle-icon'));
  assert.ok(html.includes("sidebarOpen ? '隐藏侧边栏' : '显示侧边栏'"));
});

test('openDramaDetail opens the sidebar detail tab and closeDramaDetail returns to episodes', () => {
  const state = client(async () => response([]));
  state.mountForTest();
  assert.equal(state.sidebarTab.value, 'episodes');

  state.activeSeries.value = {
    series_id: '123',
    series_title: '测试短剧',
    intro: '这是一部精彩短剧的简介',
    tags: ['都市', '逆袭']
  };
  state.sidebarOpen.value = false;

  // Open drama detail routes to sidebar 3-in-1 detail tab without a redundant modal
  state.openDramaDetail();
  assert.equal(state.sidebarOpen.value, true);
  assert.equal(state.sidebarTab.value, 'detail');
  assert.equal(state.showDramaDetailModal.value, false);

  state.closeDramaDetail();
  assert.equal(state.sidebarTab.value, 'episodes');
});

test('index.html includes 3-in-1 sidebar detail tab with cast section and deduplicated header favorite', () => {
  const path = require('node:path');
  const html = fs.readFileSync(path.resolve(__dirname, '../../src/client/index.html'), 'utf-8');
  assert.ok(!html.includes('class="sidebar-fav-icon-btn"'), 'Duplicate heart icon button in sidebar must be removed');
  assert.ok(!html.includes('class="drama-modal-overlay"'), 'Redundant standalone drama detail modal must be removed');
  assert.ok(html.includes('class="sidebar-detail-panel"'), 'Sidebar detail panel must exist');
  assert.ok(html.includes('drama-cast-section'), 'Cast section in sidebar detail tab must exist');
  assert.ok(html.includes('openActorFromDrama'), 'Clicking cast card must trigger openActorFromDrama');
  assert.ok(html.includes('class="svg-sprite"'), 'Unified linear SVG icon sprite must exist');
});

test('openActorFromDrama opens actor detail modal directly from sidebar cast', async () => {
  const state = client(async (url) => {
    if (url.includes('/api/actors/')) {
      return response({
        success: true,
        actor: {
          actor_id: '7602119348190205246',
          name: '王妈',
          avatar: 'https://example.com/avatar.jpg'
        },
        works: []
      });
    }
    return response([]);
  });
  state.mountForTest();

  state.activeSeries.value = {
    series_id: '123',
    series_title: '测试短剧',
    celebrities: [
      { actor_id: '7602119348190205246', name: '王妈', role: '饰 王妈', avatar: 'https://example.com/avatar.jpg' }
    ]
  };

  state.openDramaDetail();
  assert.equal(state.sidebarTab.value, 'detail');

  state.openActorFromDrama(state.activeSeries.value.celebrities[0]);
  assert.ok(state.activeActor.value, 'Actor modal should open with activeActor set');
  assert.equal(state.activeActor.value.actor_id, '7602119348190205246');
  assert.equal(state.activeActor.value.name, '王妈');
});

test('index.html layout includes header hamburger menu button, dropdown menu, and modals', () => {
  const html = fs.readFileSync(require.resolve('../../src/client/index.html'), 'utf8');
  assert.ok(html.includes('class="header-menu-container"'), 'Header menu container must exist');
  assert.ok(html.includes('class="header-menu-btn"'), 'Header hamburger menu button must exist');
  assert.ok(html.includes('class="header-dropdown-menu"'), 'Dropdown menu must exist');
  assert.ok(html.includes('resetDevice'), 'Reset device menu item must exist');
  assert.ok(html.includes('openShortcutsModal'), 'Shortcuts item must exist');
  assert.ok(html.includes('openLogDir'), 'Open log dir item must exist');
  assert.ok(html.includes('openLogFile'), 'Open log file item must exist');
  assert.ok(html.includes('openAboutModal'), 'About modal item must exist');
  assert.ok(html.includes('shortcuts-modal'), 'Shortcuts modal dialog must exist');
  assert.ok(html.includes('about-modal'), 'About modal dialog must exist');
});

test('app menu toggles and modals open and close correctly', async () => {
  let fetchPostUrl = null;
  const state = client(async (url, opts) => {
    if (opts?.method === 'POST') {
      fetchPostUrl = url;
      return response({ success: true });
    }
    return response([]);
  });

  // 1. Menu toggle
  assert.equal(state.showAppMenu.value, false);
  state.toggleAppMenu();
  assert.equal(state.showAppMenu.value, true);
  state.closeAppMenu();
  assert.equal(state.showAppMenu.value, false);

  // 2. About modal
  state.openAboutModal();
  assert.equal(state.showAboutModal.value, true);
  assert.equal(state.showAppMenu.value, false);
  state.closeAboutModal();
  assert.equal(state.showAboutModal.value, false);

  // 3. Shortcuts modal
  state.openShortcutsModal();
  assert.equal(state.showShortcutsModal.value, true);
  assert.equal(state.showAppMenu.value, false);
  state.closeShortcutsModal();
  assert.equal(state.showShortcutsModal.value, false);

  // 4. Log actions
  await state.openLogDir();
  assert.equal(fetchPostUrl, '/api/system/open-log-dir');
  assert.equal(state.showAppMenu.value, false);

  await state.openLogFile();
  assert.equal(fetchPostUrl, '/api/system/open-log-file');
  assert.equal(state.showAppMenu.value, false);
});

test('resetDevice triggers POST /api/device/reset and updates currentDeviceId', async () => {
  let requestedUrl = null;
  const state = client(async (url, opts) => {
    requestedUrl = url;
    if (url === '/api/device/reset') {
      return response({ success: true, device: { device_id: '999888777' } });
    }
    if (url === '/api/device') {
      return response({ success: true, device_id: '123456789' });
    }
    return response([]);
  });

  state.showAppMenu.value = true;
  await state.resetDevice();
  assert.equal(requestedUrl, '/api/device/reset');
  assert.equal(state.currentDeviceId.value, '999888777');
  assert.equal(state.showAppMenu.value, false);
});

test('onVideoError probes stream endpoint on code 4 and displays device registration failure hint', async () => {
  const probeRequests = [];
  const state = client(async (url, options) => {
    if (url.startsWith('/api/stream/')) {
      probeRequests.push({ url, options });
      return {
        ok: false,
        status: 500,
        json: async () => ({
          code: 'DEVICE_REGISTRATION_FAILED',
          error: '匿名播放设备注册失败（ERR_NETWORK），请稍后重试'
        })
      };
    }
    return response({ results: [] });
  });

  state.activeSeries.value = { series_id: '1', series_title: '测试短剧' };
  state.activeEpisodes.value = [{ vid: 'vid-123', vid_index: 1 }];
  state.activeEpisodeIndex.value = 1;
  state.videoEl.value = {
    error: { code: 4, message: 'MEDIA_ELEMENT_ERROR: Format error' }
  };

  await state.onVideoError();

  assert.equal(probeRequests.length, 1);
  assert.match(probeRequests[0].url, /\/api\/stream\/vid-123/);
  assert.equal(probeRequests[0].options?.headers?.Range, 'bytes=0-0');
  assert.match(state.videoErrorMessage.value, /播放设备注册受阻（ERR_NETWORK）/);
  assert.match(state.videoErrorMessage.value, /Clash\/去广告规则/);
});

test('onVideoError displays an unsupported ByteVC2 message', async () => {
  const state = client(async url => url.startsWith('/api/stream/')
    ? { ok: false, json: async () => ({ code: 'UNSUPPORTED_BYTEVC2' }) }
    : response({}));
  state.activeSeries.value = { series_id: '1', series_title: '测试短剧' };
  state.activeEpisodes.value = [{ vid: '123', vid_index: 1 }];
  state.activeEpisodeIndex.value = 1;
  state.videoEl.value = { error: { code: 4, message: 'Format error' } };
  await state.onVideoError();
  assert.equal(state.videoErrorMessage.value, '本集使用 ByteVC2 编码，当前播放器暂不支持');
});

test('onVideoError guides user to regenerate device ID when upstream returns EMPTY_RESPONSE', async () => {
  const state = client(async url => url.startsWith('/api/stream/')
    ? { ok: false, status: 500, json: async () => ({ code: 'EMPTY_RESPONSE', error: 'App 接口返回空响应，可能是签名或设备鉴权问题' }) }
    : response({}));
  state.activeSeries.value = { series_id: '1', series_title: '测试短剧' };
  state.activeEpisodes.value = [{ vid: '123', vid_index: 1 }];
  state.activeEpisodeIndex.value = 1;
  state.videoEl.value = { error: { code: 4, message: 'Format error' } };
  await state.onVideoError();
  assert.match(state.videoErrorMessage.value, /返回空响应/);
  assert.match(state.videoErrorMessage.value, /生成新的设备ID/);
});

test('ByteVC2 progressive playback starts on detection and stops on switching episodes', async () => {
  let started, stopped = 0;
  const state = client(async url => url.startsWith('/api/stream/')
    ? { ok: false, json: async () => ({ code: 'BYTEVC2_PROGRESSIVE', duration: 46 }) }
    : response({}), {
    window: { addEventListener() {}, removeEventListener() {}, Bytevc2Stream: {
      supported: () => true,
      start(video, url, duration) { started = { video, url, duration }; return { stop() { stopped++; } }; }
    } }
  });
  state.activeSeries.value = { series_id: '1', series_title: '测试短剧' };
  state.activeEpisodes.value = [{ vid: '123', vid_index: 1 }, { vid: '456', vid_index: 2 }];
  state.activeEpisodeIndex.value = 1;
  state.videoEl.value = { error: { code: 4 }, play: async () => {}, pause() {} };
  await state.onVideoError();
  assert.match(started.url, /mse=stream/);
  assert.equal(started.duration, 46);
  state.switchEpisode({ vid_index: 2 });
  assert.equal(stopped, 1);
});

test('progressive playback failure falls back to buffered conversion', async () => {
  let fail;
  const state = client(async url => url.startsWith('/api/stream/')
    ? { ok: false, json: async () => ({ code: 'BYTEVC2_PROGRESSIVE', duration: 46 }) }
    : response({}), {
    window: { addEventListener() {}, removeEventListener() {}, Bytevc2Stream: {
      supported: () => true,
      start(_video, _url, _duration, onError) { fail = onError; return { stop() {} }; }
    } }
  });
  state.activeSeries.value = { series_id: '1', series_title: '测试短剧' };
  state.activeEpisodes.value = [{ vid: '123', vid_index: 1 }];
  state.activeEpisodeIndex.value = 1;
  let loaded = 0;
  state.videoEl.value = { error: { code: 4 }, currentTime: 12, load() { loaded++; }, play: async () => {} };
  await state.onVideoError();
  fail(new Error('failed'));
  assert.match(state.videoEl.value.src, /mse=buffered/);
  assert.equal(loaded, 1);
  state.videoEl.value.duration = 46;
  state.onLoadedMetadata();
  assert.equal(state.videoEl.value.currentTime, 12);
  await state.onVideoError();
  assert.match(state.videoErrorMessage.value, /ByteVC2 视频转换或播放失败/);
  assert.equal(loaded, 1, 'a failed fallback must not restart progressive playback');
});

test('onVideoError displays custom stream error when probe reports other server error, and handles code 3', async () => {
  const state = client(async (url) => {
    if (url.startsWith('/api/stream/')) {
      return {
        ok: false,
        status: 500,
        json: async () => ({
          code: 'OTHER_ERROR',
          error: '自定义片源解析失败'
        })
      };
    }
    return response({});
  });

  state.activeSeries.value = { series_id: '1', series_title: '测试短剧' };
  state.activeEpisodes.value = [{ vid: 'vid-456', vid_index: 1 }];
  state.activeEpisodeIndex.value = 1;
  state.videoEl.value = {
    error: { code: 4, message: 'Format error' }
  };

  await state.onVideoError();
  assert.equal(state.videoErrorMessage.value, '自定义片源解析失败；请检查网络或重试切换分集');

  // Code 3 HEVC test
  state.videoEl.value = { error: { code: 3, message: 'Decode error' } };
  await state.onVideoError();
  assert.match(state.videoErrorMessage.value, /HEVC 视频扩展/);
});







test('enabled danmaku loads for each episode and retains display settings', async () => {
  const calls = [];
  const state = client(async url => {
    calls.push(url);
    if (url.startsWith('/api/danmaku/')) return response({ success: true, items: [], total: 0 });
    return response({ series_id: '123456', episodes: [{ vid: '111111', vid_index: 1 }, { vid: '222222', vid_index: 2 }] });
  });
  await state.openTheater({ series_id: '123456' });
  assert.equal(state.danmakuEnabled.value, true);
  assert.equal(state.danmakuRows.value, 3);
  assert.equal(state.danmakuSpeed.value, 'medium');
  state.danmakuRows.value = 5;
  state.danmakuOpacity.value = 0.4;
  state.switchEpisode({ vid_index: 2 });
  assert.ok(calls.some(url => url.startsWith('/api/danmaku/123456/111111')));
  assert.ok(calls.some(url => url.startsWith('/api/danmaku/123456/222222')));
  assert.equal(state.danmakuEnabled.value, true);
  assert.equal(state.danmakuRows.value, 5);
  assert.equal(state.danmakuOpacity.value, 0.4);
});

test('danmaku heat colors use fixed like thresholds', async () => {
  const state = client(async url => url.startsWith('/api/danmaku/')
    ? response({ success: true, items: [{ time: 0, text: 'a', likes: 10 }, { time: 0, text: 'b', likes: 100 }, { time: 0, text: 'c', likes: 500 }] })
    : response({ series_id: '123456', episodes: [{ vid: '111111', vid_index: 1 }] }));
  await state.openTheater({ series_id: '123456' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(new Set([10, 100, 500].map(likes => state.danmakuColor({ likes }))).size, 3);
});

test('danmaku prioritize items accounts for physical length and duration, prioritizing high-likes over blockers', () => {
  const state = client(async () => response([]));
  const { prioritizeDanmakuItems, estimateDanmakuWidth, calculateRequiredGap } = state;

  // 1. 物理长度计算：长文本所需的阻挡时间明显长于短文本
  const shortWidth = estimateDanmakuWidth('短');
  const longWidth = estimateDanmakuWidth('这是一条非常非常长的大段文字用来阻挡屏幕');
  assert.ok(longWidth > shortWidth);

  const shortGap = calculateRequiredGap(shortWidth, shortWidth, 800, 16);
  const longGap = calculateRequiredGap(longWidth, longWidth, 800, 16);
  assert.ok(shortGap < 1.5, `shortGap should be ~1s, got ${shortGap}`);
  assert.ok(longGap > 3.0, `longGap should be >3s, got ${longGap}`);

  // 2. 跨秒时空阻挡测试：
  // 1条长弹幕在 10.0s 进入，因为文本长，需要阻挡该轨道约 3.5s（直到 13.5s 才能容纳新弹幕）。
  // 即使高赞弹幕在 12.0s（不同秒！）才进入，长弹幕的物理长度仍然阻挡了它；
  // 开启高赞优先时，应舍弃 0 赞的长弹幕，保留 12.0s 的高赞弹幕上屏。
  const crossSecondBlock = [
    { time: 10.0, text: '这是一条非常非常长的大段文字用来阻挡屏幕整个轨道三四秒之久', likes: 0 },
    { time: 12.0, text: '高赞核心弹幕', likes: 888 }
  ];
  // 只有 1 行轨道时
  const res1 = prioritizeDanmakuItems(crossSecondBlock, { rows: 1, likesPriority: true });
  assert.equal(res1.length, 1);
  assert.equal(res1[0].text, '高赞核心弹幕');
  assert.equal(res1[0].time, 12.0);

  // 3. 多轨道并发与冲突淘汰测试：
  // 3 条轨道在 10.0s、10.4s、10.8s 分别被 3 条 0 赞长弹幕占满；
  // 随后的 12.0s、12.5s、13.0s 来了 3 条高赞弹幕（点赞分别为 900, 600, 300）；
  // 3 条高赞弹幕均应成功替换 0 赞阻挡弹幕并上屏！
  const multiTrackDense = [
    { time: 10.0, text: '低赞长弹幕一号阻挡', likes: 0 },
    { time: 10.4, text: '低赞长弹幕二号阻挡', likes: 0 },
    { time: 10.8, text: '低赞长弹幕三号阻挡', likes: 0 },
    { time: 12.0, text: '热评第一', likes: 900 },
    { time: 12.5, text: '热评第二', likes: 600 },
    { time: 13.0, text: '热评第三', likes: 300 }
  ];
  const res3 = prioritizeDanmakuItems(multiTrackDense, { rows: 3, likesPriority: true });
  assert.equal(res3.length, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(res3.map(x => x.text))), ['热评第一', '热评第二', '热评第三']);

  // 4. 无冲突时：多条弹幕（即使 0 赞）完全保留
  const spacedOut = [
    { time: 0.0, text: '短一', likes: 0 },
    { time: 5.0, text: '短二', likes: 0 },
    { time: 10.0, text: '短三', likes: 0 }
  ];
  const resSpaced = prioritizeDanmakuItems(spacedOut, { rows: 1, likesPriority: true });
  assert.equal(resSpaced.length, 3);

  // 5. 关闭高赞优先开关时：保留全量原始弹幕
  const disabled = prioritizeDanmakuItems(crossSecondBlock, { rows: 1, likesPriority: false });
  assert.equal(disabled.length, 2);
});

test('danmaku likes priority toggle updates preference and state', async () => {
  const preferencesSaved = [];
  const state = client(async (url, options) => {
    if (url === '/api/preferences' && options?.method === 'POST') {
      preferencesSaved.push(JSON.parse(options.body));
      return response({});
    }
    return response({});
  });
  assert.equal(state.danmakuLikesPriority.value, true);
  state.toggleLikesPriority();
  assert.equal(state.danmakuLikesPriority.value, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(preferencesSaved.at(-1), { danmakuLikesPriority: false });
});

test('danmaku engine receives episode comments and is replaced when switching episodes', async () => {
  const instances = [];
  class FakeDanmaku {
    constructor(options) { this.options = options; instances.push(this); }
    destroy() { this.destroyed = true; }
    resize() {}
    play() { this.playing = true; }
    pause() { this.playing = false; }
    seek() { this.seeked = true; }
  }
  const state = client(async url => url.startsWith('/api/danmaku/')
    ? response({ success: true, items: [{ time: 2, text: url.includes('111111') ? 'first' : 'second', likes: 0 }] })
    : response({ series_id: '123456', episodes: [{ vid: '111111', vid_index: 1 }, { vid: '222222', vid_index: 2 }] }),
  { Danmaku: FakeDanmaku });
  state.videoEl.value = { pause() {}, play() { return Promise.resolve(); } };
  state.danmakuLayer.value = { offsetWidth: 800, offsetHeight: 96 };
  await state.openTheater({ series_id: '123456' });
  await new Promise(resolve => setImmediate(resolve));
  const first = instances.at(-1);
  assert.equal(first.options.comments[0].time, 2);
  assert.equal(first.options.speed, 50);
  state.switchEpisode({ vid_index: 2 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(first.destroyed, true);
  assert.notEqual(instances.at(-1), first);
  assert.equal(instances.at(-1).options.comments.length, 1);
});

test('seekFromSlider and finishScrubbing invoke danmakuEngine seek', async () => {
  let seekCalled = 0;
  class FakeDanmaku {
    constructor(options) { this.options = options; }
    destroy() {}
    resize() {}
    seek() { seekCalled++; }
    play() {}
    pause() {}
  }
  const state = client(async url => url.startsWith('/api/danmaku/')
    ? response({ success: true, items: [{ time: 10, text: 'danmaku', likes: 1 }] })
    : response({ series_id: '123456', episodes: [{ vid: '111111', vid_index: 1 }] }),
  { Danmaku: FakeDanmaku });
  state.danmakuLayer.value = { offsetWidth: 800, offsetHeight: 96 };
  await state.openTheater({ series_id: '123456' });
  state.videoEl.value = { pause() {}, play() { return Promise.resolve(); }, currentTime: 0 };
  state.duration.value = 100;
  await new Promise(resolve => setImmediate(resolve));
  state.seekFromSlider({ target: { value: 25 } });
  assert.equal(state.videoEl.value.currentTime, 25);
  assert.ok(seekCalled >= 1);
  const beforeScrub = seekCalled;
  state.finishScrubbing();
  assert.ok(seekCalled > beforeScrub);
});

test('search history selection searches again and supports removal', async () => {
  const calls = [];
  let stored = [];
  const state = client(async (url, options) => {
    calls.push(url);
    if (url === '/api/search-history' && options?.method === 'POST') {
      const { action, keyword } = JSON.parse(options.body);
      stored = action === 'clear' ? [] : action === 'add' ? [keyword, ...stored.filter(x => x !== keyword)].slice(0, 10) : stored.filter(x => x !== keyword);
      return response(stored);
    }
    return response({ results: [], hasMore: false });
  });
  state.searchKeyword.value = '  月亮  ';
  await state.handleSearch();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.searchHistory.value[0], '月亮');
  state.selectSearchHistory('月亮');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(url => url.startsWith('/api/search?keyword=')).length, 2);
  assert.equal(state.showSearchHistory.value, false);
  state.updateSearchHistory('remove', '月亮');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.searchHistory.value.length, 0);
  assert.equal(stored.length, 0);
});

test('search history controls retain focus in theater without changing player controls', () => {
  const listeners = {};
  let playerFocuses = 0;
  let blurs = 0;
  const player = { focus() { playerFocuses++; } };
  const doc = {
    documentElement: { classList: { add() {} } },
    addEventListener(name, fn) { listeners[name] = fn; },
    querySelector(selector) { return selector === '.player-container' ? player : null; }
  };
  const state = client(async () => response([]), {
    document: doc,
    window: { addEventListener(name, fn) { listeners[name] = fn; } }
  });
  state.mountForTest();
  state.viewMode.value = 'theater';
  const button = inSearch => ({
    tagName: 'BUTTON',
    blur() { blurs++; },
    closest(selector) { return selector === '.search-box' ? (inSearch ? this : null) : selector === 'button' ? this : null; }
  });
  const historyButton = button(true);
  for (const name of ['pointerdown', 'focusin', 'click']) listeners[name]({ target: historyButton });
  assert.equal(blurs, 0);
  assert.equal(playerFocuses, 0);

  const playerButton = button(false);
  for (const name of ['pointerdown', 'focusin', 'click']) listeners[name]({ target: playerButton });
  assert.equal(blurs, 3);
  assert.equal(playerFocuses, 2);
});

test('late preference loading preserves changes made by the user', async () => {
  let finishPreferences;
  const updates = [];
  const state = client((url, options) => {
    if (url === '/api/preferences' && !options) return new Promise(resolve => { finishPreferences = resolve; });
    if (url === '/api/preferences') { updates.push(JSON.parse(options.body)); return Promise.resolve(response({})); }
    return Promise.resolve(response(url === '/api/search-history' ? [] : { results: [] }));
  }, { document: { documentElement: { classList: { add() {} } }, addEventListener() {}, querySelector() { return null; } } });
  state.mountForTest();
  state.selectSpeed('2.0');
  finishPreferences(response({ playbackRate: '0.75', volume: 0.5, danmakuRows: 5 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.playbackRate.value, '2.0');
  assert.equal(state.volume.value, 0.5);
  assert.equal(state.danmakuRows.value, 5);
  assert.equal(updates[0].playbackRate, '2.0');
});

test('prefetch is requested near the end using remaining playback time and includes next_vids', async () => {
  const calls = [];
  const state = client(async (url, options) => {
    calls.push([url, options]);
    if (url.startsWith('/api/series/')) return response({
      series_id: '123',
      episodes: [
        { vid: '111', vid_index: 1 },
        { vid: '222', vid_index: 2 },
        { vid: '333', vid_index: 3 },
        { vid: '444', vid_index: 4 },
        { vid: '555', vid_index: 5 }
      ]
    });
    return response({ success: true, items: [] });
  });
  await state.openTheater({ series_id: '123' });
  state.videoEl.value = { currentTime: 100, playbackRate: 2, buffered: { length: 0 } };
  state.duration.value = 200;
  state.isPlaying.value = true;
  state.onTimeUpdate();
  assert.equal(calls.filter(([url]) => url.startsWith('/api/prefetch/222')).length, 0);
  state.videoEl.value.currentTime = 112;
  state.onTimeUpdate(); state.onTimeUpdate();
  assert.equal(calls.filter(([url, options]) => url === '/api/prefetch/222?next_vids=333%2C444%2C555' && options.method === 'POST').length, 1);
});

test('danmaku settings close on outside pointer interactions but remain open inside', () => {
  const listeners = {};
  const state = client(async () => response([]), {
    document: { documentElement: { classList: { add() {} } }, addEventListener(name, fn) { listeners[name] = fn; }, removeEventListener() {} },
    window: { addEventListener() {}, removeEventListener() {} }
  });
  state.mountForTest();
  state.viewMode.value = 'theater';
  state.showDanmakuSettings.value = true;
  listeners.pointerdown({ target: { tagName: 'INPUT', type: 'range', closest: selector => selector === '.danmaku-control' ? {} : null } });
  assert.equal(state.showDanmakuSettings.value, true);
  listeners.pointerdown({ target: { tagName: 'INPUT', type: 'text', closest: () => null } });
  assert.equal(state.showDanmakuSettings.value, false);
  state.showDanmakuSettings.value = true;
  listeners.pointerdown({ target: { tagName: 'BUTTON', closest: () => null } });
  assert.equal(state.showDanmakuSettings.value, false);
});

test('currentStreamUrl includes next_vid and next_vids from upcoming episodes', async () => {
  const state = client(async () => response({}));
  state.activeEpisodes.value = [
    { vid: '101', vid_index: 1 },
    { vid: '102', vid_index: 2 },
    { vid: '103', vid_index: 3 },
    { vid: '104', vid_index: 4 }
  ];
  state.activeEpisodeIndex.value = 1;
  assert.equal(state.currentStreamUrl.value, '/api/stream/101?next_vid=102&next_vids=102%2C103%2C104');

  state.activeEpisodeIndex.value = 2;
  assert.equal(state.currentStreamUrl.value, '/api/stream/102?next_vid=103&next_vids=103%2C104');

  state.activeEpisodeIndex.value = 3;
  assert.equal(state.currentStreamUrl.value, '/api/stream/103?next_vid=104');

  state.activeEpisodeIndex.value = 4;
  assert.equal(state.currentStreamUrl.value, '/api/stream/104');
});

test('retryCurrentEpisode increments streamRefreshTick and attaches refresh=1, switchEpisode resets it', async () => {
  const state = client(async () => response({}));
  state.activeEpisodes.value = [
    { vid: '101', vid_index: 1 },
    { vid: '102', vid_index: 2 }
  ];
  state.activeEpisodeIndex.value = 1;
  assert.equal(state.currentStreamUrl.value, '/api/stream/101?next_vid=102');

  state.retryCurrentEpisode();
  assert.match(state.currentStreamUrl.value, /refresh=1/);

  state.switchEpisode(state.activeEpisodes.value[1]);
  assert.equal(state.currentStreamUrl.value, '/api/stream/102');
  assert.ok(!state.currentStreamUrl.value.includes('refresh=1'));
});

test('video error handler provides specific guidance for MediaError code 2 stream read failures', () => {
  const state = client(async () => response({}));
  state.videoEl.value = {
    error: {
      code: 2,
      message: 'MEDIA_ELEMENT_ERROR: Format error'
    }
  };
  state.onVideoError();
  assert.equal(state.videoErrorMessage.value, '视频流读取中断（网络或取流异常）；请点击“重试本集”或切换分集');
});

test('parseSeasonInfo correctly parses Chinese, Arabic numbers, suffixes and brackets', () => {
  const state = client(async () => response({}));
  const p1 = state.parseSeasonInfo('万妖图录传第一季');
  assert.equal(p1.baseTitle, '万妖图录传');
  assert.equal(p1.seasonNum, 1);
  assert.equal(p1.seasonLabel, '第1季');
  assert.equal(p1.isExplicit, true);

  const p14 = state.parseSeasonInfo('万妖图录传第十四季');
  assert.equal(p14.baseTitle, '万妖图录传');
  assert.equal(p14.seasonNum, 14);
  assert.equal(p14.seasonLabel, '第14季');

  const p2 = state.parseSeasonInfo('全球死考：刚下刑场你让我去考试二季');
  assert.equal(p2.baseTitle, '全球死考：刚下刑场你让我去考试');
  assert.equal(p2.seasonNum, 2);

  const p3 = state.parseSeasonInfo('持械入宋 第3部');
  assert.equal(p3.baseTitle, '持械入宋');
  assert.equal(p3.seasonNum, 3);

  const pPlain = state.parseSeasonInfo('万妖图录传');
  assert.equal(pPlain.baseTitle, '万妖图录传');
  assert.equal(pPlain.seasonNum, 1);
  assert.equal(pPlain.isExplicit, false);

  const pSeason = state.parseSeasonInfo('大唐荣耀 (Season 5)');
  assert.equal(pSeason.baseTitle, '大唐荣耀');
  assert.equal(pSeason.seasonNum, 5);

  const pColon = state.parseSeasonInfo('持械入宋：第四季');
  assert.equal(pColon.baseTitle, '持械入宋');
  assert.equal(pColon.seasonNum, 4);

  const pAsciiColon = state.parseSeasonInfo('持械入宋: 第四季');
  assert.equal(pAsciiColon.baseTitle, '持械入宋');
  assert.equal(pAsciiColon.seasonNum, 4);
});

test('fetchRelatedSeasons retrieves all seasons, deduplicates and sorts ascending 1 to N', async () => {
  const searchResultsPage1 = [
    { series_id: '10', series_title: '万妖图录传第十季', total: 80 },
    { series_id: '1', series_title: '万妖图录传第一季', total: 80 },
    { series_id: '14', series_title: '万妖图录传第十四季', total: 80 },
    { series_id: '2', series_title: '万妖图录传第二季', total: 80 },
    { series_id: '3', series_title: '万妖图录传第三季', total: 80 },
    { series_id: '4', series_title: '万妖图录传第四季', total: 80 },
    { series_id: '5', series_title: '万妖图录传第五季', total: 80 },
    { series_id: '6', series_title: '万妖图录传第六季', total: 80 },
    { series_id: '7', series_title: '万妖图录传第七季', total: 80 },
    { series_id: '8', series_title: '万妖图录传第八季', total: 80 }
  ];
  const searchResultsPage2 = [
    { series_id: '8', series_title: '万妖图录传第八季', total: 80 }, // Duplicate from upstream
    { series_id: '9', series_title: '万妖图录传第九季', total: 80 },
    { series_id: '11', series_title: '万妖图录传第十一季', total: 80 },
    { series_id: '12', series_title: '万妖图录传第十二季', total: 80 },
    { series_id: '13', series_title: '万妖图录传第十三季', total: 80 },
    { series_id: '999', series_title: '无关的短剧', total: 50 } // Should be filtered out
  ];

  const state = client(async (url) => {
    if (url.includes('page=1')) return response({ results: searchResultsPage1, hasMore: true });
    if (url.includes('page=2')) return response({ results: searchResultsPage2, hasMore: false });
    if (url.startsWith('/api/series/')) {
      const id = url.split('/').pop();
      return response({
        series_id: id,
        series_title: '万妖图录传第' + id + '季',
        episodes: [{ vid: id + '_1', vid_index: 1 }]
      });
    }
    return response({});
  });

  await state.openTheater({ series_id: '1', series_title: '万妖图录传第一季' });
  await state.fetchRelatedSeasons(state.activeSeries.value);

  assert.equal(state.seriesBaseTitle.value, '万妖图录传');
  assert.equal(state.relatedSeasons.value.length, 14);

  // Assert strictly ascending sorted order: Season 1 to Season 14
  for (let i = 0; i < 14; i++) {
    assert.equal(state.relatedSeasons.value[i].seasonNum, i + 1);
  }
});

test('selectSeason switches active drama in theater, closes modal and resets sidebar tab', async () => {
  let theaterOpenedWith = null;
  const state = client(async (url) => {
    if (url.startsWith('/api/series/')) {
      const id = url.split('/').pop();
      theaterOpenedWith = id;
      return response({
        series_id: id,
        series_title: '剧集第' + id + '季',
        episodes: [{ vid: id + '_1', vid_index: 1 }]
      });
    }
    return response({ results: [] });
  });

  state.activeSeries.value = { series_id: '1' };
  state.showSeasonsModal.value = true;
  state.sidebarTab.value = 'seasons';

  await state.selectSeason({ series_id: '2', series_title: '剧集第二季' });

  assert.equal(theaterOpenedWith, '2');
  assert.equal(state.showSeasonsModal.value, false);
  assert.equal(state.sidebarTab.value, 'episodes');
});

test('searchSeriesGlobally closes modal, exits theater and initiates search', async () => {
  let searchHandled = false;
  const state = client(async (url) => {
    if (url.startsWith('/api/search')) {
      searchHandled = true;
      return response({ results: [] });
    }
    return response({});
  });

  state.viewMode.value = 'theater';
  state.showSeasonsModal.value = true;
  state.seriesBaseTitle.value = '万妖图录传';

  state.searchSeriesGlobally('万妖图录传');

  assert.equal(state.showSeasonsModal.value, false);
  assert.equal(state.viewMode.value, 'catalog');
  assert.equal(state.searchKeyword.value, '万妖图录传');
  assert.equal(state.currentTab.value, 'search');
});

test('copyDramaTitle copies title to clipboard and gives feedback', async () => {
  let clipboardText = '';
  const state = client(async () => response({}), {
    navigator: {
      userAgent: '',
      clipboard: {
        writeText: async (t) => { clipboardText = t; }
      }
    }
  });

  state.activeSeries.value = { series_title: '万妖图录传第一季' };
  await state.copyDramaTitle();

  assert.equal(clipboardText, '万妖图录传第一季');
  assert.equal(state.titleCopied.value, true);
});

test('index.html and app.css include multi-season navigation and text selection styles', () => {
  const path = require('node:path');
  const html = fs.readFileSync(path.resolve(__dirname, '../../src/client/index.html'), 'utf-8');
  const css = fs.readFileSync(path.resolve(__dirname, '../../src/client/css/app.css'), 'utf-8');

  // Verify 3-in-1 sidebar tabs (episodes / seasons / detail) with unified SVG icons
  assert.ok(html.includes('sidebar-view-tabs'), 'sidebar-view-tabs must be present');
  assert.ok(html.includes('sidebar-seasons-panel'), 'sidebar-seasons-panel must be present');
  assert.ok(html.includes('sidebar-detail-panel'), 'sidebar-detail-panel must be present');
  assert.ok(html.includes('#ic-layers'), 'Linear SVG layers icon must be used for seasons');
  assert.ok(html.includes('系列全季'), 'Label must include 系列全季');

  // Verify copy title button in sidebar detail panel
  assert.ok(html.includes('modal-copy-btn'), 'modal-copy-btn must be present');
  assert.ok(html.includes('copyDramaTitle'), 'copyDramaTitle method must be bound');

  // Verify full seasons modal dialog and elegant playing tag
  assert.ok(html.includes('seasons-modal'), 'seasons-modal must be present');
  assert.ok(html.includes('showSeasonsModal'), 'showSeasonsModal state must control modal');
  assert.ok(html.includes('season-playing-tag'), 'season-playing-tag badge must be present');
  assert.ok(html.includes('playing-bars'), 'Audio equalizer playing bars must be present');

  // Verify CSS enables text selection for sidebar detail panel and modals
  assert.ok(css.includes('user-select: text'), 'app.css must allow text selection');
  assert.ok(css.includes('.sidebar-detail-panel'), 'sidebar-detail-panel must be styled for selectable text');
  assert.ok(css.includes('.seasons-modal'), 'seasons-modal styles must exist');
  assert.ok(css.includes('.season-playing-tag'), 'season-playing-tag styling must exist');
});

test('video resolution badge reflects loaded metadata dimensions and keyboard-hints are removed', () => {
  const path = require('node:path');
  const html = fs.readFileSync(path.resolve(__dirname, '../../src/client/index.html'), 'utf-8');
  const css = fs.readFileSync(path.resolve(__dirname, '../../src/client/css/app.css'), 'utf-8');

  // Verify keyboard-hints bar is removed
  assert.ok(!html.includes('class="keyboard-hints"'), 'keyboard-hints bar should be removed from index.html');

  // Verify resolution badge is in index.html and app.css
  assert.ok(html.includes('class="resolution-badge"'), 'resolution-badge should be present in index.html');
  assert.ok(css.includes('.resolution-badge'), '.resolution-badge styling should be in app.css');

  // Verify client resolution logic
  const state = client(async () => response({}));
  assert.equal(state.videoResolution.value.width, 0);
  assert.equal(state.resolutionText.value, '');

  state.videoEl.value = { videoWidth: 1080, videoHeight: 1920, duration: 100, volume: 1, pause() {} };
  state.onLoadedMetadata();
  assert.equal(state.videoResolution.value.width, 1080);
  assert.equal(state.videoResolution.value.height, 1920);
  assert.equal(state.resolutionText.value, '1080p');
  assert.ok(state.resolutionTitle.value.includes('1080 × 1920 (1080p)'));

  // Test horizontal 720p
  state.videoEl.value = { videoWidth: 1280, videoHeight: 720, pause() {} };
  state.onCanPlay();
  assert.equal(state.resolutionText.value, '720p');

  // Test 4K
  state.videoEl.value = { videoWidth: 3840, videoHeight: 2160, pause() {} };
  state.onCanPlay();
  assert.equal(state.resolutionText.value, '4K');

  // Test leaving theater resets resolution
  state.closeTheater();
  assert.equal(state.videoResolution.value.width, 0);
  assert.equal(state.resolutionText.value, '');
});

test('client detects unsupported HEVC pre-flight and appends hevc=0 to stream and prefetch URLs', async () => {
  const requests = [];
  const state = client(async url => {
    requests.push(url);
    return response({});
  }, {
    document: {
      documentElement: { classList: { add() {} } },
      createElement: tag => tag === 'video' ? { canPlayType: () => '' } : {}
    }
  });
  assert.equal(state.hevcSupported.value, false);
  state.activeEpisodes.value = [
    { vid: '101', vid_index: 1 },
    { vid: '102', vid_index: 2 },
    { vid: '103', vid_index: 3 }
  ];
  state.activeEpisodeIndex.value = 1;
  assert.match(state.currentStreamUrl.value, /[?&]hevc=0(?:&|$)/);

  state.isPlaying.value = true;
  state.duration.value = 60;
  state.videoEl.value = { currentTime: 40, playbackRate: 1, buffered: { length: 0 } };
  state.onTimeUpdate();
  assert.ok(requests.some(u => u.includes('/api/prefetch/102') && u.includes('hevc=0')));
});

test('client falls back to hevc=0 when runtime onCanPlay reports 0x0 video dimensions', () => {
  const state = client(async () => response({}), {
    document: {
      documentElement: { classList: { add() {} } },
      createElement: tag => tag === 'video' ? { canPlayType: () => 'probably' } : {}
    }
  });
  assert.equal(state.hevcSupported.value, true);
  state.activeEpisodes.value = [{ vid: '7705413806972734488', vid_index: 3 }];
  state.activeEpisodeIndex.value = 3;
  assert.doesNotMatch(state.currentStreamUrl.value, /hevc=0/);

  let playCalls = 0;
  state.videoEl.value = {
    videoWidth: 0,
    videoHeight: 0,
    duration: 82.45,
    currentTime: 1.5,
    play: async () => { playCalls++; },
    pause() {}
  };
  state.onCanPlay();
  assert.equal(state.hevcSupported.value, false);
  assert.match(state.currentStreamUrl.value, /hevc=0/);
  assert.equal(playCalls, 1);

  // Calling onCanPlay again with 0x0 after fallback must not loop or re-trigger play
  state.onCanPlay();
  assert.equal(playCalls, 1);
});

test('mini window boots straight into the requested series, episode and position', async () => {
  const requests = [];
  const hostCalls = [];
  const host = {
    openMiniPlayer: async () => ({ ok: true }),
    closeMiniPlayer: async () => ({ ok: true }),
    hideMiniPlayer() {},
    returnToMainWindow: async () => ({ ok: true }),
    setMiniAlwaysOnTop: value => hostCalls.push(['pin', value]),
    setMiniOpacity: value => hostCalls.push(['opacity', value]),
    setMiniProtection: value => hostCalls.push(['protect', value]),
    fitMiniToVideo: (width, height, force) => hostCalls.push(['fit', width, height, Boolean(force)]),
    onMiniPlay: () => () => {},
    onMiniVisibility: () => () => {},
    onOpenDrama: () => () => {}
  };
  const bodyClasses = [];
  const state = client(url => {
    requests.push(url);
    if (url === '/api/preferences') return Promise.resolve(response({}));
    if (url.startsWith('/api/series/1')) {
      return Promise.resolve(response({
        series_id: '1', series_title: '测试短剧', episodes: [{ vid: 'v1', vid_index: 1 }, { vid: 'v2', vid_index: 2 }],
        saved_progress: { episode_index: 1, position_sec: 99 }
      }));
    }
    return Promise.resolve(response({}));
  }, {
    location: { search: '?mini=1&series=1&episode=2&position=5' },
    document: {
      documentElement: { classList: { add() {} } },
      body: { classList: { add: name => bodyClasses.push(name) } },
      addEventListener() {},
      removeEventListener() {}
    },
    window: {
      addEventListener() {},
      removeEventListener() {},
      localStorage: { getItem: () => null, setItem() {} },
      hongguoDesktop: host
    }
  });
  assert.equal(state.isMiniMode, true);
  state.mountForTest();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(bodyClasses.includes('mini-window'));
  assert.equal(state.viewMode.value, 'theater');
  assert.equal(state.activeSeries.value.series_id, '1');
  assert.equal(state.activeEpisodeIndex.value, 2);
  assert.equal(state.danmakuEnabled.value, false);
  assert.deepEqual(hostCalls, [['protect', true], ['opacity', 1], ['pin', true]]);

  let currentTime = 0;
  state.videoEl.value = {
    duration: 60, videoWidth: 1080, videoHeight: 1920, volume: 1, muted: false, playbackRate: 1,
    get currentTime() { return currentTime; },
    set currentTime(value) { currentTime = value; },
    pause() {}, play: async () => {}
  };
  state.onLoadedMetadata();
  assert.equal(currentTime, 5);
  assert.deepEqual(hostCalls.at(-1), ['fit', 1080, 1920, false]);
  assert.equal(state.fitMode.value, 'contain');
  assert.ok(requests.some(url => url === '/api/series/1'));
});

test('mini handoff returns the desktop host from the mini window', async () => {
  const calls = [];
  const state = client(async () => response({}), {
    location: { search: '?mini=1&series=9&episode=4&position=12' },
    document: {
      documentElement: { classList: { add() {} } },
      body: { classList: { add() {} } },
      addEventListener() {}, removeEventListener() {}
    },
    window: {
      addEventListener() {}, removeEventListener() {},
      localStorage: { getItem: () => null, setItem() {} },
      hongguoDesktop: {
        setMiniProtection() {}, setMiniOpacity() {}, setMiniAlwaysOnTop() {},
        returnToMainWindow: payload => { calls.push(payload); return Promise.resolve({ ok: true }); },
        closeMiniPlayer: () => Promise.resolve({ ok: true }),
        onMiniPlay: () => () => {}, onMiniVisibility: () => () => {}
      }
    }
  });
  state.activeSeries.value = { series_id: '9', series_title: '小窗测试' };
  state.activeEpisodes.value = [{ vid: 'v4', vid_index: 4 }];
  state.activeEpisodeIndex.value = 4;
  state.currentTime.value = 12.5;
  await state.returnToMainWindow();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].seriesId, '9');
  assert.equal(calls[0].episodeIndex, 4);
  assert.equal(calls[0].positionSec, 12.5);
});

test('account modal polls QR login, syncs manually, logs out, and differentiates periodic vs immediate progress saves', async () => {
  const savedBodies = [];
  let intervalCb = null;
  let pollCalls = 0;
  let syncCalls = [];
  let logoutCalls = 0;
  const state = client(async (url, options = {}) => {
    if (url === '/api/progress') {
      savedBodies.push(JSON.parse(options.body));
      return response({ success: true });
    }
    if (url === '/api/account/status') {
      return response({
        logged_in: pollCalls >= 1,
        user: pollCalls >= 1 ? { user_id: 'u1', name: '手机端同步' } : null,
        expired: false,
        storage_encrypted: true,
        notice: '',
        sync: { syncing: false, last_sync_at: 1700000000000, need_relogin: false, pending_count: 0 },
      });
    }
    if (url === '/api/account/login/qrcode') {
      return response({ success: true, token: 'tok-qr', qrcode: 'data:image/png;base64,AA==' });
    }
    if (url === '/api/account/login/poll') {
      pollCalls++;
      return response({
        success: true,
        status: 'confirmed',
        user: { user_id: 'u1', name: '手机端同步' },
        sync_summary: { pulled_merged: 2, pushed: 1 },
      });
    }
    if (url === '/api/account/sync') {
      syncCalls.push(JSON.parse(options.body));
      return response({
        success: true,
        notice: '同步完成',
        summary: { pulled_merged: 1, pushed: 0 },
        sync: { syncing: false, last_sync_at: 1700000010000, need_relogin: false, pending_count: 0 },
      });
    }
    if (url === '/api/account/logout') {
      logoutCalls++;
      return response({ success: true });
    }
    return response([]);
  }, {
    setInterval(fn) { intervalCb = fn; return 1; },
    setTimeout(fn) {
      if (pollCalls === 0) fn();
      return 2;
    },
  });

  state.mountForTest();
  await new Promise(resolve => setImmediate(resolve));
  await state.openAccountModal();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.showAccountModal.value, true);
  assert.equal(state.accountStatus.value.logged_in, true);
  assert.equal(state.accountButtonLabel.value, '手机端同步');

  await state.triggerAccountSync('manual');
  assert.equal(syncCalls.at(-1).mode, 'manual');

  await state.logoutAccount();
  assert.equal(logoutCalls, 1);
  assert.equal(state.accountStatus.value.logged_in, false);
  state.closeAccountModal();
  assert.equal(state.showAccountModal.value, false);

  // 验证定时上报传 sync_immediate: false，暂停触发传 sync_immediate: true
  state.activeSeries.value = { series_id: '1', series_title: '测试', total: 20 };
  state.activeEpisodes.value = [{ vid: '11', vid_index: 1 }];
  state.activeEpisodeIndex.value = 1;
  state.viewMode.value = 'theater';
  state.isPlaying.value = true;
  state.videoEl.value = { duration: 100, currentTime: 15, paused: false, pause() {}, play: async () => {} };
  state.onLoadedMetadata();
  intervalCb();
  assert.equal(savedBodies.at(-1).sync_immediate, false);
  assert.equal(savedBodies.at(-1).episode_count, 20);

  state.onPause();
  assert.equal(savedBodies.at(-1).sync_immediate, true);
});

test('theater shortcuts ignore modifier keys and open modals; focus is not hijacked while a modal is open', () => {
  const listeners = new Map();
  const docListeners = new Map();
  const state = client(async () => response({}), {
    window: {
      addEventListener(type, fn) { listeners.set(type, fn); },
      removeEventListener() {},
      scrollTo() {},
    },
    document: {
      documentElement: { classList: { add() {} } },
      addEventListener(type, fn) { docListeners.set(type, fn); },
      removeEventListener() {},
      querySelector: () => ({ focus() {} }),
    },
  });
  state.mountForTest();
  state.viewMode.value = 'theater';
  let toggled = 0;
  state.videoEl.value = { paused: true, muted: false, play: async () => { toggled++; }, pause() { toggled++; } };

  const keydown = listeners.get('keydown');
  const focusin = docListeners.get('focusin');

  // Modifier keys (Cmd+M, Ctrl+Space) must NOT trigger theater shortcuts
  let prevented = false;
  keydown({ key: 'm', metaKey: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  assert.equal(state.isMuted.value, false);

  // Open About modal: Space must not toggle play, and focusin must not blur modal buttons
  state.showAboutModal.value = true;
  keydown({ code: 'Space', key: ' ', preventDefault() { prevented = true; } });
  assert.equal(toggled, 0);

  let blurred = false;
  focusin({ target: { tagName: 'BUTTON', blur() { blurred = true; } } });
  assert.equal(blurred, false, 'modal button focus must not be hijacked in theater mode');
});

test('history card deletion, clear all history, unfavorite card, and next-season end prompt work cleanly', async () => {
  const calls = [];
  const state = client(async (url, opts) => {
    calls.push({ url, method: opts?.method || 'GET' });
    return response({ success: true });
  });
  state.currentDramas.value = [
    { series_id: '1001', series_title: '短剧一', cover: 'https://img.example/1.jpg' },
    { series_id: '1002', series_title: '短剧二', cover: 'https://img.example/2.jpg' },
  ];

  // Single history delete
  await state.removeHistoryCard(state.currentDramas.value[0], { stopPropagation() {} });
  assert.deepEqual(calls.at(-1), { url: '/api/history/1001', method: 'DELETE' });
  assert.equal(state.currentDramas.value.length, 1);

  // Clear all history requires two clicks (confirm step)
  await state.clearAllHistory();
  assert.equal(state.confirmClearHistory.value, true);
  assert.equal(state.currentDramas.value.length, 1);
  await state.clearAllHistory();
  assert.deepEqual(calls.at(-1), { url: '/api/history', method: 'DELETE' });
  assert.equal(state.currentDramas.value.length, 0);

  // Unfavorite from favorites grid
  state.currentDramas.value = [{ series_id: '2001', series_title: '收藏剧' }];
  await state.unfavoriteCard(state.currentDramas.value[0], { stopPropagation() {} });
  assert.deepEqual(calls.at(-1), { url: '/api/favorites/toggle', method: 'POST' });
  assert.equal(state.currentDramas.value.length, 0);

  // Multi-season end prompt on final episode
  state.activeSeries.value = { series_id: '3001', series_title: '逆袭 第1季' };
  state.activeEpisodes.value = [{ vid: '11', vid_index: 1 }, { vid: '12', vid_index: 2 }];
  state.activeEpisodeIndex.value = 2;
  state.relatedSeasons.value = [
    { series_id: '3001', series_title: '逆袭 第1季' },
    { series_id: '3002', series_title: '逆袭 第2季' },
  ];
  state.onEnded();
  assert.equal(state.showNextSeasonPrompt.value, true);
  assert.equal(state.nextSeasonCandidate.value.series_id, '3002');
});

test('new theater shortcuts (D, [/], C), Esc closing danmaku panel, and ArrowLeft/Right danmaku seek work properly', () => {
  const listeners = {};
  let danmakuSeeks = 0;
  function FakeDanmaku() {
    this.seek = () => { danmakuSeeks++; };
    this.play = () => {};
    this.pause = () => {};
    this.destroy = () => {};
    this.resize = () => {};
  }
  const state = client(async () => response({ success: true, items: [{ time: 1, text: 'hi', likes: 1 }] }), {
    Danmaku: FakeDanmaku,
    window: { addEventListener: (name, fn) => { listeners[name] = fn; }, removeEventListener() {} }
  });
  state.mountForTest();
  state.viewMode.value = 'theater';
  state.activeSeries.value = { series_id: 's1', series_title: '测试剧' };
  state.activeEpisodes.value = [{ vid: 'v1', vid_index: 1 }];
  state.activeEpisodeIndex.value = 1;
  state.duration.value = 100;
  state.videoEl.value = { currentTime: 20, paused: false, playbackRate: 1, volume: 1, muted: false, pause() {}, play: () => Promise.resolve() };
  state.danmakuLayer.value = { offsetWidth: 800, offsetHeight: 96 };
  state.onPlay();

  // Esc closes open danmaku panel without exiting theater
  state.showDanmakuSettings.value = true;
  let prevented = false;
  listeners.keydown({ target: { tagName: 'DIV' }, code: 'Escape', key: 'Escape', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(state.showDanmakuSettings.value, false);
  assert.equal(state.viewMode.value, 'theater');

  // ArrowLeft / ArrowRight seek video AND sync danmaku engine
  const seeksBefore = danmakuSeeks;
  listeners.keydown({ target: { tagName: 'DIV' }, code: 'ArrowRight', key: 'ArrowRight', preventDefault() {} });
  assert.equal(state.videoEl.value.currentTime, 25);
  assert.equal(danmakuSeeks, seeksBefore + 1);
  assert.equal(state.osdIcon.value, 'forward');

  listeners.keydown({ target: { tagName: 'DIV' }, code: 'ArrowLeft', key: 'ArrowLeft', preventDefault() {} });
  assert.equal(state.videoEl.value.currentTime, 20);
  assert.equal(danmakuSeeks, seeksBefore + 2);
  assert.equal(state.osdIcon.value, 'rewind');

  // [ and ] step playback speed
  assert.equal(state.playbackRate.value, '1.0');
  listeners.keydown({ target: { tagName: 'DIV' }, code: 'BracketRight', key: ']', preventDefault() {} });
  assert.equal(state.playbackRate.value, '1.25');
  assert.equal(state.osdIcon.value, 'speed');
  listeners.keydown({ target: { tagName: 'DIV' }, code: 'BracketLeft', key: '[', preventDefault() {} });
  assert.equal(state.playbackRate.value, '1.0');

  // C toggles fit mode with OSD
  assert.equal(state.fitMode.value, 'contain');
  listeners.keydown({ target: { tagName: 'DIV' }, key: 'c', preventDefault() {} });
  assert.equal(state.fitMode.value, 'cover');
  assert.equal(state.osdIcon.value, 'fit-cover');

  // D toggles danmaku with OSD
  assert.equal(state.danmakuEnabled.value, true);
  listeners.keydown({ target: { tagName: 'DIV' }, key: 'd', preventDefault() {} });
  assert.equal(state.danmakuEnabled.value, false);
  assert.equal(state.osdIcon.value, 'danmaku');
});

test('seamless catalog & actor load-more deduplicates, rolls back page on error, and sets actorError on first-page failure', async () => {
  let failActorPage1 = false;
  let failCatalogPage2 = false;
  const state = client(async url => {
    if (url.startsWith('/api/catalog?category=hot-drama&page=1')) {
      return response({ results: [{ series_id: 'a1' }, { series_id: 'a2' }], hasMore: true });
    }
    if (url.startsWith('/api/catalog?category=hot-drama&page=2')) {
      if (failCatalogPage2) throw new Error('network error');
      return response({ results: [{ series_id: 'a2' }, { series_id: 'a3' }], hasMore: false });
    }
    if (url.startsWith('/api/actors/ranking?page=1')) {
      if (failActorPage1) return response({ success: false, error: '榜单维护中' });
      return response({ success: true, actors: [{ actor_id: 'p1', rank: 1, name: '演员1' }], has_more: true });
    }
    if (url.startsWith('/api/actors/ranking?page=2')) {
      return response({ success: true, actors: [{ actor_id: 'p1', rank: 1, name: '演员1' }, { actor_id: 'p2', rank: 2, name: '演员2' }], has_more: false });
    }
    return response([]);
  });

  state.switchTab('hot-drama');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(Array.from(state.currentDramas.value, d => d.series_id), ['a1', 'a2']);

  // Error on loadMore rolls back currentPage and sets catalogMoreError
  failCatalogPage2 = true;
  await state.loadMoreCatalog();
  assert.equal(state.currentPage.value, 1);
  assert.ok(state.catalogMoreError.value.length > 0);

  // Retry succeeds and appends deduplicated items
  failCatalogPage2 = false;
  await state.loadMoreCatalog();
  assert.equal(state.currentPage.value, 2);
  assert.deepEqual(Array.from(state.currentDramas.value, d => d.series_id), ['a1', 'a2', 'a3']);
  assert.equal(state.hasMore.value, false);

  // Actor ranking first-page error populates actorError
  failActorPage1 = true;
  state.switchTab('actors');
  await new Promise(resolve => setImmediate(resolve));
  assert.match(state.actorError.value, /维护中/);

  // Retry loads page 1 and loadMoreActors appends deduplicated page 2
  failActorPage1 = false;
  await state.loadActorRankings();
  assert.equal(state.actorError.value, '');
  assert.deepEqual(Array.from(state.actors.value, a => a.actor_id), ['p1']);
  await state.loadMoreActors();
  assert.deepEqual(Array.from(state.actors.value, a => a.actor_id), ['p1', 'p2']);
  assert.equal(state.actorHasMore.value, false);
});

test('quick card favorite, continue-watching in-place sync, episode sort/locate, search exit, and fullscreen sidebar auto-collapse work cleanly', async () => {
  const docListeners = {};
  const doc = {
    fullscreenElement: null,
    documentElement: { classList: { add() {} } },
    body: { classList: { toggle() {}, add() {} } },
    addEventListener(name, fn) { docListeners[name] = fn; },
    removeEventListener() {}
  };
  let favToggled = false;
  const state = client(async (url) => {
    if (url === '/api/favorites/toggle') {
      favToggled = !favToggled;
      return response({ is_favorite: favToggled });
    }
    return response({ results: [], hasMore: false });
  }, { document: doc });
  state.mountForTest();

  // Quick card favorite syncs favoriteIds and activeSeries isFavorited
  state.activeSeries.value = { series_id: 's99', series_title: '测试短剧', total: 60 };
  await state.toggleCardFavorite({ series_id: 's99', series_title: '测试短剧', episode_count: 60 }, { stopPropagation() {} });
  assert.equal(state.isDramaFavorited('s99'), true);
  assert.equal(state.isFavorited.value, true);

  // Episode sort & locate syncs currentGroup
  state.activeEpisodes.value = Array.from({ length: 40 }, (_, i) => ({ vid: `v${i + 1}`, vid_index: i + 1 }));
  state.activeEpisodeIndex.value = 35;
  state.currentGroup.value = { start: 1, end: 30 };
  state.locateCurrentEpisode();
  assert.deepEqual({ ...state.currentGroup.value }, { start: 31, end: 40 });
  state.toggleEpisodeSort();
  assert.equal(state.displayedGroupEpisodes.value[0].vid_index, 40);
  assert.equal(state.displayedGroupEpisodes.value.at(-1).vid_index, 31);

  // Continue watching updates in-place on closeTheater without extra fetch
  state.viewMode.value = 'theater';
  state.currentTime.value = 45;
  state.duration.value = 100;
  state.closeTheater();
  assert.equal(state.continueWatchingList.value[0].series_id, 's99');
  assert.equal(state.continueWatchingList.value[0].episode_index, 35);

  // Search clear in search tab returns to previous tab
  state.switchTab('hot-drama');
  state.searchKeyword.value = '战神';
  await state.handleSearch();
  assert.equal(state.currentTab.value, 'search');
  assert.equal(state.activeSearchQuery.value, '战神');
  state.clearSearch();
  assert.equal(state.currentTab.value, 'hot-drama');
  assert.equal(state.activeSearchQuery.value, '');

  // Fullscreen entry auto-collapses sidebar and exit restores prior state
  state.sidebarOpen.value = true;
  doc.fullscreenElement = {};
  docListeners.fullscreenchange();
  assert.equal(state.isFullscreen.value, true);
  assert.equal(state.sidebarOpen.value, false);
  doc.fullscreenElement = null;
  docListeners.fullscreenchange();
  assert.equal(state.isFullscreen.value, false);
  assert.equal(state.sidebarOpen.value, true);

  // Direct switchEpisode with autoPlay: false must not call video.play()
  let playCalls = 0;
  state.videoEl.value = { currentTime: 0, pause() {}, play() { playCalls++; return Promise.resolve(); } };
  state.switchEpisode({ vid: 'v36', vid_index: 36 }, { autoPlay: false });
  assert.equal(playCalls, 0);
});

test('switching episodes via next, prev, or auto-ended does not show center OSD icon', () => {
  const state = client(async () => response({}));
  state.activeSeries.value = { series_id: 's1', series_title: '测试短剧' };
  state.activeEpisodes.value = [
    { vid: 'v1', vid_index: 1 },
    { vid: 'v2', vid_index: 2 },
    { vid: 'v3', vid_index: 3 }
  ];
  state.activeEpisodeIndex.value = 1;
  state.videoEl.value = { currentTime: 0, pause() {}, play: async () => {} };

  state.playNextEpisode();
  assert.equal(state.activeEpisodeIndex.value, 2);
  assert.equal(state.osdMessage.value, '');
  assert.equal(state.osdIcon.value, '');

  state.onEnded();
  assert.equal(state.activeEpisodeIndex.value, 3);
  assert.equal(state.osdMessage.value, '');
  assert.equal(state.osdIcon.value, '');

  state.playPrevEpisode();
  assert.equal(state.activeEpisodeIndex.value, 2);
  assert.equal(state.osdMessage.value, '');
  assert.equal(state.osdIcon.value, '');
});

test('near-end playback preloads next episode in standby slot and swaps seamlessly without buffering', async () => {
  const state = client(async url => {
    if (url.startsWith('/api/series/')) {
      return response({
        series_id: 's-preload',
        series_title: '连播测试剧',
        episodes: [
          { vid: '201', vid_index: 1 },
          { vid: '202', vid_index: 2 },
          { vid: '203', vid_index: 3 }
        ]
      });
    }
    return response({});
  });

  await state.openTheater({ series_id: 's-preload' });
  assert.equal(state.activeVideoSlot.value, 0);
  assert.equal(state.slotSources.value[0], '/api/stream/201?next_vid=202&next_vids=202%2C203');
  assert.equal(state.slotSources.value[1], '');

  let slot0Paused = 0;
  let slot1Played = 0;
  const el0 = {
    currentTime: 20,
    duration: 90,
    playbackRate: 1,
    volume: 1,
    muted: false,
    paused: false,
    readyState: 4,
    buffered: { length: 1, end: () => 90 },
    pause() { slot0Paused++; this.paused = true; },
    play: async () => { this.paused = false; }
  };
  const el1 = {
    currentTime: 0,
    duration: 85,
    videoWidth: 1080,
    videoHeight: 1920,
    playbackRate: 1,
    volume: 1,
    muted: true,
    paused: true,
    readyState: 4,
    buffered: { length: 1, end: () => 25 },
    pause() { this.paused = true; },
    play() { slot1Played++; this.paused = false; return Promise.resolve(); }
  };
  state.setVideoSlotRef(0, el0);
  state.setVideoSlotRef(1, el1);
  state.onLoadedMetadata();
  state.onPlay();

  // Mid-episode (70s remaining): standby slot must stay empty
  state.onTimeUpdate();
  assert.equal(state.slotSources.value[1], '');
  assert.equal(state.preloadedSlotUrl.value, '');

  // Near-end (10s remaining): standby slot starts preloading episode 2
  el0.currentTime = 80;
  state.onTimeUpdate();
  const expectedNextUrl = '/api/stream/202?next_vid=203';
  assert.equal(state.slotSources.value[1], expectedNextUrl);
  assert.equal(state.preloadedSlotUrl.value, expectedNextUrl);
  assert.equal(state.preloadedSlotReady.value, false);

  // Standby finishes buffering -> ready flag set without affecting active playback
  state.onSlotCanPlay(1, { target: el1 });
  assert.equal(state.preloadedSlotReady.value, true);
  assert.equal(state.activeEpisodeIndex.value, 1);

  // Current episode ends -> instant slot swap to preloaded slot 1 with zero buffering flash
  const oldSlot0Key = state.slotKeys.value[0];
  state.volume.value = 0.7;
  state.isMuted.value = false;
  state.playbackRate.value = '1.25';
  state.onSlotEnded(0, { target: el0 });

  assert.equal(state.activeEpisodeIndex.value, 2);
  assert.equal(state.activeVideoSlot.value, 1);
  assert.equal(state.videoEl.value, el1);
  assert.equal(slot0Paused, 1);
  assert.equal(slot1Played, 1);
  assert.equal(state.isBuffering.value, false);
  assert.equal(state.isPlaying.value, true);
  assert.equal(el1.muted, false);
  assert.equal(el1.volume, 0.7);
  assert.equal(el1.playbackRate, 1.25);
  assert.equal(state.duration.value, 85);
  assert.equal(state.videoResolution.value.width, 1080);
  // Old slot 0 is cleared and re-keyed to release memory cleanly
  assert.equal(state.slotSources.value[0], '');
  assert.equal(state.slotKeys.value[0], oldSlot0Key + 1);
});

test('standby preload error fails silently without showing videoErrorMessage or retry-looping', async () => {
  const state = client(async () => response({}));
  state.activeSeries.value = { series_id: 's-err', series_title: '错误隔离测试' };
  state.activeEpisodes.value = [
    { vid: '301', vid_index: 1 },
    { vid: '302', vid_index: 2 }
  ];
  state.activeEpisodeIndex.value = 1;
  state.isPlaying.value = true;
  state.duration.value = 60;
  const el0 = {
    currentTime: 50,
    duration: 60,
    playbackRate: 1,
    buffered: { length: 0 },
    pause() {},
    play: async () => {}
  };
  state.setVideoSlotRef(0, el0);

  // Trigger near-end preload into standby slot 1
  state.onTimeUpdate();
  assert.equal(state.slotSources.value[1], '/api/stream/302');

  // Standby errors (e.g. ByteVC2 409) -> silently cleared, active playback untouched
  state.onSlotError(1, { target: {} });
  assert.equal(state.videoErrorMessage.value, '');
  assert.equal(state.slotSources.value[1], '');
  assert.equal(state.preloadedSlotUrl.value, '');

  // Subsequent timeupdate must NOT retry-loop the same failed URL
  el0.currentTime = 52;
  state.onTimeUpdate();
  assert.equal(state.slotSources.value[1], '');
});

