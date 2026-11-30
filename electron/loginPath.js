'use strict';
// GUI apps on macOS (and Linux desktop launchers) start with a minimal PATH, not the one the
// user's terminal has. The agent CLI and the tools it runs (git, node, package managers) live
// on that terminal PATH, so ask the user's login shell for it once at startup and merge it in.

const { execFile } = require('child_process');
const path = require('path');

const MARK = '__PROMPTER_PATH__';

function importLoginPath(timeoutMs = 4000) {
  if (process.platform === 'win32') return Promise.resolve(false);
  const shell = process.env.SHELL && path.isAbsolute(process.env.SHELL) ? process.env.SHELL : (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
  return new Promise(resolve => {
    let settled = false;
    const finish = v => { if (!settled) { settled = true; clearTimeout(guard); resolve(v); } };
    // -i -l: read the same startup files an interactive terminal does. Markers fence off any
    // banner text those files print. Interactive shells ignore SIGTERM, so the timeout has to
    // use SIGKILL, and a separate guard makes sure startup never waits on a stuck rc file.
    let child;
    const guard = setTimeout(() => { try { child && child.kill('SIGKILL'); } catch {} finish(false); }, timeoutMs + 500);
    child = execFile(shell, ['-ilc', `printf '%s%s%s' '${MARK}' "$PATH" '${MARK}'`], { timeout: timeoutMs, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TERM: 'dumb' } }, (err, stdout) => {
      const m = !err && String(stdout).split(MARK);
      if (!m || m.length < 3 || !m[1]) return finish(false);
      const have = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
      const merged = [...new Set([...m[1].split(path.delimiter).filter(Boolean), ...have])];
      process.env.PATH = merged.join(path.delimiter);
      finish(true);
    });
  });
}

module.exports = { importLoginPath };
