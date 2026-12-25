// SPDX-License-Identifier: GPL-3.0-only
const express = require('express');
const http = require('node:http');
const path = require('path');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const sessionToken = randomBytes(32).toString('hex');
const sessionTokenBuf = Buffer.from(sessionToken, 'utf8');
const dramaService = require('./services/dramaService');
const streamService = require('./services/streamService');
const storeService = require('./services/storeService');
const logger = require('./services/logger');
const getAccountService = () => require('./native/account').getAccountService();
const getProgressSyncService = () => require('./services/progressSyncService').getProgressSyncService();

const app = express();
const PORT = process.env.PORT || 8899;

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    // Vue's local template compiler currently requires unsafe-eval.
    'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
  });
  next();
});

// Only the local application's own origin may access personal data or trigger downloads.
app.use((req, res, next) => {
  const hosts = [`127.0.0.1:${req.socket.localPort}`, `localhost:${req.socket.localPort}`];
  if (!hosts.includes(req.headers.host) ||
      (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) ||
      ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) {
    return res.status(403).json({ error: '仅允许本地播放器访问' });
  }
  next();
});
// 核心 API 请求访问与耗时日志中间件 (用于日常排错与运行诊断，置于最前以确保 401/403 等均被完整记录)
app.use((req, res, next) => {
  if (req.path.toLowerCase().startsWith('/api/')) {
    const t0 = Date.now();
    res.on('finish', () => {
      const duration = Date.now() - t0;
      const msg = `${req.method} ${req.originalUrl || req.url} -> ${res.statusCode} (${duration}ms)`;
      if (res.statusCode >= 500) {
        logger.error('API', msg);
      } else if (res.statusCode >= 400 && res.getHeader('X-Stream-Mode') !== 'bytevc2-progressive') {
        logger.warn('API', msg);
      } else {
        logger.info('API', msg);
      }
    });
  }
  next();
});

function isValidSessionTokenValue(candidate) {
  if (typeof candidate !== 'string') return false;
  const buf = Buffer.from(candidate, 'utf8');
  if (buf.length !== sessionTokenBuf.length) return false;
  return timingSafeEqual(buf, sessionTokenBuf);
}

function issueSessionCookies(req, res) {
  const port = req.socket?.localPort;
  const portCookieName = port ? `player_session_${port}` : null;
  if (portCookieName) {
    res.cookie(portCookieName, sessionToken, { httpOnly: true, sameSite: 'strict', path: '/' });
  }
  res.cookie('player_session', sessionToken, { httpOnly: true, sameSite: 'strict', path: '/' });
  res.set('Cache-Control', 'no-store');
}

app.use((req, res, next) => {
  const normalizedPath = req.path.toLowerCase();
  const port = req.socket?.localPort;
  const portCookieName = port ? `player_session_${port}` : null;
  if (normalizedPath.startsWith('/api/')) {
    const cookies = String(req.headers.cookie || '').split(';').map(value => value.trim());
    let hasValidSession = false;
    for (const pair of cookies) {
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq);
      const val = pair.slice(eq + 1);
      if ((portCookieName && name === portCookieName) || name === 'player_session') {
        if (isValidSessionTokenValue(val)) {
          hasValidSession = true;
          break;
        }
      }
    }
    if (!hasValidSession) return res.status(401).json({ error: '请从播放器首页建立本地会话' });
  } else if (normalizedPath === '/' || normalizedPath === '/index.html') {
    issueSessionCookies(req, res);
  }
  next();
});
app.use(express.json({ limit: '64kb' }));

// 静态前端资源目录
const clientDir = path.join(__dirname, '../client');
app.use(express.static(clientDir));

function sendApiError(res, error) {
  const status = error.status >= 400 && error.status < 600 ? error.status : 500;
  const messages = {
    EMPTY_RESPONSE: '上游接口返回空响应，请尝试点击右上角菜单中的“生成新的设备ID”后重试',
    DEVICE_REGISTRATION_FAILED: '播放设备注册暂时失败，请稍后重试',
    ETIMEDOUT: '上游请求超时，请稍后重试',
    SECURITY_BLOCKED: '视频源地址未通过安全检查',
    EACCES: '无法访问本地数据目录，请检查写入权限',
    EPERM: '无法保存本地数据，请稍后重试',
    EBUSY: '本地数据文件正被占用，请稍后重试'
  };
  logger.error('API', `${error.code || 'REQUEST_FAILED'} - ${error.message}`);
  res.status(status).json({ error: status === 400 ? error.message : messages[error.code] || '操作失败，请稍后重试' });
}

