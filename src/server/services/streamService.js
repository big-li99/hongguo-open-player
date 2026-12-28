// SPDX-License-Identifier: GPL-3.0-only
const axios = require('axios');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const rangeMedia = require('./rangeMedia');
const appSource = require('../native/app-source');
const { decryptMp4Buffer } = require('../native/hongguo');
const { transcodeBytevc2, streamBytevc2, supportsHevcDecoder, shutdownTranscoders } = require('../native/bytevc2-transcode');
const { normalizeDownloadQuality } = require('../native/download-quality');
const { webMediaRequestOptions } = require('../native/web-media-guard');
const logger = require('./logger');

class StreamService {
  constructor(options = {}) {
    const { requestOptions = webMediaRequestOptions, transcode = transcodeBytevc2, progressiveTranscode = streamBytevc2 } = options;
    this.requestOptions = requestOptions;
    this.transcode = transcode;
    this.progressiveTranscode = progressiveTranscode;
    this.hasCustomTranscoder = Boolean(options.transcode || options.progressiveTranscode);
    // 内存 LRU 缓存：vid -> { buffer, size, timestamp }
    this.cache = new Map();
    this.fragmentCache = new Map();
    this.maxCacheBytes = 128 * 1024 * 1024;
    this.maxCacheCount = 15; // 保持最近播放的 15 集，约 100MB 内存占用
    // 正在下载解密中的 Promise 映射，避免并发 Range 请求重复下载
    this.inFlight = new Map();
    this.prefetchTimers = new Map();
    this.queue = [];
    this.activeJob = null;
    this.maxPending = 8;
    this.plans = new Map();
    this.inFlightPlans = new Map();
    this.hostStats = new Map();
    this.maxPlanBytes = 32 * 1024 * 1024;
    this.planHardTtlMs = 10 * 60 * 1000;
    this.activeStreams = 0;
    this.waitingStreams = [];
    this.streamControllers = new Set();
    this.consumedRefreshes = new Map();
  }

  recordHostMetrics(host, { ok = true, bytes = 0, elapsedMs = 0 } = {}) {
    if (!host) return;
    const now = Date.now();
    const prev = this.hostStats.get(host) || { ewmaBps: 0, failScore: 0, updatedAt: now };
    const elapsedSince = Math.max(0, now - prev.updatedAt);
    // 失败惩罚按 2 分钟半衰期衰减，避免历史偶发抖动永久拉黑节点
    const decayedFail = prev.failScore * Math.exp(-elapsedSince / 120000);
    let ewmaBps = prev.ewmaBps;
    let failScore = decayedFail;
    if (ok) {
      if (bytes > 0) {
        const bps = bytes / Math.max(0.01, elapsedMs / 1000);
        ewmaBps = ewmaBps > 0 ? ewmaBps * 0.65 + bps * 0.35 : bps;
      }
      failScore = Math.max(0, failScore - 0.5);
    } else {
      failScore = Math.min(10, failScore + 2);
    }
    this.hostStats.set(host, { ewmaBps, failScore, updatedAt: now });
    while (this.hostStats.size > 64) {
      this.hostStats.delete(this.hostStats.keys().next().value);
    }
  }

  scoreVariantHost(variant) {
    let host = '';
    try { host = new URL(variant?.url || '').hostname; } catch (_) {}
    const isKnownThrottled = /v9-reading-video/i.test(host || variant?.url || '');
    const stat = host ? this.hostStats.get(host) : null;
    if (!stat) {
      return isKnownThrottled ? -100 : 0;
    }
    const elapsed = Math.max(0, Date.now() - stat.updatedAt);
    const failPenalty = stat.failScore * Math.exp(-elapsed / 120000) * 50;
    const speedBonus = stat.ewmaBps > 0 ? Math.min(80, stat.ewmaBps / (128 * 1024)) : 0;
    const prior = isKnownThrottled ? -30 : 0;
    return speedBonus + prior - failPenalty;
  }

  variantTierKey(v) {
    const codec = String(v?.codec || '').toLowerCase();
    const quality = String(v?.quality || '').toLowerCase();
    const width = Number(v?.width || 0);
    const height = Number(v?.height || 0);
    return `${codec}:${quality}:${width}x${height}`;
  }

