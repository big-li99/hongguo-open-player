// SPDX-License-Identifier: GPL-3.0-only
// 红果账号服务：官网扫码登录 + 凭据安全存储 + 云端观看进度读写（严格与播放/搜索匿名设备隔离）。
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const axios = require('axios');
const { Cookie } = require('tough-cookie');
const logger = require('../services/logger');
const { signedAccountRequest } = require('./app-source');
const { getPlaybackDevice } = require('./playback-device');

const accountHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 12, maxFreeSockets: 6 });
const PASSPORT_API_COOKIE_RE = /^(sessionid|sessionid_ss|sid_guard|sid_tt|uid_tt|uid_tt_ss|odin_tt|d_ticket|cmpl_token|ttwid|install_id|store-region|store-region-src|passport_[a-z0-9_]+|multi_sids)$/i;

const WEB_BASE = 'https://hongguoduanju.com';
const WEB_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const WEB_QUERY = {
  aid: '513755',
  passport_jssdk_version: '3.4.10',
  passport_jssdk_type: 'normal',
  account_sdk_source: 'web',
  is_from_ttaccountsdk: '1',
  language: 'zh',
};
const API_HOST = 'api5-normal-sinfonlinea.fqnovel.com';
const REQUEST_TIMEOUT = 15000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const BIG_INT_FIELD = /("(?:vid|video_id|item_id|book_id|series_id|cell_id|group_id|user_id|biz_user_id)"\s*:\s*)(\d{16,})/g;

const str = value => (value === null || value === undefined ? '' : String(value)).trim();
const digits = value => str(value).replace(/[^\d]/g, '');

function parseApiJson(raw) {
  return JSON.parse(String(raw).replace(BIG_INT_FIELD, '$1"$2"'));
}

function toMs(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
}

const plainMs = value => {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
};

/**
 * 将 fqnovelpic / HEIC 封面地址转换为 byteimg 公开 JPEG 地址，避免 Chromium 无法解码。
 */
function normalizeCover(url) {
  const text = str(url);
  if (!text) return '';
  const match = text.match(/\/novel-pic\/([0-9a-f]{32})/i);
  if (match && /fqnovelpic\.com|\.heic/i.test(text)) {
    return `https://p3-novel.byteimg.com/novel-pic/${match[1]}~tplv-shrink:640:0.image`;
  }
  return text;
}

function isWebHost(hostname) {
  return hostname === 'hongguoduanju.com' || hostname.endsWith('.hongguoduanju.com');
}

