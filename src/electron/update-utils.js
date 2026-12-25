// SPDX-License-Identifier: GPL-3.0-only
const crypto = require('node:crypto');
const nodeFs = require('node:fs');
const path = require('node:path');

// Electron patches `fs`/`node:fs` to treat `.asar` paths as virtual archives,
// causing raw writes/reads/opens on `.asar` update files to fail with
// `Invalid package` or `EISDIR`. Use `original-fs` under Electron for disk
// operations on update files while keeping `node:fs` intact for app-internal reads.
function resolveRawFs() {
  if (process.versions?.electron) {
    try {
      return require('original-fs');
    } catch (_) {}
  }
  return nodeFs;
}

const rawFs = resolveRawFs();

const UPDATE_REPO = 'big-li99/hongguo-open-player';
const UPDATE_RELEASE_BASE = `https://github.com/${UPDATE_REPO}/releases`;
const UPDATE_MANIFEST_URL = `${UPDATE_RELEASE_BASE}/latest/download/update-manifest.json`;
const GITHUB_MIRROR_PREFIXES = [
  'https://gh-proxy.com/',
  'https://ghfast.top/',
  'https://mirror.ghproxy.com/',
];
const SHELL_API_VERSION = 1;
const MAX_FAILED_VERSIONS = 20;

function parseSemVer(input) {
  if (!input || typeof input !== 'string') return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(input.trim());
  if (!match) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
  };
}

function normalizeVersion(input) {
  const parsed = parseSemVer(input);
  return parsed ? `${parsed.major}.${parsed.minor}.${parsed.patch}` : '';
}

function compareSemVer(a, b) {
  const pa = parseSemVer(a);
  const pb = parseSemVer(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  return 0;
}

function isNewerVersion(remoteVersion, currentVersion) {
  const pr = parseSemVer(remoteVersion);
  const pc = parseSemVer(currentVersion);
  if (!pr || !pc) return false;
  return compareSemVer(remoteVersion, currentVersion) > 0;
}

function isSafeUpdateUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname)) return true;
    return false;
  } catch (_) {
    return false;
  }
}

function isAllowedReleasePageUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    return parsed.protocol === 'https:' &&
      parsed.hostname === 'github.com' &&
      parsed.pathname.startsWith(`/${UPDATE_REPO}/releases`);
  } catch (_) {
    return false;
  }
}

function buildCandidateUrls(rawUrl, mirrors = GITHUB_MIRROR_PREFIXES, preferredMirror = '') {
  const target = String(rawUrl || '').trim();
  if (!isSafeUpdateUrl(target)) return [];
  const isGithubHttps = target.startsWith('https://github.com/');
  if (!isGithubHttps) {
    return [{ url: target, mirror: '', label: '自定义更新源' }];
  }
  const directCandidate = { url: target, mirror: '', label: 'GitHub 直连' };
  const formatMirror = (prefix) => {
    const normalized = prefix.endsWith('/') ? prefix : `${prefix}/`;
    let host = normalized;
    try { host = new URL(normalized).hostname; } catch (_) {}
    return {
      url: `${normalized}${target}`,
      mirror: normalized,
      label: `镜像加速 (${host})`,
    };
  };
  const normalizedPreferred = preferredMirror
    ? (preferredMirror.endsWith('/') ? preferredMirror : `${preferredMirror}/`)
    : '';
  const normalizedMirrors = mirrors.map(m => (m.endsWith('/') ? m : `${m}/`));
  const hasPreferred = Boolean(normalizedPreferred && normalizedMirrors.includes(normalizedPreferred));

  const candidates = [];
  if (hasPreferred) {
    // 此前探测已确认该镜像可用（通常意味着直连受阻），优先复用该镜像避免再次等待直连超时
    candidates.push(formatMirror(normalizedPreferred));
    candidates.push(directCandidate);
  } else {
    candidates.push(directCandidate);
  }
  const seen = new Set(candidates.map(c => c.url));
  for (const prefix of normalizedMirrors) {
    const item = formatMirror(prefix);
    if (!seen.has(item.url)) {
      seen.add(item.url);
      candidates.push(item);
    }
  }
  return candidates;
}

