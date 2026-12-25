const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const zlib = require('node:zlib');

const {
  UPDATE_REPO,
  UPDATE_MANIFEST_URL,
  GITHUB_MIRROR_PREFIXES,
  SHELL_API_VERSION,
  compareSemVer,
  isNewerVersion,
  buildCandidateUrls,
  evaluateCompatibility,
  validateManifest,
  readUpdateState,
  resolveBootTarget,
  markBootStarted,
  recordImmediateBootFailure,
  markBootHealthy,
  clearBootingState,
  stageHotUpdate,
  resetToBundled,
  getVersionAsarPath,
} = require('../../src/electron/update-utils');
const { AppUpdater } = require('../../src/electron/updater');
const vm = require('node:vm');
const { buildUpdateBundle } = require('../../scripts/build-update-bundle');

function createClientForTest(fetchImpl, overrides = {}) {
  let state;
  const mounted = [];
  vm.runInNewContext(fs.readFileSync(require.resolve('../../src/client/js/app.js'), 'utf8'), {
    Vue: {
      ref: value => ({ value }),
      computed: fn => ({ get value() { return fn(); } }),
      nextTick: async fn => { if (fn) fn(); },
      watch() {},
      onMounted(fn) { mounted.push(fn); },
      onUnmounted() {},
      createApp: options => ({ mount() { state = options.setup(); } }),
    },
    navigator: { userAgent: '' },
    document: { documentElement: { classList: { add() {} } } },
    fetch: fetchImpl,
    console,
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    window: { addEventListener() {}, removeEventListener() {} },
    ...overrides,
  });
  state.mountForTest = () => mounted.forEach(fn => fn());
  return state;
}

const mockResponse = data => ({ ok: true, json: async () => data });

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeFakeAsarBuffer(payloadText = 'fake-asar-content') {
  const header = Buffer.alloc(16);
  header.writeUInt32LE(4, 0);
  return Buffer.concat([header, Buffer.from(payloadText, 'utf8')]);
}

function makeMemoryPrefsStore(initial = {}) {
  const state = { autoCheckUpdates: true, skippedVersion: '', ...initial };
  return {
    getPreferences() { return { ...state }; },
    async updatePreferences(patch) { Object.assign(state, patch); return { ...state }; },
  };
}

function makeStreamResponse(buffer, { chunkSize = 1024, delayMs = 0, headers = {} } = {}) {
  let offset = 0;
  const stream = new Readable({
    read() {
      const pushNext = () => {
        if (offset >= buffer.length) {
          this.push(null);
          return;
        }
        const slice = buffer.subarray(offset, offset + chunkSize);
        offset += slice.length;
        this.push(slice);
      };
      if (delayMs > 0) setTimeout(pushNext, delayMs);
      else pushNext();
    },
  });
  return {
    ok: true,
    status: 200,
    headers: {
      get(key) {
        const lower = String(key).toLowerCase();
        if (lower === 'content-length') return String(buffer.length);
        return headers[lower] || null;
      },
    },
    body: stream,
  };
}

