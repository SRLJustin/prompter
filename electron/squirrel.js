'use strict';
// Squirrel.Windows install/update/uninstall events.
//
// The Windows installer (Electron Forge's Squirrel maker) runs the app with --squirrel-* flags
// at install, update and uninstall time. The app must create or remove its shortcuts through
// Update.exe and quit straight away; otherwise the installer launches a full window mid-install.
// Same job as the electron-squirrel-startup package, without the dependency.

const { spawn } = require('child_process');
const path = require('path');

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
      run(['--createShortcut', exeName]);
      return true;
    case '--squirrel-uninstall':
      run(['--removeShortcut', exeName]);
      return true;
    case '--squirrel-obsolete':
      app.quit();
      return true;
    default:
      // --squirrel-firstrun is a normal launch right after install.
      return false;
  }
}

module.exports = { handleSquirrelEvent };