function evaluateCompatibility(manifest, shellMeta = {}) {
  const reasons = [];
  const remoteShellApi = Number(manifest?.shellApiVersion || 0);
  const localShellApi = Number(shellMeta?.shellApiVersion || SHELL_API_VERSION);
  if (remoteShellApi > 0 && localShellApi > 0 && remoteShellApi !== localShellApi) {
    reasons.push(`更新引导协议已变更（当前 v${localShellApi}，新版需要 v${remoteShellApi}）`);
  }

  const remoteElectronMajor = Number(manifest?.electronMajor || 0);
  const localElectronMajor = Number(shellMeta?.electronMajor || 0);
  if (remoteElectronMajor > 0 && localElectronMajor > 0 && remoteElectronMajor !== localElectronMajor) {
    reasons.push(`内置 Electron 引擎大版本已升级（当前 v${localElectronMajor}，新版需要 v${remoteElectronMajor}）`);
  }

  if (manifest?.minElectronVersion && shellMeta?.electronVersion) {
    if (compareSemVer(shellMeta.electronVersion, manifest.minElectronVersion) < 0) {
      reasons.push(`内置 Electron 版本过低（当前 ${shellMeta.electronVersion}，新版至少需要 ${manifest.minElectronVersion}）`);
    }
  }

  const remoteBytevc2 = String(manifest?.bytevc2Hash || '').trim();
  const localBytevc2 = String(shellMeta?.bytevc2Hash || '').trim();
  if (remoteBytevc2 && localBytevc2 && remoteBytevc2 !== localBytevc2) {
    reasons.push('内置 ByteVC2 视频解码器已更新');
  }

  return {
    compatible: reasons.length === 0,
    reasons,
  };
}

function validateManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('更新清单格式无效');
  }
  const version = normalizeVersion(raw.version);
  if (!version) throw new Error('更新清单缺少合法版本号');

  const tag = typeof raw.tag === 'string' && raw.tag.trim() ? raw.tag.trim() : `v${version}`;
  const assetName = typeof raw.assetName === 'string' && /^[\w.-]+\.asar(\.gz)?$/.test(raw.assetName.trim())
    ? raw.assetName.trim()
    : '';
  const assetUrl = typeof raw.assetUrl === 'string' && isSafeUpdateUrl(raw.assetUrl)
    ? raw.assetUrl.trim()
    : (assetName ? `${UPDATE_RELEASE_BASE}/download/${tag}/${assetName}` : '');
  if (!assetUrl) throw new Error('更新清单缺少合法的资源下载地址');

  const asarSha256 = typeof raw.asarSha256 === 'string' ? raw.asarSha256.trim().toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/.test(asarSha256)) {
    throw new Error('更新清单缺少合法的 app.asar SHA256 校验值');
  }

  const gzSha256 = typeof raw.gzSha256 === 'string' && /^[a-f0-9]{64}$/.test(raw.gzSha256.trim().toLowerCase())
    ? raw.gzSha256.trim().toLowerCase()
    : '';

  const releaseUrl = isAllowedReleasePageUrl(raw.releaseUrl)
    ? raw.releaseUrl.trim()
    : `${UPDATE_RELEASE_BASE}/tag/${tag}`;

  return {
    version,
    tag,
    publishedAt: typeof raw.publishedAt === 'string' ? raw.publishedAt : '',
    shellApiVersion: Number.isInteger(Number(raw.shellApiVersion)) ? Number(raw.shellApiVersion) : SHELL_API_VERSION,
    electronMajor: Number.isInteger(Number(raw.electronMajor)) ? Number(raw.electronMajor) : 0,
    electronVersion: typeof raw.electronVersion === 'string' ? raw.electronVersion.trim() : '',
    minElectronVersion: typeof raw.minElectronVersion === 'string' ? raw.minElectronVersion.trim() : '',
    bytevc2Hash: typeof raw.bytevc2Hash === 'string' ? raw.bytevc2Hash.trim() : '',
    assetName,
    assetUrl,
    isGzipped: assetName ? assetName.endsWith('.gz') : assetUrl.endsWith('.gz'),
    gzSize: Number.isFinite(Number(raw.gzSize)) && Number(raw.gzSize) > 0 ? Math.round(Number(raw.gzSize)) : 0,
    gzSha256,
    asarSize: Number.isFinite(Number(raw.asarSize)) && Number(raw.asarSize) > 0 ? Math.round(Number(raw.asarSize)) : 0,
    asarSha256,
    releaseUrl,
    notes: typeof raw.notes === 'string' ? raw.notes.trim() : '',
  };
}