test('update-utils: SemVer, candidate URLs, compatibility, and manifest validation', () => {
  assert.equal(compareSemVer('1.15.0', '1.14.2'), 1);
  assert.equal(compareSemVer('v1.14.2', '1.14.2'), 0);
  assert.equal(isNewerVersion('1.15.0', '1.14.2'), true);
  assert.equal(isNewerVersion('1.14.2', '1.14.2'), false);
  assert.equal(isNewerVersion('1.13.9', '1.14.2'), false);

  const defaultCandidates = buildCandidateUrls(UPDATE_MANIFEST_URL, GITHUB_MIRROR_PREFIXES);
  assert.equal(defaultCandidates[0].url, UPDATE_MANIFEST_URL);
  assert.equal(defaultCandidates[0].label, 'GitHub 直连');
  assert.equal(defaultCandidates.length, 1 + GITHUB_MIRROR_PREFIXES.length);

  const candidates = buildCandidateUrls(UPDATE_MANIFEST_URL, GITHUB_MIRROR_PREFIXES, GITHUB_MIRROR_PREFIXES[1]);
  assert.equal(candidates[0].mirror, GITHUB_MIRROR_PREFIXES[1]);
  assert.equal(candidates[1].url, UPDATE_MANIFEST_URL);
  assert.equal(candidates[1].label, 'GitHub 直连');
  assert.equal(candidates.length, 1 + GITHUB_MIRROR_PREFIXES.length);

  const localCandidates = buildCandidateUrls('http://127.0.0.1:9999/manifest.json');
  assert.equal(localCandidates.length, 1);
  assert.equal(localCandidates[0].mirror, '');

  const baseShell = {
    shellApiVersion: SHELL_API_VERSION,
    electronMajor: 45,
    electronVersion: '45.1.0',
    bytevc2Hash: 'abcdef0123456789',
  };
  assert.equal(evaluateCompatibility({ shellApiVersion: 1, electronMajor: 45, bytevc2Hash: 'abcdef0123456789' }, baseShell).compatible, true);

  const incompat = evaluateCompatibility({ shellApiVersion: 2, electronMajor: 46, bytevc2Hash: '1111111111111111' }, baseShell);
  assert.equal(incompat.compatible, false);
  assert.equal(incompat.reasons.length, 3);

  const valid = validateManifest({
    version: '1.15.0',
    assetName: 'hongguo-open-player-1.15.0-app.asar.gz',
    asarSha256: 'a'.repeat(64),
    gzSha256: 'b'.repeat(64),
    electronMajor: 45,
    bytevc2Hash: 'abcdef0123456789',
    notes: '- fix: test',
  });
  assert.equal(valid.version, '1.15.0');
  assert.equal(valid.isGzipped, true);
  assert.equal(valid.releaseUrl, `https://github.com/${UPDATE_REPO}/releases/tag/v1.15.0`);

  assert.throws(() => validateManifest({ version: 'bad', asarSha256: 'a'.repeat(64) }));
  assert.throws(() => validateManifest({ version: '1.15.0', assetName: 'a.asar.gz', asarSha256: 'short' }));
});

test('update-utils: hot boot, crash rollback, full-installer override, and resetToBundled', () => {
  const updatesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-upd-state-'));
  const shellMeta = { shellApiVersion: 1, electronMajor: 45, electronVersion: '45.1.0', bytevc2Hash: 'hashA' };

  try {
    // 1. Stage v1.15.0 and confirm normal boot + healthy marking
    const tmp1 = path.join(updatesDir, 'v15.asar');
    fs.writeFileSync(tmp1, makeFakeAsarBuffer('v15'));
    stageHotUpdate({
      updatesDir,
      version: '1.15.0',
      tempAsarPath: tmp1,
      manifest: { shellApiVersion: 1, electronMajor: 45, bytevc2Hash: 'hashA', asarSha256: 'a'.repeat(64) },
    });

    let target = resolveBootTarget({ updatesDir, bundledVersion: '1.14.2', shellMeta });
    assert.equal(target.mode, 'hot');
    assert.equal(target.version, '1.15.0');
    markBootStarted(updatesDir, '1.15.0');
    markBootHealthy(updatesDir, '1.15.0');
    assert.equal(readUpdateState(updatesDir).bootingVersion, null);

    // 2. Stage v1.15.1 and simulate async crash before markBootHealthy
    const tmp2 = path.join(updatesDir, 'v151.asar');
    fs.writeFileSync(tmp2, makeFakeAsarBuffer('v151'));
    stageHotUpdate({
      updatesDir,
      version: '1.15.1',
      tempAsarPath: tmp2,
      manifest: { shellApiVersion: 1, electronMajor: 45, bytevc2Hash: 'hashA', asarSha256: 'b'.repeat(64) },
    });

    target = resolveBootTarget({ updatesDir, bundledVersion: '1.14.2', shellMeta });
    assert.equal(target.mode, 'hot');
    assert.equal(target.version, '1.15.1');
    markBootStarted(updatesDir, '1.15.1');
    // Crash occurs here (markBootHealthy never called)!

    // Next launch auto-rolls back to previous working hot version v1.15.0
    target = resolveBootTarget({ updatesDir, bundledVersion: '1.14.2', shellMeta });
    assert.equal(target.mode, 'hot');
    assert.equal(target.version, '1.15.0');
    assert.equal(target.rolledBackFrom, '1.15.1');
    assert.ok(readUpdateState(updatesDir).failedVersions.includes('1.15.1'));

    // Immediate sync failure on v1.15.0 rolls all the way back to bundled
    const fallback = recordImmediateBootFailure(updatesDir, '1.15.0');
    assert.equal(fallback, null);
    target = resolveBootTarget({ updatesDir, bundledVersion: '1.14.2', shellMeta });
    assert.equal(target.mode, 'bundled');
    assert.equal(target.version, '1.14.2');

    // 3. Re-stage v1.15.2, then simulate user installing newer full installer v1.16.0
    const tmp3 = path.join(updatesDir, 'v152.asar');
    fs.writeFileSync(tmp3, makeFakeAsarBuffer('v152'));
    stageHotUpdate({
      updatesDir,
      version: '1.15.2',
      tempAsarPath: tmp3,
      manifest: { shellApiVersion: 1, electronMajor: 45, bytevc2Hash: 'hashA', asarSha256: 'c'.repeat(64) },
    });
    assert.equal(fs.existsSync(getVersionAsarPath(updatesDir, '1.15.2')), true);

    target = resolveBootTarget({ updatesDir, bundledVersion: '1.16.0', shellMeta });
    assert.equal(target.mode, 'bundled');
    assert.equal(target.version, '1.16.0');
    assert.equal(fs.existsSync(getVersionAsarPath(updatesDir, '1.15.2')), false);

    // 4. Stage v1.17.0 then manually reset to bundled
    const tmp4 = path.join(updatesDir, 'v170.asar');
    fs.writeFileSync(tmp4, makeFakeAsarBuffer('v170'));
    stageHotUpdate({
      updatesDir,
      version: '1.17.0',
      tempAsarPath: tmp4,
      manifest: { shellApiVersion: 1, electronMajor: 45, bytevc2Hash: 'hashA', asarSha256: 'd'.repeat(64) },
    });
    resetToBundled(updatesDir);
    target = resolveBootTarget({ updatesDir, bundledVersion: '1.16.0', shellMeta });
    assert.equal(target.mode, 'bundled');
    assert.equal(fs.existsSync(getVersionAsarPath(updatesDir, '1.17.0')), false);
  } finally {
    fs.rmSync(updatesDir, { recursive: true, force: true });
  }
});

