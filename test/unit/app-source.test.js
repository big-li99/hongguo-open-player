const { test } = require('node:test');
const assert = require('node:assert/strict');
const { gunzipSync } = require('node:zlib');
const { createHash } = require('node:crypto');
const appSource = require('../../src/server/native/app-source');
const { branchV5 } = require('../../src/server/native/v5-sign');

function mockEntry(vid) {
  return {
    video_model: JSON.stringify({
      video_list: [
        {
          definition: '1080p',
          quality: '1080p',
          vtype: 'mp4',
          codec_type: 'bytevc1',
          main_url: `https://qznovelvod.com/video_${vid}.mp4`,
          size: 1000,
          vwidth: 1080,
          vheight: 1920,
          encrypt_info: { encrypt: false }
        }
      ]
    })
  };
}

test('accepts absent encryption metadata but rejects declared encryption without a key', async () => {
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  const model = JSON.parse(mockEntry('30002').video_model);
  delete model.video_list[0].encrypt_info;
  appSource.requestJson = async url => url.includes('register')
    ? { code: 0, device_id_str: '999', install_id_str: '888' }
    : { code: 0, data: { '30002': { video_model: JSON.stringify(model) } } };
  try {
    const result = await appSource.fetchAppPlayUrl('30002');
    assert.equal(result.codec, 'hevc');
    assert.equal(result.contentKey, null);
    for (const encrypt_info of [{ encrypt: true }, {}]) {
      model.video_list[0].encrypt_info = encrypt_info;
      await assert.rejects(appSource.fetchAppPlayUrl('30002', { refresh: true }), { code: 'INVALID_RESPONSE' });
    }
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
  }
});


test('reports ByteVC2 only when no compatible source is available', async () => {
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  const entry = mockEntry('30001');
  const model = JSON.parse(entry.video_model);
  model.video_duration = 46.069;
  const compatible = model.video_list[0];
  compatible.vwidth = 640;
  compatible.vheight = 360;
  const bytevc2 = { ...compatible, codec_type: undefined, video_meta: { codec_type: 'bytevc2' } };
  model.video_list = [bytevc2];
  let requests = 0;
  appSource.requestJson = async url => {
    if (url.includes('register')) return { code: 0, device_id_str: '999', install_id_str: '888' };
    requests++;
    return { code: 0, data: { '30001': { video_model: JSON.stringify(model) } } };
  };
  try {
    await assert.rejects(appSource.fetchAppPlayUrl('30001'), { code: 'UNSUPPORTED_BYTEVC2', message: /ByteVC2/ });
    await assert.rejects(appSource.fetchAppPlayUrl('30001'), { code: 'UNSUPPORTED_BYTEVC2' });
    assert.equal(requests, 1, 'repeated probes reuse the unsupported model');
    const bvc = await appSource.fetchAppPlayUrl('30001', { allowBytevc2: true });
    assert.equal(bvc.codec, 'bytevc2');
    assert.equal(bvc.duration, 46.069);
    assert.equal(requests, 1);
    model.video_list.push(compatible);
    const result = await appSource.fetchAppPlayUrl('30001', { refresh: true, allowBytevc2: true });
    assert.equal(result.codec, 'hevc');
    assert.ok(result.variants.every(variant => variant.codec === 'hevc'));
    await assert.rejects(appSource.fetchAppPlayUrl('30001', { refresh: true, quality: '1080p' }), /满足 1080p/);
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
  }
});


test('fetchAppPlayUrl batches nextVids and caches returned models in entryCache', async () => {
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  const requests = [];

  appSource.requestJson = async (url, options) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999', install_id_str: '888' };
    }
    assert.equal(options.headers['Content-Encoding'], 'gzip');
    // v04.10.03 mobile playback signing: only khronos/helios/medusa are sent.
    assert.ok(options.headers['x-khronos']);
    assert.ok(options.headers['x-helios']);
    assert.ok(options.headers['x-medusa']);
    assert.equal(options.headers['x-ss-stub'], createHash('md5').update(options.data).digest('hex').toUpperCase());
    const parsedUrl = new URL(url);
    assert.equal(parsedUrl.pathname, '/novel/player/multi_video_model/preload/v1');
    assert.equal(parsedUrl.searchParams.get('aid'), '8662');
    assert.equal(parsedUrl.searchParams.get('version_code'), '74532');
    assert.equal(parsedUrl.searchParams.get('version_name'), '7.4.5.32');
    assert.equal(parsedUrl.searchParams.get('device_type'), '25053RT47C');
    assert.equal(parsedUrl.searchParams.get('channel'), 'update_64');
    assert.equal(parsedUrl.searchParams.get('os_version'), '16');
    assert.equal(parsedUrl.searchParams.has('ts'), false);
    assert.ok(options.headers['User-Agent'].includes('74532'));
    assert.ok(options.headers['User-Agent'].includes('25053RT47C'));
    const body = JSON.parse(gunzipSync(options.data));
    assert.equal(body.dr_scene, 'preload');
    assert.equal(body.biz_param.device_level, 1);
    requests.push({ url, body });
    return {
      code: 0,
      data: {
        '10001': mockEntry('10001'),
        '10002': mockEntry('10002'),
        '10003': mockEntry('10003'),
      }
    };
  };

  try {
    const play1 = await appSource.fetchAppPlayUrl('10001', { nextVids: ['10002', '10003', '10004', '10005'] });
    assert.equal(play1.url, 'https://qznovelvod.com/video_10001.mp4');
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].body.mixed_video_id_map['1004'], ['10001', '10002', '10003', '10004']);

    // Calling for 10002 should hit entryCache directly without network request
    const play2 = await appSource.fetchAppPlayUrl('10002');
    assert.equal(play2.url, 'https://qznovelvod.com/video_10002.mp4');
    assert.equal(requests.length, 1, 'Should hit entryCache, no new network request');

    // Calling clearEntryCache for 10002 should evict it
    appSource.clearEntryCache('10002');
    await appSource.fetchAppPlayUrl('10002');
    assert.equal(requests.length, 2, 'Should make request after cache eviction');

    // Calling with refresh=true should bypass cache
    await appSource.fetchAppPlayUrl('10001', { refresh: true });
    assert.equal(requests.length, 3, 'refresh=true should bypass entryCache');
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
  }
});


