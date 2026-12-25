// SPDX-License-Identifier: GPL-3.0-only
const electron = require('electron');
const { app, BrowserWindow, Menu, shell, dialog, ipcMain, globalShortcut, screen } = electron;
const fs = require('node:fs');
const path = require('path');
const { AppUpdater } = require('./updater');

// 必须在 app.whenReady 之前注入 Chromium 硬件解码与 macOS VideoToolbox HEVC (H.265) 解码开关
app.commandLine.appendSwitch('enable-features', 'PlatformHEVCDecoderSupport,PlatformHEVCEncoderSupport');
app.commandLine.appendSwitch('enable-accelerated-video-decode');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const BOSS_KEY_ACCELERATOR = 'CommandOrControl+Alt+B';
const BOSS_KEY_LABEL = process.platform === 'darwin' ? '⌘⌥B' : 'Ctrl+Alt+B';
const MINI_DEFAULT_WIDTH = 320;
const MINI_DEFAULT_HEIGHT = 568;
const MINI_MIN_WIDTH = 220;
const MINI_MIN_HEIGHT = 124;

let mainWindow = null;
let miniWindow = null;
let miniLastProgress = null; // 小窗最后一次上报的播放进度
let miniReturningToMain = false;
let miniActiveSeriesId = '';
let mainWindowHiddenForMini = false;
let appQuitting = false;
let appBaseUrl = '';
let bossKeyRegistered = false;
let miniFitApplied = false;
let miniUserResized = false;
let miniProgrammaticResize = 0;
let windowStateCache = null;
let windowStateSaveTimer = null;
let serverInstance = null;
let serverStart = null;
let windowCreation = null;
let appUpdater = null;
let autoCheckScheduled = false;
let autoCheckTimer = null;

function getWindowStatePath() {
  try {
    return path.join(app.getPath('userData'), 'data', 'window_state.json');
  } catch (_) {
    return '';
  }
}

function loadWindowState() {
  if (windowStateCache) return windowStateCache;
  windowStateCache = {};
  if (process.env.NODE_ENV === 'test') return windowStateCache;
  const filePath = getWindowStatePath();
  if (!filePath) return windowStateCache;
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        windowStateCache = parsed;
      }
    }
  } catch (_) {}
  return windowStateCache;
}

function scheduleSaveWindowState(key, patch) {
  if (process.env.NODE_ENV === 'test') return;
  const state = loadWindowState();
  state[key] = { ...(state[key] || {}), ...patch };
  if (windowStateSaveTimer) clearTimeout(windowStateSaveTimer);
  windowStateSaveTimer = setTimeout(() => {
    windowStateSaveTimer = null;
    const filePath = getWindowStatePath();
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, filePath);
    } catch (_) {}
  }, 300);
  windowStateSaveTimer.unref?.();
}

function clampBoundsToDisplays(saved, minWidth, minHeight) {
  if (!saved || typeof saved !== 'object') return null;
  const width = Math.round(Number(saved.width) || 0);
  const height = Math.round(Number(saved.height) || 0);
  if (width < minWidth || height < minHeight) return null;
  const x = Number(saved.x);
  const y = Number(saved.y);
  const hasPos = Number.isFinite(x) && Number.isFinite(y);
  const display = hasPos && typeof screen?.getDisplayMatching === 'function'
    ? screen.getDisplayMatching({ x: Math.round(x), y: Math.round(y), width, height })
    : (typeof screen?.getPrimaryDisplay === 'function' ? screen.getPrimaryDisplay() : null);
  const area = display?.workArea;
  if (!area) return { width, height, ...(hasPos ? { x: Math.round(x), y: Math.round(y) } : {}) };
  const clampedWidth = Math.min(width, Math.max(minWidth, area.width));
  const clampedHeight = Math.min(height, Math.max(minHeight, area.height));
  if (!hasPos) return { width: clampedWidth, height: clampedHeight };
  const clampedX = Math.max(area.x, Math.min(Math.round(x), area.x + area.width - clampedWidth));
  const clampedY = Math.max(area.y, Math.min(Math.round(y), area.y + area.height - clampedHeight));
  return { x: clampedX, y: clampedY, width: clampedWidth, height: clampedHeight };
}

