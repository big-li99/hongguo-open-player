// SPDX-License-Identifier: GPL-3.0-only
// ttEncrypt and registration fields adapted from tsukiyo-zero/hongguoTV,
// commit 388931852ddc614db8b00775a3dc54c5ede6307f,
// kotlin-tv/core/src/main/kotlin/com/hongguotv/core/DeviceRegister.kt
// (itself adapted from charlie901208/HGTV feat/phone-login, GPL-3.0-only).
// Changes: fixed anonymous phone profile; process-only identity; no cookies or tokens.
const crypto = require('node:crypto');
const { gzipSync } = require('node:zlib');
const fs = require('node:fs');
const path = require('node:path');
const logger = require('../services/logger');
const { createJar, applyCookies, cookieInfo, cookieState, deviceKey, PLAYBACK_URL } = require('./device-session');

const REGISTER_URL = 'https://log5-applog-lf.fqnovel.com/service/2/device_register/?tt_data=a&cronet_version=8d40f833_2026-03-03&ttnet_version=4.2.243.31-douyin&use_store_region_cookie=1';
const KDF_SALT = Buffer.from('4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58', 'hex');
const PLAYBACK_UA = 'com.phoenix.read/74332 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)';

const DEFAULT_VERIFIED_DEVICE = Object.freeze({
    device_id: '1624456208323876',
    iid: '1624456208327972',
    cdid: '91d56f7e-c027-4ce9-9a3c-229d59a13c3b',
    cookie: 'install_id=1624456208327972; store-region=cn-bj; store-region-src=did',
    created_at: 1794307248831,
});

function sanitizeCookie(cookieStr, fallbackIid) {
    if (typeof cookieStr !== 'string' || !cookieStr.trim()) {
        return fallbackIid ? `store-region=cn-bj; store-region-src=did; install_id=${fallbackIid}` : '';
    }
    const clean = cookieStr
        .split(';')
        .map(c => c.trim())
        .filter(c => Boolean(c) && !c.toLowerCase().startsWith('ttreq='))
        .join('; ');
    return clean || (fallbackIid ? `store-region=cn-bj; store-region-src=did; install_id=${fallbackIid}` : '');
}

function getDeviceFilePath(customDir) {
    const dataDir = customDir || process.env.HONGGUO_DATA_DIR || path.join(__dirname, '../../../data');
    return path.join(dataDir, 'device.json');
}

function loadPersistedDevice(filePath) {
    try {
        if (!fs.existsSync(filePath)) return null;
        const raw = fs.readFileSync(filePath, 'utf8');
        const data = JSON.parse(raw);
        if (data && typeof data === 'object' && typeof data.device_id === 'string' && /^\d{10,30}$/.test(data.device_id) && typeof data.iid === 'string' && /^\d{10,30}$/.test(data.iid) && data.cdid) {
            return Object.freeze({
                device_id: String(data.device_id),
                iid: String(data.iid),
                cdid: String(data.cdid),
                cookie: sanitizeCookie(data.cookie, data.iid),
                created_at: Number(data.created_at) || Date.now(),
                cookie_jar: data.cookie_jar,
                session: data.session && typeof data.session === 'object' ? data.session : {},
            });
        }
    } catch (e) {
        logger.warn('PlaybackDevice', `读取本地设备文件失败: ${e.message}`);
    }
    return null;
}

function savePersistedDevice(filePath, device, strict = false) {
    let tmpPath = '';
    try {
        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        tmpPath = `${filePath}.tmp.${crypto.randomUUID()}`;
        fs.writeFileSync(tmpPath, JSON.stringify(device, null, 2), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmpPath, filePath);
        tmpPath = '';
    } catch (e) {
        logger.warn('PlaybackDevice', `持久化设备文件失败: ${e.message}`);
        if (strict) throw e;
    } finally {
        if (tmpPath) {
            try { fs.unlinkSync(tmpPath); } catch (_) {}
        }
    }
}

