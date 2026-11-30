#!/usr/bin/env node
'use strict';
// Rebuild node-pty against the installed Electron, so the desktop app can load it.
// Runs after `npm install`. Loading a node-pty built for plain Node can crash Electron outright
// (not a catchable error), so this matters. Skipped when Electron or @electron/rebuild isn't
// installed (e.g. `npm install --omit=dev` for web mode only); the build also still loads in Node.

const path = require('path');

function has(mod) { try { require.resolve(mod); return true; } catch { return false; } }

if (process.env.PROMPTER_SKIP_REBUILD) process.exit(0);
// node-pty ships N-API prebuilds for macOS and Windows that load in Electron as-is; compiling
// there needs a C++ toolchain (missing on some CI images, e.g. windows-11-arm) and would put a
// build/Release in front of the prebuilds. PROMPTER_FORCE_REBUILD=1 compiles anyway.
if ((process.platform === 'darwin' || process.platform === 'win32') && !process.env.PROMPTER_FORCE_REBUILD) {
  console.log('[rebuild-native] node-pty uses its N-API prebuilds on this platform; skipping');
  process.exit(0);
}
if (!has('electron/package.json') || !has('@electron/rebuild') || !has('node-pty/package.json')) {
  console.log('[rebuild-native] electron or @electron/rebuild not installed; skipping');
  process.exit(0);
}

const { rebuild } = require('@electron/rebuild');
const electronVersion = require('electron/package.json').version;
rebuild({ buildPath: path.join(__dirname, '..'), electronVersion, onlyModules: ['node-pty'], force: true })
  .then(() => console.log(`[rebuild-native] node-pty rebuilt for Electron ${electronVersion}`))
  .catch(e => { console.error('[rebuild-native] failed:', e.message || e); process.exit(1); });