function getRunningAppVersion() {
  try {
    const pkg = require('../../package.json');
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch (_) {}
  return typeof app.getVersion === 'function' ? app.getVersion() : '1.0.0';
}

function getAppUpdater() {
  if (appUpdater) return appUpdater;
  let logger;
  try {
    logger = require('../server/services/logger');
  } catch (_) {
    logger = { info() {}, warn() {}, error() {} };
  }
  let storeService = null;
  try {
    storeService = require('../server/services/storeService');
  } catch (_) {}
  appUpdater = new AppUpdater({
    app,
    shell,
    logger,
    storeService,
    electronModule: electron,
    onStateChange: (snapshot) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update:state', snapshot);
      }
    }
  });
  return appUpdater;
}

function scheduleAutoUpdateCheck() {
  if (autoCheckScheduled || process.env.NODE_ENV === 'test') return;
  autoCheckScheduled = true;
  autoCheckTimer = setTimeout(() => {
    autoCheckTimer = null;
    getAppUpdater().checkForUpdates({ manual: false }).catch(console.error);
  }, 5000);
  if (typeof autoCheckTimer?.unref === 'function') autoCheckTimer.unref();
}

async function openUpdateCheckFromMenu() {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) {
      await createWindow();
    }
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    const updater = getAppUpdater();
    const sendOpen = () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update:open-modal', updater.getState());
      }
    };
    if (mainWindow.webContents.isLoading?.()) {
      mainWindow.webContents.once('did-finish-load', sendOpen);
    } else {
      sendOpen();
    }
    updater.checkForUpdates({ manual: true }).catch(console.error);
  } catch (error) {
    console.error('Menu update check failed:', error);
  }
}
function createWindow() {
  if (mainWindow) { mainWindow.focus(); return Promise.resolve(); }
  windowCreation ||= buildWindow().catch(error => {
    console.error('Window startup failed:', error);
    dialog.showErrorBox('播放器启动失败', '无法启动本地播放服务，请关闭应用后重试。');
    app.quit();
  }).finally(() => { windowCreation = null; });
  return windowCreation;
}