function removePersistedDevice(filePath) {
    try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (e) {
        logger.warn('PlaybackDevice', `删除本地设备文件失败: ${e.message}`);
    }
}

function responseId(response, name) {
    const preferred = response?.[`${name}_str`];
    const value = preferred === undefined || preferred === null || preferred === '' ? response?.[name] : preferred;
    if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : '';
    return typeof value === 'string' && /^\d{1,30}$/.test(value) && /[1-9]/.test(value) ? value : '';
}

function createRegistrationRequest() {
    const now = Date.now();
    const cdid = crypto.randomUUID();
    const header = {
        display_name: '红果免费短剧', update_version_code: 74332, manifest_version_code: 74332,
        app_version_minor: '7.4.3.32', aid: 8662, channel: 'update_64', package: 'com.phoenix.read',
        app_version: '7.4.3.32', version_code: 74332, sdk_version: '3.7.0-rc.34-fanqie-xiaoshuo',
        sdk_target_version: 29, git_hash: '3a88f4e', os: 'Android', os_version: '16', os_api: 36,
        device_model: '25053RT47C', device_brand: 'Redmi', device_manufacturer: 'Redmi',
        cpu_abi: 'arm64-v8a', release_build: 'b5e187f', density_dpi: 520, display_density: 'mdpi',
        resolution: '1280x2772', language: 'zh', timezone: 8, access: 'wifi', not_request_sender: 0,
        carrier: 'CHINA MOBILE', mcc_mnc: '46000', rom: 'eng.root.20231116.160340',
        rom_version: 'W528JS release-keys', cdid,
        sig_hash: '56a962410c494bbaf0b58dba20cae56f', openudid: crypto.randomBytes(8).toString('hex'),
        clientudid: crypto.randomUUID(), ipv6_list: [], region: 'CN', tz_name: 'Asia/Shanghai',
        tz_offset: 28800, sim_region: 'cn', sim_serial_number: [], oaid_may_support: false,
        req_id: crypto.randomUUID(), device_platform: 'android',
        custom: { account_region_src: 'fallback', account_region: 'cn', host_bit: 64, dragon_device_type: 'phone' }, pre_installed_channel: '',
        apk_first_install_time: now, is_system_app: 0, sdk_flavor: 'china', guest_mode: 0,
    };
    const compressed = gzipSync(Buffer.from(JSON.stringify({ magic_tag: 'ss_app_log', header, _gen_time: now })));
    const random = crypto.randomBytes(32);
    const derived = crypto.createHash('sha512').update(Buffer.concat([
        crypto.createHash('sha512').update(random).digest(), KDF_SALT,
    ])).digest();
    const cipher = crypto.createCipheriv('aes-128-cbc', derived.subarray(0, 16), derived.subarray(16, 32));
    const plaintext = Buffer.concat([crypto.createHash('sha512').update(compressed).digest(), compressed]);
    const data = Buffer.concat([Buffer.from('746305100000', 'hex'), random, cipher.update(plaintext), cipher.final()]);
    const options = {
        method: 'POST',
        headers: {
            'User-Agent': PLAYBACK_UA,
            Accept: 'application/json', 'Content-Type': 'application/octet-stream;tt-data=a',
            'log-encode-type': 'gzip', 'x-ss-dp': '8662', 'x-ss-req-ticket': String(now),
            'x-vc-bdturing-sdk-version': '4.0.3.cn', lc: '101', 'sdk-version': '2',
            'passport-sdk-version': '5051452', 'x-neptune': '-8|50:51:59:30:40:47:49:39',
            'x-ss-stub': crypto.createHash('md5').update(data).digest('hex').toUpperCase(),
        },
        data,
    };
    return { options, cdid };
}