test('AppUpdater: mirror fallback, SHA256 verification, cancel, incompatible guard, and prefs', async () => {
  const updatesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-updater-flow-'));
  const fakeAsar = makeFakeAsarBuffer('real-updated-asar-payload-' + 'x'.repeat(4096));
  const gzBuf = zlib.gzipSync(fakeAsar);
  const manifest = {
    version: '1.15.0',
    tag: 'v1.15.0',
    shellApiVersion: 1,
    electronMajor: 45,
    electronVersion: '45.1.0',
    bytevc2Hash: 'hashA',
    assetName: 'hongguo-open-player-1.15.0-app.asar.gz',
    assetUrl: `https://github.com/${UPDATE_REPO}/releases/download/v1.15.0/hongguo-open-player-1.15.0-app.asar.gz`,
    gzSize: gzBuf.length,
    gzSha256: sha256(gzBuf),
    asarSize: fakeAsar.length,
    asarSha256: sha256(fakeAsar),
    releaseUrl: `https://github.com/${UPDATE_REPO}/releases/tag/v1.15.0`,
    notes: '- feat: auto update',
  };

  const bootInfo = {
    mode: 'bundled',
    isPackaged: true,
    activeVersion: '1.14.2',
    bundledVersion: '1.14.2',
    shellMeta: { shellApiVersion: 1, electronMajor: 45, electronVersion: '45.1.0', bytevc2Hash: 'hashA' },
    updatesDir,
    rolledBackFrom: null,
  };

  try {
    const requestedUrls = [];
    const openedUrls = [];
    let relaunched = 0;
    const prefsStore = makeMemoryPrefsStore();
    const updater = new AppUpdater({
      bootInfo,
      storeService: prefsStore,
      shell: { openExternal: async (u) => openedUrls.push(u) },
      relaunchHandler: () => { relaunched++; },
      fetchImpl: async (url) => {
        requestedUrls.push(url);
        // Simulate direct GitHub failure, first mirror succeeds
        if (url === UPDATE_MANIFEST_URL || url === manifest.assetUrl) {
          throw new Error('connect ETIMEDOUT');
        }
        if (url.endsWith('update-manifest.json')) {
          return { ok: true, status: 200, json: async () => manifest };
        }
        return makeStreamResponse(gzBuf, { chunkSize: 256 });
      },
    });

    // 1. Auto check succeeds via mirror fallback
    const checkState = await updater.checkForUpdates({ manual: false });
    assert.equal(checkState.status, 'available');
    assert.equal(checkState.latestVersion, '1.15.0');
    assert.equal(checkState.silentNotice, true);
    assert.match(checkState.sourceLabel, /镜像加速/);
    assert.equal(requestedUrls[0], UPDATE_MANIFEST_URL);

    // 2. Download, verify SHA256, decompress, and stage
    const downloadedState = await updater.downloadUpdate();
    assert.equal(downloadedState.status, 'downloaded');
    assert.equal(downloadedState.downloadedVersion, '1.15.0');
    assert.equal(fs.existsSync(getVersionAsarPath(updatesDir, '1.15.0')), true);

    // 3. Restart & reset
    assert.equal(updater.restartToApply().ok, true);
    assert.equal(relaunched, 1);
    await updater.openReleasePage();
    assert.equal(openedUrls[0], manifest.releaseUrl);
    assert.equal(updater.resetToBundledAndRestart().ok, true);
    assert.equal(relaunched, 2);
    assert.equal(fs.existsSync(getVersionAsarPath(updatesDir, '1.15.0')), false);

    // 4. Tampered gz payload is rejected by SHA256 check
    const tamperedUpdater = new AppUpdater({
      bootInfo,
      storeService: prefsStore,
      fetchImpl: async (url) => {
        if (url.endsWith('update-manifest.json')) {
          return { ok: true, status: 200, json: async () => manifest };
        }
        return makeStreamResponse(Buffer.from('tampered-data-not-valid'));
      },
    });
    await tamperedUpdater.checkForUpdates({ manual: true });
    const badState = await tamperedUpdater.downloadUpdate();
    assert.equal(badState.status, 'error');
    assert.match(badState.error, /SHA256/);
    assert.equal(fs.existsSync(getVersionAsarPath(updatesDir, '1.15.0')), false);

    // 5. Incompatible Electron/bytevc2 manifest blocks download and flags incompatible
    const incompatUpdater = new AppUpdater({
      bootInfo,
      storeService: prefsStore,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ...manifest, electronMajor: 46, bytevc2Hash: 'hashB' }),
      }),
    });
    const incompatState = await incompatUpdater.checkForUpdates({ manual: true });
    assert.equal(incompatState.status, 'incompatible');
    assert.equal(incompatState.compatibility.compatible, false);
    assert.equal(incompatState.compatibility.reasons.length, 2);
    const blockedDownload = await incompatUpdater.downloadUpdate();
    assert.equal(blockedDownload.status, 'incompatible');

    // 6. Cancel download mid-stream stops immediately without mirror fallback
    const cancelCalls = [];
    const slowUpdater = new AppUpdater({
      bootInfo,
      storeService: prefsStore,
      fetchImpl: async (url) => {
        cancelCalls.push(url);
        if (url.endsWith('update-manifest.json')) {
          return { ok: true, status: 200, json: async () => manifest };
        }
        return makeStreamResponse(gzBuf, { chunkSize: 16, delayMs: 25 });
      },
    });
    await slowUpdater.checkForUpdates({ manual: true });
    const dlPromise = slowUpdater.downloadUpdate();
    await new Promise(resolve => setTimeout(resolve, 20));
    slowUpdater.cancelDownload();
    const cancelledState = await dlPromise;
    assert.equal(cancelledState.status, 'available');
    assert.equal(cancelCalls.length, 2); // manifest + 1 asset attempt, no mirror fallback after cancel

    // 7. Skip version & disable auto check
    await updater.skipVersion('1.15.0');
    await updater.setAutoCheck(false);
    assert.equal(prefsStore.getPreferences().skippedVersion, '1.15.0');
    assert.equal(prefsStore.getPreferences().autoCheckUpdates, false);
  } finally {
    fs.rmSync(updatesDir, { recursive: true, force: true });
  }
});

