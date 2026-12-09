'use strict';
// The user's own shell, for the plain terminals in the terminal pane.
//
// Windows: PowerShell 7 (pwsh) when installed, else Windows PowerShell. macOS/Linux: $SHELL
// (zsh on macOS, bash elsewhere when unset). macOS terminals conventionally start login
// shells, so ~/.zprofile etc. run there; Linux terminal emulators don't.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { stripAppImageEnv } = require('./hostEnv');

function onPath(name) {
  for (const dir of String(process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    if (!dir) continue;
    try { if (fs.statSync(path.join(dir, name)).isFile()) return path.join(dir, name); } catch {}
  }
  return null;
}

function isExecutable(p) { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; } }

/** @returns {{ file: string, args: string[], name: string }} */
function defaultShell() {
  // PROMPTER_SHELL: an absolute path that overrides the choice below. CI's Windows smoke test uses
  // cmd.exe: a wedged Defender in the arm64 build VM blocks every PowerShell start (AMSI).
  const forced = process.env.PROMPTER_SHELL;
  if (forced && path.isAbsolute(forced) && fs.existsSync(forced)) return { file: forced, args: [], name: path.basename(forced).replace(/\.exe$/i, '').toLowerCase() };
  if (process.platform === 'win32') {
    const pwsh = onPath('pwsh.exe');
    if (pwsh) return { file: pwsh, args: ['-NoLogo'], name: 'pwsh' };
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const ps = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (fs.existsSync(ps)) return { file: ps, args: ['-NoLogo'], name: 'powershell' };
    return { file: process.env.ComSpec || 'cmd.exe', args: [], name: 'cmd' };
  }
  const candidates = [process.env.SHELL, process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash', '/bin/sh'];
  const file = candidates.find(p => p && path.isAbsolute(p) && isExecutable(p)) || '/bin/sh';
  return { file, args: process.platform === 'darwin' ? ['-l'] : [], name: path.basename(file) };
}

/**
 * Arguments that make `sh` (from defaultShell) run one command line and exit with its code.
 * POSIX shells run it interactive (-i) so the user's rc file, aliases and PATH additions apply
 * as in a shell they open themselves.
 */
function shellOnce(sh, command) {
  const n = String(sh.name || '').toLowerCase();
  if (n === 'cmd') return ['/d', '/s', '/c', command];
  if (n === 'pwsh' || n === 'powershell') return ['-NoLogo', '-Command', command];
  return [...(sh.args || []), '-i', '-c', command];
}

// Prompter's own variables (and Electron's node-mode switch) must not reach the shell.
function shellEnv(scrub) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('PROMPTER_') || k === 'ELECTRON_RUN_AS_NODE') continue;
    env[k] = v;
  }
  const out = typeof scrub === 'function' ? scrub(stripAppImageEnv(env)) : stripAppImageEnv(env);
  return Object.assign(out, { TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Prompter' });
}

function shellCwd(dir) {
  try { if (dir && fs.statSync(dir).isDirectory()) return dir; } catch {}
  return os.homedir();
}

module.exports = { defaultShell, shellEnv, shellCwd, shellOnce };