test('fetchAppPlayUrl retries on EMPTY_RESPONSE from upstream API', async () => {
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  let calls = 0;

  appSource.requestJson = async (url) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999', install_id_str: '888' };
    }
    calls++;
    if (calls === 1) {
      throw Object.assign(new Error('App upstream returned empty response'), { code: 'EMPTY_RESPONSE' });
    }
    return {
      code: 0,
      data: {
        '20001': mockEntry('20001')
      }
    };
  };

  try {
    const play = await appSource.fetchAppPlayUrl('20001');
    assert.equal(play.url, 'https://qznovelvod.com/video_20001.mp4');
    assert.equal(calls, 2);
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
  }
});


test('fetchAppPlayUrl falls back across multi_video_model clusters before falling back to shortplay channel with same device', async () => {
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  const urls = [];

  appSource.requestJson = async (url) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999', install_id_str: '888' };
    }
    urls.push(url);
    if (urls.length <= 12) {
      // All multi_video_model (5) and v5 single (7) clusters fail with EMPTY_RESPONSE for device 999
      throw Object.assign(new Error('App upstream returned empty response'), { code: 'EMPTY_RESPONSE' });
    }
    // Succeeded on shortplay fallback with the same registered device
    return {
      code: 0,
      data: {
        '20002': mockEntry('20002')
      }
    };
  };

  try {
    const play = await appSource.fetchAppPlayUrl('20002');
    assert.equal(play.url, 'https://qznovelvod.com/video_20002.mp4');
    assert.equal(urls.length, 13);
    assert.ok(urls[0].includes('reading.snssdk.com'));
    assert.ok(urls[1].includes('api5-normal-sinfonlinea.fqnovel.com'));
    assert.ok(urls[2].includes('api5-normal-lq.fqnovel.com'));
    assert.ok(urls[3].includes('is.snssdk.com'));
    assert.ok(urls[4].includes('api5-normal-hl.fqnovel.com'));
    assert.ok(urls[5].includes('reading.snssdk.com/novel/player/video_model/v1/'));
    assert.ok(urls[12].includes('api3-normal-sinfonlinea.fqnovel.com/novel/player/video_model/v1/'));
    assert.ok(urls[12].includes('device_id=999'), 'Fallback request should use the same active device');
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
  }
});


test('fetchAppPlayUrl selects highest resolution when multiple streams of different definitions exist', async () => {
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  const entry = {
    video_model: JSON.stringify({
      video_list: [
        {
          definition: '720p',
          vtype: 'mp4',
          codec_type: 'h264',
          main_url: 'https://qznovelvod.com/video_720.mp4',
          vwidth: 720,
          vheight: 1280,
          encrypt_info: { encrypt: false }
        },
        {
          definition: '1080p',
          vtype: 'mp4',
          codec_type: 'bytevc1',
          main_url: 'https://qznovelvod.com/video_1080.mp4',
          vwidth: 1080,
          vheight: 1920,
          encrypt_info: { encrypt: false }
        },
        {
          definition: '540p',
          vtype: 'mp4',
          codec_type: 'h264',
          main_url: 'https://qznovelvod.com/video_540.mp4',
          vwidth: 540,
          vheight: 960,
          encrypt_info: { encrypt: false }
        }
      ]
    })
  };

  appSource.requestJson = async (url) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999', install_id_str: '888' };
    }
    return { code: 0, data: { '40001': entry } };
  };

  try {
    const play = await appSource.fetchAppPlayUrl('40001', { quality: 'auto' });
    assert.equal(play.quality, '1080p');
    assert.equal(play.url, 'https://qznovelvod.com/video_1080.mp4');
    assert.equal(play.codec, 'hevc');
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
  }
});


