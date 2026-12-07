'use strict';
// The UI's files, served to Prompter's window through the app:// protocol (electron/main.js):
// the page, its scripts and styles from src/web, and the front-end libraries from
// node_modules (./vendor.js). Only these files are reachable; everything else is a 404.

const fs = require('fs');
const path = require('path');
const { resolveVendor } = require('./vendor');

const WEB_ROOT = path.join(__dirname, '..', 'web');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
};

// Everything the UI needs comes from app://prompter (libraries from /vendor). Inline style
// attributes are used by the UI's templates; inline scripts are not allowed. The page makes no
// network requests of its own (its API is IPC), and remote images in replies are blocked so
// viewing a transcript can't ping third-party servers. The only frame is the page itself, as the
// split view's second chat (src/web/split.js). Workers are the Code view's editor only (its
// language services, src/web/code): started from blob: URLs that import the editor's own files,
// which script-src 'self' still limits to this origin.
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
  "font-src 'self' data:", "connect-src 'none'", "media-src 'none'", "worker-src 'self' blob:", "frame-src 'self'",
  "object-src 'none'", "base-uri 'none'", "frame-ancestors 'self'", "form-action 'none'",
].join('; ');
const HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-cache' };

/**
 * A URL path like /app.js, /contextmenu/menu.js or /vendor/marked/marked.min.js to a file.
 * @returns {{ file: string, type: string, headers: object } | null}
 */
function resolveAsset(urlPath) {
  if (typeof urlPath !== 'string' || urlPath.length > 1024) return null;
  if (urlPath.startsWith('/vendor/')) {
    const v = resolveVendor(urlPath);
    return v ? { file: v.file, type: v.type, headers: { ...HEADERS } } : null;
  }
  let rel;
  try { rel = decodeURIComponent(urlPath === '/' ? '/index.html' : urlPath).slice(1); } catch { return null; }
  if (urlPath === '/favicon.ico') rel = 'icon.svg';
  if (!rel || rel.includes('\0') || rel.includes('\\') || rel.split('/').some(s => s === '' || s === '.' || s === '..' || s.startsWith('.'))) return null;
  const type = TYPES[path.extname(rel).toLowerCase()];
  if (!type) return null;
  const file = path.join(WEB_ROOT, ...rel.split('/'));
  if (!file.startsWith(WEB_ROOT + path.sep)) return null;
  try { if (!fs.statSync(file).isFile()) return null; } catch { return null; }
  const headers = { ...HEADERS };
  if (rel === 'index.html') headers['Content-Security-Policy'] = CSP;
  return { file, type, headers };
}

module.exports = { resolveAsset, CSP, WEB_ROOT };
