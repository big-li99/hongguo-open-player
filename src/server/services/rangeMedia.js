// SPDX-License-Identifier: GPL-3.0-only
const axios = require('axios');
const crypto = require('node:crypto');
const { createMp4StreamingPlan } = require('../native/hongguo');
const logger = require('./logger');

const STREAM_CHUNK_BYTES = 512 * 1024;
const PREFETCH_WINDOW = 2;
const TAIL_MOOV_MAX_BYTES = 4 * 1024 * 1024;

function normalizeCandidates(variant, alternates = []) {
  const seen = new Set();
  const list = [];
  for (const item of [variant, ...(Array.isArray(alternates) ? alternates : [])]) {
    if (!item || typeof item.url !== 'string' || !item.url || seen.has(item.url)) continue;
    seen.add(item.url);
    list.push({
      url: item.url,
      userAgent: item.userAgent || variant.userAgent || '',
    });
  }
  return list;
}

function safeHostname(url) {
  try { return new URL(url).hostname; } catch (_) { return ''; }
}

async function prepareRangeMedia(variant, requestOptions, signal, extraOptions = {}) {
  const headers = { 'Accept-Encoding': 'identity', ...(variant.userAgent ? { 'User-Agent': variant.userAgent } : {}) };
  const options = { ...requestOptions(variant.url), maxRedirects: 0, headers, signal,
    timeout: 15000, responseType: 'arraybuffer', maxContentLength: 4 * 1024 * 1024 };
  const onHostMetrics = typeof extraOptions?.onHostMetrics === 'function' ? extraOptions.onHostMetrics : null;
  const candidates = normalizeCandidates(variant, extraOptions?.alternates);
  let activeCandidateIdx = 0;

  let total;
  let prefix;
  let tailBuf = null;
  let tailStart = -1;

  async function read(start, end) {
    signal?.throwIfAborted();
    if (prefix && end < prefix.length) return prefix.subarray(start, end + 1);
    if (tailBuf && start >= tailStart && end < tailStart + tailBuf.length) {
      return tailBuf.subarray(start - tailStart, end - tailStart + 1);
    }
    const t0 = Date.now();
    const response = await axios.get(variant.url, { ...options, headers: { ...headers, Range: `bytes=${start}-${end}` } });
    if (response.status === 200) throw Object.assign(new Error('CDN does not support byte ranges'), { code: 'RANGE_UNSUPPORTED' });
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers['content-range'] || '');
    const buf = Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data);
    if (response.status !== 206 || !match || Number(match[1]) !== start || Number(match[2]) !== end ||
        (total && Number(match[3]) !== total) || buf.length !== end - start + 1) throw new Error('Invalid CDN range response');
    total ||= Number(match[3]);
    if (!Number.isSafeInteger(total) || total < 8 || total > 1024 * 1024 * 1024) throw new Error('MP4 size exceeds supported range');
    onHostMetrics?.(safeHostname(variant.url), { ok: true, bytes: buf.length, elapsedMs: Date.now() - t0 });
    return buf;
  }

  // A bounded first window combines the size probe with common front-loaded metadata.
  const probeStart = Date.now();
  let probe;
  try {
    probe = await axios.get(variant.url, { ...options, responseType: 'stream', headers: { ...headers, Range: 'bytes=0-65535' } });
  } catch (err) {
    if (!signal?.aborted) onHostMetrics?.(safeHostname(variant.url), { ok: false });
    throw err;
  }
  probe.data.on('error', () => {});
  if (probe.status !== 206) {
    probe.data.destroy();
    throw Object.assign(new Error('CDN does not support byte ranges'), { code: 'RANGE_UNSUPPORTED' });
  }
  const probeRange = /^bytes 0-(\d+)\/(\d+)$/.exec(probe.headers['content-range'] || '');
  if (!probeRange) { probe.data.destroy(); throw new Error('Invalid CDN size probe'); }
  const probeEnd = Number(probeRange[1]);
  total = Number(probeRange[2]);
  if (!Number.isSafeInteger(total) || total < 8 || total > 1024 * 1024 * 1024 ||
      probeEnd !== Math.min(total - 1, 65535)) {
    probe.data.destroy();
    throw new Error('Invalid CDN size probe');
  }
  const chunks = [];
  let prefixSize = 0;
  for await (const chunk of probe.data) {
    signal?.throwIfAborted();
    prefixSize += chunk.length;
    if (prefixSize > probeEnd + 1) { probe.data.destroy(); throw new Error('Invalid CDN range response'); }
    chunks.push(chunk);
  }
  if (prefixSize !== probeEnd + 1) throw new Error('Invalid CDN range response');
  prefix = Buffer.concat(chunks, prefixSize);
  onHostMetrics?.(safeHostname(variant.url), { ok: true, bytes: prefixSize, elapsedMs: Date.now() - probeStart });

  const boxes = [];
  let metadata;
  for (let offset = 0; offset < total;) {
    if (boxes.length >= 128) throw new Error('Too many MP4 boxes');
    // 若已跨过首部 64KB 且剩余尾部在 4MB 内（典型 moov 在 mdat 之后），一次拉取整个尾部避免多次 16B 往返
    if (offset >= prefix.length && !tailBuf && total - offset <= TAIL_MOOV_MAX_BYTES) {
      tailBuf = await read(offset, total - 1);
      tailStart = offset;
    }
    const header = await read(offset, Math.min(offset + 15, total - 1));
    let size = header.readUInt32BE(0);
    const minimum = size === 1 ? 16 : 8;
    if (size === 1) {
      if (header.length < 16) throw new Error('Truncated extended MP4 header');
      size = Number(header.readBigUInt64BE(8));
    } else if (size === 0) size = total - offset;
    if (!Number.isSafeInteger(size) || size < minimum || offset + size > total) throw new Error('Invalid remote MP4 box');
    const typ = header.toString('latin1', 4, 8);
    boxes.push({ off: offset, size, typ });
    if (typ === 'moov') {
      if (metadata || size > 4 * 1024 * 1024) throw new Error('Unsupported MP4 metadata');
      metadata = await read(offset, offset + size - 1);
    }
    offset += size;
  }
  tailBuf = null;
  if (!metadata) throw new Error('MP4 metadata is missing');
  const plan = createMp4StreamingPlan(metadata, boxes, total);
  const key = Buffer.isBuffer(variant.contentKey) ? variant.contentKey : Buffer.from(variant.contentKey || '', 'hex');
  if (plan.encrypted && key.length !== 16) throw new Error('Invalid CENC key');
  logger.info('RangeMedia', `MP4 CENC元数据解析完成: 总大小=${total} 字节, Boxes=[${boxes.map(b => b.typ).join(',')}], moov大小=${metadata.length} 字节, CENC加密样本数=${plan.samples.length}`);

  function decryptChunkInPlace(data, remote) {
    const length = data.length;
    let lo = 0, hi = plan.samples.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (plan.samples[mid].offset + plan.samples[mid].size <= remote) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < plan.samples.length && plan.samples[i].offset < remote + length; i++) {
      const sample = plan.samples[i];
      const begin = Math.max(remote, sample.offset), finish = Math.min(remote + length, sample.offset + sample.size);
      if (begin >= finish) continue;
      const withinSample = begin - sample.offset;
      const iv = Buffer.alloc(16); sample.iv.copy(iv);
      iv.writeBigUInt64BE(BigInt(Math.floor(withinSample / 16)), 8);
      const decipher = crypto.createDecipheriv('aes-128-ctr', key, iv);
      // Discard the partial block's keystream before the requested ciphertext.
      if (withinSample % 16) decipher.update(Buffer.alloc(withinSample % 16));
      const plain = decipher.update(data.subarray(begin - remote, finish - remote));
      decipher.final();
      plain.copy(data, begin - remote);
    }
    return data;
  }

  async function fetchChunkWithFailover(remote, length, chunkSignal) {
    chunkSignal?.throwIfAborted();
    // 复用初始 64KB 探测缓冲，避免首个播放 Range 重复拉取文件头
    if (prefix && remote + length <= prefix.length) {
      return Buffer.from(prefix.subarray(remote, remote + length));
    }
    let lastError;
    const count = candidates.length;
    for (let attempt = 0; attempt < count; attempt++) {
      chunkSignal?.throwIfAborted();
      const idx = (activeCandidateIdx + attempt) % count;
      const cand = candidates[idx];
      const candHeaders = { 'Accept-Encoding': 'identity', ...(cand.userAgent ? { 'User-Agent': cand.userAgent } : {}), Range: `bytes=${remote}-${remote + length - 1}` };
      const candOptions = {
        ...requestOptions(cand.url),
        maxRedirects: 0,
        headers: candHeaders,
        signal: chunkSignal,
        timeout: 15000,
        responseType: 'arraybuffer',
        maxContentLength: 4 * 1024 * 1024,
      };
      const t0 = Date.now();
      try {
        const response = await axios.get(cand.url, candOptions);
        const buf = Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data);
        if (response.status !== 206 || response.headers['content-range'] !== `bytes=${remote}-${remote + length - 1}/${total}`.replace('=', ' ') || buf.length !== length) {
          throw new Error('Invalid streaming media range');
        }
        onHostMetrics?.(safeHostname(cand.url), { ok: true, bytes: buf.length, elapsedMs: Date.now() - t0 });
        if (idx !== activeCandidateIdx) {
          logger.info('RangeMedia', `流式分片已动态切换至备用 CDN: [${safeHostname(cand.url)}]`);
          activeCandidateIdx = idx;
        }
        return buf;
      } catch (err) {
        if (chunkSignal?.aborted) throw err;
        onHostMetrics?.(safeHostname(cand.url), { ok: false });
        lastError = err;
        if (attempt + 1 < count) {
          logger.warn('RangeMedia', `分片读取失败 [${safeHostname(cand.url)}]: ${err.message}，尝试同画质备用 CDN...`);
        }
      }
    }
    throw lastError || new Error('Invalid streaming media range');
  }

  // The metadata request signal belongs to a single acquisition. Each response
  // receives its own cancellation signal, so cached plans outlive closed requests.
  return {
    size: plan.size,
    bytes: prefix.length + metadata.length * 2 + plan.samples.length * 160 + plan.segments.length * 64,
    async *read(start, end, responseSignal) {
      for (const segment of plan.segments) {
        responseSignal?.throwIfAborted();
        const from = Math.max(start, segment.start), to = Math.min(end, segment.start + segment.size - 1);
        if (from > to) continue;
        if (segment.buffer) { yield segment.buffer.subarray(from - segment.start, to - segment.start + 1); continue; }

        // 切分本段所需分片：先切出可由 64KB prefix 零延迟命中的前缀，再按 512KB 切分
        const tasks = [];
        for (let position = from; position <= to;) {
          const remote = segment.remote + position - segment.start;
          let length = Math.min(STREAM_CHUNK_BYTES, to - position + 1);
          if (prefix && remote < prefix.length && remote + length > prefix.length) {
            length = prefix.length - remote;
          }
          tasks.push({ remote, length });
          position += length;
        }

        // 保守 2 路滑动窗口并发预读，发生 Seek/断开/异常时立刻中止窗口内全部在途预读
        const windowController = new AbortController();
        const combinedSignal = responseSignal
          ? AbortSignal.any([responseSignal, windowController.signal])
          : windowController.signal;
        const inFlight = new Map();
        const launch = (index) => {
          if (index >= tasks.length || inFlight.has(index)) return;
          const { remote, length } = tasks[index];
          const p = fetchChunkWithFailover(remote, length, combinedSignal)
            .then(data => decryptChunkInPlace(data, remote));
          // Prevent unhandledRejection if an earlier chunk fails or client disconnects
          p.catch(() => {});
          inFlight.set(index, p);
        };

        try {
          for (let i = 0; i < Math.min(PREFETCH_WINDOW, tasks.length); i++) launch(i);
          for (let i = 0; i < tasks.length; i++) {
            responseSignal?.throwIfAborted();
            launch(i + PREFETCH_WINDOW - 1);
            const data = await inFlight.get(i);
            inFlight.delete(i);
            yield data;
          }
        } finally {
          windowController.abort(new Error('Range read finished'));
        }
      }
    }
  };
}

module.exports = { prepareRangeMedia };
