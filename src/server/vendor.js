'use strict';
// Serves the front-end libraries the UI uses straight from node_modules, so the app works
// offline and doesn't load code from CDNs. Only the packages listed here are reachable, only
// files with the listed extensions, and never anything outside the package directory.

const fs = require('fs');
const path = require('path');

const PACKAGES = [
  'marked',
  'dompurify',
  '@highlightjs/cdn-assets',
  '@xterm/xterm',
  '@xterm/addon-fit',
  '@fontsource/inter',
  '@fontsource/jetbrains-mono',
  '@fontsource/source-serif-4',
  // The Code view's editor (src/web/code): only its prebuilt browser files, see ONLY below.
  'monaco-editor',
];
const TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};
// monaco-editor also ships its sources and a development build; only min/ is served.
const ONLY = { 'monaco-editor': 'min' };

// Relative to the app root (works inside an Electron asar too, which fs can read).
const NODE_MODULES = path.join(__dirname, '..', '..', 'node_modules');

/**
 * Map a request path like /vendor/@xterm/xterm/lib/xterm.js to a file on disk.
 * @returns {{ file: string, type: string } | null}
 */
function resolveVendor(urlPath) {
  if (!urlPath.startsWith('/vendor/')) return null;
  let rel;
  try { rel = decodeURIComponent(urlPath.slice('/vendor/'.length)); } catch { return null; }
  if (rel.includes('\0') || rel.includes('\\')) return null;
  const pkg = PACKAGES.find(p => rel.startsWith(p + '/'));
  if (!pkg) return null;
  const type = TYPES[path.extname(rel).toLowerCase()];
  if (!type) return null;
  const root = path.join(NODE_MODULES, ...pkg.split('/'));
  const file = path.join(root, ...rel.slice(pkg.length + 1).split('/'));
  if (!file.startsWith(root + path.sep)) return null; // ../ escapes
  if (ONLY[pkg] && !file.startsWith(path.join(root, ONLY[pkg]) + path.sep)) return null;
  try { if (!fs.statSync(file).isFile()) return null; } catch { return null; }
  return { file, type };
}

module.exports = { resolveVendor, VENDOR_PACKAGES: PACKAGES };
