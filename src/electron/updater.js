// SPDX-License-Identifier: GPL-3.0-only
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');
const zlib = require('node:zlib');
const {
  UPDATE_MANIFEST_URL,
  UPDATE_RELEASE_BASE,
  GITHUB_MIRROR_PREFIXES,
  SHELL_API_VERSION,
  normalizeVersion,
  isNewerVersion,
  isAllowedReleasePageUrl,
  buildCandidateUrls,
  evaluateCompatibility,
  validateManifest,
  readUpdateState,
  markBootHealthy,
  clearRolledBackNotice,
  stageHotUpdate,
  resetToBundled,
  isAsarHeaderValid,
  rawFs,
} = require('./update-utils');

const MANIFEST_TIMEOUT_MS = 12000;
const DOWNLOAD_STALL_TIMEOUT_MS = 25000;
const PROGRESS_EMIT_INTERVAL_MS = 150;
const MAX_DOWNLOAD_BYTES = 128 * 1024 * 1024;

function readLocalJson(filePath) {
  try {
    if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {}
  return null;
}

function resolveDefaultBootInfo({ app, updatesDirOverride } = {}) {
  if (globalThis.__HONGGUO_BOOT_INFO__) {
    return { ...globalThis.__HONGGUO_BOOT_INFO__ };
  }
  const pkg = readLocalJson(path.join(__dirname, '../../package.json')) || {};
  const bundledVersion = normalizeVersion(pkg.version) ||
    (typeof app?.getVersion === 'function' ? normalizeVersion(app.getVersion()) : '') ||
    '1.0.0';
  const fileMeta = readLocalJson(path.join(__dirname, 'build-meta.json')) || {};
  const electronVersion = String(process.versions?.electron || fileMeta.electronVersion || '');
  const majorMatch = /^(\d+)/.exec(electronVersion);
  const electronMajor = majorMatch ? Number.parseInt(majorMatch[1], 10) : (Number(fileMeta.electronMajor) || 0);
  const userData = typeof app?.getPath === 'function' ? app.getPath('userData') : path.join(process.cwd(), 'data');
  return {
    mode: 'bundled',
    isPackaged: Boolean(app?.isPackaged),
    activeVersion: bundledVersion,
    bundledVersion,
    shellMeta: {
      shellApiVersion: Number(fileMeta.shellApiVersion) || SHELL_API_VERSION,
      electronVersion,
      electronMajor,
      bytevc2Hash: typeof fileMeta.bytevc2Hash === 'string' ? fileMeta.bytevc2Hash.trim() : '',
    },
    updatesDir: updatesDirOverride || path.join(userData, 'updates'),
    rolledBackFrom: null,
  };
}

function getDefaultFetch(electronModule) {
  if (typeof electronModule?.net?.fetch === 'function') {
    return (url, options) => electronModule.net.fetch(url, options);
  }
  return (url, options) => globalThis.fetch(url, options);
}

class AppUpdater {
  constructor(options = {}) {
    this.app = options.app || null;
    this.shell = options.shell || null;
    this.logger = options.logger || { info() {}, warn() {}, error() {} };
    this.storeService = options.storeService || null;
    this.fetchImpl = options.fetchImpl || getDefaultFetch(options.electronModule);
    this.manifestUrl = options.manifestUrl || process.env.HONGGUO_UPDATE_MANIFEST_URL || UPDATE_MANIFEST_URL;
    this.mirrors = Array.isArray(options.mirrors) ? options.mirrors : GITHUB_MIRROR_PREFIXES;
    this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : () => {};
    this.relaunchHandler = typeof options.relaunchHandler === 'function' ? options.relaunchHandler : null;

    this.bootInfo = options.bootInfo || resolveDefaultBootInfo({
      app: this.app,
      updatesDirOverride: options.updatesDir,
    });
    this.preferredMirror = '';
    this.latestManifest = null;
    this.checkPromise = null;
    this.downloadPromise = null;
    this.activeAbortController = null;
    this.cancelRequested = false;

    const prefs = this.readPrefs();
    this.state = {
      status: 'idle', // idle | checking | available | incompatible | up-to-date | downloading | verifying | downloaded | error
      currentVersion: this.bootInfo.activeVersion,
      bundledVersion: this.bootInfo.bundledVersion,
      isHotUpdated: this.bootInfo.mode === 'hot',
      isPackaged: Boolean(this.bootInfo.isPackaged),
      rolledBackFrom: this.bootInfo.rolledBackFrom || null,
      latestVersion: '',
      publishedAt: '',
      releaseNotes: '',
      releaseUrl: UPDATE_RELEASE_BASE,
      downloadSize: 0,
      asarSize: 0,
      compatibility: { compatible: true, reasons: [] },
      progress: {
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 0,
        speedBps: 0,
      },
      sourceLabel: '',
      downloadedVersion: '',
      lastCheckedAt: 0,
      error: '',
      autoCheckUpdates: prefs.autoCheckUpdates,
      skippedVersion: prefs.skippedVersion,
      silentNotice: false,
      previouslyFailed: false,
    };
  }

  readPrefs() {
    try {
      const prefs = this.storeService?.getPreferences?.() || {};
      return {
        autoCheckUpdates: prefs.autoCheckUpdates !== false,
        skippedVersion: typeof prefs.skippedVersion === 'string' ? prefs.skippedVersion : '',
      };
    } catch (_) {
      return { autoCheckUpdates: true, skippedVersion: '' };
    }
  }

  async writePrefs(patch) {
    if (!this.storeService?.updatePreferences) return;
    try {
      await this.storeService.updatePreferences(patch);
    } catch (error) {
      this.logger.warn('Updater', `保存更新偏好失败: ${error.message}`);
    }
  }

  getState() {
    const prefs = this.readPrefs();
    this.state.autoCheckUpdates = prefs.autoCheckUpdates;
    this.state.skippedVersion = prefs.skippedVersion;
    return {
      ...this.state,
      compatibility: {
        compatible: Boolean(this.state.compatibility?.compatible),
        reasons: [...(this.state.compatibility?.reasons || [])],
      },
      progress: { ...this.state.progress },
    };
  }

  setState(patch) {
    this.state = { ...this.state, ...patch };
    const snapshot = this.getState();
    try {
      this.onStateChange(snapshot);
    } catch (error) {
      this.logger.warn('Updater', `通知渲染进程更新状态失败: ${error.message}`);
    }
    return snapshot;
  }

  markHealthy() {
    try {
      markBootHealthy(this.bootInfo.updatesDir, this.bootInfo.activeVersion);
    } catch (error) {
      this.logger.warn('Updater', `标记热更启动健康状态失败: ${error.message}`);
    }
  }

  dismissRollbackNotice() {
    try {
      clearRolledBackNotice(this.bootInfo.updatesDir);
    } catch (_) {}
    if (this.state.rolledBackFrom) {
      this.setState({ rolledBackFrom: null });
    }
    return this.getState();
  }

  async fetchJsonWithTimeout(url, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('请求超时')), timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'Cache-Control': 'no-cache',
          'User-Agent': `hongguo-open-player/${this.bootInfo.activeVersion}`,
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async fetchManifestWithFallback() {
    const candidates = buildCandidateUrls(this.manifestUrl, this.mirrors, this.preferredMirror);
    if (candidates.length === 0) {
      throw new Error('更新清单地址无效');
    }
    const errors = [];
    for (const candidate of candidates) {
      try {
        const raw = await this.fetchJsonWithTimeout(candidate.url, MANIFEST_TIMEOUT_MS);
        const manifest = validateManifest(raw);
        if (candidate.mirror) {
          this.preferredMirror = candidate.mirror;
        }
        return { manifest, sourceLabel: candidate.label };
      } catch (error) {
        errors.push(`${candidate.label}: ${error?.message || '网络异常'}`);
      }
    }
    throw new Error(`无法连接更新服务器（已尝试直连与镜像回退）：${errors[0] || '请检查网络连接'}`);
  }

  async checkForUpdates({ manual = false } = {}) {
    if (this.downloadPromise) {
      return this.getState();
    }
    if (this.checkPromise) {
      return this.checkPromise;
    }

    const prefs = this.readPrefs();
    if (!manual && !prefs.autoCheckUpdates) {
      return this.getState();
    }

    this.checkPromise = (async () => {
      this.logger.info('Updater', `开始${manual ? '手动' : '自动'}检查更新 (当前 v${this.bootInfo.activeVersion}, mode=${this.bootInfo.mode})`);
      this.setState({
        status: 'checking',
        error: '',
        autoCheckUpdates: prefs.autoCheckUpdates,
        skippedVersion: prefs.skippedVersion,
      });

      try {
        const { manifest, sourceLabel } = await this.fetchManifestWithFallback();
        this.latestManifest = manifest;

        // 如果本次已下载并暂存了该最新版本，直接保持 downloaded 状态
        if (this.state.downloadedVersion && this.state.downloadedVersion === manifest.version) {
          return this.setState({
            status: 'downloaded',
            latestVersion: manifest.version,
            publishedAt: manifest.publishedAt,
            releaseNotes: manifest.notes,
            releaseUrl: manifest.releaseUrl,
            downloadSize: manifest.gzSize || manifest.asarSize,
            asarSize: manifest.asarSize,
            sourceLabel,
            lastCheckedAt: Date.now(),
            error: '',
          });
        }

        if (!isNewerVersion(manifest.version, this.bootInfo.activeVersion)) {
          this.logger.info('Updater', `当前已是最新版本 (v${this.bootInfo.activeVersion} >= v${manifest.version})`);
          return this.setState({
            status: 'up-to-date',
            latestVersion: manifest.version,
            publishedAt: manifest.publishedAt,
            releaseNotes: manifest.notes,
            releaseUrl: manifest.releaseUrl,
            downloadSize: manifest.gzSize || manifest.asarSize,
            asarSize: manifest.asarSize,
            compatibility: { compatible: true, reasons: [] },
            sourceLabel,
            lastCheckedAt: Date.now(),
            silentNotice: false,
            error: '',
          });
        }

        const diskState = readUpdateState(this.bootInfo.updatesDir);
        const previouslyFailed = diskState.failedVersions.includes(manifest.version);
        const compatibility = evaluateCompatibility(manifest, this.bootInfo.shellMeta);
        const isSkipped = Boolean(prefs.skippedVersion && prefs.skippedVersion === manifest.version);
        const shouldSilentNotify = !manual && !isSkipped && !previouslyFailed;

        const nextStatus = compatibility.compatible ? 'available' : 'incompatible';
        this.logger.info(
          'Updater',
          `发现新版本 v${manifest.version} (compatible=${compatibility.compatible}, skipped=${isSkipped}, previouslyFailed=${previouslyFailed}, source=${sourceLabel})`
        );

        return this.setState({
          status: nextStatus,
          latestVersion: manifest.version,
          publishedAt: manifest.publishedAt,
          releaseNotes: manifest.notes,
          releaseUrl: manifest.releaseUrl,
          downloadSize: manifest.gzSize || manifest.asarSize,
          asarSize: manifest.asarSize,
          compatibility,
          sourceLabel,
          lastCheckedAt: Date.now(),
          silentNotice: shouldSilentNotify,
          previouslyFailed,
          error: '',
        });
      } catch (error) {
        const message = error?.message || '检查更新失败，请稍后重试';
        this.logger.warn('Updater', `检查更新失败: ${message}`);
        return this.setState({
          status: manual ? 'error' : 'idle',
          lastCheckedAt: Date.now(),
          silentNotice: false,
          error: manual ? message : '',
        });
      } finally {
        this.checkPromise = null;
      }
    })();

    return this.checkPromise;
  }

  async downloadFromCandidate(candidate, manifest, downloadPath) {
    const controller = new AbortController();
    this.activeAbortController = controller;
    let stallTimer = null;
    const armStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        controller.abort(new Error('下载超时（长时间无数据响应）'));
      }, DOWNLOAD_STALL_TIMEOUT_MS);
    };

    armStallTimer();
    let writer = null;
    try {
      const response = await this.fetchImpl(candidate.url, {
        method: 'GET',
        headers: {
          'Cache-Control': 'no-cache',
          'User-Agent': `hongguo-open-player/${this.bootInfo.activeVersion}`,
        },
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status}`);
      }

      const headerTotal = Number(response.headers?.get?.('content-length') || 0);
      const expectedBytes = manifest.isGzipped ? manifest.gzSize : manifest.asarSize;
      const maxAllowedBytes = expectedBytes > 0
        ? Math.min(MAX_DOWNLOAD_BYTES, Math.max(expectedBytes + 1024 * 1024, Math.ceil(expectedBytes * 1.1)))
        : MAX_DOWNLOAD_BYTES;
      if (headerTotal > maxAllowedBytes) {
        throw new Error(`更新包体积异常（${headerTotal} 字节超出上限）`);
      }
      const totalBytes = headerTotal > 0 ? headerTotal : (manifest.gzSize || manifest.asarSize || 0);
      const hash = crypto.createHash('sha256');
      writer = rawFs.createWriteStream(downloadPath, { mode: 0o600 });

      let downloadedBytes = 0;
      const startedAt = Date.now();
      let lastEmitAt = 0;

      const emitProgress = (force = false) => {
        const now = Date.now();
        if (!force && now - lastEmitAt < PROGRESS_EMIT_INTERVAL_MS) return;
        lastEmitAt = now;
        const elapsedSec = Math.max((now - startedAt) / 1000, 0.1);
        const speedBps = Math.round(downloadedBytes / elapsedSec);
        const percent = totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
        this.setState({
          status: 'downloading',
          sourceLabel: candidate.label,
          progress: { downloadedBytes, totalBytes, percent, speedBps },
        });
      };

      const bodyStream = typeof response.body.getReader === 'function'
        ? Readable.fromWeb(response.body)
        : response.body;

      await new Promise((resolve, reject) => {
        let settled = false;
        const fail = (err) => {
          if (settled) return;
          settled = true;
          controller.signal.removeEventListener('abort', onAbort);
          bodyStream.destroy(err);
          writer.destroy(err);
          reject(err);
        };
        const onAbort = () => {
          fail(controller.signal.reason || new Error('下载已取消'));
        };
        if (controller.signal.aborted) {
          onAbort();
          return;
        }
        controller.signal.addEventListener('abort', onAbort, { once: true });

        bodyStream.on('data', chunk => {
          if (settled) return;
          armStallTimer();
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          downloadedBytes += buf.length;
          if (downloadedBytes > maxAllowedBytes) {
            fail(new Error('更新包响应体积超出上限'));
            return;
          }
          hash.update(buf);
          if (!writer.write(buf)) {
            bodyStream.pause();
            writer.once('drain', () => bodyStream.resume());
          }
          emitProgress(false);
        });
        bodyStream.on('error', err => fail(err));
        writer.on('error', err => fail(err));
        bodyStream.on('end', () => {
          if (!settled) writer.end();
        });
        writer.on('finish', () => {
          if (settled) return;
          settled = true;
          controller.signal.removeEventListener('abort', onAbort);
          emitProgress(true);
          resolve();
        });
      });

      return { sha256: hash.digest('hex'), downloadedBytes };
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
      if (writer && !writer.destroyed && !writer.writableEnded) {
        try { writer.destroy(); } catch (_) {}
      }
    }
  }

  async verifyAndUnpack(downloadPath, tempAsarPath, manifest, downloadSha256) {
    if (manifest.isGzipped) {
      if (manifest.gzSha256 && downloadSha256 !== manifest.gzSha256) {
        throw new Error('压缩包 SHA256 校验失败，文件可能已损坏或被篡改');
      }
      const asarHash = crypto.createHash('sha256');
      const gunzip = zlib.createGunzip();
      const input = rawFs.createReadStream(downloadPath);
      const output = rawFs.createWriteStream(tempAsarPath, { mode: 0o600 });
      gunzip.on('data', chunk => asarHash.update(chunk));
      await pipeline(input, gunzip, output);
      const actualAsarSha = asarHash.digest('hex');
      if (actualAsarSha !== manifest.asarSha256) {
        throw new Error('解压后的 app.asar SHA256 校验失败');
      }
    } else {
      if (downloadSha256 !== manifest.asarSha256) {
        throw new Error('app.asar SHA256 校验失败，文件可能已损坏或被篡改');
      }
      rawFs.renameSync(downloadPath, tempAsarPath);
    }

    if (!isAsarHeaderValid(tempAsarPath)) {
      throw new Error('下载的更新包不是有效的 ASAR 归档文件');
    }
  }

  async downloadUpdate() {
    if (this.downloadPromise) return this.downloadPromise;
    if (!this.bootInfo.isPackaged && process.env.HONGGUO_FORCE_BOOTSTRAP !== '1') {
      return this.setState({
        status: 'error',
        error: '当前为源码开发模式，无法应用 app.asar 热更新；请使用打包版客户端或前往 GitHub Release 下载。',
      });
    }
    if (!this.latestManifest) {
      await this.checkForUpdates({ manual: true });
    }
    const manifest = this.latestManifest;
    if (!manifest || !isNewerVersion(manifest.version, this.bootInfo.activeVersion)) {
      return this.getState();
    }
    const compatibility = evaluateCompatibility(manifest, this.bootInfo.shellMeta);
    if (!compatibility.compatible) {
      return this.setState({
        status: 'incompatible',
        compatibility,
        error: '该版本包含底层引擎或解码器更新，请前往 GitHub Release 下载完整安装包。',
      });
    }

    this.cancelRequested = false;
    this.downloadPromise = (async () => {
      const tmpDir = path.join(this.bootInfo.updatesDir, 'tmp');
      rawFs.mkdirSync(tmpDir, { recursive: true });
      const token = `${manifest.version}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const downloadPath = path.join(tmpDir, `${token}.download`);
      const tempAsarPath = path.join(tmpDir, `${token}.asar`);

      this.setState({
        status: 'downloading',
        error: '',
        silentNotice: false,
        progress: {
          downloadedBytes: 0,
          totalBytes: manifest.gzSize || manifest.asarSize || 0,
          percent: 0,
          speedBps: 0,
        },
      });

      const candidates = buildCandidateUrls(manifest.assetUrl, this.mirrors, this.preferredMirror);
      const errors = [];
      let verified = false;
      let winningLabel = '';

      try {
        for (const candidate of candidates) {
          if (this.cancelRequested) break;
          try {
            if (rawFs.existsSync(downloadPath)) rawFs.rmSync(downloadPath, { force: true });
            if (rawFs.existsSync(tempAsarPath)) rawFs.rmSync(tempAsarPath, { force: true });
            this.logger.info('Updater', `尝试下载更新包 v${manifest.version}: ${candidate.label}`);
            const downloaded = await this.downloadFromCandidate(candidate, manifest, downloadPath);
            if (this.cancelRequested) break;

            this.setState({
              status: 'verifying',
              sourceLabel: candidate.label,
              progress: {
                downloadedBytes: downloaded.downloadedBytes,
                totalBytes: downloaded.downloadedBytes,
                percent: 100,
                speedBps: 0,
              },
            });

            // 在镜像循环内执行校验与解压，若某个镜像返回了拦截 HTML 或损坏文件可自动切换下一个源
            await this.verifyAndUnpack(downloadPath, tempAsarPath, manifest, downloaded.sha256);
            verified = true;
            winningLabel = candidate.label;
            this.preferredMirror = candidate.mirror || '';
            break;
          } catch (error) {
            if (this.cancelRequested) break;
            errors.push(`${candidate.label}: ${error?.message || '下载中断'}`);
            this.logger.warn('Updater', `下载或校验源失败 (${candidate.label}): ${error?.message || error}`);
          }
        }

        if (this.cancelRequested) {
          this.logger.info('Updater', '用户已取消下载更新');
          return this.setState({
            status: 'available',
            error: '',
            progress: { downloadedBytes: 0, totalBytes: manifest.gzSize || manifest.asarSize || 0, percent: 0, speedBps: 0 },
          });
        }

        if (!verified) {
          throw new Error(`更新包下载或校验失败：${errors[0] || '请检查网络后重试'}`);
        }

        stageHotUpdate({
          updatesDir: this.bootInfo.updatesDir,
          version: manifest.version,
          tempAsarPath,
          manifest,
        });

        this.logger.info('Updater', `新版本 v${manifest.version} 校验并暂存成功，等待重启生效`);
        return this.setState({
          status: 'downloaded',
          downloadedVersion: manifest.version,
          sourceLabel: winningLabel,
          error: '',
          silentNotice: false,
        });
      } catch (error) {
        const message = error?.message || '更新包下载或校验失败';
        this.logger.error('Updater', `下载或校验更新失败: ${message}`);
        return this.setState({
          status: 'error',
          error: message,
        });
      } finally {
        try { if (rawFs.existsSync(downloadPath)) rawFs.rmSync(downloadPath, { force: true }); } catch (_) {}
        try { if (rawFs.existsSync(tempAsarPath)) rawFs.rmSync(tempAsarPath, { force: true }); } catch (_) {}
        this.downloadPromise = null;
      }
    })();

    return this.downloadPromise;
  }

  cancelDownload() {
    this.cancelRequested = true;
    if (this.activeAbortController) {
      try {
        this.activeAbortController.abort(new Error('用户取消下载'));
      } catch (_) {}
    }
    return this.getState();
  }

  async setAutoCheck(enabled) {
    const value = Boolean(enabled);
    await this.writePrefs({ autoCheckUpdates: value });
    return this.setState({ autoCheckUpdates: value });
  }

  async skipVersion(version) {
    const normalized = normalizeVersion(version || this.state.latestVersion);
    await this.writePrefs({ skippedVersion: normalized });
    return this.setState({
      skippedVersion: normalized,
      silentNotice: false,
    });
  }

  async openReleasePage() {
    const target = isAllowedReleasePageUrl(this.state.releaseUrl)
      ? this.state.releaseUrl
      : UPDATE_RELEASE_BASE;
    if (typeof this.shell?.openExternal === 'function') {
      await this.shell.openExternal(target);
    }
    return { ok: true, url: target };
  }

  restartToApply() {
    if (this.relaunchHandler) {
      this.relaunchHandler();
      return { ok: true };
    }
    if (typeof this.app?.relaunch === 'function' && typeof this.app?.quit === 'function') {
      this.app.relaunch();
      this.app.quit();
      return { ok: true };
    }
    return { ok: false, error: '当前环境不支持自动重启' };
  }

  resetToBundledAndRestart() {
    if (!this.bootInfo.isPackaged && process.env.HONGGUO_FORCE_BOOTSTRAP !== '1') {
      return { ok: false, error: '开发模式无需恢复内置版本' };
    }
    resetToBundled(this.bootInfo.updatesDir);
    this.logger.info('Updater', `已重置回安装包内置版本 v${this.bootInfo.bundledVersion}，准备重启`);
    return this.restartToApply();
  }
}

module.exports = {
  AppUpdater,
  resolveDefaultBootInfo,
};
