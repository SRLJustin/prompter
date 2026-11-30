'use strict';
// Pseudo-terminals for the interactive CLI view.
//
// The desktop app always uses node-pty (bundled and rebuilt for Electron; ConPTY on Windows).
// Headless web mode prefers node-pty too, and on macOS/Linux falls back to ptybridge.py
// (python3's pty module), so `npm run web` works without native modules.
//
// Interface: spawnPty({ file, args, verbatim, cwd, env, cols, rows }) ->
//   { onData(cb(Buffer)), onExit(cb(code)), write(str), resize(cols, rows), kill(), pid, process? }

const path = require('path');
const { spawn } = require('child_process');
const { stopProcess } = require('./proc');

const IN_ELECTRON = !!process.versions.electron;
let nodePty = null, nodePtyError = null;
try { nodePty = require('node-pty'); } catch (e) { nodePty = null; nodePtyError = e; }

const BRIDGE = path.join(__dirname, 'ptybridge.py');

function viaNodePty({ file, args, verbatim, cwd, env, cols, rows }) {
  // On Windows a pre-quoted command line (cmd.exe fallback) must be passed as one string.
  const argv = verbatim && process.platform === 'win32' ? args.join(' ') : args;
  const p = nodePty.spawn(file, argv, { name: 'xterm-256color', cols, rows, cwd, env, useConpty: true });
  return {
    pid: p.pid,
    // Foreground program name (POSIX); on Windows node-pty reports the shell.
    get process() { try { return p.process; } catch { return null; } },
    onData: cb => p.onData(d => cb(Buffer.from(d, 'utf8'))),
    onExit: cb => p.onExit(e => cb(e.exitCode)),
    write: d => p.write(d),
    resize: (c, r) => { try { p.resize(c, r); } catch {} },
    kill: () => { try { p.kill(); } catch {} },
  };
}

function viaPython({ file, args, cwd, env, cols, rows }) {
  const proc = spawn('python3', ['-I', BRIDGE, String(cols), String(rows), file, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  const dataCbs = [], exitCbs = [];
  proc.stdout.on('data', c => dataCbs.forEach(cb => cb(c)));
  proc.stderr.on('data', c => dataCbs.forEach(cb => cb(Buffer.from('\r\n[pty bridge] ' + c.toString()))));
  proc.on('error', e => dataCbs.forEach(cb => cb(Buffer.from(`\r\n[pty bridge] ${e.message}. Install python3, or use the desktop app.\r\n`))));
  proc.on('close', code => exitCbs.forEach(cb => cb(code)));
  proc.stdin.on('error', () => {});
  proc.stdio[3].on('error', () => {});
  return {
    pid: proc.pid,
    onData: cb => dataCbs.push(cb),
    onExit: cb => exitCbs.push(cb),
    write: d => { try { proc.stdin.write(d); } catch {} },
    resize: (c, r) => { try { proc.stdio[3].write(`${c} ${r}\n`); } catch {} },
    kill: () => stopProcess(proc),
  };
}

function ptyBackend() {
  if (nodePty) return 'node-pty';
  if (process.platform !== 'win32' && !IN_ELECTRON) return 'python';
  return null;
}

function spawnPty(opts) {
  if (nodePty) return viaNodePty(opts);
  if (process.platform !== 'win32' && !IN_ELECTRON) return viaPython(opts);
  if (IN_ELECTRON) throw new Error(`Terminals need node-pty, which failed to load (${nodePtyError && nodePtyError.message}). Run \`npm run rebuild\` and restart.`);
  throw new Error('Terminal needs node-pty on Windows. Use the desktop app, or run `npm install node-pty`.');
}

module.exports = { spawnPty, ptyBackend };
