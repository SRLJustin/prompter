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
const BACKUP_FILE = SETTINGS_FILE + '.prompter-backup';
function writeSettings(obj) {
  const text = JSON.stringify(obj, null, 2) + '\n';
  try { fs.copyFileSync(SETTINGS_FILE, BACKUP_FILE); } catch {}
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, text);
  return text;
}
function setPath(obj, keyPath, value) {
  const keys = keyPath.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) { if (typeof o[k] !== 'object' || o[k] === null) o[k] = {}; o = o[k]; }
  const last = keys[keys.length - 1];
  if (value === null || value === undefined || value === '') delete o[last]; else o[last] = value;
}

module.exports = { SETTINGS_FILE, BACKUP_FILE, readSettingsText, readSettingsModel, writeSettings, setPath };
