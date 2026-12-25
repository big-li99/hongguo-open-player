// SPDX-License-Identifier: GPL-3.0-only
// Feed fragmented MP4 into the browser while it is being transcoded.
(function (root) {
  const MIME = 'video/mp4; codecs="avc1.42c028, mp4a.40.2"';
  function supported() {
    return typeof MediaSource !== 'undefined' && typeof MediaSource.isTypeSupported === 'function' &&
      MediaSource.isTypeSupported(MIME) && typeof ReadableStream !== 'undefined';
  }
  function start(video, url, duration, onError) {
    const controller = new AbortController();
    const media = new MediaSource();
    const objectUrl = URL.createObjectURL(media);
    let stopped = false;
    let reader;
    let activeSource = null;

    function stop() {
      if (stopped) return;
      stopped = true;
      controller.abort();
      reader?.cancel().catch(() => {});
      try {
        if (activeSource && media.readyState === 'open' && typeof activeSource.abort === 'function') {
          activeSource.abort();
        }
      } catch (_) {}
      URL.revokeObjectURL(objectUrl);
      if (video && video.src === objectUrl && typeof video.removeAttribute === 'function') {
        try {
          video.removeAttribute('src');
          if (typeof video.load === 'function') video.load();
        } catch (_) {}
      }
    }

    function waitSourceUpdate(source, action) {
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          source.removeEventListener('updateend', success);
          source.removeEventListener('error', failure);
          controller.signal.removeEventListener('abort', cancelled);
        };
        const success = () => { cleanup(); resolve(); };
        const failure = () => { cleanup(); reject(new Error('视频片段无法解码')); };
        const cancelled = () => { cleanup(); reject(new DOMException('Cancelled', 'AbortError')); };
        source.addEventListener('updateend', success, { once: true });
        source.addEventListener('error', failure, { once: true });
        controller.signal.addEventListener('abort', cancelled, { once: true });
        try { action(); } catch (error) { cleanup(); reject(error); }
      });
    }

    video.src = objectUrl;
    const ready = new Promise((resolve, reject) => {
      media.addEventListener('sourceopen', resolve, { once: true });
      controller.signal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true });
    });
    (async () => {
      await ready;
      const source = media.addSourceBuffer(MIME);
      activeSource = source;
      if (Number.isFinite(duration) && duration > 0) {
        media.duration = duration;
      }
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok || !response.body) throw new Error('视频转换流不可用');
      reader = response.body.getReader();
      while (!stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        try {
          await waitSourceUpdate(source, () => source.appendBuffer(value));
        } catch (err) {
          // 长集转码流触发 QuotaExceededError 时驱逐当前播放点之前的旧缓冲再重试一次
          if (!stopped && err?.name === 'QuotaExceededError' && source.buffered?.length > 0 && typeof source.remove === 'function') {
            const removeStart = source.buffered.start(0);
            const currentPos = Number.isFinite(video?.currentTime) ? video.currentTime : 0;
            const removeEnd = Math.max(removeStart + 1, currentPos - 15);
            if (removeEnd > removeStart) {
              await waitSourceUpdate(source, () => source.remove(removeStart, removeEnd));
              await waitSourceUpdate(source, () => source.appendBuffer(value));
              continue;
            }
          }
          throw err;
        }
      }
      if (!stopped && media.readyState === 'open') media.endOfStream();
    })().catch(error => { if (!stopped) { stop(); onError(error); } });
    return { stop };
  }
  root.Bytevc2Stream = { supported, start };
})(typeof window !== 'undefined' ? window : globalThis);