async function buildWindow() {
  // 1. 启动本地内嵌 Node Express 引擎
  if (app.isPackaged === false && !process.env.HONGGUO_BVC2_FFMPEG) {
    process.env.HONGGUO_BVC2_FFMPEG = path.join(__dirname, '../../build/bytevc2', process.arch, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  }
  process.env.HONGGUO_DATA_DIR = path.join(app.getPath('userData'), 'data');
  process.env.HONGGUO_LOG_DIR = path.join(app.getPath('userData'), 'logs');
  let logger;
  try {
    logger = require('../server/services/logger');
  } catch {
    logger = { info() {}, error() {}, warn() {}, debug() {}, getLogDir() { return ''; }, getLogFilePath() { return ''; } };
  }
  logger.info('Electron', `正在启动原生客户端: 架构=${process.arch}, 平台=${process.platform}, 版本=${getRunningAppVersion()}`);
  const { startServer } = require('../server/index.js');
  serverStart ||= startServer(8899).catch(error => { serverStart = null; throw error; });
  const res = await serverStart;
  serverInstance = res.server;
  const port = res.port;
  appBaseUrl = `http://127.0.0.1:${port}`;

  // 2. 创建原生跨平台桌面窗口 (macOS / Windows / Linux)
  const isMac = process.platform === 'darwin';
  const savedMain = loadWindowState().main;
  const restoredMainBounds = clampBoundsToDisplays(savedMain, 960, 640);
  const windowOptions = {
    width: restoredMainBounds?.width || 1280,
    height: restoredMainBounds?.height || 840,
    ...(restoredMainBounds && Number.isFinite(restoredMainBounds.x) ? { x: restoredMainBounds.x, y: restoredMainBounds.y } : {}),
    minWidth: 960,
    minHeight: 640,
    title: '红果开源播放器',
    backgroundColor: '#0f1015',
    autoHideMenuBar: !isMac, // Windows 下默认隐藏传统菜单栏，保持纯粹现代深色观影质感 (按 Alt 唤出)
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
      devTools: true,
      backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.js')
    },
    show: false // 待内容准备完毕后再优雅显示，避免白屏
  };

  if (isMac) {
    windowOptions.titleBarStyle = 'hiddenInset'; // 优雅的 macOS 胶囊红绿灯一体化标题栏
    windowOptions.trafficLightPosition = { x: 16, y: 16 };
  } else {
    // Windows uses ICO; Linux uses the shared PNG artwork.
    windowOptions.icon = process.platform === 'win32'
      ? path.join(__dirname, '../../build/icon.ico')
      : path.join(__dirname, '../client/assets/app-icon.png');
    if (process.platform === 'win32') {
      windowOptions.titleBarStyle = 'hidden';
      windowOptions.titleBarOverlay = { color: '#14171f', symbolColor: '#ffffff', height: 60 };
    }
  }

  const window = new BrowserWindow(windowOptions);
  mainWindow = window;
  const appUrl = appBaseUrl;
  const persistMainBounds = () => {
    if (window.isDestroyed?.() || window.isMinimized?.() || window.isFullScreen?.()) return;
    if (typeof window.isMaximized === 'function' && window.isMaximized()) {
      scheduleSaveWindowState('main', { maximized: true });
      return;
    }
    const b = window.getBounds?.();
    if (b && b.width >= 960 && b.height >= 640) {
      scheduleSaveWindowState('main', { x: b.x, y: b.y, width: b.width, height: b.height, maximized: false });
    }
  };
  window.on('resize', persistMainBounds);
  window.on('move', persistMainBounds);
  window.on('maximize', () => scheduleSaveWindowState('main', { maximized: true }));
  window.on('unmaximize', persistMainBounds);
  window.once('ready-to-show', () => {
    if (savedMain?.maximized && typeof window.maximize === 'function') window.maximize();
    window.show();
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url).catch(console.error);
    return { action: 'deny' };
  });
  const guardNavigation = (event, url) => {
    try { if (new URL(url).origin === appUrl) return; } catch (_) {}
    event.preventDefault();
  };
  let recoveryPending = false;
  window.webContents.on('render-process-gone', async (_event, details) => {
    if (details.reason === 'clean-exit' || recoveryPending || mainWindow !== window || window.isDestroyed?.()) return;
    recoveryPending = true;
    try {
      const result = await dialog.showMessageBox(window, {
        type: 'warning', title: '播放器界面已停止', message: '播放器界面意外停止运行',
        detail: '可以重新加载界面，播放进度将从最近保存的位置恢复。',
        buttons: ['重新加载', '稍后处理'], defaultId: 0, cancelId: 1, noLink: true
      });
      if (result.response === 0 && mainWindow === window && !window.isDestroyed?.() && !window.webContents.isDestroyed?.()) window.webContents.reload();
    } catch (error) {
      console.error('Renderer recovery failed:', error);
    } finally {
      recoveryPending = false;
    }
  });
  window.webContents.on('will-navigate', guardNavigation);
  window.webContents.on('will-redirect', guardNavigation);
  window.on('closed', () => {
    if (mainWindow === window) {
      mainWindow = null;
      mainWindowHiddenForMini = false;
    }
  });

  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      await window.loadURL(appUrl);
      break;
    } catch (err) {
      if (attempt === 5) throw err;
      await new Promise(r => setTimeout(r, 200));
    }
  }
  getAppUpdater().markHealthy();
  scheduleAutoUpdateCheck();
}

const GITHUB_REPO_URL = 'https://github.com/big-li99/hongguo-open-player';

// ==================== 摸鱼小窗 (置顶迷你播放器) ====================

function miniWindowBounds() {
  const restored = clampBoundsToDisplays(loadWindowState().mini, MINI_MIN_WIDTH, MINI_MIN_HEIGHT);
  if (restored && Number.isFinite(restored.x)) return restored;
  const display = mainWindow && !mainWindow.isDestroyed()
    ? screen.getDisplayMatching(mainWindow.getBounds())
    : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const area = display.workArea;
  const margin = 24;
  let height = Math.min(MINI_DEFAULT_HEIGHT, area.height - margin * 2);
  let width = Math.round(height * 9 / 16);
  if (width > area.width - margin * 2) {
    width = area.width - margin * 2;
    height = Math.round(width * 16 / 9);
  }
  return {
    width,
    height,
    x: Math.round(area.x + area.width - width - margin),
    y: Math.round(area.y + area.height - height - margin)
  };
}

function buildMiniUrl(payload = {}) {
  const params = [['mini', '1']];
  const seriesId = String(payload.seriesId || '').trim();
  if (seriesId) params.push(['series', seriesId]);
  if (payload.seriesTitle) params.push(['title', String(payload.seriesTitle)]);
  const episode = Number(payload.episodeIndex);
  if (Number.isFinite(episode) && episode > 0) params.push(['episode', String(Math.floor(episode))]);
  const position = Number(payload.positionSec);
  if (Number.isFinite(position) && position > 0) params.push(['position', position.toFixed(3)]);
  return `${appBaseUrl}/?${params.map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join('&')}`;
}