test('fetchAppPlayUrl falls back from HEVC to H.264, ByteVC2, or HEVC transcode when allowHevc is false', async () => {
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  const model = {
    video_duration: 60,
    video_list: [
      {
        definition: '1080p',
        vtype: 'mp4',
        codec_type: 'bytevc1',
        main_url: 'https://qznovelvod.com/video_1080_hevc.mp4',
        vwidth: 1080,
        vheight: 1920,
        encrypt_info: { encrypt: false }
      },
      {
        definition: '720p',
        vtype: 'mp4',
        codec_type: 'h264',
        main_url: 'https://qznovelvod.com/video_720_h264.mp4',
        vwidth: 720,
        vheight: 1280,
        encrypt_info: { encrypt: false }
      },
      {
        definition: '720p',
        vtype: 'mp4',
        codec_type: 'bytevc2',
        main_url: 'https://qznovelvod.com/video_720_bvc2.mp4',
        vwidth: 720,
        vheight: 1280,
        encrypt_info: { encrypt: false }
      }
    ]
  };
  appSource.requestJson = async (url) => url.includes('register')
    ? { code: 0, device_id_str: '999', install_id_str: '888' }
    : { code: 0, data: { '40002': { video_model: JSON.stringify(model) } } };

  try {
    // H.264 is preferred directly over HEVC and ByteVC2 when allowHevc=false
    const h264 = await appSource.fetchAppPlayUrl('40002', { allowBytevc2: true, allowHevc: false });
    assert.equal(h264.codec, 'h264');
    assert.equal(h264.url, 'https://qznovelvod.com/video_720_h264.mp4');

    // When no H.264 exists, ByteVC2 is preferred over HEVC when allowHevc=false
    model.video_list = model.video_list.filter(item => item.codec_type !== 'h264');
    const bvc2 = await appSource.fetchAppPlayUrl('40002', { refresh: true, allowBytevc2: true, allowHevc: false });
    assert.equal(bvc2.codec, 'bytevc2');
    assert.equal(bvc2.url, 'https://qznovelvod.com/video_720_bvc2.mp4');

    // When only HEVC exists, UNSUPPORTED_HEVC is thrown unless allowHevcTranscode is true
    model.video_list = model.video_list.filter(item => item.codec_type === 'bytevc1');
    await assert.rejects(
      appSource.fetchAppPlayUrl('40002', { refresh: true, allowBytevc2: true, allowHevc: false, allowHevcTranscode: false }),
      { code: 'UNSUPPORTED_HEVC' }
    );
    const hevcTranscode = await appSource.fetchAppPlayUrl('40002', { allowBytevc2: true, allowHevc: false, allowHevcTranscode: true });
    assert.equal(hevcTranscode.codec, 'hevc');
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
  }
});



test('fetchAppPlayUrl remembers working cluster per device and falls back across shortplay hosts', async () => {
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  const urls = [];
  let currentVid = '40003';

  appSource.requestJson = async (url) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999', install_id_str: '888' };
    }
    urls.push(url);
    if (url.includes('api5-normal-lq.fqnovel.com/novel/player/multi_video_model/')) {
      return { code: 0, data: { [currentVid]: mockEntry(currentVid) } };
    }
    throw Object.assign(new Error('App upstream returned empty response'), { code: 'EMPTY_RESPONSE' });
  };

  try {
    const first = await appSource.fetchAppPlayUrl('40003');
    assert.equal(first.url, 'https://qznovelvod.com/video_40003.mp4');
    assert.equal(urls.length, 3);
    assert.ok(urls[2].includes('api5-normal-lq.fqnovel.com'));

    // Next episode for same device should prioritize the sticky working cluster first
    urls.length = 0;
    currentVid = '40004';
    const second = await appSource.fetchAppPlayUrl('40004');
    assert.equal(second.url, 'https://qznovelvod.com/video_40004.mp4');
    assert.equal(urls.length, 1);
    assert.ok(urls[0].includes('api5-normal-lq.fqnovel.com'));
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
  }
});

test('fetchAppPlayUrl retries across alternative shortplay cluster hosts when primary shortplay host returns EMPTY_RESPONSE', async () => {
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  const urls = [];

  appSource.requestJson = async (url, options) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999', install_id_str: '888' };
    }
    urls.push(url);
    if (url.includes('api5-normal-lq.fqnovel.com/novel/player/video_model/v1/') && !options?.headers?.['x-medusa']) {
      return { code: 0, data: { '40005': mockEntry('40005') } };
    }
    throw Object.assign(new Error('App upstream returned empty response'), { code: 'EMPTY_RESPONSE' });
  };

  try {
    const play = await appSource.fetchAppPlayUrl('40005');
    assert.equal(play.url, 'https://qznovelvod.com/video_40005.mp4');
    assert.equal(urls.length, 14);
    assert.ok(urls[12].includes('api3-normal-sinfonlinea.fqnovel.com/novel/player/video_model/v1/'));
    assert.ok(urls[13].includes('api5-normal-lq.fqnovel.com/novel/player/video_model/v1/'));
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
  }
});

test('fetchAppPlayUrl deduplicates concurrent in-flight requests for the same vid', async () => {
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  let upstreamCalls = 0;
  let releaseUpstream;
  const gate = new Promise(resolve => { releaseUpstream = resolve; });

  appSource.requestJson = async (url) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999', install_id_str: '888' };
    }
    upstreamCalls++;
    await gate;
    return { code: 0, data: { '40006': mockEntry('40006') } };
  };

  try {
    const controller1 = new AbortController();
    const p1 = appSource.fetchAppPlayUrl('40006', { signal: controller1.signal });
    const p2 = appSource.fetchAppPlayUrl('40006', { quality: 'auto' });

    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(upstreamCalls, 1, 'Concurrent calls for the same vid should share a single upstream request');

    // Aborting one caller must not cancel the shared upstream request for the other caller
    controller1.abort(new Error('caller 1 aborted'));
    await assert.rejects(p1, /caller 1 aborted/);

    releaseUpstream();
    const res2 = await p2;
    assert.equal(res2.url, 'https://qznovelvod.com/video_40006.mp4');
    assert.equal(upstreamCalls, 1);
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
  }
});