function retryable(error) {
    return error.status === 429 || error.status >= 500 || [
        'ETIMEDOUT', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET',
        'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ERR_CANCELED',
        'ERR_NETWORK', 'EMPTY_RESPONSE', 'INVALID_RESPONSE', 'INVALID_REGISTRATION',
    ].includes(error.code);
}

// Cancel only this caller's wait; registration may still be shared by other requests.
function waitForRegistration(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
        const abort = () => { cleanup(); reject(signal.reason); };
        const cleanup = () => signal.removeEventListener('abort', abort);
        signal.addEventListener('abort', abort, { once: true });
        promise.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    });
}

function createPlaybackDeviceRegistrar(options = {}) {
    let registration;
    let request;
    let currentDevice;
    let rotation;
    let jar;
    let cachedCookieState = '';
    let lastSavedAt = 0;
    const sameDevice = device => Boolean(device && currentDevice
        && device.device_id === currentDevice.device_id && device.iid === currentDevice.iid && device.cdid === currentDevice.cdid);
    const sessionJar = () => {
        if (!jar) {
            jar = createJar(currentDevice);
            cachedCookieState = cookieState(jar);
        }
        return jar;
    };
    const saveSession = (force = false) => {
        if (persist && (force || Date.now() - lastSavedAt >= 30000)) {
            savePersistedDevice(deviceFilePath, currentDevice);
            lastSavedAt = Date.now();
        }
    };
    const persist = options.persist ?? (process.env.NODE_ENV !== 'test');
    const deviceFilePath = getDeviceFilePath(options.dataDir);

    const registrar = function getPlaybackDevice(requestJson, signal) {
        if (signal?.aborted) return Promise.reject(signal.reason);
        if (currentDevice) return Promise.resolve(currentDevice);
        if (persist) {
            const loaded = loadPersistedDevice(deviceFilePath);
            // 老用户场景：若本地记录的是旧版基准静态设备 (DEFAULT_VERIFIED_DEVICE)，不直接作为正式设备，
            // 而是触发在线注册以平滑迁移升级至独有注册设备
            if (loaded && loaded.device_id !== DEFAULT_VERIFIED_DEVICE.device_id) {
                currentDevice = loaded;
                logger.info('PlaybackDevice', `已加载本地持久化设备: device_id=${currentDevice.device_id}, iid=${currentDevice.iid}`);
                return Promise.resolve(currentDevice);
            }
            if (loaded && loaded.device_id === DEFAULT_VERIFIED_DEVICE.device_id) {
                logger.info('PlaybackDevice', `检测到老用户本地使用基准静态设备 (device_id=${loaded.device_id})，准备自动迁移升级为独立注册设备...`);
            }
        }
        if (rotation) return waitForRegistration(rotation, signal);
        // Concurrent playback/search requests share registration. Retries reuse the
        // same encrypted payload and identity, including after an exhausted attempt.
        registration ||= Promise.resolve().then(async () => {
            const req = requestJson || require('./app-source').requestJson;
            request ||= createRegistrationRequest();
            logger.info('PlaybackDevice', `开始匿名设备注册, cdid=${request.cdid}`);
            const deadline = Date.now() + 8000;
            for (let attempt = 0; attempt < 3; attempt++) {
                try {
                    const budget = deadline - Date.now();
                    if (budget <= 0) throw Object.assign(new Error('Registration timed out'), { code: 'ETIMEDOUT' });
                    const response = await req(REGISTER_URL, request.options,
                        Date.now() + budget, AbortSignal.timeout(budget));
                    if (Number(response?.code ?? response?.Code ?? 0) !== 0) {
                        throw Object.assign(new Error('Registration rejected'), { code: 'REGISTRATION_REJECTED' });
                    }
                    const device_id = responseId(response, 'device_id');
                    const iid = responseId(response, 'install_id');
                    if (!device_id || !iid) throw Object.assign(new Error('Invalid registration'), { code: 'INVALID_REGISTRATION' });

                    const headers = response?._headers || response?.headers;
                    const rawCookies = headers?.['set-cookie'];
                    let cookie = '';
                    if (Array.isArray(rawCookies)) {
                        cookie = sanitizeCookie(rawCookies.map(c => String(c).split(';')[0].trim()).join('; '), iid);
                    } else if (typeof rawCookies === 'string') {
                        cookie = sanitizeCookie(rawCookies.split(';')[0].trim(), iid);
                    } else {
                        cookie = `store-region=cn-bj; store-region-src=did; install_id=${iid}`;
                    }

                    const deviceObj = Object.freeze({
                        device_id,
                        iid,
                        cdid: request.cdid,
                        cookie,
                        created_at: Date.now(),
                    });
                    const initialJar = createJar(deviceObj);
                    applyCookies(initialJar, REGISTER_URL, headers);
                    jar = initialJar;
                    currentDevice = Object.freeze({ ...deviceObj, cookie_jar: jar.serializeSync(), session: { cookie_updated_at: Date.now() } });
                    if (persist) {
                        savePersistedDevice(deviceFilePath, currentDevice);
                    }
                    logger.info('PlaybackDevice', `匿名设备注册成功: device_id=${device_id}, iid=${iid}`);
                    return currentDevice;
                } catch (error) {
                    if (attempt === 2 || !retryable(error) || Date.now() >= deadline) throw error;
                    await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
                }
            }
        }).catch(error => {
            registration = undefined;
            const reason = error.status ? `HTTP ${error.status}` : error.code || 'INVALID_RESPONSE';
            logger.error('PlaybackDevice', `匿名设备注册失败: ${reason}`);
            // 生产环境下（非单测环境），注册失败时降级使用基准设备保底，确保播放器正常启动
            if (options.fallback !== false && process.env.NODE_ENV !== 'test') {
                logger.warn('PlaybackDevice', `匿名设备注册暂不可用（${reason}），自动降级使用基准播放设备保底`);
                currentDevice = DEFAULT_VERIFIED_DEVICE;
                jar = undefined;
                return currentDevice;
            }
            throw Object.assign(new Error(`匿名播放设备注册失败（${reason}），请稍后重试`), {
                code: 'DEVICE_REGISTRATION_FAILED', cause: error,
            });
        });
        return waitForRegistration(registration, signal);
    };

    // Capture the generation at request start. Responses from an older device
    // must never overwrite the identity or cookies of a replacement device.
    registrar.matchRequest = function matchRequest(url) {
        const query = new URL(url).searchParams;
        const device = registrar.getCurrentDevice();
        return device && query.get('device_id') === device.device_id && query.get('iid') === device.iid
            && (!query.has('cdid') || query.get('cdid') === device.cdid) ? device : null;
    };

    registrar.beginRequest = function beginRequest(device, url) {
        if (!sameDevice(device)) return null;
        const now = Date.now();
        const idle = currentDevice.session?.last_used_at ? Math.max(0, now - currentDevice.session.last_used_at) : null;
        const activeJar = sessionJar();
        const cookie = activeJar.getCookieStringSync(url);
        const after = cookieState(activeJar);
        const pruned = after !== cachedCookieState;
        cachedCookieState = after;
        currentDevice = Object.freeze({ ...currentDevice,
            ...(pruned ? { cookie_jar: activeJar.serializeSync() } : {}),
            session: { ...currentDevice.session, ...(pruned ? { cookie_pruned_at: now } : {}),
                last_used_at: now, request_count: (Number(currentDevice.session?.request_count) || 0) + 1 } });
        saveSession(pruned);
        return { cookie, idle_before_request_ms: idle, ...registrar.diagnostics(device, url) };
    };

    registrar.diagnostics = function diagnostics(device, url) {
        if (!sameDevice(device)) return { stale_device: true };
        return { device_key: deviceKey(currentDevice), device_age_ms: Math.max(0, Date.now() - currentDevice.created_at),
            ...currentDevice.session, ...cookieInfo(sessionJar(), url) };
    };

    registrar.recordResponse = function recordResponse(device, url, headers, outcome) {
        if (!sameDevice(device)) return { stale_device: true };
        const now = Date.now();
        const activeJar = sessionJar();
        const update = applyCookies(activeJar, url, headers);
        // Reading also prunes expired cookies before persistence.
        const playbackCookie = activeJar.getCookieStringSync(PLAYBACK_URL);
        if (url !== PLAYBACK_URL) activeJar.getCookieStringSync(url);
        const after = cookieState(activeJar);
        const changed = after !== cachedCookieState;
        cachedCookieState = after;
        const ok = outcome === 'ok';
        const cancelled = outcome === 'ERR_CANCELED';
        const session = { ...currentDevice.session, last_response_at: now,
            ...(ok ? { last_success_at: now, consecutive_failures: 0, last_error: null }
                : cancelled ? {} : { last_failure_at: now, last_error: outcome,
                    consecutive_failures: (Number(currentDevice.session?.consecutive_failures) || 0) + 1 }),
            ...(changed ? { cookie_updated_at: now } : {}) };
        currentDevice = Object.freeze({ ...currentDevice, session,
            ...(changed ? { cookie_jar: activeJar.serializeSync(), cookie: playbackCookie } : {}) });
        // Cookie 变化立即落盘，常规失败/统计走 30s 节流，避免 15 步兜底瀑布流连续同步写盘
        saveSession(changed);
        return { ...registrar.diagnostics(device, url), set_cookie: update, cookie_changed: changed };
    };

    registrar.rotateDevice = async function rotateDevice(requestJson, signal) {
        if (signal?.aborted) return Promise.reject(signal.reason);
        if (!rotation) {
            rotation = (async () => {
                // Let an earlier registration finish before replacing its result.
                if (registration) await registration.catch(() => {});
                logger.info('PlaybackDevice', '收到用户主动更换设备指令，开始注册全新的独立匿名设备...');
                const candidate = createPlaybackDeviceRegistrar({ persist: false, fallback: false });
                const newDevice = await candidate(requestJson);
                if (persist) savePersistedDevice(deviceFilePath, newDevice, true);
                currentDevice = newDevice;
                jar = undefined;
                registration = undefined;
                request = undefined;
                return newDevice;
            })().finally(() => { rotation = undefined; });
        }
        return waitForRegistration(rotation, signal);
    };

    registrar.getCurrentDevice = function getCurrentDevice() {
        if (currentDevice) return currentDevice;
        if (persist) {
            const loaded = loadPersistedDevice(deviceFilePath);
            if (loaded && loaded.device_id !== DEFAULT_VERIFIED_DEVICE.device_id) {
                currentDevice = loaded;
                return currentDevice;
            }
        }
        return null;
    };

    registrar.fallbackToDefault = function fallbackToDefault() {
        currentDevice = DEFAULT_VERIFIED_DEVICE;
        jar = undefined;
        registration = undefined;
        request = undefined;
        if (persist) {
            savePersistedDevice(deviceFilePath, DEFAULT_VERIFIED_DEVICE);
        }
        logger.info('PlaybackDevice', `已自动切换并持久化基准播放设备: device_id=${currentDevice.device_id}`);
        return currentDevice;
    };
    registrar.reset = function resetPlaybackDevice(expectedDevice) {
        // A late failure from an old request must not discard a newer registration.
        if (expectedDevice && currentDevice !== expectedDevice) return false;
        registration = undefined;
        request = undefined;
        currentDevice = undefined;
        jar = undefined;
        if (persist) {
            removePersistedDevice(deviceFilePath);
        }
        return true;
    };
    return registrar;
}

const getPlaybackDevice = createPlaybackDeviceRegistrar();
module.exports = { getPlaybackDevice, createPlaybackDeviceRegistrar, DEFAULT_VERIFIED_DEVICE };