// 让迷你窗口贴合视频真实宽高，避免固定 9:16 带来的黑边。
function resizeMiniToVideo(win, size = {}, force = false) {
  const videoWidth = Number(size.width);
  const videoHeight = Number(size.height);
  if (!(videoWidth > 0 && videoHeight > 0)) return;
  if (force) {
    miniUserResized = false;
    miniFitApplied = false;
  }
  if (miniUserResized) return;

  const aspect = videoWidth / videoHeight;
  const bounds = win.getBounds();
  if (miniFitApplied && Math.abs(bounds.width / bounds.height - aspect) / aspect < 0.03) return;

  const workArea = screen.getDisplayMatching(bounds).workArea;
  const currentIsPortrait = bounds.height > bounds.width;
  const videoIsPortrait = aspect < 1;
  let width;
  let height;
  if (videoIsPortrait) {
    height = currentIsPortrait ? bounds.height : MINI_DEFAULT_HEIGHT;
    width = Math.round(height * aspect);
  } else {
    width = currentIsPortrait ? MINI_DEFAULT_WIDTH : bounds.width;
    height = Math.round(width / aspect);
  }
  const maxWidth = Math.max(MINI_MIN_WIDTH, workArea.width - 48);
  const maxHeight = Math.max(MINI_MIN_HEIGHT, workArea.height - 48);
  if (width > maxWidth) {
    width = maxWidth;
    height = Math.round(width / aspect);
  }
  if (height > maxHeight) {
    height = maxHeight;
    width = Math.round(height * aspect);
  }
  width = Math.max(MINI_MIN_WIDTH, width);
  height = Math.max(MINI_MIN_HEIGHT, height);

  const right = bounds.x + bounds.width;
  const bottom = bounds.y + bounds.height;
  const x = Math.max(workArea.x + 12, Math.min(right - width, workArea.x + workArea.width - width - 12));
  const y = Math.max(workArea.y + 12, Math.min(bottom - height, workArea.y + workArea.height - height - 12));

  miniProgrammaticResize++;
  win.setBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) });
  setTimeout(() => { miniProgrammaticResize = Math.max(0, miniProgrammaticResize - 1); }, 250);
  miniFitApplied = true;
}

function registerBossKey() {
  if (bossKeyRegistered) return;
  try {
    bossKeyRegistered = globalShortcut.register(BOSS_KEY_ACCELERATOR, () => toggleMiniWindow());
  } catch (error) {
    console.error('Boss key registration failed:', error);
  }
  if (!bossKeyRegistered) console.warn(`Global shortcut ${BOSS_KEY_ACCELERATOR} is unavailable`);
}

function unregisterBossKey() {
  if (!bossKeyRegistered) return;
  try {
    globalShortcut.unregister(BOSS_KEY_ACCELERATOR);
  } catch (_) {}
  bossKeyRegistered = false;
}

// 老板键：隐藏时同时通知渲染进程暂停播放，避免只闻其声。
function toggleMiniWindow(forceShow) {
  if (!miniWindow || miniWindow.isDestroyed()) return false;
  const shouldShow = typeof forceShow === 'boolean' ? forceShow : !miniWindow.isVisible();
  if (shouldShow) {
    miniWindow.webContents.send('mini:visibility', true);
    miniWindow.show();
    miniWindow.focus();
  } else {
    miniWindow.webContents.send('mini:visibility', false);
    miniWindow.hide();
  }
  return shouldShow;
}

function hideMainWindowForMini() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!mainWindow.isVisible() && !mainWindow.isMinimized?.()) return;
  mainWindowHiddenForMini = true;
  if (typeof mainWindow.isFullScreen === 'function' && mainWindow.isFullScreen()) {
    const targetWindow = mainWindow;
    targetWindow.once('leave-full-screen', () => {
      if (
        mainWindowHiddenForMini &&
        miniWindow &&
        !miniWindow.isDestroyed() &&
        mainWindow === targetWindow &&
        !targetWindow.isDestroyed()
      ) {
        targetWindow.hide();
      }
    });
    if (typeof targetWindow.setFullScreen === 'function') {
      targetWindow.setFullScreen(false);
      return;
    }
  }
  mainWindow.hide();
}

