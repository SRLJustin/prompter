'use strict';
// Bridge between the Prompter UI and the desktop shell. Runs sandboxed with context isolation:
// the page gets a small, fixed API on window.prompter and never sees ipcRenderer itself.
// Everything here is also re-validated in the main process.

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

// The back end's API (src/server/routes.js), in the main process. api() answers
// { status, json } for JSON ({ status, jsonText } for a large one, still to be parsed) or
// { status, text, type } for anything else.
function api(method, path, body) {
  return invoke('prompter:api', String(method || ''), String(path || ''), body == null ? null : body);
}
// The former Server-Sent Events streams (chat runs, terminals, MCP UI events). Each stream gets
// an id chosen here, so no message can arrive before its listener exists. Ids carry this page
// load's nonce, announced first, so the main process can drop streams a previous page left.
const streams = new Map(); // id -> { onData, onEnd }
const PAGE = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
let streamSeq = 0;
ipcRenderer.send('prompter:stream-page', PAGE);
ipcRenderer.on('prompter:stream', (_event, msg) => {
  const s = msg && streams.get(msg.id);
  if (!s) return;
  if (msg.end) { streams.delete(msg.id); s.onEnd(msg.error || null); return; }
  // Several events at once: each in its turn, as long as the page has not closed the stream.
  if (Array.isArray(msg.batch)) { for (const d of msg.batch) { if (streams.get(msg.id) !== s) return; s.onData(String(d)); } return; }
  s.onData(String(msg.data));
});
function stream(path, onData, onEnd) {
  if (typeof onData !== 'function') throw new TypeError('onData must be a function');
  const id = `${PAGE}-${++streamSeq}`;
  streams.set(id, { onData, onEnd: typeof onEnd === 'function' ? onEnd : () => {} });
  ipcRenderer.send('prompter:stream-open', id, String(path || ''));
  return function close() {
    if (!streams.delete(id)) return;
    ipcRenderer.send('prompter:stream-close', id);
  };
}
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

// Menu items cross the bridge as plain data only (functions can't, and main re-validates).
function plainItems(items, depth = 0) {
  if (!Array.isArray(items) || depth > 3) return [];
  return items.slice(0, 80).map(i => ({
    id: String((i && i.id) || ''), type: String((i && i.type) || 'normal'), label: String((i && i.label) || ''),
    enabled: !(i && i.enabled === false), checked: !!(i && i.checked), accel: i && i.accel ? String(i.accel) : undefined,
    submenu: i && Array.isArray(i.submenu) ? plainItems(i.submenu, depth + 1) : undefined,
  }));
}

