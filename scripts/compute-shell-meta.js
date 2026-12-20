#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SHELL_API_VERSION = 1;
const ROOT_DIR = path.resolve(__dirname, '..');
const BUILD_META_PATH = path.join(ROOT_DIR, 'src/electron/build-meta.json');

function walkFilesSorted(dir, rootDir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFilesSorted(full, rootDir));
    } else if (entry.isFile()) {
      results.push({ full, rel: path.relative(rootDir, full).split(path.sep).join('/') });
    }
  }
  return results;
}

function computeBytevc2Hash(rootDir = ROOT_DIR) {
  const hash = crypto.createHash('sha256');
  const scriptPath = path.join(rootDir, 'scripts/build-bytevc2.sh');
  const files = [];
  if (fs.existsSync(scriptPath)) {
    files.push({ full: scriptPath, rel: 'scripts/build-bytevc2.sh' });
  }
  files.push(...walkFilesSorted(path.join(rootDir, 'vendor/bytevc2'), rootDir));
  if (files.length === 0) return '';
  for (const file of files) {
    hash.update(file.rel);
    hash.update('\0');
    hash.update(fs.readFileSync(file.full));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

function resolveElectronVersion(rootDir = ROOT_DIR) {
  const installedPkgPath = path.join(rootDir, 'node_modules/electron/package.json');
  if (fs.existsSync(installedPkgPath)) {
    try {
      const installed = JSON.parse(fs.readFileSync(installedPkgPath, 'utf8'));
      if (installed?.version) return String(installed.version).trim();
    } catch (_) {}
  }
  const pkgPath = path.join(rootDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const raw = String(pkg?.devDependencies?.electron || pkg?.dependencies?.electron || '');
  const match = /(\d+\.\d+\.\d+)/.exec(raw);
  return match ? match[1] : '';
}

function parseElectronMajor(version) {
  const match = /^(\d+)/.exec(String(version || '').trim());
  return match ? Number.parseInt(match[1], 10) : 0;
}

function computeShellMeta(rootDir = ROOT_DIR) {
  const electronVersion = resolveElectronVersion(rootDir);
  return {
    shellApiVersion: SHELL_API_VERSION,
    electronVersion,
    electronMajor: parseElectronMajor(electronVersion),
    bytevc2Hash: computeBytevc2Hash(rootDir),
  };
}

function writeBuildMeta(rootDir = ROOT_DIR, outputPath = path.join(rootDir, 'src/electron/build-meta.json')) {
  const meta = computeShellMeta(rootDir);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
  return meta;
}

if (require.main === module) {
  const shouldWrite = process.argv.includes('--write');
  const meta = shouldWrite ? writeBuildMeta() : computeShellMeta();
  console.log(JSON.stringify(meta, null, 2));
}

module.exports = {
  SHELL_API_VERSION,
  BUILD_META_PATH,
  computeBytevc2Hash,
  resolveElectronVersion,
  parseElectronMajor,
  computeShellMeta,
  writeBuildMeta,
};