function restoreMainWindowAfterMini() {
  if (!mainWindowHiddenForMini) return;
  mainWindowHiddenForMini = false;
  if (appQuitting || !mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

function focusActiveWindow() {
  if (miniWindow && !miniWindow.isDestroyed()) {
    if (!miniWindow.isVisible()) {
      toggleMiniWindow(true);
    } else {
      miniWindow.focus();
    }
    return true;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
    return true;
  }
  return false;
}

function notifyMainMiniState(active, closedPayload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('main:mini-state', Boolean(active));
    // 小窗关闭时，把最后一次进度同步给主窗口，让主窗口 UI 恢复到最新集数/位置
    if (!active && closedPayload) {
      mainWindow.webContents.send('main:mini-closed', closedPayload);
    }
  }
}

function openMiniWindow(payload = {}) {
  if (!appBaseUrl) return { ok: false, error: '播放服务尚未就绪' };
  const nextSeriesId = String(payload.seriesId || '').trim();
  miniLastProgress = {
    seriesId: nextSeriesId,
    seriesTitle: payload.seriesTitle || '',
    episodeIndex: payload.episodeIndex,
    positionSec: payload.positionSec || 0
  };
  miniReturningToMain = false;
  if (miniWindow && !miniWindow.isDestroyed()) {
    if (nextSeriesId && nextSeriesId !== miniActiveSeriesId) {
      miniFitApplied = false;
      miniUserResized = false;
    }
    miniActiveSeriesId = nextSeriesId;
    if (typeof payload.opacity === 'number' && typeof miniWindow.setOpacity === 'function') {
      miniWindow.setOpacity(Math.min(1, Math.max(0.3, payload.opacity)));
    }
    if (typeof miniWindow.setContentProtection === 'function') {
      miniWindow.setContentProtection(payload.protect !== false);
    }
    miniWindow.webContents.send('mini:play', payload);
    if (!miniWindow.isVisible()) miniWindow.show();
    hideMainWindowForMini();
    miniWindow.focus();
    notifyMainMiniState(true);
    return { ok: true, reused: true, bossKeyRegistered };
  }

  const mini = new BrowserWindow({
    ...miniWindowBounds(),
    minWidth: MINI_MIN_WIDTH,
    minHeight: MINI_MIN_HEIGHT,
    frame: false,
    hasShadow: true,
    resizable: true,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    backgroundColor: '#000000',
    title: '红果小窗',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
      devTools: true,
      backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.js')
    }
  });
  miniWindow = mini;
  miniActiveSeriesId = nextSeriesId;
  miniFitApplied = false;
  miniUserResized = false;
  miniProgrammaticResize = 0;
  mini.setAlwaysOnTop(true, 'floating');
  if (process.platform === 'darwin' && typeof mini.setVisibleOnAllWorkspaces === 'function') {
    mini.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }
  if (typeof payload.opacity === 'number' && typeof mini.setOpacity === 'function') {
    mini.setOpacity(Math.min(1, Math.max(0.3, payload.opacity)));
  }
  if (typeof mini.setContentProtection === 'function') mini.setContentProtection(payload.protect !== false);

  const appUrl = appBaseUrl;
  mini.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url).catch(console.error);
    return { action: 'deny' };
  });
  const guardNavigation = (event, url) => {
    try { if (new URL(url).origin === appUrl) return; } catch (_) {}
    event.preventDefault();
  };
  mini.webContents.on('will-navigate', guardNavigation);
  mini.webContents.on('will-redirect', guardNavigation);
  mini.webContents.on('render-process-gone', (_event, details) => {
    if (details?.reason === 'clean-exit') return;
    console.error('Mini window renderer crashed:', details?.reason);
    if (!mini.isDestroyed()) mini.destroy();
  });
  const persistMiniBounds = () => {
    if (mini.isDestroyed?.()) return;
    const b = mini.getBounds?.();
    if (b && b.width >= MINI_MIN_WIDTH && b.height >= MINI_MIN_HEIGHT) {
      scheduleSaveWindowState('mini', { x: b.x, y: b.y, width: b.width, height: b.height });
    }
  };
  mini.on('move', persistMiniBounds);
  mini.once('ready-to-show', () => {
    mini.show();
    hideMainWindowForMini();
    mini.focus();
    // 用户手动缩放后不再自动贴合画面比例。
    mini.on('resize', () => {
      persistMiniBounds();
      if (miniProgrammaticResize > 0) return;
      miniUserResized = true;
    });
  });
  mini.on('closed', () => {
    const returning = miniReturningToMain;
    miniReturningToMain = false;
    const lastProgress = returning ? null : miniLastProgress;
    miniLastProgress = null;
    miniActiveSeriesId = '';
    if (miniWindow === mini) miniWindow = null;
    unregisterBossKey();
    restoreMainWindowAfterMini();
    notifyMainMiniState(false, lastProgress);
  });
  mini.loadURL(buildMiniUrl(payload)).catch(error => {
    console.error('Mini window failed to load:', error);
    if (miniWindow === mini) miniWindow = null;
    if (!mini.isDestroyed()) mini.destroy();
    unregisterBossKey();
    restoreMainWindowAfterMini();
    notifyMainMiniState(false);
  });
  registerBossKey();
  notifyMainMiniState(true);
  return { ok: true, reused: false, bossKeyRegistered };
}

