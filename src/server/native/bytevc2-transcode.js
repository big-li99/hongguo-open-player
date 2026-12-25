// SPDX-License-Identifier: GPL-3.0-only
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { assertUnencryptedMp4 } = require('./hongguo');

let cachedHevcDecoderBinary;
let cachedHevcDecoderSupport = false;
const activeChildren = new Set();
const activeTempDirs = new Set();

function supportsHevcDecoder() {
  const bin = binaryPath();
  if (cachedHevcDecoderBinary === bin) return cachedHevcDecoderSupport;
  cachedHevcDecoderBinary = bin;
  try {
    const res = spawnSync(bin, ['-hide_banner', '-decoders'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    cachedHevcDecoderSupport = res.status === 0 && /\bhevc\b/.test(res.stdout || '');
  } catch (_) {
    cachedHevcDecoderSupport = false;
  }
  return cachedHevcDecoderSupport;
}

function binaryPath() {
  if (process.env.HONGGUO_BVC2_FFMPEG) return process.env.HONGGUO_BVC2_FFMPEG;
  const executable = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  return process.resourcesPath
    ? path.join(process.resourcesPath, 'bytevc2', executable)
    : path.resolve(__dirname, '../../../build/bytevc2', process.arch, executable);
}

function killWithEscalation(child, escalationMs = 2500) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill('SIGTERM'); } catch (_) {}
  const forceTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch (_) {}
    }
  }, escalationMs);
  forceTimer.unref?.();
  child.once('close', () => clearTimeout(forceTimer));
  child.once('error', () => clearTimeout(forceTimer));
}

function canCopyAacAudio(buffer, key) {
  // 仅对未加密且明确包含 mp4a 音轨原子的 MP4 尝试 -c:a copy，避免加密音轨或非 AAC 封装异常
  if (key && key.length > 0) return false;
  if (!Buffer.isBuffer(buffer) || buffer.length < 64) return false;
  return buffer.includes(Buffer.from('mp4a', 'latin1'));
}

