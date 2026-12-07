'use strict';
// The CLI's user settings file (<config>/settings.json), edited from Prompter's settings modal.
// Each write keeps a backup of the previous file next to it (settings.json.prompter-backup).
// The backup stays in the CLI's own folder on purpose: settings.json can hold API keys (env,
// apiKeyHelper), and Prompter never copies anything credential-like into its own data dir.

const fs = require('fs');
const path = require('path');
const { SETTINGS_FILE } = require('./paths');

function readSettingsText() { try { return fs.readFileSync(SETTINGS_FILE, 'utf8'); } catch { return '{}'; } }
function readSettingsModel() { try { return JSON.parse(readSettingsText()).model || null; } catch { return null; } }
// The words the window shows while a reply runs: the CLI's own word, and the user's from
// "spinnerVerbs": { "mode": "append" | "replace", "verbs": [...] }. Added to (or, with "replace",
// in place of) Prompter's list.
function readSpinnerVerbs() {
  let sv = null; try { sv = JSON.parse(readSettingsText()).spinnerVerbs; } catch {}
  const own = sv && Array.isArray(sv.verbs) ? sv.verbs.filter(v => typeof v === 'string' && v.trim()).slice(0, 500).map(v => v.slice(0, 60)) : [];
  const replace = own.length > 0 && sv.mode === 'replace';
  return { mode: replace ? 'replace' : 'append', verbs: replace ? own : ['Clauding', ...own] };
}
const BACKUP_FILE = SETTINGS_FILE + '.prompter-backup';
function writeSettings(obj) {
  const text = JSON.stringify(obj, null, 2) + '\n';
  try { fs.copyFileSync(SETTINGS_FILE, BACKUP_FILE); } catch {}
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
  // Write a temp file and rename it over the original, so the CLI never reads a half-written
  // file. Keep the original's permissions: settings.json can hold secrets and may be 0600.
  // A symlinked settings.json (dotfile managers) is written through, not replaced by a file.
  let target = SETTINGS_FILE, mode = 0o600;
  try { target = fs.realpathSync(SETTINGS_FILE); mode = fs.statSync(target).mode & 0o777; } catch {}
  const tmp = target + `.prompter-${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode });
    fs.renameSync(tmp, target);
  } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
  return text;
}
// Key paths come from the UI ("permissions.defaultMode"). Segments that would walk into
// Object.prototype must never be followed: that would pollute every object in the server.
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
function setPath(obj, keyPath, value) {
  const keys = String(keyPath).split('.');
  if (keys.some(k => !k || UNSAFE_KEYS.has(k))) throw new Error('bad key ' + keyPath);
  let o = obj;
  for (const k of keys.slice(0, -1)) { if (!Object.hasOwn(o, k) || typeof o[k] !== 'object' || o[k] === null) o[k] = {}; o = o[k]; }
  const last = keys[keys.length - 1];
  if (value === null || value === undefined || value === '') delete o[last]; else o[last] = value;
}

module.exports = { SETTINGS_FILE, BACKUP_FILE, readSettingsText, readSettingsModel, readSpinnerVerbs, writeSettings, setPath };