function safeMessage(error) {
  const text = str(error?.message || error);
  return text
    .replace(/https?:\/\/[^\s"']+/g, '[url]')
    .replace(/(sessionid(?:_ss)?|sid_tt|sid_guard|uid_tt(?:_ss)?|passport_csrf_token|d_ticket)=[^;\s"']+/gi, '$1=[redacted]')
    .slice(0, 200);
}

function buildProgressBookEntry(item) {
  const bookId = digits(item?.seriesId ?? item?.series_id);
  const itemId = digits(item?.vid);
  const index = Number(item?.episodeIndex ?? item?.episode_index);
  if (!/^\d{6,30}$/.test(bookId) || !/^\d{6,30}$/.test(itemId) || !Number.isInteger(index) || index < 1) {
    return null;
  }
  const posMs = Math.max(0, Math.round((Number(item?.positionSec ?? item?.position_sec) || 0) * 1000));
  const totalMs = Math.max(0, Math.round((Number(item?.durationSec ?? item?.duration_sec) || 0) * 1000));
  const rate = totalMs > 0 ? Math.min(1, posMs / totalMs).toFixed(4) : '0';
  const updatedMs = toMs(item?.updatedAt ?? item?.updated_at) || Date.now();
  const book = {
    book_id: bookId,
    item_id: itemId,
    vid_index: index,
    current_play_time: posMs,
    current_total_time: totalMs,
    read_timestamp_ms: updatedMs,
    book_type: 2,
    progress_rate: rate,
    player_cumulative_total_duration: posMs,
    progress_type: 0,
    channel_id: 0,
    cur_channel_id: 0,
    check_timestamp: false,
    is_listen_mode: false,
    is_local_book: false,
    listen_and_read: false,
    page_index: 0,
    page_progress_rate: 0,
    paragraph_offset: 0,
    tone_id: 0,
  };
  const count = Number(item?.episodeCount ?? item?.episode_count);
  if (Number.isInteger(count) && count > 0) book.episode_count = count;
  return book;
}

function buildHistoryUpdateEntry(item) {
  const bookId = digits(item?.seriesId ?? item?.series_id);
  const vid = digits(item?.vid);
  const index = Number(item?.episodeIndex ?? item?.episode_index);
  if (!/^\d{6,30}$/.test(bookId) || !/^\d{6,30}$/.test(vid) || !Number.isInteger(index) || index < 1) {
    return null;
  }
  const posMs = Math.max(0, Math.round((Number(item?.positionSec ?? item?.position_sec) || 0) * 1000));
  const totalMs = Math.max(0, Math.round((Number(item?.durationSec ?? item?.duration_sec) || 0) * 1000));
  const updatedMs = toMs(item?.updatedAt ?? item?.updated_at) || Date.now();
  const count = Number(item?.episodeCount ?? item?.episode_count);
  return {
    book_id: `__NUM_${bookId}__`,
    book_type: 2,
    vid: `__NUM_${vid}__`,
    vid_index: index,
    chapter_index: 0,
    current_play_position: posMs,
    player_accumulate_total_time: posMs,
    read_timestamp_ms: updatedMs,
    update_timestamp_ms: updatedMs,
    is_delete: false,
    is_interactive_game: false,
    is_listen_mode: false,
    is_multi_season: 0,
    season_index: 0,
    duration: totalMs,
    episode_cnt: Number.isInteger(count) && count > 0 ? count : 0,
    digged_count: 0,
    user_digg: false,
    origin_novel_book_id: 0,
    recent_reads: 0,
    retain_video_play_time: 0,
    series_play_cnt: 0,
    tone_id: 0,
    use_soft_delete: false,
    meet_guide_comment_tag: false,
    user_playlet_comment_flag: false,
  };
}

function serializeHistoryUpdateBody(entries) {
  return JSON.stringify({ update_datas: entries }).replace(/"__NUM_(\d{6,30})__"/g, '$1');
}

function isAuthFailure(error) {
  return error?.code === 'EMPTY_RESPONSE' || error?.code === 'BUSINESS_REJECTED' || error?.status === 401 || error?.status === 403;
}

class CookieJar {
  constructor(now = Date.now) {
    this.map = new Map();
    this.now = now;
  }

  absorb(setCookie) {
    const list = Array.isArray(setCookie) ? setCookie : typeof setCookie === 'string' ? [setCookie] : [];
    for (const raw of list) {
      const parsed = Cookie.parse(String(raw || ''));
      if (!parsed || !parsed.key) continue;
      const name = parsed.key.trim();
      const value = String(parsed.value || '').trim();
      let expiresAt = null;
      if (parsed.maxAge !== undefined && parsed.maxAge !== null) {
        if (parsed.maxAge === '-Infinity' || Number(parsed.maxAge) <= 0) {
          expiresAt = -1;
        } else if (Number.isFinite(Number(parsed.maxAge))) {
          expiresAt = this.now() + Number(parsed.maxAge) * 1000;
        }
      } else if (parsed.expires && parsed.expires !== 'Infinity' && parsed.expires instanceof Date) {
        const ts = parsed.expires.getTime();
        if (Number.isFinite(ts)) expiresAt = ts <= this.now() ? -1 : ts;
      }
      if (expiresAt === -1 || !value) {
        this.map.delete(name);
        continue;
      }
      this.map.set(name, {
        value,
        expiresAt,
        domain: parsed.domain ? parsed.domain.toLowerCase() : '',
      });
    }
  }

  prune() {
    const now = this.now();
    for (const [name, entry] of this.map) {
      if (entry.expiresAt && entry.expiresAt <= now) this.map.delete(name);
    }
  }

  cookieString() {
    this.prune();
    return [...this.map.entries()].map(([name, entry]) => `${name}=${entry.value}`).join('; ');
  }

  apiCookieString(baseCookie = '') {
    this.prune();
    const merged = new Map();
    for (const part of String(baseCookie || '').split(';')) {
      const trimmed = part.trim();
      const eq = trimmed.indexOf('=');
      if (eq > 0) merged.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
    }
    for (const [name, entry] of this.map) {
      const isApiDomain = entry.domain && (entry.domain === 'fqnovel.com' || entry.domain.endsWith('.fqnovel.com'));
      if (PASSPORT_API_COOKIE_RE.test(name) || isApiDomain) {
        merged.set(name, entry.value);
      }
    }
    return [...merged.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  get(name) {
    this.prune();
    return this.map.get(name)?.value || '';
  }

  hasSession() {
    return Boolean(this.get('sessionid') || this.get('sessionid_ss'));
  }

  snapshot() {
    this.prune();
    return Object.fromEntries([...this.map.entries()].map(([name, entry]) => [name, entry.value]));
  }

  restore(cookies) {
    this.map.clear();
    if (cookies && typeof cookies === 'object') {
      for (const [name, value] of Object.entries(cookies)) {
        if (str(value)) this.map.set(name, { value: str(value), expiresAt: null });
      }
    }
  }

  clear() {
    this.map.clear();
  }

  sessionExpiresAt() {
    const guard = this.get('sid_guard');
    if (!guard) return 0;
    const parts = decodeURIComponent(guard).split('|');
    const issued = Number(parts[1]);
    const maxAge = Number(parts[2]);
    if (!Number.isFinite(issued) || !Number.isFinite(maxAge) || issued <= 0 || maxAge <= 0) return 0;
    return (issued + maxAge) * 1000;
  }
}

function resolveSafeStorage() {
  // 仅在 Electron 主进程内尝试 safeStorage，防止普通 Node 环境触发二进制安装脚本。
  if (!process.versions.electron) return null;
  try {
    const electron = require('electron');
    if (electron && typeof electron.safeStorage?.isEncryptionAvailable === 'function' && electron.safeStorage.isEncryptionAvailable()) {
      return electron.safeStorage;
    }
  } catch (_) {}
  return null;
}

function createCredentialStore(dataDir, now = Date.now) {
  const file = path.join(dataDir, 'account_session.json');
  const safeStorage = resolveSafeStorage();
  return {
    file,
    encrypted: Boolean(safeStorage),
    load() {
      let lastError = null;
      for (const target of [file, `${file}.bak`]) {
        let raw;
        try {
          raw = fs.readFileSync(target, 'utf8');
        } catch (error) {
          if (error.code === 'ENOENT') continue;
          lastError = error;
          continue;
        }
        try {
          const envelope = JSON.parse(raw);
          let json;
          if (envelope?.encrypted) {
            if (!safeStorage) throw Object.assign(new Error('凭据已加密但当前环境无法解密'), { code: 'CREDENTIAL_LOCKED' });
            json = safeStorage.decryptString(Buffer.from(envelope.data, 'base64')).toString('utf8');
          } else {
            json = envelope?.data;
          }
          const payload = typeof json === 'string' ? JSON.parse(json) : json;
          if (!payload || typeof payload !== 'object' || !payload.cookies) continue;
          return payload;
        } catch (error) {
          if (error?.code === 'CREDENTIAL_LOCKED') throw error;
          lastError = error;
        }
      }
      if (lastError) throw lastError;
      return null;
    },
    save(payload) {
      fs.mkdirSync(dataDir, { recursive: true });
      const json = JSON.stringify({ ...payload, saved_at: now() });
      const envelope = safeStorage
        ? { version: 1, encrypted: true, data: safeStorage.encryptString(json).toString('base64') }
        : { version: 1, encrypted: false, data: json };
      const temp = `${file}.${crypto.randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temp, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 });
        try {
          fs.copyFileSync(file, `${file}.bak`);
          fs.chmodSync(`${file}.bak`, 0o600);
        } catch (_) {}
        fs.renameSync(temp, file);
      } finally {
        try { if (fs.existsSync(temp)) fs.rmSync(temp, { force: true }); } catch (_) {}
      }
    },
    remove() {
      for (const target of [file, `${file}.bak`, `${file}.tmp`]) {
        try { fs.rmSync(target, { force: true }); } catch (_) {}
      }
    },
  };
}

function createAccountService(options = {}) {
  const now = options.now || Date.now;
  const dataDir = options.dataDir || require('../services/storeService').dataDir;
  const store = options.store || createCredentialStore(dataDir, now);
  const webTransport = options.webTransport || axios;
  const apiTransport = options.apiTransport || axios;
  const identityProvider = options.identityProvider || (async () => {
    const device = await getPlaybackDevice(require('./app-source').requestJson);
    return {
      device_id: str(device.device_id),
      iid: str(device.iid),
      cdid: str(device.cdid),
      cookie: str(device.cookie),
    };
  });

  const jar = new CookieJar(now);
  let credentials = null;
  let pendingLogin = null;
  let restored = false;

  function restore() {
    if (restored) return;
    restored = true;
    try {
      const payload = store.load();
      if (payload?.cookies) {
        jar.restore(payload.cookies);
        credentials = payload;
      }
    } catch (error) {
      logger.warn('Account', `登录凭据读取失败: ${safeMessage(error)}`);
      credentials = null;
    }
  }

  function persist() {
    if (!credentials) return;
    credentials = {
      ...credentials,
      cookies: jar.snapshot(),
      expires_at: jar.sessionExpiresAt() || credentials.expires_at || 0,
    };
    try {
      store.save(credentials);
    } catch (error) {
      logger.warn('Account', `登录凭据保存失败: ${safeMessage(error)}`);
    }
  }

  async function webRequest(url, { maxHops = 5, timeoutMs = REQUEST_TIMEOUT } = {}) {
    let current = url;
    for (let hop = 0; hop <= maxHops; hop++) {
      const target = new URL(current);
      if (target.protocol !== 'https:' || !isWebHost(target.hostname)) {
        throw Object.assign(new Error('登录跳转指向了不受信任的站点'), { code: 'SECURITY_BLOCKED' });
      }
      const response = await webTransport({
        url: current,
        method: 'GET',
        headers: {
          'User-Agent': WEB_UA,
          Accept: 'application/json, text/plain, */*',
          Referer: `${WEB_BASE}/`,
          Origin: WEB_BASE,
          Cookie: jar.cookieString(),
        },
        timeout: timeoutMs,
        signal: AbortSignal.timeout(timeoutMs),
        maxRedirects: 0,
        responseType: 'text',
        transformResponse: [data => data],
        validateStatus: () => true,
        maxContentLength: MAX_RESPONSE_BYTES,
      });
      jar.absorb(response.headers?.['set-cookie']);
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers?.location;
        if (!location) throw Object.assign(new Error('登录跳转缺少目标地址'), { code: 'INVALID_RESPONSE' });
        current = new URL(location, current).href;
        continue;
      }
      return { status: response.status, data: response.data, url: current };
    }
    throw Object.assign(new Error('登录跳转次数过多'), { code: 'SECURITY_BLOCKED' });
  }

  async function webJson(apiPath, params = {}) {
    const query = new URLSearchParams({ ...WEB_QUERY, ...params }).toString();
    const response = await webRequest(`${WEB_BASE}${apiPath}?${query}`);
    if (response.status !== 200) {
      throw Object.assign(new Error(`官网接口返回 HTTP ${response.status}`), { code: 'INVALID_RESPONSE', status: response.status });
    }
    try {
      return JSON.parse(response.data);
    } catch (_) {
      throw Object.assign(new Error('官网接口返回了非 JSON 内容'), { code: 'INVALID_RESPONSE' });
    }
  }

  async function apiRequest(apiPath, values = {}, { payload = null, gzip = false, host = API_HOST, timeoutMs = REQUEST_TIMEOUT } = {}) {
    restore();
    const identity = credentials?.device && /^\d{1,30}$/.test(str(credentials.device.device_id))
      ? credentials.device
      : await identityProvider();
    const signed = signedAccountRequest(apiPath, values, identity, { payload, gzip, host });
    const cookieHeader = jar.apiCookieString(str(identity.cookie));
    const response = await apiTransport({
      httpsAgent: accountHttpsAgent,
      url: signed.url,
      method: payload !== null ? 'POST' : 'GET',
      headers: { ...signed.headers, Cookie: cookieHeader },
      data: signed.body || undefined,
      timeout: timeoutMs,
      signal: AbortSignal.timeout(timeoutMs),
      maxRedirects: 0,
      responseType: 'text',
      transformResponse: [data => data],
      validateStatus: () => true,
      maxContentLength: MAX_RESPONSE_BYTES,
      maxBodyLength: MAX_RESPONSE_BYTES,
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      throw Object.assign(new Error('账号接口发生不支持的跳转'), { code: 'SECURITY_BLOCKED' });
    }
    if (response.status !== 200) {
      throw Object.assign(new Error(`账号接口返回 HTTP ${response.status}`), { code: 'INVALID_RESPONSE', status: response.status });
    }
    const raw = typeof response.data === 'string' ? response.data : '';
    if (!raw.trim()) {
      throw Object.assign(new Error('账号接口返回空响应（可能登录态或签名失效）'), { code: 'EMPTY_RESPONSE' });
    }
    let parsed;
    try {
      parsed = parseApiJson(raw);
    } catch (_) {
      throw Object.assign(new Error('账号接口返回了非 JSON 内容'), { code: 'INVALID_RESPONSE' });
    }
    const code = Number(parsed?.code ?? parsed?.Code ?? parsed?.status_code ?? 0);
    if (code !== 0) {
      throw Object.assign(new Error(`账号接口拒绝请求（code=${code}）`), { code: 'BUSINESS_REJECTED', businessCode: code });
    }
    const errCode = Number(parsed?.error_code ?? parsed?.data?.error_code ?? 0);
    if (errCode !== 0) {
      throw Object.assign(new Error(`账号接口返回业务错误（error_code=${errCode}）`), { code: 'BUSINESS_REJECTED', businessCode: errCode });
    }
    return parsed;
  }

  const needLogin = () => ({ success: false, need_login: true, items: [], notice: '请先扫码登录红果账号', error: '' });
  const fail = (notice, extra = {}) => ({ success: false, items: [], notice, error: notice, ...extra });

  function loggedIn() {
    restore();
    return jar.hasSession();
  }

  async function startLogin() {
    restore();
    try {
      const payload = await webJson('/passport/web/get_qrcode/', { next: `${WEB_BASE}/` });
      const data = payload?.data || payload || {};
      const token = str(data.token);
      let qrcode = str(data.qrcode || data.qrcode_url);
      if (!token || !qrcode) return fail('官网未返回有效二维码，请稍后重试');
      if (!qrcode.startsWith('data:') && !qrcode.startsWith('http')) {
        qrcode = `data:image/png;base64,${qrcode}`;
      }
      const rawExpire = Number(data.expire_time);
      let expireAt;
      if (Number.isFinite(rawExpire) && rawExpire > 1e12) expireAt = rawExpire;
      else if (Number.isFinite(rawExpire) && rawExpire > 1e9) expireAt = rawExpire * 1000;
      else expireAt = now() + Math.min(Math.max(rawExpire || 180, 30), 600) * 1000;
      pendingLogin = { token, expireAt };
      return { success: true, token, qrcode, expire_at: expireAt, notice: '' };
    } catch (error) {
      logger.warn('Account', `获取登录二维码失败: ${safeMessage(error)}`);
      return fail('获取登录二维码失败，请检查网络后重试');
    }
  }

  async function pollLogin(token) {
    restore();
    if (!pendingLogin || str(token) !== pendingLogin.token) return fail('二维码会话无效，请刷新二维码');
    if (now() > pendingLogin.expireAt) {
      pendingLogin = null;
      return { success: true, status: 'expired', notice: '二维码已过期，请刷新' };
    }
    try {
      const payload = await webJson('/passport/web/check_qrconnect/', { next: `${WEB_BASE}/`, token: pendingLogin.token });
      const data = payload?.data || payload || {};
      const status = str(data.status ?? payload?.status).toLowerCase();
      if (status === '5' || status === 'expired') {
        pendingLogin = null;
        return { success: true, status: 'expired', notice: '二维码已过期，请刷新' };
      }
      if (status === '4' || status === 'canceled') {
        pendingLogin = null;
        return { success: true, status: 'expired', notice: '扫码已取消，请刷新二维码' };
      }
      if (status !== '3' && status !== 'confirmed') {
        return { success: true, status: 'pending', scanned: status === '2' || status === 'scanned', notice: '' };
      }
      const redirectUrl = str(data.redirect_url);
      if (!redirectUrl) throw Object.assign(new Error('扫码确认缺少跳转地址'), { code: 'INVALID_RESPONSE' });
      await webRequest(redirectUrl, { maxHops: 5 });
      if (!jar.hasSession()) return fail('扫码已确认，但未获得登录凭据，请重试');
      let user = { user_id: '', name: '' };
      try {
        const info = await webJson('/passport/account/info/v2/', {});
        const infoData = info?.data || info || {};
        user = {
          user_id: str(infoData.user_id_str || infoData.user_id),
          name: str(infoData.name || infoData.screen_name || infoData.username),
        };
      } catch (error) {
        logger.warn('Account', `登录态验证失败（凭据已保存）: ${safeMessage(error)}`);
      }
      // 快照登录时绑定使用的匿名设备身份，确保用户后续更换匿名播放设备时不影响账号签名。
      let deviceSnapshot = null;
      try {
        const device = await identityProvider();
        if (device?.device_id && device?.iid && device?.cdid) {
          deviceSnapshot = {
            device_id: str(device.device_id),
            iid: str(device.iid),
            cdid: str(device.cdid),
            cookie: str(device.cookie),
          };
        }
      } catch (error) {
        logger.warn('Account', `快照账号设备身份失败: ${safeMessage(error)}`);
      }
      credentials = {
        cookies: jar.snapshot(),
        user,
        ...(deviceSnapshot ? { device: deviceSnapshot } : {}),
        expires_at: jar.sessionExpiresAt(),
        saved_at: now(),
      };
      persist();
      pendingLogin = null;
      logger.info('Account', `扫码登录成功: user_id=${user.user_id || '(未知)'}`);
      return { success: true, status: 'confirmed', user, notice: '' };
    } catch (error) {
      jar.restore(credentials?.cookies || {});
      logger.warn('Account', `扫码登录轮询失败: ${safeMessage(error)}`);
      return fail('登录确认失败，请刷新二维码后重试');
    }
  }

  function logout() {
    restore();
    jar.clear();
    credentials = null;
    pendingLogin = null;
    try {
      store.remove();
    } catch (error) {
      logger.warn('Account', `清理登录凭据失败: ${safeMessage(error)}`);
    }
    return { success: true, notice: '已退出红果账号' };
  }

  function status() {
    restore();
    const expiresAt = jar.sessionExpiresAt() || credentials?.expires_at || 0;
    const expired = Boolean(expiresAt && now() > expiresAt);
    return {
      success: true,
      logged_in: jar.hasSession(),
      user: credentials?.user || null,
      expires_at: expiresAt,
      expired,
      storage_encrypted: store.encrypted,
      notice: !jar.hasSession() ? '' : expired ? '登录态已过期，请重新扫码登录' : '',
    };
  }

  async function profile({ timeoutMs = REQUEST_TIMEOUT } = {}) {
    if (!loggedIn()) return needLogin();
    try {
      const payload = await apiRequest('/reading/user/info/v1/', {}, { timeoutMs });
      const data = payload?.data || {};
      const bizUserId = str(data.biz_user_id);
      const userName = str(data.user_name || data.name);
      const anonymous = !bizUserId || data.has_set_username === false || /^用户\d{6,}$/.test(userName);
      const user = {
        user_id: bizUserId || str(data.user_id),
        name: userName,
        avatar: str(data.avatar_url || data.avatar),
      };
      if (!anonymous && credentials) {
        credentials = {
          ...credentials,
          user: {
            user_id: user.user_id || credentials.user?.user_id || '',
            name: user.name || credentials.user?.name || '',
            ...(user.avatar ? { avatar: user.avatar } : {}),
          },
        };
        persist();
      }
      return {
        success: true,
        anonymous,
        user,
        notice: anonymous ? '当前登录态被服务端视为匿名账号，请重新扫码或先在官方红果 App 登录一次' : '',
      };
    } catch (error) {
      logger.warn('Account', `账号资料获取失败: ${safeMessage(error)}`);
      return fail('账号资料获取失败，请稍后重试', { auth_failed: isAuthFailure(error) });
    }
  }

  function mapProgressRow(row) {
    if (!row || typeof row !== 'object') return null;
    const seriesId = digits(row.series_id || row.book_id || row.book_id_str);
    if (!seriesId) return null;
    const detail = row.video_detail && typeof row.video_detail === 'object' ? row.video_detail : {};
    return {
      series_id: seriesId,
      vid: digits(row.vid || row.item_id),
      title: str(row.series_title || detail.series_title || row.book_name),
      cover: normalizeCover(row.series_cover_url || row.cover || row.thumb_url || detail.series_cover_url),
      episode_index: Math.max(1, Number(row.vid_index) || 1),
      episode_count: Math.max(0, Number(row.episode_count || row.episode_cnt || detail.episode_cnt) || 0),
      position_ms: plainMs(row.current_play_time ?? row.current_play_position),
      duration_ms: plainMs(row.current_total_time ?? row.duration),
      watched_at: toMs(row.last_watch_time ?? row.read_timestamp_ms ?? row.last_min_read_timestamp_ms),
    };
  }

  function extractMultiDetail(payload) {
    const data = payload?.data;
    const rows = Array.isArray(data) ? data
      : Array.isArray(data?.book_data) ? data.book_data
      : data && typeof data === 'object' ? Object.values(data).filter(v => v && typeof v === 'object' && !Array.isArray(v)) : [];
    const map = new Map();
    for (const row of rows) {
      const id = digits(row?.book_id || row?.series_id);
      if (id) {
        map.set(id, {
          title: str(row.book_name || row.series_title),
          cover: normalizeCover(row.thumb_url || row.series_cover_url || row.cover),
          episode_count: Number(row.episode_cnt) || 0,
          abstract: str(row.abstract),
        });
      }
    }
    return map;
  }

  async function enrichTitles(items, { timeoutMs = REQUEST_TIMEOUT } = {}) {
    const missing = [...new Set(items.filter(item => (!item.title || !item.cover) && item.series_id).map(item => item.series_id))].slice(0, 50);
    if (!missing.length) return items;
    try {
      const payload = await apiRequest('/reading/bookapi/multi-detail/v1/', { book_id: missing.join(','), book_type: '2' }, { timeoutMs });
      const map = extractMultiDetail(payload);
      for (const item of items) {
        const extra = map.get(item.series_id);
        if (!extra) continue;
        if (!item.title) item.title = extra.title;
        if (!item.cover) item.cover = extra.cover;
        if (!item.episode_count) item.episode_count = extra.episode_count;
      }
    } catch (error) {
      logger.warn('Account', `剧集元数据补充失败: ${safeMessage(error)}`);
    }
    return items;
  }

  async function history({ timeoutMs = REQUEST_TIMEOUT, limit = 50, enrich = true } = {}) {
    if (!loggedIn()) return needLogin();
    try {
      const [progressRes, historyRes] = await Promise.allSettled([
        apiRequest('/reading/bookapi/read_progress/list/v1/', {
          book_types: '2',
          limit: String(limit),
        }, { timeoutMs }),
        apiRequest('/reading/bookapi/read_history/list/v1/', {
          book_type: '2', limit: '0', offset: '0', last_min_read_timestamp_ms: '0',
          full_field: 'true', is_first_load: 'true', query_soft_deleted: 'false',
        }, { timeoutMs }),
      ]);
      if (progressRes.status === 'rejected') {
        throw progressRes.reason;
      }
      const payload = progressRes.value;
      const data = payload?.data || {};
      const rows = Array.isArray(payload?.video_data) ? payload.video_data
        : Array.isArray(data.video_data) ? data.video_data
        : Array.isArray(data.data?.video_data) ? data.data.video_data : [];
      const progressItems = rows.map(mapProgressRow).filter(Boolean);

      let historyItems = [];
      if (historyRes.status === 'fulfilled') {
        const list = Array.isArray(historyRes.value?.data?.data_list) ? historyRes.value.data.data_list : [];
        historyItems = list.filter(row => row && !row.is_delete).map(mapProgressRow).filter(Boolean);
      } else {
        logger.warn('Account', `读取历史列表补充通道失败: ${safeMessage(historyRes.reason)}`);
      }

      const mergedMap = new Map();
      for (const item of progressItems) {
        mergedMap.set(item.series_id, { ...item });
      }
      for (const item of historyItems) {
        const existing = mergedMap.get(item.series_id);
        if (!existing) {
          mergedMap.set(item.series_id, item);
          continue;
        }
        if (!existing.title && item.title) existing.title = item.title;
        if (!existing.cover && item.cover) existing.cover = item.cover;
        if (!existing.episode_count && item.episode_count) existing.episode_count = item.episode_count;
        if (!existing.vid && item.vid) existing.vid = item.vid;
        if (item.watched_at > existing.watched_at) {
          if (item.episode_index > existing.episode_index || (item.episode_index === existing.episode_index && item.position_ms > existing.position_ms)) {
            existing.episode_index = item.episode_index;
            existing.position_ms = item.position_ms;
            if (item.duration_ms > 0) existing.duration_ms = item.duration_ms;
            if (item.vid) existing.vid = item.vid;
          }
          existing.watched_at = item.watched_at;
        }
      }

      const items = [...mergedMap.values()];
      const source = progressItems.length === 0 && historyItems.length > 0 ? 'read_history' : 'read_progress';
      if (enrich) await enrichTitles(items, { timeoutMs });
      items.sort((a, b) => b.watched_at - a.watched_at);
      logger.info('Account', `拉取云端观看记录完成: source=${source}, progress=${progressItems.length}, history=${historyItems.length}, merged=${items.length}`);
      return { success: true, items, source, notice: items.length ? '' : '暂无云端播放记录', error: '' };
    } catch (error) {
      logger.warn('Account', `播放记录获取失败: ${safeMessage(error)}`);
      const authFailed = isAuthFailure(error);
      return fail(authFailed ? '登录态可能已失效，请重新扫码登录' : '播放记录获取失败，请稍后重试', { auth_failed: authFailed });
    }
  }

  async function uploadSyncChunk(chunk, timeoutMs) {
    await Promise.all([
      apiRequest('/reading/bookapi/read_history/update/v1/', {}, {
        payload: serializeHistoryUpdateBody(chunk.map(entry => entry.history)),
        gzip: false,
        timeoutMs,
      }),
      apiRequest('/reading/bookapi/read_progress/upload/v1/', {}, {
        payload: JSON.stringify({ books: chunk.map(entry => entry.book), write_mode: 1 }),
        gzip: false,
        timeoutMs,
      }),
    ]);
  }

  async function reportProgress(item, { timeoutMs = REQUEST_TIMEOUT } = {}) {
    if (!loggedIn()) return { success: false, need_login: true, error: '请先扫码登录红果账号' };
    const book = buildProgressBookEntry(item);
    const historyEntry = buildHistoryUpdateEntry(item);
    if (!book || !historyEntry) {
      return { success: false, error: '播放上报参数无效' };
    }
    try {
      await uploadSyncChunk([{ book, history: historyEntry }], timeoutMs);
      logger.info('Account', `单条观看历史与进度上报成功: series_id=${book.book_id}, ep=${book.vid_index}`);
      return { success: true, error: '' };
    } catch (error) {
      logger.warn('Account', `播放进度上报失败: ${safeMessage(error)}`);
      return { success: false, error: '播放记录同步失败，请稍后重试', auth_failed: isAuthFailure(error) };
    }
  }

  async function reportProgressBatch(items, { timeoutMs = REQUEST_TIMEOUT, batchSize = 10 } = {}) {
    if (!loggedIn()) return { success: false, need_login: true, uploaded: [], failed: [], auth_failed: true, error: '请先扫码登录红果账号' };
    const normalized = [];
    for (const item of Array.isArray(items) ? items : []) {
      const book = buildProgressBookEntry(item);
      const historyEntry = buildHistoryUpdateEntry(item);
      if (book && historyEntry) normalized.push({ raw: item, book, history: historyEntry });
    }
    const uploaded = [];
    const failed = [];
    let authFailed = false;
    for (let i = 0; i < normalized.length; i += batchSize) {
      const chunk = normalized.slice(i, i + batchSize);
      try {
        await uploadSyncChunk(chunk, timeoutMs);
        for (const entry of chunk) uploaded.push(entry.raw);
      } catch (error) {
        logger.warn('Account', `批量播放进度上报失败: ${safeMessage(error)}`);
        for (const entry of chunk) failed.push(entry.raw);
        if (isAuthFailure(error)) {
          authFailed = true;
          for (const rest of normalized.slice(i + batchSize)) failed.push(rest.raw);
          break;
        }
      }
    }
    if (normalized.length > 0) {
      logger.info('Account', `批量观看历史与进度双写完成: total=${normalized.length}, uploaded=${uploaded.length}, failed=${failed.length}`);
    }
    return {
      success: failed.length === 0 && !authFailed,
      uploaded,
      failed,
      auth_failed: authFailed,
      error: failed.length || authFailed ? '部分或全部播放记录同步失败' : '',
    };
  }

  return {
    startLogin,
    pollLogin,
    logout,
    status,
    profile,
    history,
    reportProgress,
    reportProgressBatch,
    loggedIn,
    _jar: jar,
    _apiRequest: apiRequest,
    _webJson: webJson,
    mapProgressRow,
    extractMultiDetail,
    normalizeCover,
  };
}

let singleton = null;
function getAccountService() {
  if (!singleton) singleton = createAccountService();
  return singleton;
}

function resetAccountService() {
  singleton = null;
}

module.exports = {
  createAccountService,
  getAccountService,
  resetAccountService,
  CookieJar,
  parseApiJson,
  toMs,
  safeMessage,
  isWebHost,
  normalizeCover,
  buildProgressBookEntry,
  buildHistoryUpdateEntry,
  serializeHistoryUpdateBody,
  WEB_BASE,
  WEB_QUERY,
  API_HOST,
};
