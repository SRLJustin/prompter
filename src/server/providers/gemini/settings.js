'use strict';
// The Gemini CLI's user settings file (~/.gemini/settings.json), for the settings editor in
// Prompter's provider card. Each write keeps the previous file next to it
// (settings.json.prompter-backup), in the CLI's own folder: nothing of it is copied into
// Prompter's data dir. The CLI's credential files (oauth_creds.json and the rest of ~/.gemini)
// are never read or written here.
//
// The CLI reads this file with comments allowed (settings.ts strips them), so it is saved as the
// text the user wrote, checked with the comments left out. A control that sets one key rewrites
// the file as plain JSON, so it is refused for a file that has comments: those are kept, and the
// key is changed in the editor instead.

const fs = require('fs');
const path = require('path');
const paths = require('./paths');

const backupFile = () => paths.settingsFile() + '.prompter-backup';
function readText() { try { return fs.readFileSync(paths.settingsFile(), 'utf8'); } catch { return '{}'; } }

/** JSON text without // and block comments (strings left alone). */
function stripComments(text) {
  let out = '', i = 0;
  const s = String(text);
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"') { const start = i; for (i++; i < s.length && s[i] !== '"'; i++) if (s[i] === '\\') i++; out += s.slice(start, ++i); continue; }
    if (ch === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (ch === '/' && s[i + 1] === '*') { const end = s.indexOf('*/', i + 2); i = end < 0 ? s.length : end + 2; continue; }
    out += ch; i++;
  }
  return out;
}
/** The settings as an object, or null when the text is not one (comments allowed). */
function parse(text) {
  try { const j = JSON.parse(stripComments(text)); return j && typeof j === 'object' && !Array.isArray(j) ? j : null; } catch { return null; }
}

function write(text) {
  const file = paths.settingsFile();
  try { fs.copyFileSync(file, backupFile()); } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A temp file renamed over the original, so the CLI never reads a half-written one; the
  // original's permissions are kept, and a symlinked settings.json is written through.
  let target = file, mode = 0o600;
  try { target = fs.realpathSync(file); mode = fs.statSync(target).mode & 0o777; } catch {}
  const tmp = `${target}.prompter-${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, text, { mode }); fs.renameSync(tmp, target); } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
  return text;
}

/** Saves the whole file as the user wrote it (comments and all), once it reads as a settings object. */
function saveText(text) {
  if (typeof text !== 'string' || text.length > 2e6) throw new Error('the settings text is too long');
  if (!parse(text)) { let why = 'settings must be a JSON object'; try { JSON.parse(stripComments(text)); } catch (e) { why = 'Invalid JSON: ' + e.message; } throw new Error(why); }
  return write(text.endsWith('\n') ? text : text + '\n');
}

// Key paths come from the UI ("general.defaultApprovalMode"): never into Object.prototype.
const UNSAFE = new Set(['__proto__', 'prototype', 'constructor']);
function setPath(obj, keyPath, value) {
  const keys = String(keyPath).split('.');
  if (!/^[A-Za-z0-9_.]+$/.test(keyPath) || keys.some(k => !k || UNSAFE.has(k))) throw new Error('bad key ' + keyPath);
  let o = obj;
  for (const k of keys.slice(0, -1)) { if (!Object.hasOwn(o, k) || typeof o[k] !== 'object' || o[k] === null || Array.isArray(o[k])) o[k] = {}; o = o[k]; }
  const last = keys[keys.length - 1];
  if (value === null || value === undefined || value === '') delete o[last]; else o[last] = value;
}
/** Sets dotted keys ({ "model.name": "pro" }); null or '' removes one. */
function setKeys(set) {
  const text = readText();
  let obj;
  try { obj = JSON.parse(text); } catch {
    if (parse(text)) throw new Error('settings.json has comments, which this would remove; change it in the editor below');
    throw new SyntaxError('settings.json is not valid JSON');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new SyntaxError('settings.json is not a JSON object');
  for (const [k, v] of Object.entries(set && typeof set === 'object' ? set : {})) {
    if (v != null && !['string', 'boolean', 'number'].includes(typeof v)) throw new Error('bad value for ' + k);
    setPath(obj, k, v);
  }
  return write(JSON.stringify(obj, null, 2) + '\n');
}

function read() { const text = readText(); return { path: paths.settingsFile(), text, json: parse(text) }; }

module.exports = { read, saveText, setKeys, parse, stripComments, backupFile };
