'use strict';
// Finding and launching the user's own installed `claude` CLI.
//
// Prompter only ever runs the binary the user installed, unmodified, with the user's own login.
// It never reads or forwards the CLI's credentials.
//
// Resolution order: CLAUDE_BIN (absolute path or a name looked up on PATH), then `claude` on
// PATH, then common install locations. GUI apps on macOS start with a minimal PATH, so the
// fallbacks matter there.
//
// Windows: the native installer ships claude.exe (spawned directly). npm installs a claude.cmd
// shim; Node refuses to spawn .cmd files without a shell (CVE-2024-27980), so the shim is read
// to find its JS entry point and that is run with `node`. If the shim can't be parsed we fall
// back to cmd.exe with cross-spawn style escaping.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const IS_WIN = process.platform === 'win32';

function isFile(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }

function pathDirs() {
  return String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
}

function findOnPath(name, extraDirs = []) {
  const exts = IS_WIN ? (path.extname(name) ? [''] : (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').map(e => e.toLowerCase())) : [''];
  for (const dir of [...pathDirs(), ...extraDirs]) {
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      if (isFile(p)) return p;
    }
  }
  return null;
}

function fallbackDirs() {
  const home = os.homedir();
  const dirs = [path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'), path.join(home, '.npm-global', 'bin')];
  if (IS_WIN) {
    if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
  } else {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin');
  }
  return dirs;
}

// npm cmd shims end with something like: "%dp0%\node_modules\@anthropic-ai\claude-code\cli.js" %*
// Newer packages may point the shim at a native binary (...\bin\claude.exe); that is run directly.
function parseCmdShim(cmdPath) {
  let text;
  try { text = fs.readFileSync(cmdPath, 'utf8'); } catch { return null; }
  const m = text.match(/"%~?dp0%?\\([^"]+\.(?:js|mjs|cjs|exe))"/i);
  if (!m) return null;
  const target = path.join(path.dirname(cmdPath), m[1]);
  if (!isFile(target)) return null;
  if (/\.exe$/i.test(target)) return { file: target, prefix: [] };
  const localNode = path.join(path.dirname(cmdPath), 'node.exe');
  const node = isFile(localNode) ? localNode : findOnPath('node');
  return node ? { file: node, prefix: [target] } : null;
}

// cmd.exe escaping, same rules as the cross-spawn package. `doubleEscape` is for a .cmd/.bat
// target: the batch file re-parses its arguments (%*), which consumes one level of carets, so
// without a second level a "&" in an argument would start a new command.
const META = /([()\][%!^"`<>&|;, *?])/g;
function escapeCmdArg(arg, doubleEscape = false) {
  let a = String(arg);
  a = a.replace(/(\\*)"/g, '$1$1\\"');
  a = a.replace(/(\\*)$/, '$1$1');
  a = `"${a}"`.replace(META, '^$1');
  return doubleEscape ? a.replace(META, '^$1') : a;
}

// What no amount of escaping makes safe through cmd.exe: %VAR% is expanded before carets are
// read (and the result re-parsed), and a line break ends the command.
function unsafeForCmd(arg) { return /[%\r\n\0]/.test(String(arg)); }

let cached = null;

/**
 * @returns {{ file: string, prefix: string[], viaCmd: boolean, path: string } | null}
 */
function resolveLauncher(force) {
  if (cached && !force && isFile(cached.path)) return cached;
  const want = process.env.CLAUDE_BIN || 'claude';
  let found = path.isAbsolute(want) ? (isFile(want) ? want : null) : findOnPath(want, fallbackDirs());
  if (!found) { cached = null; return null; }
  let launcher = { file: found, prefix: [], viaCmd: false, path: found };
  if (IS_WIN && /\.(cmd|bat)$/i.test(found)) {
    const shim = parseCmdShim(found);
    launcher = shim ? { ...shim, viaCmd: false, path: found } : { file: process.env.ComSpec || 'cmd.exe', prefix: [], viaCmd: true, path: found };
  }
  cached = launcher;
  return launcher;
}

class NotInstalledError extends Error {
  constructor() { super('Claude Code CLI not found. Install it in Settings > Providers (or from https://docs.claude.com/en/docs/claude-code), or set CLAUDE_BIN.'); this.code = 'ENOCLAUDE'; }
}

/** The program + argv that runs `claude <args>` on this platform. */
function commandFor(args) {
  const l = resolveLauncher();
  if (!l) throw new NotInstalledError();
  if (l.viaCmd) {
    const bad = args.find(unsafeForCmd);
    if (bad !== undefined) throw new Error('This argument cannot be passed safely through cmd.exe (it contains % or a line break). Install the native claude.exe or reinstall the npm package so its launcher can be read.');
    const line = [l.path.replace(META, '^$1'), ...args.map(a => escapeCmdArg(a, true))].join(' ');
    return { file: l.file, args: ['/d', '/s', '/c', `"${line}"`], verbatim: true, viaCmd: true };
  }
  return { file: l.file, args: [...l.prefix, ...args], verbatim: false, viaCmd: false };
}

function spawnClaude(args, opts = {}) {
  const c = commandFor(args);
  return spawn(c.file, c.args, { ...opts, windowsHide: true, windowsVerbatimArguments: c.verbatim });
}

function execClaude(args, opts, cb) {
  let c;
  try { c = commandFor(args); } catch (e) { setImmediate(() => cb(e, '', '')); return null; }
  return execFile(c.file, c.args, { ...opts, windowsHide: true, windowsVerbatimArguments: c.verbatim }, cb);
}

/** True when multi-line arguments (or ones containing %) can't be passed safely (cmd.exe fallback). */
function argsMustBeSingleLine() {
  const l = resolveLauncher();
  return !!(l && l.viaCmd);
}

module.exports = { resolveLauncher, commandFor, spawnClaude, execClaude, argsMustBeSingleLine, NotInstalledError, findOnPath, escapeCmdArg, unsafeForCmd, parseCmdShim, fallbackDirs, isFile };