test('StoreService persists and validates autoCheckUpdates and skippedVersion preferences', async () => {
  const storeService = require('../../src/server/services/storeService');
  const valid = storeService.validPreferences({ autoCheckUpdates: false, skippedVersion: 'v1.15.0' });
  assert.equal(valid.autoCheckUpdates, false);
  assert.equal(valid.skippedVersion, '1.15.0');

  const cleared = storeService.validPreferences({ skippedVersion: '' });
  assert.equal(cleared.skippedVersion, '');

  const invalid = storeService.validPreferences({ skippedVersion: 'not-a-version', autoCheckUpdates: 'yes' });
  assert.deepEqual(invalid, {});
});

test('Client UI update state: badge, silent banner, skip, and rollback notice', async () => {
  let stateListener = null;
  const calls = [];
  const desktopBridge = {
    isDesktopApp: true,
    platform: 'darwin',
    async getUpdateState() {
      return {
        ok: true,
        state: {
          status: 'available',
          currentVersion: '1.14.2',
          bundledVersion: '1.14.2',
          isHotUpdated: false,
          latestVersion: '1.15.0',
          silentNotice: true,
          skippedVersion: '',
          autoCheckUpdates: true,
          compatibility: { compatible: true, reasons: [] },
          progress: { downloadedBytes: 0, totalBytes: 0, percent: 0, speedBps: 0 },
        },
      };
    },
    async checkForUpdates(opts) { calls.push(['check', opts]); return { ok: true, state: { status: 'up-to-date' } }; },
    async downloadUpdate() { calls.push(['download']); return { ok: true, state: { status: 'downloading' } }; },
    async skipUpdateVersion(ver) {
      calls.push(['skip', ver]);
      return { ok: true, state: { status: 'available', latestVersion: ver, skippedVersion: ver, silentNotice: false } };
    },
    onUpdateState(cb) { stateListener = cb; return () => {}; },
    onOpenUpdateModal() { return () => {}; },
  };

  const state = createClientForTest(async () => mockResponse({}), {
    window: { addEventListener() {}, removeEventListener() {}, hongguoDesktop: desktopBridge },
  });
  state.mountForTest();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(state.isDesktopUpdaterAvailable, true);
  assert.equal(state.hasUpdateBadge.value, true);
  assert.equal(state.updateMenuBadgeText.value, 'v1.15.0');
  assert.equal(state.showUpdateBanner.value, true);

  await state.skipCurrentUpdate();
  assert.deepEqual(calls[0], ['skip', '1.15.0']);
  assert.equal(state.hasUpdateBadge.value, false);
  assert.equal(state.showUpdateBanner.value, false);

  stateListener({
    status: 'downloaded',
    latestVersion: '1.15.0',
    downloadedVersion: '1.15.0',
  });
  assert.equal(state.hasUpdateBadge.value, true);
  assert.equal(state.updateMenuBadgeText.value, '待重启');
  assert.equal(state.showUpdateBanner.value, true);
});