test('fetchAppPlayUrl retries once after brief sync delay when a freshly registered device fails all clusters with EMPTY_RESPONSE', async () => {
  const { getPlaybackDevice } = require('../../src/server/native/playback-device');
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  getPlaybackDevice.reset();
  let playCalls = 0;

  appSource.requestJson = async (url) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999001', install_id_str: '888001' };
    }
    playCalls++;
    // First 15 calls cover 5 multi_video_model + 7 v5 single + 3 shortplay; succeed on the 16th call (post-sync retry)
    if (playCalls <= 15) {
      throw Object.assign(new Error('App upstream returned empty response'), { code: 'EMPTY_RESPONSE' });
    }
    return { code: 0, data: { '40007': mockEntry('40007') } };
  };

  try {
    const play = await appSource.fetchAppPlayUrl('40007');
    assert.equal(play.url, 'https://qznovelvod.com/video_40007.mp4');
    assert.equal(playCalls, 16);
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
    getPlaybackDevice.reset();
  }
});

test('fetchAppPlayUrl falls back to the GET video_tab channel when every POST playback route returns EMPTY_RESPONSE', async () => {
  const { getPlaybackDevice } = require('../../src/server/native/playback-device');
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  getPlaybackDevice.reset();
  const calls = [];

  appSource.requestJson = async (url, options) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999002', install_id_str: '888002' };
    }
    calls.push({ url, options });
    if (url.includes('video_tab')) {
      return { code: 0, data: { video_model_data: { '40008': mockEntry('40008') } } };
    }
    throw Object.assign(new Error('App upstream returned empty response'), { code: 'EMPTY_RESPONSE' });
  };

  try {
    const play = await appSource.fetchAppPlayUrl('40008');
    assert.equal(play.url, 'https://qznovelvod.com/video_40008.mp4');
    // First round (5 multi + 7 v5 single + 3 shortplay), fresh-device sync retry (6), then the tab ladder
    assert.equal(calls.length, 22);
    const singleCall = calls[5];
    const singleUrl = new URL(singleCall.url);
    assert.equal(singleUrl.hostname, 'reading.snssdk.com');
    assert.equal(singleUrl.pathname, '/novel/player/video_model/v1/');
    assert.equal(singleCall.options.method, 'POST');
    assert.ok(singleCall.options.headers['x-medusa']);
    assert.equal(singleCall.options.headers['Content-Encoding'], 'gzip');
    const singleBody = JSON.parse(gunzipSync(singleCall.options.data));
    assert.equal(singleBody.video_id, '40008');
    assert.equal(singleBody.biz_param.device_level, 1);

    const tabCall = calls[21];
    const tabUrl = new URL(tabCall.url);
    assert.ok(tabCall.url.includes('/reading/bookapi/video_tab/multi_video_model/v1/'));
    assert.equal(tabUrl.searchParams.get('device_id'), '999002');
    assert.equal(tabUrl.searchParams.get('video_id'), '40008');
    assert.equal(tabUrl.searchParams.get('version_code'), '74532');
    assert.equal(tabUrl.searchParams.get('device_type'), '25053RT47C');
    assert.equal(tabCall.options.method, 'GET');
    assert.ok(tabCall.options.headers['x-khronos']);
    assert.ok(tabCall.options.headers['x-helios']);
    assert.ok(tabCall.options.headers['x-medusa']);
    assert.equal(tabCall.options.headers['x-ss-stub'], undefined);
    assert.equal(tabCall.options.headers['Content-Type'], undefined);
    assert.equal(tabCall.options.headers['Content-Encoding'], undefined);
    assert.equal(
      branchV5(tabUrl.search.slice(1), Buffer.alloc(0), Number(tabCall.options.headers['x-khronos'])),
      0
    );
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
    getPlaybackDevice.reset();
  }
});

test('fetchAppPlayUrl unpacks nested data["1004"] preload responses without selecting other episodes', async () => {
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();

  appSource.requestJson = async (url) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999', install_id_str: '888' };
    }
    return {
      code: 0,
      data: {
        '1004': {
          '40098': mockEntry('40098'),
          '40099': mockEntry('40099'),
        },
      },
    };
  };

  try {
    const play = await appSource.fetchAppPlayUrl('40099');
    assert.equal(play.url, 'https://qznovelvod.com/video_40099.mp4');
    const cachedOther = await appSource.fetchAppPlayUrl('40098');
    assert.equal(cachedOther.url, 'https://qznovelvod.com/video_40098.mp4');
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
  }
});

