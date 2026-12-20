#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const asar = require('@electron/asar');
const { writeBuildMeta } = require('./compute-shell-meta');
const { getPreviousTag, getCommitsSince } = require('./compute-release-version');
const { UPDATE_REPO, UPDATE_RELEASE_BASE, normalizeVersion } = require('../src/electron/update-utils');

const ROOT_DIR = path.resolve(__dirname, '..');

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    outDir: path.join(ROOT_DIR, 'dist-electron'),
    previousTag: process.env.PREVIOUS_TAG || '',
    notes: '',
    repo: process.env.UPDATE_REPO || UPDATE_REPO,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out-dir' && argv[i + 1]) {
      opts.outDir = path.resolve(argv[++i]);
    } else if (arg === '--previous-tag' && argv[i + 1]) {
      opts.previousTag = argv[++i];
    } else if (arg === '--notes' && argv[i + 1]) {
      opts.notes = argv[++i];
    } else if (arg === '--repo' && argv[i + 1]) {
      opts.repo = argv[++i];
    }
  }
  return opts;
}

function collectProdPackagePaths(rootDir = ROOT_DIR) {
  const lockPath = path.join(rootDir, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const packages = lock?.packages || {};
  const prodPaths = [];
  const devPathSet = new Set();

  for (const [pkgPath, meta] of Object.entries(packages)) {
    if (!pkgPath.startsWith('node_modules/')) continue;
    if (meta?.dev || meta?.devOptional) {
      devPathSet.add(pkgPath);
    } else {
      prodPaths.push(pkgPath);
    }
  }
  return { prodPaths: prodPaths.sort(), devPathSet };
}

function copyDirFiltered(src, dest, rootDir, devPathSet) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcFull = path.join(src, entry.name);
    const destFull = path.join(dest, entry.name);
    const relFromRoot = path.relative(rootDir, srcFull).split(path.sep).join('/');
    if (devPathSet.has(relFromRoot)) continue;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      copyDirFiltered(srcFull, destFull, rootDir, devPathSet);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcFull, destFull);
    }
  }
}

function buildReleaseNotes({ rootDir = ROOT_DIR, previousTag = '', explicitNotes = '' } = {}) {
  if (explicitNotes && explicitNotes.trim()) return explicitNotes.trim();
  const prev = previousTag || getPreviousTag(rootDir);
  const commits = getCommitsSince(prev, rootDir);
  const lines = [];
  const seen = new Set();
  for (const msg of commits) {
    const subject = String(msg || '').split('\n')[0].trim();
    if (!subject || /^Merge\s+/i.test(subject)) continue;
    if (seen.has(subject)) continue;
    seen.add(subject);
    lines.push(`- ${subject}`);
    if (lines.length >= 30) break;
  }
  return lines.length ? lines.join('\n') : '- 常规更新与稳定性优化';
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function buildUpdateBundle(options = {}) {
  const rootDir = options.rootDir || ROOT_DIR;
  const outDir = options.outDir || path.join(rootDir, 'dist-electron');
  const repo = options.repo || UPDATE_REPO;
  const releaseBase = `https://github.com/${repo}/releases`;

  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const version = normalizeVersion(pkg.version);
  if (!version) throw new Error(`package.json 版本号无效: ${pkg.version}`);
  const tag = `v${version}`;

  const shellMeta = writeBuildMeta(rootDir);
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hongguo-update-stage-'));
  const rawAsarPath = path.join(stageDir, 'packed-app.asar');
  const appRoot = path.join(stageDir, 'app');

  try {
    fs.mkdirSync(appRoot, { recursive: true });
    const { prodPaths, devPathSet } = collectProdPackagePaths(rootDir);

    // 1. 复制与 package.json build.files 一致的应用文件
    copyDirFiltered(path.join(rootDir, 'src'), path.join(appRoot, 'src'), rootDir, devPathSet);
    fs.copyFileSync(path.join(rootDir, 'package.json'), path.join(appRoot, 'package.json'));
    fs.mkdirSync(path.join(appRoot, 'build'), { recursive: true });
    for (const iconFile of ['icon.ico', 'icon.png']) {
      const iconSrc = path.join(rootDir, 'build', iconFile);
      if (fs.existsSync(iconSrc)) {
        fs.copyFileSync(iconSrc, path.join(appRoot, 'build', iconFile));
      }
    }

    // 2. 仅复制生产依赖（纯 JS，排除 devDependencies）
    for (const relPkgPath of prodPaths) {
      const srcPkg = path.join(rootDir, relPkgPath);
      const destPkg = path.join(appRoot, relPkgPath);
      if (!fs.existsSync(srcPkg) || fs.existsSync(destPkg)) continue;
      copyDirFiltered(srcPkg, destPkg, rootDir, devPathSet);
    }

    // 3. 打包 app.asar 并以最高压缩率生成 .asar.gz
    await asar.createPackage(appRoot, rawAsarPath);
    const asarBuffer = fs.readFileSync(rawAsarPath);
    const gzBuffer = zlib.gzipSync(asarBuffer, { level: 9 });

    const assetName = `${pkg.name}-${version}-app.asar.gz`;
    fs.mkdirSync(outDir, { recursive: true });
    const assetOutPath = path.join(outDir, assetName);
    const manifestOutPath = path.join(outDir, 'update-manifest.json');
    fs.writeFileSync(assetOutPath, gzBuffer);

    const manifest = {
      version,
      tag,
      publishedAt: new Date().toISOString(),
      shellApiVersion: shellMeta.shellApiVersion,
      electronMajor: shellMeta.electronMajor,
      electronVersion: shellMeta.electronVersion,
      bytevc2Hash: shellMeta.bytevc2Hash,
      assetName,
      assetUrl: `${releaseBase}/download/${tag}/${assetName}`,
      gzSize: gzBuffer.length,
      gzSha256: sha256Buffer(gzBuffer),
      asarSize: asarBuffer.length,
      asarSha256: sha256Buffer(asarBuffer),
      releaseUrl: `${releaseBase}/tag/${tag}`,
      notes: buildReleaseNotes({
        rootDir,
        previousTag: options.previousTag,
        explicitNotes: options.notes,
      }),
    };
    fs.writeFileSync(manifestOutPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    return { manifest, assetOutPath, manifestOutPath };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const cliOpts = parseCliArgs();
  buildUpdateBundle(cliOpts)
    .then(({ manifest, assetOutPath, manifestOutPath }) => {
      console.log(`Built update bundle for v${manifest.version}:`);
      console.log(`  Asset:     ${assetOutPath} (${(manifest.gzSize / (1024 * 1024)).toFixed(2)} MB gz / ${(manifest.asarSize / (1024 * 1024)).toFixed(2)} MB asar)`);
      console.log(`  Manifest:  ${manifestOutPath}`);
      console.log(`  ShellMeta: electronMajor=${manifest.electronMajor}, bytevc2Hash=${manifest.bytevc2Hash || '(none)'}, shellApi=${manifest.shellApiVersion}`);
    })
    .catch(error => {
      console.error('Failed to build update bundle:', error);
      process.exitCode = 1;
    });
}

module.exports = {
  buildUpdateBundle,
  buildReleaseNotes,
  collectProdPackagePaths,
  UPDATE_RELEASE_BASE,
};