  /**
   * 并发分片加速拉取：突破字节 CDN 单连接 256KB/s 限速，多连接跑满本地带宽 (1~1.5秒拉取整集)
   */
  async downloadWithParallelRanges(url, userAgent, timeoutMs = 20000, signal = null, maxConcurrency = 8) {
    const headers = {
      'User-Agent': userAgent || 'com.phoenix.read/71532 (Linux; U; Android 9; SM-N9860; Build/PQ3A.190705.10241111;tt-ok/3.12.13.20)',
      'Accept-Encoding': 'identity'
    };

    const guarded = { ...this.requestOptions(url), maxRedirects: 0 };
    const fragments = new AbortController();
    const transferSignal = signal ? AbortSignal.any([signal, fragments.signal]) : fragments.signal;
    const tasks = [];
    const toBuf = (data) => (Buffer.isBuffer(data) ? data : Buffer.from(data));
    try {
      // 探测文件大小
      const probe = await axios.get(url, {
        ...guarded,
        headers: { ...headers, Range: 'bytes=0-0' },
        timeout: 4000,
        responseType: 'arraybuffer',
        maxContentLength: 64 * 1024 * 1024,
        signal
      });

      const rangeHeader = probe.headers['content-range'];
      if (!rangeHeader) {
        if (probe.status === 200) return toBuf(probe.data);
        throw new Error('Invalid range probe');
      }

      const total = parseInt(rangeHeader.split('/')[1], 10);
      if (!Number.isSafeInteger(total) || total <= 0 || total > 64 * 1024 * 1024) {
        if (probe.status === 200) return toBuf(probe.data);
        throw new Error('Invalid range probe');
      }

      // 并发 4~8 个连接分段下载（单个分片偶发失败时自动局部重试 2 次，避免整体退回限速单连接）
      const cap = Math.max(1, Math.min(8, Number(maxConcurrency) || 8));
      const concurrency = Math.min(total, cap, Math.max(4, Math.ceil(total / (1024 * 1024))));
      const chunkSize = Math.ceil(total / concurrency);

      const fetchRangeChunk = async (start, end) => {
        let lastErr;
        for (let attempt = 0; attempt < 3; attempt++) {
          transferSignal?.throwIfAborted();
          try {
            const r = await axios.get(url, {
              ...guarded,
              responseType: 'arraybuffer',
              headers: { ...headers, Range: `bytes=${start}-${end}` },
              maxContentLength: 64 * 1024 * 1024,
              timeout: timeoutMs,
              signal: transferSignal
            });
            const chunk = toBuf(r.data);
            if (r.status !== 206 || r.headers['content-range'] !== `bytes ${start}-${end}/${total}` || chunk.length !== end - start + 1) {
              throw new Error('Invalid media range response');
            }
            return chunk;
          } catch (err) {
            if (transferSignal?.aborted) throw err;
            lastErr = err;
            if (err.message === 'Invalid media range response' || attempt >= 2) break;
            await new Promise(resolve => {
              const t = setTimeout(resolve, 150 * (attempt + 1));
              t.unref?.();
              transferSignal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
            });
          }
        }
        throw lastErr;
      };

      for (let i = 0; i < concurrency; i++) {
        const start = i * chunkSize;
        const end = Math.min(start + chunkSize - 1, total - 1);
        if (start > end) break;
        tasks.push(fetchRangeChunk(start, end));
      }

      const chunks = await Promise.all(tasks);
      return Buffer.concat(chunks, total);
    } catch (e) {
      fragments.abort();
      await Promise.allSettled(tasks);
      if (signal && signal.aborted) throw e;
      // 兜底降级为普通全量下载
      const fallback = await axios.get(url, { ...guarded, responseType: 'arraybuffer', headers, timeout: timeoutMs, maxContentLength: 64 * 1024 * 1024, signal });
      return toBuf(fallback.data);
    }
  }

  /**
   * CDN 智能排序：在保持编码（H.264/HEVC）与画质层级的前提下，在同一层级内按运行时健康分（速率/失败率）与已知限速节点排序
   */
  sortVariantsByCdnPriority(variants) {
    if (!Array.isArray(variants) || variants.length <= 1) return variants ? variants.slice() : [];

    const tierOrder = [];
    const tierMap = new Map();
    for (const v of variants) {
      const key = this.variantTierKey(v);
      if (!tierMap.has(key)) {
        tierMap.set(key, []);
        tierOrder.push(key);
      }
      tierMap.get(key).push(v);
    }

    const result = [];
    for (const key of tierOrder) {
      const group = tierMap.get(key)
        .map((v, idx) => ({ v, idx, score: this.scoreVariantHost(v) }))
        .sort((a, b) => (b.score - a.score) || (a.idx - b.idx))
        .map(item => item.v);
      result.push(...group);
    }
    return result;
  }