test('fetchAppPlayUrl remembers a working video_tab route and tries it first for the next episode', async () => {
  const { getPlaybackDevice } = require('../../src/server/native/playback-device');
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  getPlaybackDevice.reset();
  const calls = [];
  let currentVid = '40009';
  let tabUp = false;

  appSource.requestJson = async (url) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999003', install_id_str: '888003' };
    }
    calls.push(url);
    if (url.includes('video_tab')) {
      tabUp = true;
      return { code: 0, data: { video_model_data: { [currentVid]: mockEntry(currentVid) } } };
    }
    throw Object.assign(new Error('App upstream returned empty response'), { code: 'EMPTY_RESPONSE' });
  };

  try {
    const first = await appSource.fetchAppPlayUrl('40009');
    assert.equal(first.url, 'https://qznovelvod.com/video_40009.mp4');
    assert.ok(tabUp, 'first episode should recover through the tab channel');
    tabUp = false;

    // The sticky tab route is tried first: no wasted POST ladder for the next episode.
    calls.length = 0;
    currentVid = '40010';
    const second = await appSource.fetchAppPlayUrl('40010');
    assert.equal(second.url, 'https://qznovelvod.com/video_40010.mp4');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes('video_tab'));
    assert.ok(tabUp);
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
    getPlaybackDevice.reset();
  }
});

test('fetchAppPlayUrl enters a cooldown after every channel returns EMPTY_RESPONSE, and clears it on recovery', async () => {
  const { getPlaybackDevice, DEFAULT_VERIFIED_DEVICE } = require('../../src/server/native/playback-device');
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  getPlaybackDevice.reset();
  let upstreamCalls = 0;

  appSource.requestJson = async (url) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999004', install_id_str: '888004' };
    }
    upstreamCalls++;
    throw Object.assign(new Error('App upstream returned empty response'), { code: 'EMPTY_RESPONSE' });
  };

  try {
    // First attempt walks the full ladder (POST + tab + default device probe) and fails everywhere.
    await assert.rejects(appSource.fetchAppPlayUrl('40011'), { code: 'EMPTY_RESPONSE' });
    assert.notEqual(getPlaybackDevice.getCurrentDevice()?.device_id, DEFAULT_VERIFIED_DEVICE.device_id,
      'must not switch to DEFAULT_VERIFIED_DEVICE when default device probe also returns EMPTY_RESPONSE');
    const fullLadderCalls = upstreamCalls;
    assert.ok(fullLadderCalls > 10, 'the first attempt should try every channel');

    // During the cooldown, repeated playback requests fail fast without
    // touching the upstream — no retry storm while the server is blocking us.
    upstreamCalls = 0;
    for (let i = 0; i < 3; i += 1) {
      await assert.rejects(appSource.fetchAppPlayUrl('40011', { refresh: true }), (err) =>
        err.code === 'EMPTY_RESPONSE' && err.cooldown === true);
    }
    assert.equal(upstreamCalls, 0, 'cooldown must not hit the upstream');

    // Recovery clears the cooldown: clearEntryCache resets it, and the next
    // full ladder attempt succeeds through video_tab.
    appSource.clearEntryCache();
    upstreamCalls = 0;
    appSource.requestJson = async (url) => {
      if (url.includes('register')) {
        return { code: 0, device_id_str: '999005', install_id_str: '888005' };
      }
      upstreamCalls++;
      if (url.includes('video_tab')) {
        return { code: 0, data: { video_model_data: { '40011': mockEntry('40011') } } };
      }
      throw Object.assign(new Error('App upstream returned empty response'), { code: 'EMPTY_RESPONSE' });
    };
    const play = await appSource.fetchAppPlayUrl('40011');
    assert.equal(play.url, 'https://qznovelvod.com/video_40011.mp4');
    assert.ok(upstreamCalls > 0, 'recovery attempt should reach the upstream again');
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
    getPlaybackDevice.reset();
  }
});

test('fetchAppPlayUrl recovers via v5 single-episode video_model/v1, validates video_id, and remembers sticky single route', async () => {
  const { getPlaybackDevice } = require('../../src/server/native/playback-device');
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  getPlaybackDevice.reset();
  const calls = [];
  let currentVid = '40012';
  let mismatchSingle = false;

  appSource.requestJson = async (url, options) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999006', install_id_str: '888006' };
    }
    calls.push({ url, options });
    if (url.includes('/novel/player/video_model/v1/') && options.headers['x-medusa']) {
      if (mismatchSingle) {
        return { code: 0, data: { video_id: '999999', video_model: mockEntry('999999').video_model } };
      }
      return { code: 0, data: { video_model: mockEntry(currentVid).video_model } };
    }
    if (url.includes('video_tab')) {
      return { code: 0, data: { video_model_data: { [currentVid]: mockEntry(currentVid) } } };
    }
    throw Object.assign(new Error('App upstream returned empty response'), { code: 'EMPTY_RESPONSE' });
  };

  try {
    const first = await appSource.fetchAppPlayUrl('40012');
    assert.equal(first.url, 'https://qznovelvod.com/video_40012.mp4');
    // 5 multi + 1st v5 single
    assert.equal(calls.length, 6);
    assert.ok(calls[5].url.includes('/novel/player/video_model/v1/'));
    assert.ok(calls[5].options.headers['x-medusa']);

    // Sticky single route should be tried first on the next episode without walking the failing ladder
    calls.length = 0;
    currentVid = '40013';
    const second = await appSource.fetchAppPlayUrl('40013');
    assert.equal(second.url, 'https://qznovelvod.com/video_40013.mp4');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.includes('/novel/player/video_model/v1/'));
    assert.ok(calls[0].options.headers['x-medusa']);

    // Mismatched video_id from single-episode endpoint must be rejected and fall through to video_tab
    calls.length = 0;
    currentVid = '40014';
    mismatchSingle = true;
    const third = await appSource.fetchAppPlayUrl('40014');
    assert.equal(third.url, 'https://qznovelvod.com/video_40014.mp4');
    assert.ok(calls[0].url.includes('/novel/player/video_model/v1/'));
    assert.ok(calls.some(call => call.url.includes('video_tab')), 'mismatched single response should fall through to video_tab');
    assert.ok(!calls.some(call => call.url.includes('video_model/v1/') && !call.options.headers['x-medusa'] && calls.indexOf(call) === 1),
      'rejected single step must not fall through directly into legacy shortplayRequest');
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
    getPlaybackDevice.reset();
  }
});

