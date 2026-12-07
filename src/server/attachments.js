'use strict';
// Files pasted or dropped into the composer (images, videos, PDFs, anything). Each is copied into
// <dataDir>/attachments/<date>/<random>-<name> and referenced from the message by path, so the
// agent can open it with its own tools when it needs to. The CLI gets --add-dir for this folder
// on turns whose message mentions it (see attachDirsFor), so reading one never needs a prompt.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_BYTES = 1024 * 1024 * 1024; // 1 GB: screen recordings get big
const MAX_PREVIEW = 25 * 1024 * 1024;
const PREVIEW_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml' };

function root(dataDir) { return path.join(dataDir, 'attachments'); }

/** A file name that is safe on every OS and keeps its extension. */
function safeName(name, type) {
  let n = path.basename(String(name || '')).replace(/[\x00-\x1f<>:"/\\|?*]+/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').slice(-120);
  if (!n) {
    const ext = (String(type || '').match(/^[a-z]+\/([a-z0-9.+-]{1,12})$/i) || [])[1];
    n = 'pasted' + (ext ? '.' + ext.replace('jpeg', 'jpg').replace('svg+xml', 'svg').replace('quicktime', 'mov') : '');
  }
  return n;
}

function newPath(dataDir, name, type) {
  const day = new Date().toISOString().slice(0, 10);
  const dir = path.join(root(dataDir), day);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, `${crypto.randomBytes(4).toString('hex')}-${safeName(name, type)}`);
}

function within(p, dir) {
  const rel = path.relative(dir, p);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Save one attachment: from bytes (clipboard images) or by copying a file the user dropped or
 * pasted from the file manager. Returns { path, name, size }.
 */
async function save(dataDir, { name, type, bytes, fromPath }) {
  if (fromPath) {
    const src = String(fromPath);
    if (!path.isAbsolute(src)) throw new Error('bad path');
    const st = await fs.promises.stat(src);
    if (!st.isFile()) throw new Error('only files can be attached');
    if (st.size > MAX_BYTES) throw new Error('file is larger than 1 GB');
    const dest = newPath(dataDir, name || path.basename(src), type);
    await fs.promises.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
    return { path: dest, name: path.basename(dest).slice(9), size: st.size };
  }
  const buf = Buffer.from(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes || []);
  if (!buf.length) throw new Error('empty file');
  if (buf.length > MAX_BYTES) throw new Error('file is larger than 1 GB');
  const dest = newPath(dataDir, name, type);
  await fs.promises.writeFile(dest, buf, { flag: 'wx', mode: 0o600 });
  return { path: dest, name: path.basename(dest).slice(9), size: buf.length };
}

/** An image attachment's bytes for a thumbnail in the thread. Only files inside the folder. */
async function preview(dataDir, p) {
  const f = path.resolve(String(p || ''));
  if (!within(f, root(dataDir))) throw new Error('not an attachment');
  const type = PREVIEW_TYPES[path.extname(f).toLowerCase()];
  if (!type) return null;
  const st = await fs.promises.stat(f);
  if (!st.isFile() || st.size > MAX_PREVIEW) return null;
  return { type, bytes: await fs.promises.readFile(f) };
}

// Media an agent produced or mentioned (an image it generated, a screen recording), shown as a
// preview in the chat. Any local path, but only media files by extension and size, never others.
const MEDIA_TYPES = { ...PREVIEW_TYPES, '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/mp4', '.ogv': 'video/ogg' };
const MAX_VIDEO = 200 * 1024 * 1024;
async function mediaPreview(p, cwd) {
  let f = String(p || '').trim();
  if (!f || f.length > 4096 || f.includes('\0')) return null;
  if (f.startsWith('file://')) { try { f = decodeURIComponent(new URL(f).pathname); } catch { return null; } }
  if (/^~[\\/]/.test(f)) f = path.join(require('os').homedir(), f.slice(2));
  if (!path.isAbsolute(f)) { if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null; f = path.resolve(cwd, f); }
  const type = MEDIA_TYPES[path.extname(f).toLowerCase()];
  if (!type) return null;
  let st; try { st = await fs.promises.stat(f); } catch { return null; }
  if (!st.isFile() || st.size === 0 || st.size > (type.startsWith('video/') ? MAX_VIDEO : MAX_PREVIEW)) return null;
  return { type, path: f, bytes: await fs.promises.readFile(f) };
}

/** --add-dir targets for a turn: the attachments folder when the message refers to it. */
function attachDirsFor(dataDir, text) {
  const r = root(dataDir);
  return typeof text === 'string' && text.includes(r) && fs.existsSync(r) ? [r] : [];
}

// Images a model can be shown directly (the types every vision API takes), by extension.
const VISION_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const MAX_VISION = 20 * 1024 * 1024;
/**
 * The image attachments a message refers to: the `[image-N]: <path>` lines of its <attachments>
 * block (written by the composer) that are image files inside the attachments folder. For the
 * providers that hand images to the model as images (Codex localImage input, ACP image blocks,
 * image_url parts of chat completions) instead of leaving the agent to open the file.
 * @returns {{ label:string, path:string, type:string }[]}
 */
function imagesIn(dataDir, text) {
  const out = [], r = root(dataDir);
  const block = /<attachments>\n([\s\S]*?)<\/attachments>/.exec(typeof text === 'string' ? text : '');
  if (!block) return out;
  for (const line of block[1].split('\n')) {
    const m = /^\[([a-z]+-\d+)\]: (.+)$/.exec(line.trim());
    if (!m) continue;
    const f = path.resolve(m[2].trim()), type = VISION_TYPES[path.extname(f).toLowerCase()];
    if (!type || !within(f, r)) continue;
    try { const st = fs.statSync(f); if (!st.isFile() || !st.size || st.size > MAX_VISION) continue; } catch { continue; }
    out.push({ label: m[1], path: f, type });
  }
  return out;
}

module.exports = { root, save, preview, mediaPreview, attachDirsFor, safeName, imagesIn };