  /**
   * 智能下载：排序边缘 CDN 节点，并仅在同一画质/编码层级内执行 1.2s 备用节点竞速（避免静默降质或跨编码切换）
   */
  async downloadFastestMedia(variants, defaultVariant, timeoutMs = 25000, signal) {
    const list = Array.isArray(variants) && variants.length > 0 ? variants : [defaultVariant];
    const sorted = this.sortVariantsByCdnPriority(list);

    const tiers = [];
    const tierMap = new Map();
    for (const v of sorted) {
      const key = this.variantTierKey(v);
      if (!tierMap.has(key)) {
        const arr = [];
        tierMap.set(key, arr);
        tiers.push(arr);
      }
      tierMap.get(key).push(v);
    }

    const fetchOne = async (variant, combinedSignal, concurrencyCap) => {
      const host = new URL(variant.url).hostname;
      const t0 = Date.now();
      try {
        const buffer = await this.downloadWithParallelRanges(variant.url, variant.userAgent, timeoutMs, combinedSignal, concurrencyCap);
        const duration = Date.now() - t0;
        this.recordHostMetrics(host, { ok: true, bytes: buffer.length, elapsedMs: duration });
        const speed = (buffer.length / 1024 / 1024 / Math.max(0.001, duration / 1000)).toFixed(2);
        logger.info('StreamService', `⚡ 并发分片加速从 [${host}] 下载完毕: ${buffer.length} 字节, 耗时 ${duration}ms, 平均速率: ${speed} MB/s`);
        return { buffer, variant };
      } catch (err) {
        if (!combinedSignal?.aborted) this.recordHostMetrics(host, { ok: false });
        throw err;
      }
    };

    const raceTier = async (tierList) => {
      if (tierList.length === 1) {
        return await fetchOne(tierList[0], signal, 8);
      }
      const abortControllers = tierList.map(() => new AbortController());
      const concurrencyPerRacer = 4; // 最多 2 路竞速 = 8 并发连接，避免打满代理连接池
      return await new Promise((resolve, reject) => {
        let settled = false;
        let next = 0;
        let failures = 0;
        let running = 0;
        let timer;
        const launch = () => {
          if (settled || next >= tierList.length || running >= 2) return;
          if (signal?.aborted) { settled = true; clearTimeout(timer); reject(signal.reason); return; }
          running++;
          const index = next++;
          clearTimeout(timer);
          if (next < tierList.length) timer = setTimeout(launch, 1200);
          const combined = signal ? AbortSignal.any([signal, abortControllers[index].signal]) : abortControllers[index].signal;
          fetchOne(tierList[index], combined, concurrencyPerRacer).then(result => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            abortControllers.forEach((controller, i) => { if (i !== index) controller.abort(); });
            resolve(result);
          }).catch(error => {
            if (settled) return;
            failures++;
            running--;
            if (failures === tierList.length) {
              settled = true;
              clearTimeout(timer);
              reject(error);
            } else {
              launch();
            }
          });
        };
        launch();
      });
    };

