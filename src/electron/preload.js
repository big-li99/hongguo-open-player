// SPDX-License-Identifier: GPL-3.0-only
// 仅向渲染进程暴露摸鱼小窗所需的有限 IPC 能力，保持 contextIsolation。
const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const handler = (_event, payload) => {
    try {
      callback(payload);
    } catch (error) {
      console.error(`[preload] ${channel} handler failed:`, error);
    }
  };
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

contextBridge.exposeInMainWorld('hongguoDesktop', {
  isDesktopApp: true,
  platform: process.platform,
  openMiniPlayer: (payload) => ipcRenderer.invoke('mini:open', payload),
  closeMiniPlayer: () => ipcRenderer.invoke('mini:close'),
  hideMiniPlayer: () => ipcRenderer.send('mini:hide'),
  returnToMainWindow: (payload) => ipcRenderer.invoke('mini:return', payload),
  setMiniAlwaysOnTop: (value) => ipcRenderer.send('mini:always-on-top', Boolean(value)),
  setMiniOpacity: (value) => ipcRenderer.send('mini:opacity', Number(value)),
  setMiniProtection: (value) => ipcRenderer.send('mini:protection', Boolean(value)),
  fitMiniToVideo: (width, height, force = false) => ipcRenderer.send('mini:fit-video', { width: Number(width), height: Number(height), force: Boolean(force) }),
  notifyProgress: (payload) => ipcRenderer.send('mini:sync-progress', payload),
  onMiniPlay: (callback) => subscribe('mini:play', callback),
  onMiniVisibility: (callback) => subscribe('mini:visibility', callback),
  onMiniState: (callback) => subscribe('main:mini-state', callback),
  onOpenDrama: (callback) => subscribe('main:open-drama', callback),
  onMiniClosed: (callback) => subscribe('main:mini-closed', callback),
  onMenuResetDevice: (callback) => subscribe('main:reset-device', callback),
  onMenuOpenMiniPlayer: (callback) => subscribe('main:open-mini', callback),
  // 自动更新 IPC
  getUpdateState: () => ipcRenderer.invoke('update:get-state'),
  checkForUpdates: (options) => ipcRenderer.invoke('update:check', options),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  cancelUpdateDownload: () => ipcRenderer.invoke('update:cancel'),
  restartToApplyUpdate: () => ipcRenderer.invoke('update:restart'),
  setAutoCheckUpdates: (enabled) => ipcRenderer.invoke('update:set-auto-check', Boolean(enabled)),
  skipUpdateVersion: (version) => ipcRenderer.invoke('update:skip-version', version),
  resetToBundledVersion: () => ipcRenderer.invoke('update:reset-bundled'),
  dismissUpdateRollback: () => ipcRenderer.invoke('update:dismiss-rollback'),
  openUpdateReleasePage: () => ipcRenderer.invoke('update:open-release'),
  onUpdateState: (callback) => subscribe('update:state', callback),
  onOpenUpdateModal: (callback) => subscribe('update:open-modal', callback)
});
