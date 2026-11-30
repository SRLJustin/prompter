'use strict';
// Bridge between the Prompter UI and the desktop shell. Runs sandboxed with context isolation:
// the page gets a small, fixed API on window.prompter and never sees ipcRenderer itself.
// Everything here is also re-validated in the main process.

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);
const browser = (op, ...args) => invoke('prompter:browser', op, ...args);

function subscribe(channel, cb) {
  if (typeof cb !== 'function') return () => {};
  const handler = (_event, payload) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

// Menu commands arrive over IPC; the terminal controls below dispatch the same commands locally.
const commandListeners = new Set();
ipcRenderer.on('prompter:command', (_event, name) => { for (const cb of commandListeners) cb(name); });
function onCommand(cb) {
  if (typeof cb !== 'function') return () => {};
  commandListeners.add(cb);
  return () => commandListeners.delete(cb);
}
const runCommand = name => { for (const cb of commandListeners) cb(name); };

contextBridge.exposeInMainWorld('prompter', {
  desktop: true,
  platform: process.platform,
  /** @returns {Promise<{ name, version, electron, chrome, platform, arch, dataDir }>} */
  appInfo: () => invoke('prompter:app-info'),
  /** Open a folder in Finder / Explorer / the file manager. Directories only. */
  openFolder: dir => invoke('prompter:open-folder', String(dir || '')),
  /** Open an http(s) or mailto link in the system browser / mail app. */
  openExternal: url => invoke('prompter:open-external', String(url || '')),
  /** Menu commands (toggle-terminal, new-terminal, toggle-browser) sent by the app menu. */
  onCommand,

  browser: {
    list: () => browser('list'),
    open: url => browser('open', String(url || '')),
    navigate: (id, url) => browser('navigate', String(id), String(url || '')),
    back: id => browser('back', String(id)),
    forward: id => browser('forward', String(id)),
    reload: id => browser('reload', String(id)),
    stop: id => browser('stop', String(id)),
    select: id => browser('select', String(id)),
    close: id => browser('close', String(id)),
    external: id => browser('external', String(id)),
    /** Where the pane's page area is, in CSS pixels of the app window. */
    setLayout: layout => browser('layout', layout && typeof layout === 'object' ? {
      open: !!layout.open, visible: !!layout.visible,
      rect: layout.rect ? { x: +layout.rect.x || 0, y: +layout.rect.y || 0, width: +layout.rect.width || 0, height: +layout.rect.height || 0 } : null,
    } : null),
    /** Tab list updates: { tabs: [{ id, url, title, loading, canGoBack, canGoForward }], activeId, reveal } */
    onState: cb => subscribe('prompter:browser-state', cb),
  },

  terminal: {
    toggle: () => runCommand('toggle-terminal'),
    newTab: () => runCommand('new-terminal'),
  },
});
