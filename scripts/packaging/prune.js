'use strict';
// Trims node_modules in a packaged app tree down to what the target platform runs.
//
// node-pty ships N-API prebuilds for darwin-{x64,arm64} and win32-{x64,arm64}; Linux has none and
// is compiled for the target (electron-builder rebuilds it on the build machine's arch). Shipping
// every platform's binaries would bloat the app and, worse, break signing: @electron/windows-sign
// signs every .node by extension and jsign refuses Mach-O files, and macOS notarization rejects
// stray binaries it cannot validate. A host-built build/Release must also go for darwin/win32,
// because node-pty loads build/Release before prebuilds/ and it may be the wrong arch.

const fs = require('fs');
const path = require('path');

function rm(p) { try { fs.rmSync(p, { recursive: true, force: true }); return true; } catch { return false; } }

function listDirs(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch { return []; }
}

/**
 * @param {string} appDir   the app root inside the package (the folder holding package.json)
 * @param {string} platform 'darwin' | 'win32' | 'linux'
 * @param {string} arch     'x64' | 'arm64'
 * @returns {string[]} what was removed, relative to appDir
 */
function pruneNativeModules(appDir, platform, arch) {
  const removed = [];
  const pty = path.join(appDir, 'node_modules', 'node-pty');
  if (!fs.existsSync(pty)) return removed;
  const drop = rel => { if (rm(path.join(pty, rel))) removed.push(path.join('node_modules', 'node-pty', rel)); };

  for (const d of listDirs(path.join(pty, 'prebuilds'))) if (d !== `${platform}-${arch}`) drop(path.join('prebuilds', d));
  if (platform !== 'linux') { drop('build'); drop('bin'); }
  // ConPTY binaries are Windows-only; keep just the target arch.
  const conpty = path.join(pty, 'third_party', 'conpty');
  if (platform !== 'win32') drop('third_party');
  else for (const ver of listDirs(conpty)) for (const d of listDirs(path.join(conpty, ver))) if (!d.endsWith(arch)) drop(path.join('third_party', 'conpty', ver, d));
  // Sources and build intermediates are never loaded at runtime.
  for (const rel of ['src', 'deps', 'typings', 'scripts', 'binding.gyp', path.join('build', 'Release', 'obj.target'), path.join('build', 'Release', '.deps')]) drop(rel);
  return removed;
}

/** Pruning dev dependencies leaves their empty scope folders (@electron-forge, ...) behind. */
function removeEmptyDirs(dir) {
  let removed = 0;
  for (const name of listDirs(dir)) {
    const p = path.join(dir, name);
    removed += removeEmptyDirs(p);
    try { if (fs.readdirSync(p).length === 0) { fs.rmdirSync(p); removed++; } } catch {}
  }
  return removed;
}

module.exports = { pruneNativeModules, removeEmptyDirs };
