'use strict';
// Pseudo-terminals for the interactive CLI view.
//
// Always node-pty (bundled and rebuilt for Electron; ConPTY on Windows).
//
// Interface: spawnPty({ file, args, verbatim, cwd, env, cols, rows }) ->
//   { onData(cb(Buffer)), onExit(cb(code)), write(str), resize(cols, rows), kill(), pid, process? }

let nodePty = null, nodePtyError = null;
// node-pty's Windows kill() forks conpty_console_list_agent with child_process.fork, which
// Electron refuses while the RunAsNode fuse is off (an unhandled rejection, and the shell's
// child processes are left running). Route exactly that fork to an Electron utility process.
if (process.platform === 'win32' && process.versions.electron) {
  const cp = require('child_process');
  const origFork = cp.fork;
  cp.fork = function (modulePath, args, opts) {
    if (typeof modulePath === 'string' && /conpty_console_list_agent(\.js)?$/.test(modulePath)) {
      const { utilityProcess } = require('electron');
      const child = utilityProcess.fork(require.resolve('./conpty-list-agent'), (args || []).map(String), { stdio: 'ignore' });
      const agent = { on: (ev, cb) => { child.on(ev, cb); return agent; }, kill: () => child.kill() };
      return agent;
    }
    return origFork.apply(this, arguments);
  };
}
try { nodePty = require('node-pty'); } catch (e) { nodePty = null; nodePtyError = e; }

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

function ptyBackend() { return nodePty ? 'node-pty' : null; }

function spawnPty(opts) {
  if (nodePty) return viaNodePty(opts);
  throw new Error(`Terminals need node-pty, which failed to load (${nodePtyError && nodePtyError.message}). Run \`npm run rebuild\` and restart.`);
}

module.exports = { spawnPty, ptyBackend };
