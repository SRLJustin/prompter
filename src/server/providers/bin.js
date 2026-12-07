'use strict';
// Finding a user-installed command and passing arguments to it safely, for every CLI provider
// (./cli.js, ./claude/bin.js) and the installer (../install.js).
//
// GUI apps on macOS start with a minimal PATH, so the common install locations are looked in too.
// Windows: npm installs a .cmd shim; Node refuses to spawn .cmd files without a shell
// (CVE-2024-27980), so the shim is read to find its JS entry point and that is run with `node`.
// If the shim can't be parsed the caller falls back to cmd.exe with cross-spawn style escaping.

const fs = require('fs');
const os = require('os');
const path = require('path');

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
  const dirs = [path.join(home, '.local', 'bin'), path.join(home, '.npm-global', 'bin')];
  if (IS_WIN) {
    if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
  } else {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin');
  }
  return dirs;
}

// npm cmd shims end with something like: "%dp0%\node_modules\<package>\cli.js" %*
// Newer packages may point the shim at a native binary (...\bin\<name>.exe); that is run directly.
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

module.exports = { findOnPath, escapeCmdArg, unsafeForCmd, parseCmdShim, fallbackDirs, isFile, META };
