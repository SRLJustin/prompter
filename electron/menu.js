'use strict';
// Application menu: the standard Edit/View/Window menus plus Prompter's pane toggles and help links.
//
// Pane shortcuts are handled by the page itself (so they work the same in web mode); the menu
// items show the accelerator but don't register it, to avoid firing twice.

const { app, Menu, shell } = require('electron');

const REPO = 'https://github.com/roe69/prompter';

function buildMenu({ send, openDataDir, checkForUpdates }) {
  const isMac = process.platform === 'darwin';
  const cmd = (label, accelerator, name) => ({ label, accelerator, registerAccelerator: false, click: () => send(name) });

  const updates = checkForUpdates ? [{ label: 'Check for Updates...', click: () => checkForUpdates() }] : [];

  const template = [
    // macOS: the standard app menu, with Check for Updates under About as Mac apps put it.
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about' }, ...updates, { type: 'separator' },
        { role: 'services' }, { type: 'separator' },
        { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' },
        { role: 'quit' },
      ],
    }] : []),
    {
      label: 'File',
      submenu: [
        cmd('New Terminal Tab', 'CmdOrCtrl+Shift+`', 'new-terminal'),
        { label: 'Open Data Folder', click: openDataDir },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        cmd('Terminal Pane', 'CmdOrCtrl+J', 'toggle-terminal'),
        cmd('Browser Pane', 'CmdOrCtrl+Shift+B', 'toggle-browser'),
        cmd('Right Sidebar', 'CmdOrCtrl+Alt+B', 'toggle-right-sidebar'),
        { type: 'separator' },
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        { label: 'Prompter on GitHub', click: () => shell.openExternal(REPO) },
        { label: 'Report an Issue', click: () => shell.openExternal(`${REPO}/issues`) },
        { label: 'Add a Provider (Contributing)', click: () => shell.openExternal(`${REPO}/blob/main/CONTRIBUTING.md`) },
        { type: 'separator' },
        { label: 'Claude Code Documentation', click: () => shell.openExternal('https://docs.claude.com/en/docs/claude-code/overview') },
        ...(isMac ? [] : [{ type: 'separator' }, ...updates, { label: `About ${app.name}`, click: () => app.showAboutPanel() }]),
      ],
    },
  ];
  return Menu.buildFromTemplate(template);
}

module.exports = { buildMenu };
