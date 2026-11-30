#!/usr/bin/env node
'use strict';
// Copies the installers a build produced into one folder under uniform release names:
//   Prompter-<version>-win-<arch>-setup.exe
//   Prompter-<version>-mac-<arch>.dmg / .zip
//   Prompter-<version>-linux-<arch>.AppImage / .deb / .rpm
// Fails when an expected installer is missing, so a half-built set never looks complete.
//
// Usage: node scripts/stage-artifacts.js --platform win32|darwin|linux --arch x64|arm64 [--out staging]

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const platform = opt('platform', process.platform);
const arch = opt('arch', process.arch);
const outDir = path.resolve(opt('out', 'staging'));
const { version } = require('../package.json');

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/(unpacked|\.app)$/.test(e.name)) walk(p, out); } else out.push(p);
  }
  return out;
}

// [source predicate, staged name]
const OS = { win32: 'win', darwin: 'mac', linux: 'linux' }[platform];
const base = `Prompter-${version}-${OS}-${arch}`;
const PLAN = {
  win32: [[f => /squirrel\.windows/.test(f) && new RegExp(`[\\\\/]${arch}[\\\\/]`).test(f) && /\.exe$/i.test(f), `${base}-setup.exe`]],
  darwin: [
    // Match the arch on the file/folder name, not the whole path: a checkout path containing
    // "x64" or "arm64" would otherwise match both DMGs.
    [f => /\.dmg$/.test(f) && path.basename(f).includes(arch), `${base}.dmg`],
    [f => new RegExp(`[\\\\/]zip[\\\\/]darwin[\\\\/]${arch}[\\\\/][^\\\\/]+\\.zip$`).test(f), `${base}.zip`],
  ],
  linux: ['AppImage', 'deb', 'rpm'].map(ext => [f => path.dirname(f) === path.join(ROOT, 'dist') && f.endsWith(`.${ext}`), `${base}.${ext}`]),
}[platform];
if (!PLAN) { console.error(`unknown platform ${platform}`); process.exit(2); }

const candidates = [...walk(path.join(ROOT, 'out', 'make')), ...walk(path.join(ROOT, 'dist'))];
fs.mkdirSync(outDir, { recursive: true });
let missing = 0;
for (const [match, name] of PLAN) {
  const hits = candidates.filter(match);
  if (hits.length !== 1) { console.error(`[stage] expected exactly one file for ${name}, found ${hits.length}: ${hits.join(', ')}`); missing++; continue; }
  fs.copyFileSync(hits[0], path.join(outDir, name));
  console.log(`[stage] ${path.relative(ROOT, hits[0])} -> ${name} (${(fs.statSync(hits[0]).size / 1048576).toFixed(1)} MB)`);
}
process.exit(missing ? 1 : 0);