contextBridge.exposeInMainWorld('prompter', {
  desktop: true,
  dictation: (op, id, pcm) => invoke('prompter:dictation', op, id, pcm),
  platform: process.platform,
  /** One API call: api('GET' | 'POST', '/api/...', body?) -> { status, json } or { status, text, type }. */
  api,
  /** Open an event stream ('/api/run/<id>', '/api/term/<id>/stream', '/api/mcp/events'); returns close(). */
  stream,
  /** @returns {Promise<{ name, version, electron, chrome, platform, arch, dataDir }>} */
  appInfo: () => invoke('prompter:app-info'),
  /** Open a folder in Finder / Explorer / the file manager. Directories only. */
  openFolder: dir => invoke('prompter:open-folder', String(dir || '')),
  /** Open an http(s) or mailto link in the system browser / mail app. */
  openExternal: url => invoke('prompter:open-external', String(url || '')),
  /** Match the native window background and title bar to the Theme and Mode settings. */
  setTheme: a => invoke('prompter:theme', { theme: String((a && a.theme) || ''), mode: String((a && a.mode) || '') }),
  /** What the native menus say about providers: the open chat's assistant name, and each enabled provider's documentation link. */
  setProviderInfo: o => invoke('prompter:provider-info', { assistant: String((o && o.assistant) || ''), docs: Array.isArray(o && o.docs) ? o.docs.slice(0, 20).map(d => ({ label: String((d && d.label) || ''), url: String((d && d.url) || '') })) : [] }),
  /** Menu commands (toggle-terminal, new-terminal, toggle-browser, check-updates) sent by the app menu. */
  onCommand,

  menu: {
    /** Show items as a native menu at {x, y} (CSS px); resolves with the chosen id or null. */
    popup: (items, pos) => invoke('prompter:menu-popup', plainItems(items), { x: +(pos && pos.x) || 0, y: +(pos && pos.y) || 0 }),
    /** Extra items for the focused field's native edit menu; fieldId null clears them. */
    setEditableExtras: (fieldId, items) => invoke('prompter:menu-extras', fieldId == null ? null : String(fieldId), plainItems(items)),
    /** An editable-field extra was chosen: cb({ fieldId, itemId }). */
    onInvoke: cb => subscribe('prompter:ctxmenu-invoke', cb),
  },
  /** Developer builds (or with the developer-items pref): open DevTools at a point. */
  inspect: (x, y) => invoke('prompter:inspect', +x || 0, +y || 0),
  clipboard: {
    readText: () => invoke('prompter:clipboard', 'readText'),
    writeText: text => invoke('prompter:clipboard', 'writeText', String(text ?? '')),
    write: ({ text, html } = {}) => invoke('prompter:clipboard', 'write', { text: String(text ?? ''), html: String(html ?? '') }),
    writeImage: dataUrl => invoke('prompter:clipboard', 'writeImage', String(dataUrl || '')),
  },
  shell: {
    openExternal: url => invoke('prompter:shell', 'openExternal', String(url || '')),
    /** Open a file or folder with its default app. Executables are refused. */
    openPath: p => invoke('prompter:shell', 'openPath', String(p || '')),
    showItemInFolder: p => invoke('prompter:shell', 'showItemInFolder', String(p || '')),
  },
  dialog: {
    openFile: (o = {}) => invoke('prompter:dialog', 'openFile', { defaultPath: o.defaultPath ? String(o.defaultPath) : undefined, multi: !!o.multi }),
    openFolder: (o = {}) => invoke('prompter:dialog', 'openFolder', { defaultPath: o.defaultPath ? String(o.defaultPath) : undefined }),
    /** Save text through a save dialog; resolves with the chosen path or null. */
    saveText: (o = {}) => invoke('prompter:dialog', 'saveText', { defaultPath: o.defaultPath ? String(o.defaultPath) : undefined, content: String(o.content ?? ''), filters: Array.isArray(o.filters) ? o.filters.map(f => ({ name: String(f.name || ''), extensions: (f.extensions || []).map(String) })) : undefined }),
  },

  attachments: {
    /** Save a pasted/dropped File into Prompter's attachments folder -> { path, name, size }. */
    save: async file => {
      let fromPath = '';
      try { fromPath = webUtils.getPathForFile(file) || ''; } catch {}
      const o = { name: String(file.name || ''), type: String(file.type || '') };
      if (fromPath) return invoke('prompter:attach', 'save', { ...o, fromPath });
      return invoke('prompter:attach', 'save', { ...o, bytes: new Uint8Array(await file.arrayBuffer()) });
    },
    /** An attached image's bytes for a thumbnail -> { type, bytes } or null. */
    preview: p => invoke('prompter:attach', 'preview', { path: String(p || '') }),
    /** A local image or video an agent mentioned -> { type, path, bytes } or null (not media, missing, too big). */
    media: (p, cwd) => invoke('prompter:attach', 'media', { path: String(p || ''), cwd: cwd ? String(cwd) : '' }),
  },

  browser: {
    list: () => browser('list'),
    // The chat whose tabs show; `from`: that scope's tabs come along (a new chat that got its id).
    setScope: (id, from) => browser('scope', String(id || ''), from == null ? null : { from: String(from) }),
    open: (url, o) => browser('open', String(url || ''), { background: !!(o && o.background) }),
    duplicate: id => browser('duplicate', String(id)),
    reopenClosed: () => browser('reopen'),
    closeOthers: id => browser('closeOthers', String(id)),
    closeRight: id => browser('closeRight', String(id)),
    hardReload: id => browser('hardReload', String(id)),
    setMuted: (id, on) => browser('mute', String(id), !!on),
    print: id => browser('print', String(id)),
    savePage: id => browser('savePage', String(id)),
    toggleDevTools: id => browser('devtools', String(id)),
    /** { index, entries: [{ url, title }] } for back/forward history menus. */
    history: id => browser('history', String(id)),
    goToIndex: (id, i) => browser('goTo', String(id), Number(i)),
    /** "Ask <assistant> about..." from a page's own context menu: cb({ text, url, title }). */
    onAsk: cb => subscribe('prompter:browser-ask', cb),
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

  /** Self-updater (docs/UPDATES.md). Every call resolves with the updater's public state. */
  updates: {
    state: () => invoke('prompter:updates', 'state'),
    check: () => invoke('prompter:updates', 'check'),
    install: () => invoke('prompter:updates', 'install'),
    releaseNotes: () => invoke('prompter:updates', 'notes'),
    dismiss: () => invoke('prompter:updates', 'dismiss'),
    setPrefs: p => invoke('prompter:updates', 'prefs', { channel: p && p.channel != null ? String(p.channel) : undefined, autoCheck: p && p.autoCheck != null ? !!p.autoCheck : undefined, autoInstall: p && p.autoInstall != null ? !!p.autoInstall : undefined }),
    restart: () => invoke('prompter:updates', 'restart'),
    /** Saved encrypted in the data dir; never readable back. */
    setToken: t => invoke('prompter:updates', 'setToken', String(t || '')),
    clearToken: () => invoke('prompter:updates', 'clearToken'),
    onState: cb => subscribe('prompter:update-state', cb),
  },

  terminal: {
    toggle: () => runCommand('toggle-terminal'),
    newTab: () => runCommand('new-terminal'),
  },
});
