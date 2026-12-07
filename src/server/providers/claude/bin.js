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

const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
// Looking a command up and the cmd.exe handling are the same for every CLI: ../bin.js.
const { findOnPath, escapeCmdArg, unsafeForCmd, parseCmdShim, fallbackDirs: commonDirs, isFile, META } = require('../bin');

const IS_WIN = process.platform === 'win32';
// The CLI's own installer may put it in ~/.claude/local.
function fallbackDirs() { const d = commonDirs(); d.splice(1, 0, path.join(os.homedir(), '.claude', 'local')); return d; }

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