function registerMiniIpc() {
  const isKnownSender = (event) => Boolean(
    event?.sender && (
      (mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) ||
      (miniWindow && !miniWindow.isDestroyed() && event.sender === miniWindow.webContents)
    )
  );
  const isMiniSender = (event) => Boolean(
    event?.sender && miniWindow && !miniWindow.isDestroyed() && event.sender === miniWindow.webContents
  );

  ipcMain.handle('mini:open', (event, payload) => {
    if (!isKnownSender(event)) return { ok: false, error: '未授权的窗口' };
    return openMiniWindow(payload || {});
  });

  ipcMain.handle('mini:close', (event) => {
    if (!isKnownSender(event)) return { ok: false, error: '未授权的窗口' };
    if (miniWindow && !miniWindow.isDestroyed()) miniWindow.close();
    return { ok: true };
  });

  ipcMain.handle('mini:return', async (event, payload = {}) => {
    if (!isMiniSender(event)) return { ok: false, error: '未授权的窗口' };
    try {
      if (!mainWindow || mainWindow.isDestroyed()) await createWindow();
      if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: '主窗口不可用' };
      mainWindowHiddenForMini = false;
      miniReturningToMain = true;
      miniLastProgress = payload;
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      const send = () => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('main:open-drama', payload);
      };
      if (mainWindow.webContents.isLoading?.()) mainWindow.webContents.once('did-finish-load', send);
      else send();
      if (miniWindow && !miniWindow.isDestroyed()) miniWindow.close();
      return { ok: true };
    } catch (error) {
      miniReturningToMain = false;
      console.error('Return to main window failed:', error);
      return { ok: false, error: '返回主窗口失败' };
    }
  });

  ipcMain.on('mini:hide', (event) => {
    if (!isKnownSender(event)) return;
    toggleMiniWindow(false);
  });

  // 小窗定期上报播放进度，供关闭时转发给主窗口
  ipcMain.on('mini:sync-progress', (event, payload) => {
    if (miniWindow && event.sender === miniWindow.webContents && payload) {
      miniLastProgress = payload;
    }
  });

  ipcMain.on('mini:fit-video', (event, size) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && win === miniWindow) resizeMiniToVideo(win, size || {}, Boolean(size?.force));
  });

  ipcMain.on('mini:always-on-top', (event, value) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && win === miniWindow) win.setAlwaysOnTop(Boolean(value), 'floating');
  });

  ipcMain.on('mini:opacity', (event, value) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win !== miniWindow || typeof win.setOpacity !== 'function') return;
    const opacity = Number(value);
    win.setOpacity(Number.isFinite(opacity) ? Math.min(1, Math.max(0.3, opacity)) : 1);
  });

  ipcMain.on('mini:protection', (event, value) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && win === miniWindow && typeof win.setContentProtection === 'function') {
      win.setContentProtection(Boolean(value));
    }
  });
}

registerMiniIpc();

