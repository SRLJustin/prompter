'use strict';
// System tray / status-area icon: show or hide the window, start a new session, check for
// updates, quit. Linux shows it through the desktop's StatusNotifier/AppIndicator host;
// Windows in the notification area; macOS in the menu bar (template-free colour icon).

const path = require('path');
const fs = require('fs');
const { Tray, Menu, nativeImage } = require('electron');

function trayImage(root) {
  const file = path.join(root, 'build', 'icon.png');
  if (!fs.existsSync(file)) return null;
  const img = nativeImage.createFromPath(file);
  if (img.isEmpty()) return null;
  // Status areas expect small icons; give HiDPI hosts a 2x representation.
  const size = process.platform === 'darwin' ? 18 : process.platform === 'win32' ? 16 : 22;
  return img.resize({ width: size, height: size, quality: 'best' });
}

/**
 * @param {{ root: string, appName: string, getWindow: () => Electron.BrowserWindow|null,
 *           showWindow: () => void, send: (name: string) => void, quit: () => void }} opts
 */
function createTray({ root, appName, getWindow, showWindow, send, quit }) {
  const image = trayImage(root);
  if (!image) return null;
  let tray;
  try { tray = new Tray(image); } catch { return null; } // no status-area host on this desktop
  tray.setToolTip(appName);

  const toggle = () => {
    const win = getWindow();
    if (win && !win.isDestroyed() && win.isVisible() && win.isFocused()) win.hide();
    else showWindow();
  };
  const menu = Menu.buildFromTemplate([
    { label: `Show ${appName}`, click: showWindow },
    { label: 'New Session', click: () => { showWindow(); send('new-session'); } },
    { label: 'Check for Updates...', click: () => { showWindow(); send('check-updates'); } },
    { type: 'separator' },
    { label: `Quit ${appName}`, click: quit },
  ]);
  tray.setContextMenu(menu);
  // Linux AppIndicator hosts only show the menu; Windows/macOS also deliver clicks.
  tray.on('click', toggle);
  return tray;
}

module.exports = { createTray };