    let lastError;
    for (const tierList of tiers) {
      signal?.throwIfAborted();
      try {
        return await raceTier(tierList);
      } catch (error) {
        if (signal?.aborted) throw error;
        lastError = error;
      }
    }
    throw lastError || new Error('视频源不可用');
  }

  cacheKey(vid, quality = 'auto', allowHevc = true) {
    return `${vid}:${quality}${allowHevc ? '' : ':nohevc'}`;
  }

  canTranscodeHevc() {
    return this.hasCustomTranscoder || supportsHevcDecoder();
  }

  needsTranscode(codec, allowHevc = true) {
    if (codec === 'bytevc2') return true;
    if (allowHevc) return false;
    return typeof appSource.isHevcCodec === 'function'
      ? appSource.isHevcCodec(codec)
      : ['hevc', 'h265', 'hvc1', 'hev1', 'bytevc1'].includes(String(codec || '').toLowerCase());
  }

  /**
   * 获取或解密得到指定 vid 的明文 MP4 Buffer
   */
  getDecryptedBuffer(vid, quality = 'auto', { signal, background = false, allowHevc = true } = {}) {
    quality = normalizeDownloadQuality(quality);
    const key = this.cacheKey(vid, quality, allowHevc);
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.cache.has(key)) {
      const entry = this.cache.get(key);
      this.cache.delete(key);
      this.cache.set(key, entry);
      return Promise.resolve(entry.buffer);
    }
    let job = this.inFlight.get(key);
    if (job?.controller.signal.aborted) { this.inFlight.delete(key); job = null; }
    if (!job) {
      if (this.inFlight.size >= this.maxPending) return Promise.reject(Object.assign(new Error('播放请求过多，请稍后重试'), { status: 503 }));
      job = { key, vid: String(vid), quality, allowHevc, background, controller: new AbortController(), clients: new Set() };
      job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
      this.inFlight.set(key, job);
      this.queue.push(job);
    } else if (!background) job.background = false;
    const client = Symbol();
    job.clients.add(client);
    if (!background && this.activeJob?.background && this.activeJob !== job) this.activeJob.controller.abort(new Error('Prefetch superseded'));
    queueMicrotask(() => this.runNext());
    return new Promise((resolve, reject) => {
      const release = () => {
        signal?.removeEventListener('abort', cancel);
        job.clients.delete(client);
      };
      const cancel = () => {
        release();
        if (!job.clients.size) job.controller.abort(signal.reason);
        reject(signal.reason);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      job.promise.then(value => { release(); resolve(value); }, error => { release(); reject(error); });
    });
  }

  runNext() {
    if (this.activeJob) return;
    this.queue.sort((a, b) => Number(a.background) - Number(b.background));
    const job = this.queue.shift();
    if (!job) return;
    if (job.controller.signal.aborted) {
      if (this.inFlight.get(job.key) === job) this.inFlight.delete(job.key);
      job.reject(job.controller.signal.reason);
      this.runNext();
      return;
    }
    this.activeJob = job;
    this.loadBuffer(job.vid, job.quality, job.controller.signal, job.allowHevc).then(job.resolve, job.reject).finally(() => {
      if (this.inFlight.get(job.key) === job) this.inFlight.delete(job.key);
      this.activeJob = null;
      this.runNext();
    });
  }

  async loadBuffer(vid, quality, signal, allowHevc = true) {
    const t0 = Date.now();
    logger.info('StreamService', `[Decrypt] 开始全量拉取并解密视频: vid=${vid}, quality=${quality}`);
    const playInfo = await appSource.fetchAppPlayUrl(vid, {
      quality,
      allowLowerQuality: true,
      allowBytevc2: true,
      allowHevc,
      allowHevcTranscode: this.canTranscodeHevc(),
      signal,
    });
    signal.throwIfAborted();
    if (!playInfo?.url) throw new Error('未获取到有效的视频流链接');
    const { buffer, variant } = await this.downloadFastestMedia(playInfo.variants, playInfo, 25000, signal);
    signal.throwIfAborted();
    const contentKey = variant.contentKey || playInfo.contentKey;
    const key = Buffer.isBuffer(contentKey) ? contentKey : Buffer.from(contentKey || '', 'hex');
    const tDecrypt = Date.now();
    const shouldTranscode = this.needsTranscode(variant.codec, allowHevc);
    const decrypted = shouldTranscode
      ? await this.transcode(buffer, key, signal)
      : decryptMp4Buffer(buffer, key);
    logger.info('StreamService', `[Decrypt] 全集视频${shouldTranscode ? '转码' : '解密'}完成: vid=${vid}, 输入=${buffer.length} 字节, 输出=${decrypted.length} 字节, 耗时=${Date.now() - tDecrypt}ms, 总耗时=${Date.now() - t0}ms`);
    this.cache.set(this.cacheKey(vid, quality, allowHevc), { buffer: decrypted, size: decrypted.length });
    this.pruneCache();
    return decrypted;
  }

  shutdown() {
    for (const waiter of [...this.waitingStreams]) waiter.finish(false);
    for (const timer of this.prefetchTimers.values()) clearTimeout(timer);
    this.prefetchTimers.clear();
    for (const job of this.inFlight.values()) job.controller.abort(new Error('Player stopped'));
    for (const job of this.inFlightPlans.values()) job.controller.abort(new Error('Player stopped'));
    this.inFlightPlans.clear();
    this.planPrefetch?.abort();
    this.planPrefetch = null;
    this.planPrefetchVid = null;
    for (const controller of this.streamControllers) controller.abort(new Error('Player stopped'));
    this.cache.clear();
    this.fragmentCache.clear();
    this.plans.clear();
    this.consumedRefreshes.clear();
    return shutdownTranscoders();
  }

  /**
   * 预加载下一集 (Prefetch)
   */
  prefetch(vid, quality = 'auto', metadataOnly = false, minValidityMs = 0, nextVids = [], allowHevc = true) {
    if (!vid || !/^\d{1,30}$/.test(String(vid))) return;
    const key = this.cacheKey(vid, quality, allowHevc);
    const cachedPlan = this.plans.get(key);
    if (metadataOnly && cachedPlan && cachedPlan.expires > Date.now() + minValidityMs && (!cachedPlan.maxExpires || cachedPlan.maxExpires > Date.now() + minValidityMs)) return;
    if (this.cache.has(key) || this.inFlight.has(key) || this.prefetchTimers.has(key)) return;
    // Range and HEAD probes must not create a timer for every browser request.
    if (this.prefetchTimers.size >= 2) {
      const oldest = this.prefetchTimers.keys().next().value;
      clearTimeout(this.prefetchTimers.get(oldest));
      this.prefetchTimers.delete(oldest);
    }
    const delayMs = minValidityMs > 0 ? 0 : 4000;
    const timer = setTimeout(() => {
      this.prefetchTimers.delete(key);
      if (this.activeJob && !this.activeJob.background) return;
      if (metadataOnly) {
        if (this.activeStreams >= 2) return;
        this.planPrefetch?.abort();
        const controller = new AbortController();
        this.planPrefetch = controller;
        this.planPrefetchVid = String(vid);
        this.getStreamingPlan(String(vid), quality, controller.signal, minValidityMs, nextVids, false, allowHevc).then(() => {
          logger.info('StreamService', `[Prefetch] 成功预热下一集流分片元数据: vid=${vid}`);
        }).catch(error => {
          if (!controller.signal.aborted) logger.warn('StreamService', `[Prefetch] 下一集元数据预热失败: ${error.message}`);
        }).finally(() => {
          if (this.planPrefetch === controller) {
            this.planPrefetch = null;
            this.planPrefetchVid = null;
          }
        });
        return;
      }
      if (this.activeStreams) return;
      this.getDecryptedBuffer(vid, quality, { background: true, allowHevc }).then(() => {
        logger.info('StreamService', `[Prefetch] 成功后台预解密下一集视频: vid=${vid}`);
      }).catch(err => {
        logger.warn('StreamService', `[Prefetch] 预加载分集 ${vid} 失败: ${err.message}`);
      });
    }, delayMs);
    timer.unref?.();
    this.prefetchTimers.set(key, timer);
  }

  /**
   * LRU 缓存修剪
   */
  pruneCache() {
    let bytes = [...this.cache.values()].reduce((sum, entry) => sum + entry.size, 0);
    while (this.cache.size > this.maxCacheCount || bytes > this.maxCacheBytes) {
      const oldestKey = this.cache.keys().next().value;
      bytes -= this.cache.get(oldestKey).size;
      this.cache.delete(oldestKey);
    }
  }

  /**
   * 处理 HTTP Range 播放请求 (边下边解边播的核心接口)
   */
  async getStreamingPlan(vid, quality, signal, minValidityMs = 0, nextVids = [], progressive = false, allowHevc = true) {
    const key = this.cacheKey(vid, quality, allowHevc);
    const now = Date.now();
    const cached = this.plans.get(key);
    const withinHardTtl = !cached?.maxExpires || cached.maxExpires > now;
    if (cached && withinHardTtl && ((cached.activeCount > 0) || (cached.played && now < (cached.maxExpires || Infinity)) || cached.expires > now + minValidityMs)) {
      this.plans.delete(key);
      this.plans.set(key, cached);
      return cached.plan;
    }
    if (cached && !withinHardTtl && !cached.activeCount) {
      this.plans.delete(key);
    }

    // 并发 Range/HEAD 探针去重，避免重复触发上游取址与 64KB + moov 拉取
    const inflightKey = `${key}:${progressive ? 'mse' : 'range'}`;
    let inflight = this.inFlightPlans.get(inflightKey);
    if (inflight?.controller.signal.aborted) {
      this.inFlightPlans.delete(inflightKey);
      inflight = null;
    }
    if (!inflight) {
      const controller = new AbortController();
      const job = { controller, waiters: new Set(), promise: null };
      job.promise = this._buildStreamingPlan(vid, quality, controller.signal, nextVids, progressive, allowHevc, key)
        .finally(() => {
          if (this.inFlightPlans.get(inflightKey) === job) this.inFlightPlans.delete(inflightKey);
        });
      job.promise.catch(() => {});
      this.inFlightPlans.set(inflightKey, job);
      inflight = job;
    }

    if (!signal) return inflight.promise;
    if (signal.aborted) throw signal.reason;
    const waiter = Symbol();
    inflight.waiters.add(waiter);
    return await new Promise((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
        inflight.waiters.delete(waiter);
      };
      const onAbort = () => {
        cleanup();
        if (!inflight.waiters.size) inflight.controller.abort(signal.reason);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      inflight.promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    });
  }

  async _buildStreamingPlan(vid, quality, signal, nextVids, progressive, allowHevc, key) {
    const t0 = Date.now();
    logger.info('StreamService', `开始构建流式分片播放计划: vid=${vid}, quality=${quality}`);
    const info = await appSource.fetchAppPlayUrl(vid, {
      quality,
      allowLowerQuality: true,
      allowBytevc2: true,
      allowHevc,
      allowHevcTranscode: this.canTranscodeHevc(),
      signal,
      nextVids,
    });
    if (this.needsTranscode(info.codec, allowHevc)) {
      return progressive && Number.isFinite(info.duration) && info.duration > 0 && info.duration <= 86400
        ? { bytevc2: true, info }
        : null;
    }
    let lastError;
    let hasRangeUnsupported = false;
    const rawVariants = info.variants?.length ? info.variants : [info];
    // 智能排序：在保持编码与画质层级的前提下，结合运行时健康打分优先选出更快 CDN 节点
    const variants = this.sortVariantsByCdnPriority(rawVariants);
    for (let idx = 0; idx < variants.length; idx++) {
      const variant = variants[idx];
      signal.throwIfAborted();
      const tierKey = this.variantTierKey(variant);
      const variantKeyHex = Buffer.isBuffer(variant.contentKey)
        ? variant.contentKey.toString('hex')
        : String(variant.contentKey || info.contentKey || '');
      // 仅将同一画质/编码/密钥的 CDN 镜像作为流中故障切换备选，避免跨文件字节偏移错位
      const alternates = variants.filter((other, j) => {
        if (j === idx || !other?.url || other.url === variant.url) return false;
        if (this.variantTierKey(other) !== tierKey) return false;
        const otherKeyHex = Buffer.isBuffer(other.contentKey)
          ? other.contentKey.toString('hex')
          : String(other.contentKey || info.contentKey || '');
        if (otherKeyHex !== variantKeyHex) return false;
        if (variant.size && other.size && Number(variant.size) !== Number(other.size)) return false;
        return true;
      });
      try {
        const plan = await rangeMedia.prepareRangeMedia(
          { ...variant, contentKey: variant.contentKey || info.contentKey },
          this.requestOptions,
          signal,
          {
            alternates,
            onHostMetrics: (host, metrics) => this.recordHostMetrics(host, metrics),
          }
        );
        // Another request may have started serving a plan while this one was preparing.
        const active = this.plans.get(key);
        if (active && active.activeCount > 0) return active.plan;
        logger.info('StreamService', `流式分片计划构建完成: vid=${vid}, 大小=${plan.size} 字节, 耗时=${Date.now() - t0}ms`);
        const now = Date.now();
        this.plans.set(key, {
          plan,
          expires: now + 90000,
          maxExpires: now + this.planHardTtlMs,
          activeCount: 0,
        });
        while (this.plans.size > 8 || [...this.plans.values()].reduce((sum, item) => sum + item.plan.bytes, 0) > this.maxPlanBytes) {
          this.plans.delete(this.plans.keys().next().value);
        }
        return plan;
      } catch (error) {
        if (error.code === 'RANGE_UNSUPPORTED') {
          hasRangeUnsupported = true;
          logger.warn('StreamService', `CDN节点不支持Range，尝试下一个候选: vid=${vid}`);
          continue;
        }
        lastError = error;
        logger.warn('StreamService', `候选CDN节点异常，尝试下一个候选: ${error.message}`);
      }
    }
    if (hasRangeUnsupported) {
      logger.warn('StreamService', `所有候选CDN节点均不支持Range，回退至内存缓冲模式: vid=${vid}`);
      return null;
    }
    throw lastError || new Error('视频源不可用');
  }

  acquireStreamSlot(res) {
    if (res.destroyed) return false;
    if (this.activeStreams < 3 && !this.waitingStreams.length) {
      this.activeStreams++;
      return true;
    }
    if (this.waitingStreams.length >= 6) return false;
    return new Promise(resolve => {
      let settled = false;
      const waiter = { finish: admitted => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        res.removeListener?.('close', disconnected);
        const index = this.waitingStreams.indexOf(waiter);
        if (index >= 0) this.waitingStreams.splice(index, 1);
        if (admitted) this.activeStreams++;
        resolve(admitted);
      } };
      const disconnected = () => waiter.finish(false);
      const timer = setTimeout(() => waiter.finish(false), 1500);
      timer.unref?.();
      this.waitingStreams.push(waiter);
      res.once?.('close', disconnected);
    });
  }

  releaseStreamSlot() {
    this.activeStreams--;
    while (this.activeStreams < 3 && this.waitingStreams.length) {
      this.waitingStreams[0].finish(true);
    }
  }

  safeStreamErrorMessage(error) {
    const map = {
      EMPTY_RESPONSE: '上游接口返回空响应，请尝试重新生成设备ID后重试',
      DEVICE_REGISTRATION_FAILED: '播放设备注册暂时失败，请稍后重试',
      ETIMEDOUT: '视频流请求超时，请稍后重试',
      SECURITY_BLOCKED: '视频源地址未通过安全检查',
      BYTEVC2_TRANSCODER_UNAVAILABLE: 'ByteVC2 转码器不可用，请重新安装播放器',
      BYTEVC2_TRANSCODE_FAILED: 'ByteVC2 视频转换失败，请稍后重试',
      MISSING_MODEL: '暂未获取到该分集播放源，请稍后重试',
      BUSINESS_REJECTED: '接口暂未提供本集播放信息',
    };
    return map[error?.code] || '视频源加载失败，请稍后重试';
  }

  async handleStream(req, res, vid) {
    const admitted = await this.acquireStreamSlot(res);
    if (!admitted) {
      if (!res.destroyed) { res.writeHead(503); res.end(); }
      return;
    }
    if (res.destroyed) { this.releaseStreamSlot(); return; }
    const nextVids = [];
    if (typeof req.query?.next_vids === 'string' && req.query.next_vids.length <= 1024) {
      for (const v of req.query.next_vids.split(',')) {
        if (nextVids.length >= 20) break;
        const clean = v.trim();
        if (/^\d{1,30}$/.test(clean) && !nextVids.includes(clean)) nextVids.push(clean);
      }
    }
    if (req.query?.next_vid) {
      const clean = String(req.query.next_vid).trim();
      if (/^\d{1,30}$/.test(clean) && !nextVids.includes(clean)) nextVids.push(clean);
    }
    // 当前集或即将切换的下一集正在预热时保留在途预热，仅在跳到无关分集时取消旧预热。
    if (this.planPrefetch && this.planPrefetchVid !== String(vid) && !nextVids.includes(this.planPrefetchVid)) {
      this.planPrefetch.abort();
    }
    const controller = new AbortController();
    this.streamControllers.add(controller);
    const disconnected = () => { if (!res.writableEnded) controller.abort(new Error('Playback disconnected')); };
    res.once?.('close', disconnected);
    const t0 = Date.now();
    const refreshToken = req.query?.refresh ? String(req.query.refresh).trim() : '';
    const isRefresh = Boolean(refreshToken && refreshToken !== '0' && refreshToken !== 'false');
    const quality = normalizeDownloadQuality(req.query?.quality || 'auto');
    const allowHevc = req.query?.hevc !== '0';
    const planKey = this.cacheKey(vid, quality, allowHevc);
    if (isRefresh) {
      const refreshKey = `${planKey}:${refreshToken}`;
      if (!this.consumedRefreshes.has(refreshKey)) {
        this.consumedRefreshes.set(refreshKey, Date.now());
        this.plans.delete(this.cacheKey(vid, quality, true));
        this.plans.delete(this.cacheKey(vid, quality, false));
        this.plans.delete(String(vid));
        this.cache.delete(this.cacheKey(vid, quality, true));
        this.cache.delete(this.cacheKey(vid, quality, false));
        this.fragmentCache.delete(this.cacheKey(vid, quality, true));
        this.fragmentCache.delete(this.cacheKey(vid, quality, false));
        this.cache.delete(String(vid));
        appSource.clearEntryCache?.(vid);
        logger.info('StreamService', `收到单次有效刷新指令，已清空播放计划与模型缓存: vid=${vid}, token=${refreshToken}`);
        while (this.consumedRefreshes.size > 200) {
          this.consumedRefreshes.delete(this.consumedRefreshes.keys().next().value);
        }
      }
    }
    let activePlanEntry = null;
    let upstreamReadError = null;
    try {
      logger.info('StreamService', `收到流媒体Range请求: vid=${vid}, Range=${req.headers.range || '全量'}, quality=${quality}`);
      if (this.cache.has(planKey) || (allowHevc && this.cache.has(String(vid)))) {
        logger.info('StreamService', `命中完整视频内存缓存，直接进入缓冲分片播放: vid=${vid}, quality=${quality}`);
        return await this.handleBufferedStream(req, res, vid, allowHevc);
      }
      const cachedFragment = this.fragmentCache.get(planKey);
      if (cachedFragment && (req.query?.mse === '1' || req.query?.mse === 'stream')) {
        this.fragmentCache.delete(planKey);
        this.fragmentCache.set(planKey, cachedFragment);
        if (req.query.mse === 'stream') {
          res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': cachedFragment.buffer.length, 'Cache-Control': 'no-store' });
          res.end(cachedFragment.buffer);
        } else {
          res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Stream-Mode': 'bytevc2-progressive' });
          res.end(JSON.stringify({ code: 'BYTEVC2_PROGRESSIVE', duration: cachedFragment.duration }));
        }
        return;
      }
      const progressive = req.query?.mse === '1' || req.query?.mse === 'stream';
      const plan = await this.getStreamingPlan(vid, quality, controller.signal, 0, nextVids, progressive, allowHevc);
      if (!plan) return await this.handleBufferedStream(req, res, vid, allowHevc);
      const planEntry = this.plans.get(planKey);
      if (planEntry?.plan === plan) {
        planEntry.activeCount = (planEntry.activeCount || 0) + 1;
        planEntry.played = true;
        if (!planEntry.maxExpires) planEntry.maxExpires = Date.now() + this.planHardTtlMs;
        activePlanEntry = planEntry;
      }
      if (plan.bytevc2) {
        if (req.query?.mse !== 'stream') {
          res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Stream-Mode': 'bytevc2-progressive' });
          res.end(JSON.stringify({ code: 'BYTEVC2_PROGRESSIVE', duration: plan.info.duration }));
          return;
        }
        if (req.method === 'HEAD') { res.writeHead(405); res.end(); return; }
        const existing = this.inFlight.get(planKey);
        if (existing?.background) existing.controller.abort(new Error('Progressive playback started'));
        const { buffer, variant } = await this.downloadFastestMedia(plan.info.variants, plan.info, 25000, controller.signal);
        const rawKey = variant.contentKey || plan.info.contentKey;
        const key = Buffer.isBuffer(rawKey) ? rawKey : Buffer.from(rawKey || '', 'hex');
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' });
        const service = this;
        async function* collectFragments() {
          const started = Date.now();
          let size = 0;
          let chunks = [];
          for await (const chunk of service.progressiveTranscode(buffer, key, controller.signal)) {
            if (!size) logger.info('StreamService', `[ByteVC2] 首批转换数据就绪: vid=${vid}, 耗时=${Date.now() - started}ms`);
            size += chunk.length;
            if (chunks && size <= 64 * 1024 * 1024) chunks.push(chunk);
            else chunks = null;
            yield chunk;
          }
          if (chunks && !controller.signal.aborted) {
            service.fragmentCache.set(planKey, { buffer: Buffer.concat(chunks, size), duration: plan.info.duration });
            while (service.fragmentCache.size > 2 || [...service.fragmentCache.values()].reduce((n, item) => n + item.buffer.length, 0) > 64 * 1024 * 1024) {
              service.fragmentCache.delete(service.fragmentCache.keys().next().value);
            }
          }
          logger.info('StreamService', `[ByteVC2] 分片转换完成: vid=${vid}, 输出=${size} 字节, 耗时=${Date.now() - started}ms`);
        }
        await pipeline(Readable.from(collectFragments(), { objectMode: false }), res);
        return;
      }
      const total = plan.size;
      let start = 0, end = total - 1;
      if (req.headers.range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
        if (!match || (!match[1] && !match[2])) { res.writeHead(416, { 'Content-Range': `bytes */${total}` }); res.end(); return; }
        if (!match[1]) {
          const suffix = Number(match[2]);
          start = Number.isSafeInteger(suffix) && suffix > 0 ? Math.max(0, total - suffix) : NaN;
        } else { start = Number(match[1]); end = match[2] ? Number(match[2]) : total - 1; }
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= total) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` }); res.end(); return;
        }
        end = Math.min(end, total - 1);
      }
      if (res.destroyed) return;
      res.writeHead(req.headers.range ? 206 : 200, {
        'Content-Type': 'video/mp4', 'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store',
        ...(req.headers.range ? { 'Content-Range': `bytes ${start}-${end}/${total}` } : {})
      });
      if (req.method === 'HEAD') { res.end(); return; }
      const guardedRead = async function* () {
        try {
          for await (const chunk of plan.read(start, end, controller.signal)) {
            yield chunk;
          }
        } catch (err) {
          if (!controller.signal.aborted && err?.code !== 'ERR_STREAM_PREMATURE_CLOSE' && err?.code !== 'ECONNRESET') {
            upstreamReadError = err;
          }
          throw err;
        }
      };
      await pipeline(Readable.from(guardedRead(), { objectMode: false, highWaterMark: 64 * 1024 }), res);
      if (activePlanEntry) {
        const now = Date.now();
        activePlanEntry.expires = activePlanEntry.maxExpires
          ? Math.min(activePlanEntry.maxExpires, now + 90000)
          : now + 90000;
      }
      logger.info('StreamService', `流式分片传输完成: vid=${vid}, 区间=${start}-${end}/${total}, 耗时=${Date.now() - t0}ms`);
      const followVids = nextVids.filter(v => v !== String(req.query?.next_vid) && v !== String(vid));
      if (allowHevc) this.prefetch(req.query?.next_vid, quality, true, 0, followVids);
      else this.prefetch(req.query?.next_vid, quality, true, 0, followVids, false);
    } catch (error) {
      const effectiveError = upstreamReadError || error;
      const isClientAbort = !upstreamReadError && (
        controller.signal.aborted ||
        effectiveError.name === 'AbortError' ||
        effectiveError.code === 'ERR_STREAM_PREMATURE_CLOSE' ||
        effectiveError.code === 'ECONNRESET' ||
        effectiveError.message === 'Playback disconnected'
      );

      if (!isClientAbort) {
        // CDN 签名过期或流中读取失败时主动驱逐失效计划，下次请求直接获取最新地址
        if (activePlanEntry && this.plans.get(planKey) === activePlanEntry) {
          this.plans.delete(planKey);
        }
        logger.error('StreamService', `流媒体播放异常 vid=${vid}: ${effectiveError.message}`);
        if (!res.destroyed) {
          if (!res.headersSent) {
            res.writeHead(500, {
              'Content-Type': 'application/json',
              'X-Stream-Error-Code': effectiveError.code || 'STREAM_ERROR',
            });
            res.end(JSON.stringify({
              code: effectiveError.code || 'STREAM_ERROR',
              error: this.safeStreamErrorMessage(effectiveError),
            }));
          }
          else res.destroy(effectiveError);
        }
      } else {
        logger.info('StreamService', `客户端断开连接 (Seek/切集): vid=${vid}`);
      }
    } finally {
      if (activePlanEntry) {
        activePlanEntry.activeCount = Math.max(0, (activePlanEntry.activeCount || 1) - 1);
      }
      res.removeListener?.('close', disconnected);
      this.streamControllers.delete(controller);
      this.releaseStreamSlot();
    }
  }

  async handleBufferedStream(req, res, vid, allowHevc = req.query?.hevc !== '0') {
    try {
      const controller = new AbortController();
      const disconnected = () => { if (!res.writableEnded) controller.abort(new Error('Playback disconnected')); };
      res.once?.('close', disconnected);
      let buffer;
      try {
        buffer = await this.getDecryptedBuffer(vid, req.query?.quality || 'auto', { signal: controller.signal, allowHevc });
      } finally {
        res.removeListener?.('close', disconnected);
      }
      if (res.destroyed) return;
      const nextVids = [];
      if (typeof req.query?.next_vids === 'string' && req.query.next_vids.length <= 1024) {
        for (const v of req.query.next_vids.split(',')) {
          if (nextVids.length >= 20) break;
          const clean = v.trim();
          if (/^\d{1,30}$/.test(clean) && !nextVids.includes(clean)) nextVids.push(clean);
        }
      }
      const followVids = nextVids.filter(v => v !== String(req.query?.next_vid) && v !== String(vid));
      if (req.method === 'GET' && !res.destroyed) {
        if (allowHevc) this.prefetch(req.query?.next_vid, req.query?.quality || 'auto', false, 0, followVids);
        else this.prefetch(req.query?.next_vid, req.query?.quality || 'auto', false, 0, followVids, false);
      }
      const total = buffer.length;
      const range = req.headers.range;

      if (!range) {
        // 无 Range 头，直接返回完整流
        res.writeHead(200, {
          'Content-Length': total,
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'private, no-store'
        });
        if (req.method === 'HEAD') return res.end();
        return res.end(buffer);
      }

      // 解析 Range 头，例如 "bytes=0-1048575"
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      let start = NaN, end = NaN;
      if (match && (match[1] || match[2])) {
        if (!match[1]) {
          const suffix = Number(match[2]);
          if (Number.isSafeInteger(suffix) && suffix > 0) {
            start = Math.max(0, total - suffix);
            end = total - 1;
          }
        } else {
          start = Number(match[1]);
          end = match[2] ? Number(match[2]) : total - 1;
        }
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      end = Math.min(end, total - 1);
      const chunkSize = (end - start) + 1;

      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': 'video/mp4',
        'Cache-Control': 'private, no-store'
      });

      if (req.method === 'HEAD') return res.end();
      res.end(buffer.subarray(start, end + 1));
    } catch (err) {
      const isClientAbort = err?.name === 'AbortError' ||
        err?.code === 'ERR_CANCELED' ||
        err?.message === 'Playback disconnected';
      if (isClientAbort) {
        logger.info('StreamService', `客户端断开连接 (缓冲播放取消): vid=${vid}`);
        return;
      }
      logger.error('StreamService', `缓冲播放流服务异常 vid=${vid}: ${err?.message || err}`);
      if (res.destroyed) return;
      if (!res.headersSent) {
        res.writeHead(err.status || 500, {
          'Content-Type': 'application/json',
          'X-Stream-Error-Code': err.code || 'STREAM_ERROR',
        });
        res.end(JSON.stringify({
          code: err.code || 'STREAM_ERROR',
          error: this.safeStreamErrorMessage(err),
        }));
      }
    }
  }
}

module.exports = new StreamService();