// 版本来自打包时写入的 package.json，开发模式同样使用该文件。
app.get('/api/system/version', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ version: require('../../package.json').version });
});

/**
 * 获取当前活跃匿名设备信息
 */
app.get('/api/device', async (_req, res) => {
  try {
    const { getPlaybackDevice } = require('./native/playback-device');
    const { requestJson } = require('./native/app-source');
    const device = await getPlaybackDevice(requestJson);
    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      device_id: device.device_id,
      iid: device.iid,
      created_at: device.created_at,
      session: getPlaybackDevice.diagnostics(device, require('./native/device-session').PLAYBACK_URL)
    });
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 用户主动生成并切换新设备
 */
app.post('/api/device/reset', async (_req, res) => {
  try {
    const { getPlaybackDevice } = require('./native/playback-device');
    const { requestJson, clearEntryCache } = require('./native/app-source');
    const danmakuService = require('./native/danmaku');
    logger.info('Device', '收到用户主动更换设备指令，开始注册全新的独立匿名设备...');
    const newDevice = await getPlaybackDevice.rotateDevice(requestJson);
    clearEntryCache();
    danmakuService.resetDanmakuCache();
    dramaService.clearRecommendSessions();
    logger.info('Device', `新设备生成成功: device_id=${newDevice.device_id}, iid=${newDevice.iid}`);
    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      device: {
        device_id: newDevice.device_id,
        iid: newDevice.iid,
        created_at: newDevice.created_at
      }
    });
  } catch (err) {
    sendApiError(res, err);
  }
});

app.get('/api/danmaku/:seriesId/:vid', async (req, res) => {
  const { seriesId, vid } = req.params;
  if (!/^\d{6,30}$/.test(seriesId) || !/^\d{6,30}$/.test(vid)) return res.status(400).json({ error: '剧集编号无效' });
  const controller = new AbortController();
  const onClose = () => { if (!res.writableEnded) controller.abort(new Error('Client disconnected')); };
  res.once('close', onClose);
  try {
    const result = await require('./native/danmaku').fetchDanmaku({ seriesId, vid, fresh: req.query.fresh === '1', signal: controller.signal });
    if (res.destroyed || res.writableEnded) return;
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } finally {
    res.removeListener('close', onClose);
  }
});

// ================= API 路由 =================

/**
 * 1. 剧场精选/分类列表
 */