test('fetchAppPlayUrl fails over across sibling v5 single-episode clusters when reading.snssdk.com returns EMPTY_RESPONSE', async () => {
  const { getPlaybackDevice } = require('../../src/server/native/playback-device');
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  getPlaybackDevice.reset();
  const calls = [];
  let currentVid = '40015';
  let isClusterDown = false;

  appSource.requestJson = async (url, options) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999007', install_id_str: '888007' };
    }
    calls.push({ url, options });
    const parsedUrl = new URL(url);
    const isV5Single = parsedUrl.pathname === '/novel/player/video_model/v1/' && Boolean(options?.headers?.['x-medusa']);
    if (isV5Single && parsedUrl.hostname === 'is.snssdk.com' && !isClusterDown) {
      return { code: 0, data: { video_id: currentVid, video_model: mockEntry(currentVid).video_model } };
    }
    if (isV5Single && parsedUrl.hostname === 'api5-normal-lq.fqnovel.com' && isClusterDown) {
      return { code: 0, data: { video_id: currentVid, video_model: mockEntry(currentVid).video_model } };
    }
    throw Object.assign(new Error('App upstream returned empty response'), { code: 'EMPTY_RESPONSE' });
  };

  try {
    // 1. Cold start: multi_video_model fails, reading v5 single fails, recovers on is.snssdk.com v5 single
    const first = await appSource.fetchAppPlayUrl('40015');
    assert.equal(first.url, 'https://qznovelvod.com/video_40015.mp4');
    const lastCall1 = calls[calls.length - 1];
    assert.equal(new URL(lastCall1.url).hostname, 'is.snssdk.com');
    assert.equal(new URL(lastCall1.url).pathname, '/novel/player/video_model/v1/');
    assert.ok(lastCall1.options.headers['x-medusa']);

    // 2. Sticky single route reuses is.snssdk.com in a single request
    calls.length = 0;
    currentVid = '40016';
    const second = await appSource.fetchAppPlayUrl('40016');
    assert.equal(second.url, 'https://qznovelvod.com/video_40016.mp4');
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0].url).hostname, 'is.snssdk.com');
    assert.ok(calls[0].options.headers['x-medusa']);

    // 3. When sticky is.snssdk.com later fails with EMPTY_RESPONSE, fail over directly to sibling v5 single hosts
    calls.length = 0;
    currentVid = '40017';
    isClusterDown = true;
    const third = await appSource.fetchAppPlayUrl('40017');
    assert.equal(third.url, 'https://qznovelvod.com/video_40017.mp4');
    assert.ok(calls.every(call => new URL(call.url).pathname === '/novel/player/video_model/v1/' && Boolean(call.options.headers['x-medusa'])),
      'sticky single failover should try sibling v5 single hosts without hitting multi_video_model or legacy shortplay');
    assert.equal(new URL(calls[calls.length - 1].url).hostname, 'api5-normal-lq.fqnovel.com');

    // Sticky preference should update to api5-normal-lq.fqnovel.com
    calls.length = 0;
    currentVid = '40018';
    const fourth = await appSource.fetchAppPlayUrl('40018');
    assert.equal(fourth.url, 'https://qznovelvod.com/video_40018.mp4');
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0].url).hostname, 'api5-normal-lq.fqnovel.com');
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
    getPlaybackDevice.reset();
  }
});

test('fetchAppPlayUrl falls back to DEFAULT_VERIFIED_DEVICE when active device gets EMPTY_RESPONSE on all routes', async () => {
  const { getPlaybackDevice, DEFAULT_VERIFIED_DEVICE } = require('../../src/server/native/playback-device');
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  getPlaybackDevice.reset();
  const calls = [];
  let currentVid = '40019';

  appSource.requestJson = async (url, options) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999008', install_id_str: '888008' };
    }
    const parsedUrl = new URL(url);
    const deviceId = parsedUrl.searchParams.get('device_id');
    calls.push({ url, options, deviceId });
    if (deviceId === DEFAULT_VERIFIED_DEVICE.device_id
        && parsedUrl.pathname === '/novel/player/multi_video_model/preload/v1') {
      return { code: 0, data: { [currentVid]: mockEntry(currentVid) } };
    }
    const active = getPlaybackDevice.matchRequest(url);
    if (active) getPlaybackDevice.recordResponse(active, url, {}, 'EMPTY_RESPONSE');
    throw Object.assign(new Error('App upstream returned empty response'), { code: 'EMPTY_RESPONSE' });
  };

  try {
    const first = await appSource.fetchAppPlayUrl('40019');
    assert.equal(first.url, 'https://qznovelvod.com/video_40019.mp4');
    assert.equal(getPlaybackDevice.getCurrentDevice()?.device_id, DEFAULT_VERIFIED_DEVICE.device_id);
    assert.equal(calls[calls.length - 1].deviceId, DEFAULT_VERIFIED_DEVICE.device_id);

    // Subsequent episode immediately uses DEFAULT_VERIFIED_DEVICE on multi_video_model/preload/v1 in 1 request
    calls.length = 0;
    currentVid = '40020';
    const second = await appSource.fetchAppPlayUrl('40020');
    assert.equal(second.url, 'https://qznovelvod.com/video_40020.mp4');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].deviceId, DEFAULT_VERIFIED_DEVICE.device_id);
    assert.equal(new URL(calls[0].url).pathname, '/novel/player/multi_video_model/preload/v1');
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
    getPlaybackDevice.reset();
  }
});

