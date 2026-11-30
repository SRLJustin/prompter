'use strict';
// The CLI's global config file (~/.claude.json). Prompter reads only the price cache and writes
// only per-folder trust flags. The file can hold account details, so nothing else from it is
// kept, logged or sent anywhere.

const fs = require('fs');
const { GLOBAL_CONFIG } = require('./paths');

function readGlobalConfig() {
  try { return JSON.parse(fs.readFileSync(GLOBAL_CONFIG, 'utf8')); } catch { return {}; }
}
function priceTable() { return readGlobalConfig().additionalModelCostsCache || {}; }

// The interactive CLI asks "Do you trust this folder?" once per folder and records the answer in
// projects[<path>].hasTrustDialogAccepted. Chat turns run in print mode, which never asks, so a
// folder already used from Prompter would otherwise prompt again in the terminal. When the user
// enables auto-trust, Prompter records the same "yes" before opening the terminal.
// The one-time backup stays next to the file (.claude.json.prompter-backup): the file can hold an
// API key, and Prompter never copies anything credential-like into its own data dir.
let backedUp = false;
function ensureTrusted(dir) {
  if (!dir) return false;
  let text, cfg;
  try { text = fs.readFileSync(GLOBAL_CONFIG, 'utf8'); cfg = JSON.parse(text); } catch { return false; }
  cfg.projects = cfg.projects || {};
  const entry = cfg.projects[dir] || {};
  if (entry.hasTrustDialogAccepted === true) return false;
  if (!backedUp) { try { fs.writeFileSync(GLOBAL_CONFIG + '.prompter-backup', text, { mode: 0o600 }); backedUp = true; } catch {} }
  cfg.projects[dir] = { ...entry, hasTrustDialogAccepted: true };
  // Atomic swap so the CLI never reads a half-written file; a symlinked file is written through.
  let target = GLOBAL_CONFIG, mode = 0o600;
  try { target = fs.realpathSync(GLOBAL_CONFIG); mode = fs.statSync(target).mode & 0o777; } catch {}
  const tmp = target + `.prompter-${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode });
    fs.renameSync(tmp, target);
  } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
  return true;
}

module.exports = { readGlobalConfig, priceTable, ensureTrusted };