test('build-update-bundle script produces valid cross-platform app.asar.gz and update-manifest.json', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-bundle-out-'));
  try {
    const { manifest, assetOutPath, manifestOutPath } = await buildUpdateBundle({
      outDir,
      notes: '- test: verify bundle generation',
    });
    assert.ok(fs.existsSync(assetOutPath));
    assert.ok(fs.existsSync(manifestOutPath));

    const gzBuf = fs.readFileSync(assetOutPath);
    assert.equal(sha256(gzBuf), manifest.gzSha256);
    assert.equal(gzBuf.length, manifest.gzSize);

    const asarBuf = zlib.gunzipSync(gzBuf);
    assert.equal(sha256(asarBuf), manifest.asarSha256);
    assert.equal(asarBuf.length, manifest.asarSize);
    assert.equal(asarBuf.readUInt32LE(0), 4);
    assert.equal(manifest.shellApiVersion, SHELL_API_VERSION);
    assert.ok(manifest.electronMajor > 0);
    assert.equal(manifest.notes, '- test: verify bundle generation');
    assert.ok(manifest.assetUrl.startsWith(`https://github.com/${UPDATE_REPO}/releases/download/`));
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('bootstrap.js rolls back to bundled main.js when hot-updated entry throws synchronously', () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-bootstrap-'));
  const updatesDir = path.join(userDataDir, 'updates');
  try {
    const tmpAsar = path.join(updatesDir, 'broken.asar');
    fs.mkdirSync(updatesDir, { recursive: true });
    fs.writeFileSync(tmpAsar, makeFakeAsarBuffer('broken'));
    stageHotUpdate({
      updatesDir,
      version: '9.9.9',
      tempAsarPath: tmpAsar,
      manifest: {
        shellApiVersion: SHELL_API_VERSION,
        electronMajor: 45,
        bytevc2Hash: '',
        asarSha256: 'e'.repeat(64),
      },
    });

    const loaded = [];
    const context = {
      console: { ...console, error() {} },
      process: {
        env: {},
        versions: { electron: '45.1.0' },
        pid: process.pid,
      },
      __dirname: path.resolve(__dirname, '../../src/electron'),
      globalThis: {},
      require(name) {
        if (name === 'electron') {
          return {
            app: {
              isPackaged: true,
              getVersion: () => '1.14.2',
              getPath: () => userDataDir,
            },
          };
        }
        if (name === './update-utils') return require('../../src/electron/update-utils');
        if (name.includes('9.9.9')) {
          loaded.push('hot-9.9.9');
          throw new Error('simulated hot update syntax crash');
        }
        if (name === './main.js') {
          loaded.push('bundled-main');
          return {};
        }
        return require(name);
      },
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('../../src/electron/bootstrap.js'), 'utf8'), context);
    assert.deepEqual(loaded, ['hot-9.9.9', 'bundled-main']);
    assert.equal(context.globalThis.__HONGGUO_BOOT_INFO__.mode, 'bundled');
    assert.equal(context.globalThis.__HONGGUO_BOOT_INFO__.rolledBackFrom, '9.9.9');
    assert.ok(readUpdateState(updatesDir).failedVersions.includes('9.9.9'));
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('AppUpdater and update-utils use original-fs under Electron so .asar paths do not trigger Invalid package / EISDIR', async () => {
  const updatesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-electron-asar-fs-'));
  const fakeAsar = makeFakeAsarBuffer('electron-asar-payload-' + 'z'.repeat(2048));
  const gzBuf = zlib.gzipSync(fakeAsar);
  const manifest = {
    version: '1.16.0',
    tag: 'v1.16.0',
    shellApiVersion: 1,
    electronMajor: 45,
    electronVersion: '45.1.0',
    bytevc2Hash: 'hashA',
    assetName: 'hongguo-open-player-1.16.0-app.asar.gz',
    assetUrl: `https://github.com/${UPDATE_REPO}/releases/download/v1.16.0/hongguo-open-player-1.16.0-app.asar.gz`,
    gzSize: gzBuf.length,
    gzSha256: sha256(gzBuf),
    asarSize: fakeAsar.length,
    asarSha256: sha256(fakeAsar),
    releaseUrl: `https://github.com/${UPDATE_REPO}/releases/tag/v1.16.0`,
    notes: '- fix: original-fs for asar hot updates',
  };

  // Simulate Electron's patched node:fs that intercepts paths ending in .asar.
  const isAsarFilePath = (p) => typeof p === 'string' && /\.asar$/i.test(p);
  const patchedFs = {
    ...fs,
    createWriteStream(p, ...args) {
      if (isAsarFilePath(p)) {
        const err = new Error(`Invalid package ${p}`);
        return new (require('node:stream').Writable)({
          construct(cb) { cb(err); },
          write(_c, _e, cb) { cb(err); },
        });
      }
      return fs.createWriteStream(p, ...args);
    },
    createReadStream(p, ...args) {
      if (isAsarFilePath(p)) {
        throw new Error(`EISDIR: illegal operation on a directory, in ${p}`);
      }
      return fs.createReadStream(p, ...args);
    },
    openSync(p, ...args) {
      if (isAsarFilePath(p)) {
        throw new Error(`EISDIR: illegal operation on a directory, in ${p}`);
      }
      return fs.openSync(p, ...args);
    },
    existsSync(p) {
      if (isAsarFilePath(p)) return false;
      return fs.existsSync(p);
    },
    rmSync(p, ...args) {
      if (isAsarFilePath(p)) {
        throw new Error(`Invalid package ${p}`);
      }
      return fs.rmSync(p, ...args);
    },
    renameSync(from, to) {
      if (isAsarFilePath(from) || isAsarFilePath(to)) {
        throw new Error(`Invalid package ${isAsarFilePath(to) ? to : from}`);
      }
      return fs.renameSync(from, to);
    },
  };

  function loadInElectronEnv(relPath, extraRequires = {}) {
    const absPath = require.resolve(relPath);
    const mod = { exports: {} };
    const ctx = {
      module: mod,
      exports: mod.exports,
      __filename: absPath,
      __dirname: path.dirname(absPath),
      console,
      Buffer,
      URL,
      AbortController,
      setTimeout,
      clearTimeout,
      globalThis: {},
      process: {
        ...process,
        versions: { ...process.versions, electron: '45.1.0' },
      },
      require(name) {
        if (name in extraRequires) return extraRequires[name];
        if (name === 'node:fs' || name === 'fs') return patchedFs;
        if (name === 'original-fs') return fs;
        return require(name);
      },
    };
    vm.runInNewContext(fs.readFileSync(absPath, 'utf8'), ctx);
    return mod.exports;
  }

  try {
    const electronUpdateUtils = loadInElectronEnv('../../src/electron/update-utils');
    const { AppUpdater: ElectronAppUpdater } = loadInElectronEnv('../../src/electron/updater', {
      './update-utils': electronUpdateUtils,
    });

    const updater = new ElectronAppUpdater({
      bootInfo: {
        mode: 'bundled',
        isPackaged: true,
        activeVersion: '1.14.2',
        bundledVersion: '1.14.2',
        shellMeta: { shellApiVersion: 1, electronMajor: 45, electronVersion: '45.1.0', bytevc2Hash: 'hashA' },
        updatesDir,
        rolledBackFrom: null,
      },
      fetchImpl: async (url) => {
        if (url.endsWith('update-manifest.json')) {
          return { ok: true, status: 200, json: async () => manifest };
        }
        return makeStreamResponse(gzBuf, { chunkSize: 256 });
      },
    });

    await updater.checkForUpdates({ manual: true });
    const state = await updater.downloadUpdate();
    assert.equal(state.status, 'downloaded', `expected downloaded, got error: ${state.error}`);
    assert.equal(state.downloadedVersion, '1.16.0');

    const stagedAsar = electronUpdateUtils.getVersionAsarPath(updatesDir, '1.16.0');
    assert.equal(fs.existsSync(stagedAsar), true);
    assert.equal(electronUpdateUtils.isAsarHeaderValid(stagedAsar), true);
    assert.equal(await electronUpdateUtils.hashFileSha256(stagedAsar), manifest.asarSha256);

    const target = electronUpdateUtils.resolveBootTarget({
      updatesDir,
      bundledVersion: '1.14.2',
      shellMeta: { shellApiVersion: 1, electronMajor: 45, electronVersion: '45.1.0', bytevc2Hash: 'hashA' },
    });
    assert.equal(target.mode, 'hot');
    assert.equal(target.version, '1.16.0');

    // Re-downloading / overwriting existing staged app.asar should also succeed cleanly.
    const updater2 = new ElectronAppUpdater({
      bootInfo: {
        mode: 'bundled',
        isPackaged: true,
        activeVersion: '1.14.2',
        bundledVersion: '1.14.2',
        shellMeta: { shellApiVersion: 1, electronMajor: 45, electronVersion: '45.1.0', bytevc2Hash: 'hashA' },
        updatesDir,
        rolledBackFrom: null,
      },
      fetchImpl: async (url) => {
        if (url.endsWith('update-manifest.json')) {
          return { ok: true, status: 200, json: async () => manifest };
        }
        return makeStreamResponse(gzBuf, { chunkSize: 256 });
      },
    });
    await updater2.checkForUpdates({ manual: true });
    const state2 = await updater2.downloadUpdate();
    assert.equal(state2.status, 'downloaded', `re-stage failed: ${state2.error}`);

    // Resetting to bundled cleans up staged .asar without hitting patched fs.
    electronUpdateUtils.resetToBundled(updatesDir);
    assert.equal(fs.existsSync(stagedAsar), false);
  } finally {
    fs.rmSync(updatesDir, { recursive: true, force: true });
  }
});

test('AppUpdater: falls back to next mirror when a mirror returns corrupt 200 payload or oversized body', async () => {
  const updatesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-upd-corrupt-'));
  const fakeAsar = makeFakeAsarBuffer('valid-asar-after-corrupt-mirror-' + 'y'.repeat(2048));
  const gzBuf = zlib.gzipSync(fakeAsar);
  const manifest = {
    version: '1.16.1',
    tag: 'v1.16.1',
    shellApiVersion: 1,
    electronMajor: 45,
    bytevc2Hash: 'hashA',
    assetName: 'hongguo-open-player-1.16.1-app.asar.gz',
    assetUrl: 'https://github.com/big-li99/hongguo-open-player/releases/download/v1.16.1/hongguo-open-player-1.16.1-app.asar.gz',
    gzSize: gzBuf.length,
    gzSha256: sha256(gzBuf),
    asarSize: fakeAsar.length,
    asarSha256: sha256(fakeAsar),
    notes: '- fix: mirror fallback',
  };
  const triedUrls = [];
  const updater = new AppUpdater({
    bootInfo: {
      mode: 'bundled',
      isPackaged: true,
      activeVersion: '1.16.0',
      bundledVersion: '1.16.0',
      shellMeta: { shellApiVersion: 1, electronMajor: 45, electronVersion: '45.1.0', bytevc2Hash: 'hashA' },
      updatesDir,
      rolledBackFrom: null,
    },
    mirrors: ['https://mirror-a.example/', 'https://mirror-b.example/'],
    fetchImpl: async (url) => {
      triedUrls.push(url);
      if (url.endsWith('update-manifest.json')) {
        return { ok: true, status: 200, json: async () => manifest };
      }
      if (url.startsWith('https://github.com/')) {
        // Direct GitHub returns HTTP 200 HTML interstitial instead of gzipped asar
        return makeStreamResponse(Buffer.from('<html>blocked</html>'), { chunkSize: 64 });
      }
      if (url.startsWith('https://mirror-a.example/')) {
        // First mirror claims an oversized content-length
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(200 * 1024 * 1024) : null) },
          body: Readable.from([Buffer.from('huge')]),
        };
      }
      return makeStreamResponse(gzBuf, { chunkSize: 512 });
    },
  });

  try {
    await updater.checkForUpdates({ manual: true });
    const state = await updater.downloadUpdate();
    assert.equal(state.status, 'downloaded', `expected mirror-b fallback to succeed, got: ${state.error}`);
    assert.equal(state.downloadedVersion, '1.16.1');
    assert.ok(triedUrls.some(u => u.startsWith('https://mirror-a.example/')));
    assert.ok(triedUrls.some(u => u.startsWith('https://mirror-b.example/')));
  } finally {
    fs.rmSync(updatesDir, { recursive: true, force: true });
  }
});