async function runTranscodeOnce(input, output, key, audioCodec, signal) {
  await new Promise((resolve, reject) => {
    let settled = false;
    let errors = '';
    let stoppedReason;
    const child = spawn(binaryPath(), ['-hide_banner', '-loglevel', 'error', '-nostdin',
      ...(key.length ? ['-decryption_key', key.toString('hex')] : []),
      '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '25',
      '-pix_fmt', 'yuv420p', '-c:a', audioCodec, '-movflags', '+faststart', '-y', output],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    activeChildren.add(child);
    const done = error => {
      if (settled) return;
      settled = true;
      activeChildren.delete(child);
      clearTimeout(timer);
      clearInterval(sizeCheck);
      signal?.removeEventListener('abort', abort);
      error ? reject(error) : resolve();
    };
    const abort = () => killWithEscalation(child);
    const timer = setTimeout(() => { stoppedReason = 'ByteVC2 视频转换超时'; killWithEscalation(child); }, 5 * 60 * 1000);
    timer.unref?.();
    const sizeCheck = setInterval(() => {
      fs.stat(output).then(stat => {
        if (stat.size >= 128 * 1024 * 1024 && !settled) {
          stoppedReason = 'ByteVC2 视频转换结果过大';
          killWithEscalation(child);
        }
      }).catch(() => {});
    }, 500);
    sizeCheck.unref?.();
    child.stderr.on('data', data => { if (errors.length < 4096) errors += data.toString().slice(0, 4096 - errors.length); });
    child.on('error', error => done(Object.assign(new Error('ByteVC2 转码器不可用，请重新安装播放器'), { code: 'BYTEVC2_TRANSCODER_UNAVAILABLE', cause: error })));
    child.on('close', code => {
      if (signal?.aborted) return done(signal.reason || new Error('播放已取消'));
      if (stoppedReason) return done(Object.assign(new Error(stoppedReason), { code: 'BYTEVC2_TRANSCODE_FAILED' }));
      if (code !== 0) return done(Object.assign(new Error('ByteVC2 视频转换失败'), { code: 'BYTEVC2_TRANSCODE_FAILED', detail: errors }));
      done();
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

async function transcodeBytevc2(buffer, key, signal) {
  signal?.throwIfAborted();
  if (!Buffer.isBuffer(key) || ![0, 16].includes(key.length)) throw new Error('ByteVC2 片源密钥无效');
  if (!key.length) assertUnencryptedMp4(buffer);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hongguo-bvc2-'));
  activeTempDirs.add(dir);
  const input = path.join(dir, 'input.mp4');
  const output = path.join(dir, 'output.mp4');
  try {
    await fs.writeFile(input, buffer, { mode: 0o600, signal });
    const preferCopy = canCopyAacAudio(buffer, key);
    try {
      await runTranscodeOnce(input, output, key, preferCopy ? 'copy' : 'aac', signal);
    } catch (error) {
      if (preferCopy && error?.code === 'BYTEVC2_TRANSCODE_FAILED' && !signal?.aborted) {
        await runTranscodeOnce(input, output, key, 'aac', signal);
      } else {
        throw error;
      }
    }
    const stat = await fs.stat(output);
    if (!stat.size || stat.size >= 128 * 1024 * 1024) throw new Error('ByteVC2 视频转换结果过大或为空');
    return await fs.readFile(output, { signal });
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    activeTempDirs.delete(dir);
  }
}

async function* streamBytevc2(buffer, key, signal) {
  signal?.throwIfAborted();
  if (!Buffer.isBuffer(key) || ![0, 16].includes(key.length)) throw new Error('ByteVC2 片源密钥无效');
  if (!key.length) assertUnencryptedMp4(buffer);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hongguo-bvc2-stream-'));
  activeTempDirs.add(dir);
  let child;
  let completion;
  let timer;
  let abort;
  try {
    const input = path.join(dir, 'input.mp4');
    await fs.writeFile(input, buffer, { mode: 0o600, signal });
    const audioCodec = canCopyAacAudio(buffer, key) ? 'copy' : 'aac';
    child = spawn(binaryPath(), ['-hide_banner', '-loglevel', 'error', '-nostdin',
      ...(key.length ? ['-decryption_key', key.toString('hex')] : []),
      '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '25',
      '-pix_fmt', 'yuv420p', '-g', '30', '-c:a', audioCodec, '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    activeChildren.add(child);
    let errors = '';
    child.stderr.on('data', data => { if (errors.length < 4096) errors += data.toString().slice(0, 4096 - errors.length); });
    completion = new Promise(resolve => {
      child.once('error', error => { activeChildren.delete(child); resolve({ error }); });
      child.once('close', code => { activeChildren.delete(child); resolve({ code }); });
    });
    abort = () => killWithEscalation(child);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    timer = setTimeout(abort, 5 * 60 * 1000);
    timer.unref?.();
    let size = 0;
    for await (const chunk of child.stdout) {
      signal?.throwIfAborted();
      size += chunk.length;
      if (size > 128 * 1024 * 1024) throw new Error('ByteVC2 视频转换结果过大');
      yield chunk;
    }
    const result = await completion;
    signal?.throwIfAborted();
    if (result.error || result.code !== 0 || !size) throw Object.assign(new Error('ByteVC2 视频转换失败'), { code: 'BYTEVC2_TRANSCODE_FAILED', detail: errors });
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
    if (child) {
      killWithEscalation(child, 1500);
      if (completion) {
        await Promise.race([completion, new Promise(resolve => setTimeout(resolve, 2500).unref?.())]);
      }
      activeChildren.delete(child);
    }
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    activeTempDirs.delete(dir);
  }
}

async function shutdownTranscoders(timeoutMs = 2500) {
  const waits = [];
  for (const child of [...activeChildren]) {
    waits.push(new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
      const finish = () => { clearTimeout(timer); resolve(); };
      child.once('close', finish);
      child.once('error', finish);
      killWithEscalation(child, Math.min(1000, timeoutMs));
    }));
  }
  await Promise.allSettled(waits);
  const dirs = [...activeTempDirs];
  activeTempDirs.clear();
  await Promise.allSettled(dirs.map(dir => fs.rm(dir, { recursive: true, force: true })));
}

async function cleanupStaleTempDirs(maxAgeMs = 60 * 60 * 1000) {
  try {
    const tmpRoot = os.tmpdir();
    const entries = await fs.readdir(tmpRoot, { withFileTypes: true });
    const now = Date.now();
    await Promise.allSettled(entries
      .filter(entry => entry.isDirectory() && entry.name.startsWith('hongguo-bvc2-'))
      .map(async entry => {
        const fullPath = path.join(tmpRoot, entry.name);
        if (activeTempDirs.has(fullPath)) return;
        const stat = await fs.stat(fullPath).catch(() => null);
        if (stat && now - stat.mtimeMs > maxAgeMs) {
          await fs.rm(fullPath, { recursive: true, force: true });
        }
      }));
  } catch (_) {}
}

module.exports = {
  binaryPath,
  supportsHevcDecoder,
  transcodeBytevc2,
  streamBytevc2,
  shutdownTranscoders,
  cleanupStaleTempDirs,
};