test('fetchAppSeriesDetail sends v5-signed detail request, normalizes HEIC images, metadata, and episode sorting', async () => {
  const { getPlaybackDevice } = require('../../src/server/native/playback-device');
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  getPlaybackDevice.reset();
  const captured = [];
  const synopsis = '这是一段超过六十个字符的完整剧情简介内容，用来验证单集标题重复整部剧简介时会被正确清空，避免侧边栏显示超长文本。';

  appSource.requestJson = async (url, options) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999100', install_id_str: '888100' };
    }
    captured.push({ url, options });
    const parsedUrl = new URL(url);
    assert.equal(parsedUrl.pathname, '/novel/player/multi_video_detail/preload/v1');
    assert.equal(parsedUrl.searchParams.get('aid'), '8662');
    assert.equal(parsedUrl.searchParams.get('version_code'), '74532');
    assert.equal(parsedUrl.searchParams.get('version_name'), '7.4.5.32');
    assert.equal(parsedUrl.searchParams.get('device_type'), '25053RT47C');
    assert.equal(options.headers['Content-Encoding'], 'gzip');
    assert.ok(options.headers['x-khronos']);
    assert.ok(options.headers['x-helios']);
    assert.ok(options.headers['x-medusa']);
    assert.equal(options.headers['x-ss-stub'], createHash('md5').update(options.data).digest('hex').toUpperCase());
    assert.equal(options.maxContentLength, 8 * 1024 * 1024);
    const body = JSON.parse(gunzipSync(options.data));
    assert.equal(body.dr_scene, 'preload');
    assert.equal(body.series_id, '7711182077240036377');
    assert.equal(body.biz_param.source, 7);

    return {
      code: 0,
      data: {
        '7711182077240036377': {
          video_data: {
            series_id: 7711182077240036000,
            series_id_str: '7711182077240036377',
            series_title: '测试短剧第三季',
            series_intro: synopsis,
            episode_right_text: '全3集',
            series_cover: 'https://p3-reading-sign.fqnovelpic.com/novel-pic/abc123~tplv-super:1200:0.heic?x-expires=1800000000',
            category_schema: JSON.stringify([{ name: '奇幻' }, { name: '脑洞' }, { name: '奇幻' }]),
            secondary_infos: [
              { data_type: 4, content: '9.4分' },
              { data_type: 3, content: '兜底标签' },
            ],
            hot_score: 72921000,
            digg_cnt: 0,
            followed_cnt: 914297,
            celebrities: [
              { is_label: true, nickname: '领衔主演' },
              {
                celebrity_id: '7521654909997962558',
                nickname: '陈杨婷丹',
                sub_title: '饰 黛蜜梨',
                avatar: 'https://p3-novel-sign.byteimg.com/novel-pic/celeb1~tplv-resize:200:0.heic?x-expires=1800000000',
              },
              {
                celebrity_id: '7457097932345464126',
                nickname: '代高政',
                sub_title: '饰 萧戡',
                avatar: 'https://example.com/other.heic',
              },
            ],
            video_list: [
              {
                vid: '20002',
                vid_index: 2,
                series_id: '7711182077240036377',
                title: '特别篇',
                cover: 'https://p6-novel.byteimg.com/novel-pic/ep2~tplv-shrink:640:0.image',
              },
              {
                vid: '20001',
                vid_index: 1,
                series_id: '7711182077240036377',
                title: synopsis,
                cover: 'https://p6-novel.byteimg.com/novel-pic/ep1~tplv-super:640:0.heic',
              },
            ],
          },
        },
      },
    };
  };

  try {
    const detail = await appSource.fetchAppSeriesDetail('7711182077240036377');
    assert.equal(captured.length, 1);
    assert.equal(detail.source, 'app');
    assert.equal(detail.series_id, '7711182077240036377');
    assert.equal(detail.series_title, '测试短剧第三季');
    assert.equal(detail.total, 2);
    assert.equal(detail.episode_label, '全3集');
    assert.equal(detail.intro, synopsis);
    assert.equal(detail.cover, 'https://p3-novel.byteimg.com/novel-pic/abc123~tplv-shrink:640:0.image');
    assert.deepEqual(detail.tags, ['奇幻', '脑洞']);
    assert.deepEqual(detail.social_info, {
      rating: 9.4,
      rating_count: '',
      hot_text: '7292万热度',
      like_count: '',
      favorite_count: '914297',
    });
    assert.deepEqual(detail.celebrities, [
      {
        actor_id: '7521654909997962558',
        name: '陈杨婷丹',
        avatar: 'https://p3-novel.byteimg.com/novel-pic/celeb1~tplv-shrink:640:0.image',
        role: '饰 黛蜜梨',
      },
      {
        actor_id: '7457097932345464126',
        name: '代高政',
        avatar: '',
        role: '饰 萧戡',
      },
    ]);
    assert.deepEqual(detail.episodes.map(ep => ep.vid), ['20001', '20002']);
    assert.deepEqual(detail.episodes.map(ep => ep.vid_index), [1, 2]);
    assert.equal(detail.episodes[0].title, '');
    assert.equal(detail.episodes[0].cover, 'https://p3-novel.byteimg.com/novel-pic/ep1~tplv-shrink:640:0.image');
    assert.equal(detail.episodes[1].title, '特别篇');
    assert.equal(detail.episodes[1].cover, 'https://p6-novel.byteimg.com/novel-pic/ep2~tplv-shrink:640:0.image');
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
    getPlaybackDevice.reset();
  }
});

