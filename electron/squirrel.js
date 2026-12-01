'use strict';
// Squirrel.Windows install/update/uninstall events.
//
// The Windows installer (Electron Forge's Squirrel maker) runs the app with --squirrel-* flags
// at install, update and uninstall time. The app must create or remove its shortcuts through
// Update.exe and quit straight away; otherwise the installer launches a full window mid-install.
// Same job as the electron-squirrel-startup package, without the dependency.
//
// Install and update also write %LOCALAPPDATA%\Prompter\prompter-mcp.cmd: a version-free way to
// start `prompter --mcp` for MCP clients (docs/MCP.md). The Prompter.exe next to it is Squirrel's
// launcher stub, which starts the app and exits at once, so it can't carry stdio; the real exe is
// in app-x.y.z\, a folder that changes with every update. The shim names the current one.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const SHIM_NAME = 'prompter-mcp.cmd';

/** The Squirrel root (...\Prompter) when this exe runs from ...\Prompter\app-x.y.z\, else null. */
function squirrelRoot(execPath = process.execPath) {
  const dir = path.dirname(execPath);
  const root = path.dirname(dir);
  if (!/^app-\d+\.\d+\.\d+/.test(path.basename(dir))) return null;
  return fs.existsSync(path.join(root, 'Update.exe')) ? root : null;
}

/** The shim's text: run this version's exe with --mcp, wait for it, pass stdio and the exit code on. */
function mcpShimText(execPath = process.execPath) {
  const w = path.win32;
  const rel = w.join(w.basename(w.dirname(execPath)), w.basename(execPath));
  return [
    '@echo off',
    'rem Prompter built-in MCP server over stdio (prompter --mcp). Written by Prompter at install',
    'rem and update, so it always runs the installed version. MCP clients: cmd /c <this file>.',
    `"%~dp0${rel}" --mcp %*`,
    'exit /b %ERRORLEVEL%',
    '',
  ].join('\r\n');
}

/** Write (or refresh) the shim. Returns its path, or null when this is not a Squirrel install. */
function writeMcpShim(execPath = process.execPath) {
  if (process.platform !== 'win32') return null;
  const root = squirrelRoot(execPath);
  if (!root) return null;
  const file = path.join(root, SHIM_NAME);
  const text = mcpShimText(execPath);
  try {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return file;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
    return file;
  } catch { return null; }
}

/** @returns {boolean} true when this launch was a Squirrel event and the app is quitting. */
function handleSquirrelEvent(app) {
  if (process.platform !== 'win32') return false;
  const cmd = process.argv[1];
  if (!cmd || !cmd.startsWith('--squirrel-')) return false;

  const updateExe = path.resolve(path.dirname(process.execPath), '..', 'Update.exe');
  const exeName = path.basename(process.execPath);
  const run = args => {
    try { spawn(updateExe, args, { detached: true }).on('close', () => app.quit()).on('error', () => app.quit()); }
    catch { app.quit(); }
  };

  switch (cmd) {
    case '--squirrel-install':
    case '--squirrel-updated':
      writeMcpShim();
      run(['--createShortcut', exeName]);
      return true;
    case '--squirrel-uninstall': {
      const root = squirrelRoot();
      if (root) { try { fs.unlinkSync(path.join(root, SHIM_NAME)); } catch {} }
      run(['--removeShortcut', exeName]);
      return true;
    }
    case '--squirrel-obsolete':
      app.quit();
      return true;
    default:
      // --squirrel-firstrun is a normal launch right after install.
      return false;
  }
}

module.exports = { handleSquirrelEvent, writeMcpShim, mcpShimText, squirrelRoot, SHIM_NAME };