function getStateFilePath(updatesDir) {
  return path.join(updatesDir, 'state.json');
}

function getVersionsDir(updatesDir) {
  return path.join(updatesDir, 'versions');
}

function getVersionDir(updatesDir, version) {
  const safe = normalizeVersion(version);
  if (!safe) throw new Error(`无效版本号: ${version}`);
  return path.join(getVersionsDir(updatesDir), safe);
}

function getVersionAsarPath(updatesDir, version) {
  return path.join(getVersionDir(updatesDir, version), 'app.asar');
}

function getVersionMetaPath(updatesDir, version) {
  return path.join(getVersionDir(updatesDir, version), 'meta.json');
}

function defaultState() {
  return {
    activeVersion: null,
    previousVersion: null,
    awaitingFirstBoot: null,
    bootingVersion: null,
    failedVersions: [],
    lastRolledBackFrom: null,
  };
}

function readUpdateState(updatesDir) {
  const filePath = getStateFilePath(updatesDir);
  if (!rawFs.existsSync(filePath)) return defaultState();
  try {
    const parsed = JSON.parse(rawFs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaultState();
    return {
      activeVersion: normalizeVersion(parsed.activeVersion) || null,
      previousVersion: normalizeVersion(parsed.previousVersion) || null,
      awaitingFirstBoot: normalizeVersion(parsed.awaitingFirstBoot) || null,
      bootingVersion: normalizeVersion(parsed.bootingVersion) || null,
      failedVersions: Array.isArray(parsed.failedVersions)
        ? [...new Set(parsed.failedVersions.map(normalizeVersion).filter(Boolean))].slice(-MAX_FAILED_VERSIONS)
        : [],
      lastRolledBackFrom: normalizeVersion(parsed.lastRolledBackFrom) || null,
    };
  } catch (_) {
    return defaultState();
  }
}

function writeUpdateState(updatesDir, nextState) {
  rawFs.mkdirSync(updatesDir, { recursive: true });
  const filePath = getStateFilePath(updatesDir);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  rawFs.writeFileSync(tmpPath, JSON.stringify(nextState, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  rawFs.renameSync(tmpPath, filePath);
  return nextState;
}

function readVersionMeta(updatesDir, version) {
  try {
    const metaPath = getVersionMetaPath(updatesDir, version);
    if (!rawFs.existsSync(metaPath)) return null;
    return JSON.parse(rawFs.readFileSync(metaPath, 'utf8'));
  } catch (_) {
    return null;
  }
}

function hasValidInstalledVersion(updatesDir, version, shellMeta) {
  const safe = normalizeVersion(version);
  if (!safe) return false;
  const asarPath = getVersionAsarPath(updatesDir, safe);
  if (!rawFs.existsSync(asarPath)) return false;
  const meta = readVersionMeta(updatesDir, safe);
  if (!meta) return false;
  return evaluateCompatibility(meta, shellMeta).compatible;
}

function pruneOldVersions(updatesDir, keepVersions = []) {
  const versionsDir = getVersionsDir(updatesDir);
  if (!rawFs.existsSync(versionsDir)) return;
  const keepSet = new Set(keepVersions.map(normalizeVersion).filter(Boolean));
  for (const entry of rawFs.readdirSync(versionsDir)) {
    if (keepSet.has(entry)) continue;
    try {
      rawFs.rmSync(path.join(versionsDir, entry), { recursive: true, force: true });
    } catch (_) {}
  }
}

function cleanupTempDir(updatesDir) {
  const tmpDir = path.join(updatesDir, 'tmp');
  if (!rawFs.existsSync(tmpDir)) return;
  try {
    rawFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch (_) {}
}

/**
 * 在 bootstrap 阶段决定本次启动加载内置 app.asar 还是热更 app.asar，
 * 并自动处理：上次启动崩溃回滚、安装新整包后淘汰旧热更、底层不兼容兜底。
 */
function resolveBootTarget({ updatesDir, bundledVersion, shellMeta }) {
  const safeBundled = normalizeVersion(bundledVersion) || '0.0.0';
  const state = readUpdateState(updatesDir);
  let dirty = false;
  let rolledBackFrom = state.lastRolledBackFrom || null;

  // 1. 检测上次热更启动是否尚未进入健康态就崩溃了
  if (state.bootingVersion) {
    const crashed = state.bootingVersion;
    if (!state.failedVersions.includes(crashed)) {
      state.failedVersions = [...state.failedVersions, crashed].slice(-MAX_FAILED_VERSIONS);
    }
    if (state.activeVersion === crashed) {
      state.activeVersion = state.previousVersion && state.previousVersion !== crashed
        ? state.previousVersion
        : null;
      state.previousVersion = null;
    }
    state.awaitingFirstBoot = null;
    state.bootingVersion = null;
    state.lastRolledBackFrom = crashed;
    rolledBackFrom = crashed;
    dirty = true;
  }

  // 2. 若用户安装了更新或同版本的整包安装器，自动淘汰过时热更版本
  if (state.activeVersion && compareSemVer(state.activeVersion, safeBundled) <= 0) {
    state.activeVersion = null;
    state.previousVersion = null;
    state.awaitingFirstBoot = null;
    state.bootingVersion = null;
    state.failedVersions = [];
    state.lastRolledBackFrom = null;
    rolledBackFrom = null;
    dirty = true;
    pruneOldVersions(updatesDir, []);
  }

  // 3. 校验 activeVersion 是否有效且与当前壳兼容
  if (state.activeVersion) {
    const failed = state.failedVersions.includes(state.activeVersion);
    const valid = !failed && hasValidInstalledVersion(updatesDir, state.activeVersion, shellMeta);
    if (!valid) {
      const prevValid = state.previousVersion &&
        !state.failedVersions.includes(state.previousVersion) &&
        compareSemVer(state.previousVersion, safeBundled) > 0 &&
        hasValidInstalledVersion(updatesDir, state.previousVersion, shellMeta);
      state.activeVersion = prevValid ? state.previousVersion : null;
      state.previousVersion = null;
      state.awaitingFirstBoot = null;
      dirty = true;
    }
  }

  if (dirty) {
    writeUpdateState(updatesDir, state);
  }

  if (state.activeVersion) {
    return {
      mode: 'hot',
      version: state.activeVersion,
      bundledVersion: safeBundled,
      asarPath: getVersionAsarPath(updatesDir, state.activeVersion),
      rolledBackFrom,
    };
  }

  return {
    mode: 'bundled',
    version: safeBundled,
    bundledVersion: safeBundled,
    asarPath: null,
    rolledBackFrom,
  };
}

function markBootStarted(updatesDir, version) {
  const safe = normalizeVersion(version);
  if (!safe) return;
  const state = readUpdateState(updatesDir);
  state.bootingVersion = safe;
  writeUpdateState(updatesDir, state);
}

function recordImmediateBootFailure(updatesDir, version) {
  const safe = normalizeVersion(version);
  if (!safe) return null;
  const state = readUpdateState(updatesDir);
  if (!state.failedVersions.includes(safe)) {
    state.failedVersions = [...state.failedVersions, safe].slice(-MAX_FAILED_VERSIONS);
  }
  const fallback = state.previousVersion && state.previousVersion !== safe
    ? state.previousVersion
    : null;
  state.activeVersion = fallback;
  state.previousVersion = null;
  state.awaitingFirstBoot = null;
  state.bootingVersion = null;
  state.lastRolledBackFrom = safe;
  writeUpdateState(updatesDir, state);
  return fallback;
}

function markBootHealthy(updatesDir, version) {
  const safe = normalizeVersion(version);
  const state = readUpdateState(updatesDir);
  let dirty = false;
  if (state.bootingVersion && (!safe || state.bootingVersion === safe)) {
    state.bootingVersion = null;
    dirty = true;
  }
  if (state.awaitingFirstBoot && (!safe || state.awaitingFirstBoot === safe)) {
    state.awaitingFirstBoot = null;
    dirty = true;
  }
  if (dirty) {
    writeUpdateState(updatesDir, state);
  }
  pruneOldVersions(updatesDir, [state.activeVersion, state.previousVersion].filter(Boolean));
  cleanupTempDir(updatesDir);
}

function clearBootingState(updatesDir, version) {
  const safe = normalizeVersion(version);
  const state = readUpdateState(updatesDir);
  if (!state.bootingVersion) return false;
  if (safe && state.bootingVersion !== safe) return false;
  if (state.awaitingFirstBoot && state.awaitingFirstBoot === state.bootingVersion) return false;
  state.bootingVersion = null;
  writeUpdateState(updatesDir, state);
  return true;
}

function clearRolledBackNotice(updatesDir) {
  const state = readUpdateState(updatesDir);
  if (!state.lastRolledBackFrom) return;
  state.lastRolledBackFrom = null;
  writeUpdateState(updatesDir, state);
}

function stageHotUpdate({ updatesDir, version, tempAsarPath, manifest }) {
  const safe = normalizeVersion(version);
  if (!safe) throw new Error(`无效版本号: ${version}`);
  const targetDir = getVersionDir(updatesDir, safe);
  const targetAsar = getVersionAsarPath(updatesDir, safe);
  const targetMeta = getVersionMetaPath(updatesDir, safe);

  rawFs.mkdirSync(targetDir, { recursive: true });
  if (rawFs.existsSync(targetAsar)) {
    rawFs.rmSync(targetAsar, { force: true });
  }
  rawFs.renameSync(tempAsarPath, targetAsar);
  rawFs.writeFileSync(targetMeta, JSON.stringify({
    version: safe,
    shellApiVersion: manifest.shellApiVersion,
    electronMajor: manifest.electronMajor,
    minElectronVersion: manifest.minElectronVersion || '',
    bytevc2Hash: manifest.bytevc2Hash || '',
    asarSha256: manifest.asarSha256,
    stagedAt: new Date().toISOString(),
  }, null, 2) + '\n', 'utf8');

  const state = readUpdateState(updatesDir);
  const nextPrev = state.activeVersion && state.activeVersion !== safe
    ? state.activeVersion
    : state.previousVersion;
  state.previousVersion = nextPrev || null;
  state.activeVersion = safe;
  state.awaitingFirstBoot = safe;
  state.bootingVersion = null;
  state.lastRolledBackFrom = null;
  state.failedVersions = state.failedVersions.filter(v => v !== safe);
  writeUpdateState(updatesDir, state);
  return { version: safe, asarPath: targetAsar };
}

function resetToBundled(updatesDir) {
  const state = defaultState();
  writeUpdateState(updatesDir, state);
  pruneOldVersions(updatesDir, []);
  cleanupTempDir(updatesDir);
  return state;
}

function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = rawFs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function isAsarHeaderValid(filePath) {
  let fd;
  try {
    fd = rawFs.openSync(filePath, 'r');
    const header = Buffer.alloc(16);
    const bytesRead = rawFs.readSync(fd, header, 0, 16, 0);
    if (bytesRead < 16) return false;
    // ASAR Chromium pickle header starts with uint32(4)
    return header.readUInt32LE(0) === 4;
  } catch (_) {
    return false;
  } finally {
    if (fd !== undefined) {
      try { rawFs.closeSync(fd); } catch (_) {}
    }
  }
}

module.exports = {
  rawFs,
  UPDATE_REPO,
  UPDATE_RELEASE_BASE,
  UPDATE_MANIFEST_URL,
  GITHUB_MIRROR_PREFIXES,
  SHELL_API_VERSION,
  parseSemVer,
  normalizeVersion,
  compareSemVer,
  isNewerVersion,
  isSafeUpdateUrl,
  isAllowedReleasePageUrl,
  buildCandidateUrls,
  evaluateCompatibility,
  validateManifest,
  getStateFilePath,
  getVersionsDir,
  getVersionDir,
  getVersionAsarPath,
  getVersionMetaPath,
  readUpdateState,
  writeUpdateState,
  readVersionMeta,
  hasValidInstalledVersion,
  pruneOldVersions,
  cleanupTempDir,
  resolveBootTarget,
  markBootStarted,
  recordImmediateBootFailure,
  markBootHealthy,
  clearBootingState,
  clearRolledBackNotice,
  stageHotUpdate,
  resetToBundled,
  hashFileSha256,
  isAsarHeaderValid,
};