test('update-utils & bootstrap: second instance lock loss does not trigger false hot-update rollback', () => {
  const updatesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-upd-second-inst-'));
  const shellMeta = { shellApiVersion: 1, electronMajor: 45, electronVersion: '45.1.0', bytevc2Hash: 'hashA' };
  try {
    const tmp = path.join(updatesDir, 'v16.asar');
    fs.writeFileSync(tmp, makeFakeAsarBuffer('v16'));
    stageHotUpdate({
      updatesDir,
      version: '1.16.0',
      tempAsarPath: tmp,
      manifest: { shellApiVersion: 1, electronMajor: 45, bytevc2Hash: 'hashA', asarSha256: 'e'.repeat(64) },
    });

    // First boot succeeds and marks healthy
    markBootStarted(updatesDir, '1.16.0');
    markBootHealthy(updatesDir, '1.16.0');
    assert.equal(readUpdateState(updatesDir).bootingVersion, null);

    // Simulate legacy shell bootstrap.js marking boot started on a second instance, then hot main.js clearing it before quit
    markBootStarted(updatesDir, '1.16.0');
    assert.equal(clearBootingState(updatesDir, '1.16.0'), true);
    assert.equal(readUpdateState(updatesDir).bootingVersion, null);

    // Next real restart must still boot v1.16.0 without rolling back
    const target = resolveBootTarget({ updatesDir, bundledVersion: '1.15.0', shellMeta });
    assert.equal(target.mode, 'hot');
    assert.equal(target.version, '1.16.0');
    assert.equal(target.rolledBackFrom, null);

    // New bootstrap.js checks requestSingleInstanceLock BEFORE calling markBootStarted
    let quitCalled = false;
    const bootstrapPath = require.resolve('../../src/electron/bootstrap.js');
    vm.runInNewContext(fs.readFileSync(bootstrapPath, 'utf8'), {
      module: { exports: {} },
      exports: {},
      __filename: bootstrapPath,
      __dirname: path.dirname(bootstrapPath),
      console,
      globalThis: {},
      process: { ...process, env: { ...process.env, HONGGUO_FORCE_BOOTSTRAP: '1' }, versions: { ...process.versions, electron: '45.1.0' } },
      require(name) {
        if (name === 'electron') {
          return {
            app: {
              isPackaged: true,
              getVersion: () => '1.15.0',
              getPath: () => path.dirname(updatesDir),
              requestSingleInstanceLock: () => false,
              quit: () => { quitCalled = true; },
            },
          };
        }
        if (name === './update-utils') return require('../../src/electron/update-utils');
        return require(name);
      },
    });
    assert.equal(quitCalled, true);
    assert.equal(readUpdateState(updatesDir).bootingVersion, null);
  } finally {
    fs.rmSync(updatesDir, { recursive: true, force: true });
  }
});