app.get('/api/catalog', async (req, res) => {
  try {
    const { page, category, genre } = req.query;
    const data = await dramaService.catalog({ page, category, genre });
    res.json(data);
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 1.5 官方推荐流（账号个性化 / 匿名通用）
 */
app.get('/api/recommend', async (req, res) => {
  try {
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor.trim() : '';
    if (cursor.length > 200) {
      return res.status(400).json({ error: '推荐游标参数无效' });
    }
    const mode = req.query.mode === 'anonymous' ? 'anonymous' : 'auto';
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const data = await dramaService.getRecommendations({ cursor, refresh, mode });
    if (Array.isArray(data?.results) && data.results.length > 0) {
      const progressMap = storeService.getSeriesProgressMap(data.results.map(item => item.series_id));
      data.results = data.results.map(item => {
        const progress = progressMap.get(String(item.series_id));
        return progress?.episode_index
          ? { ...item, watched_index: progress.episode_index }
          : item;
      });
    }
    res.set('Cache-Control', 'no-store');
    res.json(data);
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 2. 搜索短剧
 */
app.get('/api/search', async (req, res) => {
  try {
    const { keyword, page } = req.query;
    const data = await dramaService.search(keyword, page);
    res.json(data);
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 3. 获取剧集详情及全部分集列表
 */
app.get('/api/series/:seriesId', async (req, res) => {
  try {
    const { seriesId } = req.params;
    const [detail] = await Promise.all([
      dramaService.getSeriesDetail(seriesId),
      getProgressSyncService().syncForSeriesOpen(seriesId).catch(() => {}),
    ]);
    // 注入用户本地观看历史及收藏状态
    const savedProgress = storeService.getSeriesProgress(seriesId);
    const isFav = storeService.isFavorite(seriesId);
    res.json({
      ...detail,
      saved_progress: savedProgress,
      is_favorite: isFav
    });
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 4. 解析单集播放元信息
 */
app.get('/api/play/:vid', async (req, res) => {
  try {
    const { vid } = req.params;
    const { quality } = req.query;
    const playInfo = await dramaService.getPlayInfo(vid, quality);
    res.json(playInfo);
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 5. 本地流媒体解密播放代理 (核心)
 * 支持 Range 请求，边下边解边播，支持预加载
 */
app.post('/api/prefetch/:vid', (req, res) => {
  const { vid } = req.params;
  if (!/^\d{1,30}$/.test(vid)) return res.status(400).json({ error: '无效的分集编号' });
  const nextVids = [];
  if (typeof req.query?.next_vids === 'string' && req.query.next_vids.length <= 1024) {
    for (const v of req.query.next_vids.split(',')) {
      if (nextVids.length >= 20) break;
      const clean = v.trim();
      if (/^\d{1,30}$/.test(clean) && !nextVids.includes(clean)) nextVids.push(clean);
    }
  }
  const allowHevc = req.query?.hevc !== '0';
  if (allowHevc) streamService.prefetch(vid, 'auto', true, 45000, nextVids);
  else streamService.prefetch(vid, 'auto', true, 45000, nextVids, false);
  res.sendStatus(202);
});

app.get('/api/stream/:vid', (req, res) => {
  const { vid } = req.params;
  if (!/^\d{1,30}$/.test(vid)) return res.status(400).json({ error: '无效的分集编号' });
  streamService.handleStream(req, res, vid);
});

/**
 * 6. 播放进度与历史
 */
app.get('/api/preferences', (_req, res) => res.json(storeService.getPreferences()));
app.post('/api/preferences', async (req, res) => {
  try { res.json(await storeService.updatePreferences(req.body)); }
  catch (err) { sendApiError(res, err); }
});

app.get('/api/search-history', (_req, res) => res.json(storeService.getSearchHistory()));
app.post('/api/search-history', async (req, res) => {
  try {
    res.json(await storeService.updateSearchHistory(req.body?.action, req.body?.keyword));
  } catch (err) {
    sendApiError(res, err);
  }
});

app.get('/api/history', async (_req, res) => {
  await getProgressSyncService().syncForHistoryView().catch(() => {});
  res.json(storeService.getHistory());
});

app.delete('/api/history/:seriesId', async (req, res) => {
  try {
    const result = await storeService.removeHistoryItem(req.params.seriesId);
    res.json({ success: true, ...result });
  } catch (err) {
    sendApiError(res, err);
  }
});

app.delete('/api/history', async (_req, res) => {
  try {
    const result = await storeService.clearHistory();
    res.json({ success: true, ...result });
  } catch (err) {
    sendApiError(res, err);
  }
});

app.post('/api/progress', async (req, res) => {
  try {
    const item = req.body;
    const updated = await storeService.updateProgress(item);
    getProgressSyncService().onLocalProgressSaved(updated, {
      immediate: Boolean(item?.sync_immediate),
    });
    res.json({ success: true, progress: updated });
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 6.5 账号扫码登录与云端观看进度同步
 */
app.get('/api/account/status', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    ...getAccountService().status(),
    sync: getProgressSyncService().getStatus(),
  });
});

app.post('/api/account/login/qrcode', async (_req, res) => {
  try {
    const result = await getAccountService().startLogin();
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (err) {
    sendApiError(res, err);
  }
});

app.post('/api/account/login/poll', async (req, res) => {
  const token = req.body?.token;
  if (typeof token !== 'string' || !token.trim() || token.length > 200) {
    return res.status(400).json({ error: '二维码会话标识无效' });
  }
  try {
    const account = getAccountService();
    const syncService = getProgressSyncService();
    const result = await account.pollLogin(token.trim());
    if (result.status === 'confirmed') {
      dramaService.clearRecommendSessions();
      const profilePromise = account.profile({ timeoutMs: 2500 }).catch(() => null);
      const syncPromise = syncService.syncBidirectional({ mode: 'auto', pushLimit: 20, timeoutMs: 3000 }).catch(() => null);
      const withTimeout = (promise, ms) => {
        let timer;
        return Promise.race([
          promise,
          new Promise(resolve => { timer = setTimeout(() => resolve(null), ms); timer.unref?.(); }),
        ]).finally(() => clearTimeout(timer));
      };
      const [profileRes, syncRes] = await Promise.all([
        withTimeout(profilePromise, 2000),
        withTimeout(syncPromise, 3000),
      ]);
      if (profileRes?.user?.name) {
        result.user = { ...result.user, ...profileRes.user };
      }
      if (profileRes?.anonymous) {
        result.anonymous_warning = profileRes.notice;
      }
      if (syncRes?.summary) {
        result.sync_summary = syncRes.summary;
      }
      result.sync = syncService.getStatus();
    }
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (err) {
    sendApiError(res, err);
  }
});

app.post('/api/account/logout', (_req, res) => {
  const result = getAccountService().logout();
  getProgressSyncService().onLogout();
  dramaService.clearRecommendSessions();
  res.set('Cache-Control', 'no-store');
  res.json(result);
});

app.post('/api/account/sync', async (req, res) => {
  const mode = req.body?.mode || 'manual';
  if (!['auto', 'manual', 'full_push'].includes(mode)) {
    return res.status(400).json({ error: '同步模式无效' });
  }
  try {
    const syncResult = await getProgressSyncService().syncBidirectional({ mode, pushLimit: 20 });
    res.set('Cache-Control', 'no-store');
    res.json({
      ...syncResult,
      status: {
        ...getAccountService().status(),
        sync: getProgressSyncService().getStatus(),
      },
    });
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 7. 收藏夹管理
 */
app.get('/api/favorites', (req, res) => {
  res.json(storeService.getFavorites());
});

app.post('/api/favorites/toggle', async (req, res) => {
  try {
    const isFav = await storeService.toggleFavorite(req.body);
    res.json({ success: true, is_favorite: isFav });
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 8. 剧星榜（演员排行榜）
 */
app.get('/api/actors/ranking', async (req, res) => {
  try {
    const { page, limit, gender } = req.query;
    const data = await dramaService.getActorRankings({ page, limit, gender });
    res.json(data);
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 9. 演员个人主页详情
 */
app.get('/api/actors/:actorId', async (req, res) => {
  try {
    const { actorId } = req.params;
    const data = await dramaService.getActorDetail(actorId);
    res.json(data);
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 10. 演员参演短剧作品列表
 */
app.get('/api/actors/:actorId/works', async (req, res) => {
  try {
    const { actorId } = req.params;
    const { count, offset } = req.query;
    const data = await dramaService.getActorWorks(actorId, { count, offset });
    res.json(data);
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 11. 前端播放器核心事件/报错上报日志接口
 */
const clientLogTimestamps = [];
app.post('/api/client-log', (req, res) => {
  const now = Date.now();
  while (clientLogTimestamps.length && now - clientLogTimestamps[0] > 60000) {
    clientLogTimestamps.shift();
  }
  if (clientLogTimestamps.length >= 60) {
    return res.status(429).json({ error: '日志上报过于频繁，请稍后重试' });
  }
  clientLogTimestamps.push(now);

  const { level = 'INFO', tag = 'ClientPlayer', message, extra } = req.body || {};
  if (message && typeof message === 'string') {
    const safeTag = typeof tag === 'string' && /^[A-Za-z0-9_.-]{1,32}$/.test(tag) ? tag : 'ClientPlayer';
    const cleanMsg = message.replace(/[\r\n\x00-\x1f\x7f]/g, ' ').slice(0, 500);
    let safeExtra;
    if (extra !== undefined) {
      try {
        const serialized = typeof extra === 'string' ? extra : JSON.stringify(extra);
        safeExtra = serialized.replace(/[\r\n\x00-\x1f\x7f]/g, ' ').slice(0, 1024);
      } catch (_) {}
    }
    if (level === 'ERROR') logger.error(safeTag, cleanMsg, safeExtra);
    else if (level === 'WARN') logger.warn(safeTag, cleanMsg, safeExtra);
    else logger.info(safeTag, cleanMsg, safeExtra);
  }
  res.json({ success: true });
});

/**
 * 9. 系统诊断与日志排查接口
 */
app.get('/api/system/logs', (req, res) => {
  const limit = Math.min(500, Math.max(10, Number(req.query?.limit) || 100));
  res.json({
    logFile: logger.getLogFilePath(),
    logDir: logger.getLogDir(),
    recent: logger.getRecentLogs(limit)
  });
});

async function openSystemPath(targetPath, isDirectory = false) {
  if (process.env.NODE_ENV === 'test' || Boolean(process.env.CI)) {
    return true;
  }
  let opened = false;
  try {
    const electron = require('electron');
    if (electron?.shell?.openPath) {
      const errMsg = await electron.shell.openPath(targetPath);
      if (!errMsg) {
        opened = true;
      } else {
        logger.warn('System', `electron.shell.openPath 失败: ${errMsg}，尝试系统命令回退`);
      }
    }
  } catch (_) {}

  if (!opened) {
    try {
      const { spawn } = require('node:child_process');
      let child;
      if (process.platform === 'win32') {
        if (isDirectory) {
          child = spawn('explorer', [targetPath], { detached: true, stdio: 'ignore' });
        } else {
          child = spawn('notepad', [targetPath], { detached: true, stdio: 'ignore' });
        }
      } else if (process.platform === 'darwin') {
        child = spawn('open', [targetPath], { detached: true, stdio: 'ignore' });
      } else {
        child = spawn('xdg-open', [targetPath], { detached: true, stdio: 'ignore' });
      }
      if (child && typeof child.unref === 'function') {
        child.unref();
      }
      opened = true;
    } catch (err) {
      logger.error('System', `调用系统命令打开路径失败: ${err.message}`);
    }
  }
  return opened;
}

app.post('/api/system/open-log-dir', async (req, res) => {
  try {
    const fs = require('node:fs');
    const logDir = logger.getLogDir();
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    await openSystemPath(logDir, true);
    res.json({ success: true, logDir });
  } catch (err) {
    logger.error('System', `打开日志目录失败: ${err.message}`);
    res.status(500).json({ error: '无法打开日志目录' });
  }
});

app.post('/api/system/open-log-file', async (req, res) => {
  try {
    const fs = require('node:fs');
    const logFile = logger.getLogFilePath();
    const logDir = logger.getLogDir();
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    if (!fs.existsSync(logFile)) {
      fs.writeFileSync(logFile, '', 'utf8');
    }
    await openSystemPath(logFile, false);
    res.json({ success: true, logFile });
  } catch (err) {
    logger.error('System', `打开日志文件失败: ${err.message}`);
    res.status(500).json({ error: '无法打开日志文件' });
  }
});

app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在' }));

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  sendApiError(res, error);
});

// 前端 SPA 页面兜底
app.use((req, res) => {
  issueSessionCookies(req, res);
  res.sendFile(path.join(clientDir, 'index.html'));
});

// 启动服务函数封装
async function startServer(preferredPort = PORT) {
  function listen(port) {
    return new Promise((resolve, reject) => {
      const server = http.createServer(app);
      const onError = error => {
        server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(server);
      };
      // Express 5 also invokes its listen callback on failure. Only the actual
      // listening event guarantees that server.address() is available.
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });
  }

  let server;
  try {
    server = await listen(preferredPort);
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    logger.warn('Server', `端口 ${preferredPort} 已被占用，尝试使用动态空闲端口...`);
    server = await listen(0);
  }
  const actualPort = server.address().port;
  require('./native/bytevc2-transcode').cleanupStaleTempDirs().catch(() => {});
  logger.info('Server', `🚀 红果开源播放器服务已启动: http://127.0.0.1:${actualPort}`);
  logger.info('Server', `📄 运行日志文件: ${logger.getLogFilePath()}`);
  return { app, server, port: actualPort };
}

// CLI 直接运行模式
if (require.main === module) {
  startServer().then(({ server, port }) => {
    let shuttingDown = false;
    const gracefulShutdown = (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info('Server', `收到 ${signal} 信号，正在优雅关闭服务并保存状态...`);
      const streamCleanup = Promise.resolve(streamService.shutdown());
      server.close();
      server.closeAllConnections?.();
      Promise.allSettled([
        streamCleanup,
        storeService.pending,
        getProgressSyncService().flushPending({ timeoutMs: 1500 }),
      ]).finally(() => process.exit(0));
    };
    process.once('SIGINT', () => gracefulShutdown('SIGINT'));
    process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));

    if (process.argv.includes('--open') || process.env.HONGGUO_AUTO_OPEN === '1') {
      const url = `http://127.0.0.1:${port}`;
      const cmd = process.platform === 'darwin' ? `open "${url}"` :
                  process.platform === 'win32' ? `start "" "${url}"` :
                  `xdg-open "${url}"`;
      require('child_process').exec(cmd, (err) => {
        if (err) logger.warn('Server', `无法自动打开浏览器: ${err.message}`);
      });
    }
  }).catch((err) => {
    console.error('启动服务失败:', err);
    process.exit(1);
  });
}

module.exports = { app, startServer };