function registerUpdateIpc() {
  const isMainSender = (event) => Boolean(mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents);

  ipcMain.handle('update:get-state', (event) => {
    if (!isMainSender(event)) return { ok: false, error: '未授权的窗口' };
    return { ok: true, state: getAppUpdater().getState() };
  });

  ipcMain.handle('update:check', async (event, options = {}) => {
    if (!isMainSender(event)) return { ok: false, error: '未授权的窗口' };
    const state = await getAppUpdater().checkForUpdates({ manual: options?.manual !== false });
    return { ok: true, state };
  });

  ipcMain.handle('update:download', async (event) => {
    if (!isMainSender(event)) return { ok: false, error: '未授权的窗口' };
    const state = await getAppUpdater().downloadUpdate();
    return { ok: true, state };
  });

  ipcMain.handle('update:cancel', (event) => {
    if (!isMainSender(event)) return { ok: false, error: '未授权的窗口' };
    return { ok: true, state: getAppUpdater().cancelDownload() };
  });

  ipcMain.handle('update:restart', (event) => {
    if (!isMainSender(event)) return { ok: false, error: '未授权的窗口' };
    return getAppUpdater().restartToApply();
  });

  ipcMain.handle('update:set-auto-check', async (event, enabled) => {
    if (!isMainSender(event)) return { ok: false, error: '未授权的窗口' };
    const state = await getAppUpdater().setAutoCheck(Boolean(enabled));
    return { ok: true, state };
  });

  ipcMain.handle('update:skip-version', async (event, version) => {
    if (!isMainSender(event)) return { ok: false, error: '未授权的窗口' };
    const state = await getAppUpdater().skipVersion(version);
    return { ok: true, state };
  });

  ipcMain.handle('update:reset-bundled', (event) => {
    if (!isMainSender(event)) return { ok: false, error: '未授权的窗口' };
    return getAppUpdater().resetToBundledAndRestart();
  });

  ipcMain.handle('update:dismiss-rollback', (event) => {
    if (!isMainSender(event)) return { ok: false, error: '未授权的窗口' };
    return { ok: true, state: getAppUpdater().dismissRollbackNotice() };
  });

  ipcMain.handle('update:open-release', async (event) => {
    if (!isMainSender(event)) return { ok: false, error: '未授权的窗口' };
    return getAppUpdater().openReleasePage();
  });
}

registerUpdateIpc();

function showAboutDialog() {
  const version = getRunningAppVersion();
  const iconPath = process.platform === 'darwin'
    ? path.join(__dirname, '../../build/icon.png')
    : path.join(__dirname, '../client/assets/app-icon.png');
  let icon;
  try {
    const { nativeImage } = require('electron');
    if (nativeImage?.createFromPath && require('node:fs').existsSync(iconPath)) {
      icon = nativeImage.createFromPath(iconPath);
    }
  } catch (_) {}

  const parentWindow = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : undefined;
  dialog.showMessageBox(parentWindow, {
    type: 'info',
    title: '关于 红果开源播放器',
    message: `红果开源播放器 v${version}`,
    detail: `一款优雅、无广告的开源跨平台红果短剧播放器。\n\n项目开源主页: ${GITHUB_REPO_URL}\n开源许可: GPL-3.0`,
    buttons: ['访问 GitHub 主页', '确定'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
    ...(icon ? { icon } : {})
  }).then(result => {
    if (result && result.response === 0) {
      shell.openExternal(GITHUB_REPO_URL).catch(console.error);
    }
  }).catch(console.error);
}

// 构建原生 macOS 菜单栏
function setupMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac
      ? [
          {
            label: '红果开源播放器',
            submenu: [
              {
                label: '关于 红果开源播放器',
                click: () => showAboutDialog()
              },
              {
                label: '检查更新...',
                click: () => openUpdateCheckFromMenu()
              },
              {
                label: '生成新的设备 ID',
                click: () => {
                  if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('main:reset-device');
                  }
                }
              },
              { type: 'separator' },
              { role: 'services', label: '服务' },
              { type: 'separator' },
              { role: 'hide', label: '隐藏 红果开源播放器' },
              { role: 'hideOthers', label: '隐藏其他' },
              { role: 'unhide', label: '全部显示' },
              { type: 'separator' },
              { role: 'quit', label: '退出 红果开源播放器' }
            ]
          }
        ]
      : []),
    ...(!isMac ? [{ label: '文件', submenu: [{ role: 'close', label: '关闭窗口' }, { role: 'quit', label: '退出' }] }] : []),
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'forceReload', label: '强制重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '切换全屏' },
        { type: 'separator' },
        {
          label: '小窗播放当前剧集（摸鱼模式）',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('main:open-mini');
            }
          }
        },
        {
          label: `显示 / 隐藏小窗 (${BOSS_KEY_LABEL})`,
          click: () => toggleMiniWindow()
        }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        ...(isMac
          ? [
              { type: 'separator' },
              { role: 'front', label: '前置全部窗口' },
              { type: 'separator' },
              { role: 'window', label: '窗口' }
            ]
          : [{ role: 'close', label: '关闭' }])
      ]
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '关于 红果开源播放器',
          click: () => showAboutDialog()
        },
        {
          label: '检查更新...',
          click: () => openUpdateCheckFromMenu()
        },
        {
          label: '生成新的设备 ID',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('main:reset-device');
            }
          }
        },
        {
          label: 'GitHub 项目主页',
          click: async () => {
            await shell.openExternal(GITHUB_REPO_URL);
          }
        },
        { type: 'separator' },
        {
          label: '打开日志目录 (Troubleshooting)',
          click: async () => {
            const logger = require('../server/services/logger');
            await shell.openPath(logger.getLogDir());
          }
        },
        {
          label: '查看当前运行日志',
          click: async () => {
            const logger = require('../server/services/logger');
            const logFile = logger.getLogFilePath();
            if (require('node:fs').existsSync(logFile)) {
              await shell.openPath(logFile);
            } else {
              const parentWindow = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : undefined;
              dialog.showMessageBox(parentWindow, { type: 'info', title: '日志文件', message: '暂无日志生成' });
            }
          }
        }
      ]
    }
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