test('fetchAppSeriesDetail fails over across DETAIL_APIS on EMPTY_RESPONSE, remembers sticky host, and resets via clearEntryCache', async () => {
  const { getPlaybackDevice } = require('../../src/server/native/playback-device');
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  getPlaybackDevice.reset();
  const urls = [];
  let failUntilNonPreload = true;

  appSource.requestJson = async (url) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999101', install_id_str: '888101' };
    }
    urls.push(url);
    if (failUntilNonPreload && !url.includes('/novel/player/multi_video_detail/v1/')) {
      throw Object.assign(new Error('App upstream returned empty response'), { code: 'EMPTY_RESPONSE' });
    }
    return {
      code: 0,
      data: {
        '7711182077240036378': {
          video_data: {
            series_id: '7711182077240036378',
            series_title: '故障转移短剧',
            video_list: [{ vid: '30001', vid_index: 1, series_id: '7711182077240036378' }],
          },
        },
      },
    };
  };

  try {
    const first = await appSource.fetchAppSeriesDetail('7711182077240036378');
    assert.equal(first.episodes.length, 1);
    assert.equal(urls.length, 7);
    assert.ok(urls[6].includes('reading.snssdk.com/novel/player/multi_video_detail/v1/'));

    urls.length = 0;
    failUntilNonPreload = false;
    const second = await appSource.fetchAppSeriesDetail('7711182077240036378');
    assert.equal(second.episodes.length, 1);
    assert.equal(urls.length, 1);
    assert.ok(urls[0].includes('reading.snssdk.com/novel/player/multi_video_detail/v1/'), 'sticky detail host should be reused first');

    appSource.clearEntryCache();
    urls.length = 0;
    await appSource.fetchAppSeriesDetail('7711182077240036378');
    assert.equal(urls.length, 1);
    assert.ok(urls[0].includes('/novel/player/multi_video_detail/preload/v1'), 'clearEntryCache should reset sticky detail host');
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
    getPlaybackDevice.reset();
  }
});

test('fetchAppSeriesDetail fails closed on mismatched series_id, foreign/invalid episodes, and BUSINESS_REJECTED', async () => {
  const { getPlaybackDevice } = require('../../src/server/native/playback-device');
  const originalRequest = appSource.requestJson;
  appSource.clearEntryCache();
  getPlaybackDevice.reset();
  let calls = 0;
  let mockPayload = null;

  appSource.requestJson = async (url) => {
    if (url.includes('register')) {
      return { code: 0, device_id_str: '999102', install_id_str: '888102' };
    }
    calls++;
    return mockPayload;
  };

  try {
    // BUSINESS_REJECTED aborts immediately without probing other hosts
    calls = 0;
    mockPayload = { code: 1001, data: {} };
    await assert.rejects(appSource.fetchAppSeriesDetail('7711182077240036377'), { code: 'BUSINESS_REJECTED' });
    assert.equal(calls, 1);

    // Mismatched series key in data
    mockPayload = { code: 0, data: { '9999999': { video_data: { video_list: [{ vid: '1', vid_index: 1 }] } } } };
    await assert.rejects(appSource.fetchAppSeriesDetail('7711182077240036377'), { code: 'INVALID_RESPONSE' });

    // Foreign episode series_id
    mockPayload = {
      code: 0,
      data: {
        '7711182077240036377': {
          video_data: {
            series_id: '7711182077240036377',
            video_list: [{ vid: '100', vid_index: 1, series_id: '8888888' }],
          },
        },
      },
    };
    await assert.rejects(appSource.fetchAppSeriesDetail('7711182077240036377'), { code: 'INVALID_RESPONSE' });

    // Non-numeric vid or duplicate vids
    for (const badList of [
      [{ vid: 'v1_dnYsWS_sCDzIfAOQre7MChnU8Zs', vid_index: 1 }],
      [{ vid: '100', vid_index: 1 }, { vid: '100', vid_index: 2 }],
    ]) {
      mockPayload = {
        code: 0,
        data: {
          '7711182077240036377': {
            video_data: {
              series_id: '7711182077240036377',
              video_list: badList,
            },
          },
        },
      };
      await assert.rejects(appSource.fetchAppSeriesDetail('7711182077240036377'), { code: 'INVALID_RESPONSE' });
    }
  } finally {
    appSource.requestJson = originalRequest;
    appSource.clearEntryCache();
    getPlaybackDevice.reset();
  }
});