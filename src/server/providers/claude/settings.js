'use strict';
// The CLI's user settings file (<config>/settings.json), edited from Prompter's settings modal.
// Each write keeps a backup of the previous file in Prompter's data dir.

const fs = require('fs');
const path = require('path');
const { SETTINGS_FILE } = require('./paths');

function readSettingsText() { try { return fs.readFileSync(SETTINGS_FILE, 'utf8'); } catch { return '{}'; } }
function readSettingsModel() { try { return JSON.parse(readSettingsText()).model || null; } catch { return null; } }
function writeSettings(obj, backupDir) {
  const text = JSON.stringify(obj, null, 2) + '\n';
  if (backupDir) { try { fs.mkdirSync(backupDir, { recursive: true }); fs.copyFileSync(SETTINGS_FILE, path.join(backupDir, 'settings.json.bak')); } catch {} }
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

module.exports = { SETTINGS_FILE, readSettingsText, readSettingsModel, writeSettings, setPath };
