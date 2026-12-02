'use strict';
// `prompter --agent-turn`: one chat turn of Prompter's built-in agent (src/server/agent/turn.js),
// the agent behind the API providers (OpenAI, DeepSeek, Ollama...). The packaged app can't run a
// script with Electron's node mode (the RunAsNode fuse is off), so the turn process is this same
// executable started with a flag, the way `prompter --mcp` is. No window, no profile, no GPU.

const fs = require('fs');
const os = require('os');
const path = require('path');

/** Entry point from electron/main.js when started with --agent-turn. */
function runFromElectron(app) {
  // Keep Chromium's profile files out of the real data dir (and away from the running app).
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-agent-'));
  app.setPath('userData', scratch);
  app.setPath('sessionData', scratch);
  if (app.dock) app.dock.hide();
  app.disableHardwareAcceleration();
  if (process.platform === 'linux') app.commandLine.appendSwitch('ozone-platform', 'headless');
  app.on('window-all-closed', () => {});
  const cleanup = () => { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch {} };
  // Electron's main process on Windows is a GUI-subsystem program: process.stdin there does not
  // reliably deliver data from a pipe or file. Read the inherited handle directly instead.
  const input = process.platform === 'win32' ? fs.createReadStream(null, { fd: 0, autoClose: false }) : process.stdin;
  const { main } = require('../src/server/agent/turn');
  const turn = main({ input, exit: code => { cleanup(); app.exit(code); } });
  // Stop (SIGINT to the process group) may reach Chromium's own handler first, which quits the
  // app: turn that into the agent's own orderly stop, so the turn still writes its last line.
  let asked = false;
  app.on('before-quit', e => { if (asked) return; asked = true; e.preventDefault(); turn.abort(); });
}

module.exports = { runFromElectron };
