// SPDX-License-Identifier: GPL-3.0-only
// 极简桌面端启动引导器：负责在打包版中按需加载 userData 下的热更新 app.asar，
// 并在启动失败或崩溃时自动回滚到上一可用版本或安装包内置版本。
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const {
  SHELL_API_VERSION,
  normalizeVersion,
  resolveBootTarget,
  hasValidInstalledVersion,
  markBootStarted,
  recordImmediateBootFailure,
  getVersionAsarPath,
  rawFs,
} = require('./update-utils');

function readJsonSafe(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (_) {}
  return null;
}

function readBundledVersion() {
  const pkg = readJsonSafe(path.join(__dirname, '../../package.json'));
  const fromPkg = normalizeVersion(pkg?.version);
  if (fromPkg) return fromPkg;
  if (typeof app?.getVersion === 'function') {
    return normalizeVersion(app.getVersion()) || '1.0.0';
  }
  return '1.0.0';
}

function readBundledShellMeta() {
  const fileMeta = readJsonSafe(path.join(__dirname, 'build-meta.json')) || {};
  const runtimeElectron = String(process.versions?.electron || fileMeta.electronVersion || '');
  const majorMatch = /^(\d+)/.exec(runtimeElectron);
  const electronMajor = majorMatch ? Number.parseInt(majorMatch[1], 10) : (Number(fileMeta.electronMajor) || 0);
  return {
    shellApiVersion: Number(fileMeta.shellApiVersion) || SHELL_API_VERSION,
    electronVersion: runtimeElectron,
    electronMajor,
    bytevc2Hash: typeof fileMeta.bytevc2Hash === 'string' ? fileMeta.bytevc2Hash.trim() : '',
  };
}

function boot() {
  const bundledVersion = readBundledVersion();
  const shellMeta = readBundledShellMeta();
  const isPackaged = Boolean(app?.isPackaged);
  const updatesDir = path.join(app.getPath('userData'), 'updates');
  const forceBootstrap = process.env.HONGGUO_FORCE_BOOTSTRAP === '1';

  if (!isPackaged && !forceBootstrap) {
    globalThis.__HONGGUO_BOOT_INFO__ = {
      mode: 'bundled',
      isPackaged: false,
      activeVersion: bundledVersion,
      bundledVersion,
      shellMeta,
      updatesDir,
      rolledBackFrom: null,
    };
    require('./main.js');
    return;
  }

  // 先抢占单实例锁，避免多开第二实例在退出前写入 bootingVersion 导致下次重启误判崩溃并回滚
  if (typeof app?.requestSingleInstanceLock === 'function' && !app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  let target = resolveBootTarget({ updatesDir, bundledVersion, shellMeta });
  if (target.mode === 'hot' && target.asarPath) {
    try {
      markBootStarted(updatesDir, target.version);
      globalThis.__HONGGUO_BOOT_INFO__ = {
        mode: 'hot',
        isPackaged,
        activeVersion: target.version,
        bundledVersion: target.bundledVersion,
        shellMeta,
        updatesDir,
        rolledBackFrom: target.rolledBackFrom || null,
      };
      require(path.join(target.asarPath, 'src/electron/main.js'));
      return;
    } catch (error) {
      console.error(`[Bootstrap] 热更版本 v${target.version} 加载失败，准备自动回滚:`, error);
      const fallbackVersion = recordImmediateBootFailure(updatesDir, target.version);
      if (fallbackVersion && hasValidInstalledVersion(updatesDir, fallbackVersion, shellMeta)) {
        const fallbackAsar = getVersionAsarPath(updatesDir, fallbackVersion);
        if (rawFs.existsSync(fallbackAsar)) {
          try {
            markBootStarted(updatesDir, fallbackVersion);
            globalThis.__HONGGUO_BOOT_INFO__ = {
              mode: 'hot',
              isPackaged,
              activeVersion: fallbackVersion,
              bundledVersion: target.bundledVersion,
              shellMeta,
              updatesDir,
              rolledBackFrom: target.version,
            };
            require(path.join(fallbackAsar, 'src/electron/main.js'));
            return;
          } catch (fallbackError) {
            console.error(`[Bootstrap] 回退版本 v${fallbackVersion} 也加载失败，回退至内置版本:`, fallbackError);
            recordImmediateBootFailure(updatesDir, fallbackVersion);
          }
        }
      }
      target = {
        mode: 'bundled',
        version: bundledVersion,
        bundledVersion,
        asarPath: null,
        rolledBackFrom: target.version,
      };
    }
  }

  globalThis.__HONGGUO_BOOT_INFO__ = {
    mode: 'bundled',
    isPackaged,
    activeVersion: bundledVersion,
    bundledVersion,
    shellMeta,
    updatesDir,
    rolledBackFrom: target.rolledBackFrom || null,
  };
  require('./main.js');
}

boot();