// 单实例锁定 (Single Instance Lock)
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  // 兼容旧壳层 bootstrap.js：第二实例退出前清除其刚写入的 bootingVersion，避免下次启动误判崩溃并回滚
  try {
    const bootInfo = globalThis.__HONGGUO_BOOT_INFO__;
    if (bootInfo?.mode === 'hot' && bootInfo.updatesDir && bootInfo.activeVersion) {
      const { clearBootingState } = require('./update-utils');
      clearBootingState(bootInfo.updatesDir, bootInfo.activeVersion);
    }
  } catch (_) {}
  app.quit();
} else {
  app.on('second-instance', () => {
    focusActiveWindow();
  });

  app.whenReady().then(() => {
    if (process.platform === 'darwin' && !app.isPackaged) {
      app.dock?.setIcon(path.join(__dirname, '../../build/icon.png'));
    }
    if (typeof app.setAboutPanelOptions === 'function') {
      app.setAboutPanelOptions({
        applicationName: '红果开源播放器',
        applicationVersion: getRunningAppVersion(),
        copyright: 'Copyright © 2026 big-li99 (based on zfdang/hongguo-open-player). Licensed under GPL-3.0.',
        website: GITHUB_REPO_URL,
        credits: GITHUB_REPO_URL
      });
    }
    setupMenu();
    createWindow().catch((err) => {
      console.error('Failed to create window:', err);
    });

    app.on('activate', () => {
      if (!focusActiveWindow() && BrowserWindow.getAllWindows().length === 0) {
        createWindow().catch(console.error);
      }
    });
  });

  // 所有窗口关闭时退出应用
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('will-quit', () => {
    if (autoCheckTimer) {
      try { clearTimeout(autoCheckTimer); } catch (_) {}
      autoCheckTimer = null;
    }
    unregisterBossKey();
    try { globalShortcut.unregisterAll(); } catch (_) {}
  });

  let quitting = false;
  app.on('before-quit', event => {
    appQuitting = true;
    if (quitting || !serverInstance) return;
    quitting = true;
    event.preventDefault();
    try { require('../server/services/logger').info('Electron', '应用程序正在退出，保存状态并关闭服务...'); } catch (_) {}
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
      mainWindow = null;
    }
    if (miniWindow && !miniWindow.isDestroyed()) {
      miniWindow.destroy();
      miniWindow = null;
    }
    unregisterBossKey();
    try { globalShortcut.unregisterAll(); } catch (_) {}
    const streamShutdown = Promise.resolve(require('../server/services/streamService').shutdown());
    serverInstance.close();
    serverInstance.closeAllConnections?.();
    Promise.allSettled([
      streamShutdown,
      require('../server/services/storeService').pending,
      require('../server/services/progressSyncService').getProgressSyncService().flushPending({ timeoutMs: 1500 }),
    ]).catch(console.error).finally(() => app.quit());
  });
}
