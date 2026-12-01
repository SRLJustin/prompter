'use strict';
// In-app browser pane: tabs of WebContentsViews laid over the right-hand pane of the app window.
//
// The renderer draws the tab strip and URL bar and tells us where the page area is (setLayout);
// we own the actual web contents. Pages run in their own session partition, sandboxed, with no
// preload and no Node, so a site opened here can't reach Prompter's UI, cookies or server token.

const { WebContentsView, Menu, clipboard, dialog, session, shell } = require('electron');
const crypto = require('crypto');
const { editSection } = require('./contextMenu');

const PARTITION = 'persist:prompter-browser';
const MAX_TABS = 30;
const MAX_CLOSED = 20;
const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen']);

function isWebUrl(u) {
  try { const p = new URL(u).protocol; return p === 'http:' || p === 'https:'; } catch { return false; }
}
const isPaneUrl = u => u === 'about:blank' || isWebUrl(u);

/** Loopback dev servers (localhost:3000, 127.0.0.1:5173, *.localhost) belong in the pane. */
function isLocalDevUrl(u) {
  try {
    const { protocol, hostname } = new URL(u);
    if (protocol !== 'http:' && protocol !== 'https:') return false;
    const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0.0.0.0' || /^127\./.test(h);
  } catch { return false; }
}

let partitionReady = false;
function preparePartition() {
  if (partitionReady) return;
  partitionReady = true;
  const ses = session.fromPartition(PARTITION);
  ses.setPermissionRequestHandler((_wc, permission, cb) => cb(ALLOWED_PERMISSIONS.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission));
}

/**
 * @param {{ window: import('electron').BrowserWindow, isAppUrl: (url:string) => boolean, prefs?: () => object, devAllowed?: () => boolean }} o
 *   isAppUrl: true for Prompter's own server, which must never load inside the pane (the pane's
 *   session has no token, and keeping them apart is the point).
 *   prefs: Prompter prefs (search engine for "Search the web"). devAllowed: show Inspect items.
 */
function createBrowserPane({ window, isAppUrl, prefs = () => ({}), devAllowed = () => false }) {
  preparePartition();
  const tabs = new Map(); // id -> { id, view }
  let activeId = null;
  let layout = { open: false, visible: false, rect: null };
  let attached = null; // the view currently added to the window
  const closed = []; // recently closed tab URLs, newest last (Reopen closed tab)

  const wcOf = t => t.view.webContents;
  const host = () => window.webContents;

  function snapshot(reveal = false) {
    return {
      reveal,
      activeId,
      closedCount: closed.length,
      tabs: [...tabs.values()].map(t => {
        const wc = wcOf(t);
        return {
          id: t.id, url: wc.getURL() || t.pendingUrl || '', title: wc.getTitle() || '', loading: wc.isLoading(),
          canGoBack: wc.navigationHistory.canGoBack(), canGoForward: wc.navigationHistory.canGoForward(),
          audible: wc.isCurrentlyAudible(), muted: wc.isAudioMuted(),
        };
      }),
    };
  }

  let pushTimer = null;
  function push(reveal = false) {
    if (window.isDestroyed()) return;
    // Navigation fires several events in a row; coalesce them, except reveals which must not wait.
    if (reveal) { clearTimeout(pushTimer); pushTimer = null; host().send('prompter:browser-state', snapshot(true)); return; }
    if (pushTimer) return;
    pushTimer = setTimeout(() => { pushTimer = null; if (!window.isDestroyed()) host().send('prompter:browser-state', snapshot(false)); }, 30);
  }

  function place() {
    if (window.isDestroyed()) return;
    const t = tabs.get(activeId);
    const want = layout.open && layout.visible && layout.rect && t ? t.view : null;
    if (attached && attached !== want) { try { window.contentView.removeChildView(attached); } catch {} attached = null; }
    if (!want) return;
    // The renderer reports CSS pixels; views are positioned in window DIPs. They differ by the
    // app window's zoom level.
    const z = host().getZoomFactor() || 1;
    const r = layout.rect;
    want.setBounds({ x: Math.round(r.x * z), y: Math.round(r.y * z), width: Math.max(0, Math.round(r.width * z)), height: Math.max(0, Math.round(r.height * z)) });
    if (attached !== want) { window.contentView.addChildView(want); attached = want; }
  }

  function create(url) {
    const id = crypto.randomUUID();
    const view = new WebContentsView({
      webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, spellcheck: true },
    });
    const t = { id, view, pendingUrl: url };
    tabs.set(id, t);
    const wc = view.webContents;
    for (const ev of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-fail-load']) wc.on(ev, () => push());
    // Popups and target=_blank links become new tabs in the pane (web URLs only).
    // Electron has no popup blocker, so cap the tab count: a page looping on window.open must
    // not be able to exhaust memory.
    wc.setWindowOpenHandler(({ url: next }) => {
      if (isPaneUrl(next) && !isAppUrl(next) && tabs.size < MAX_TABS) setImmediate(() => open(next));
      return { action: 'deny' };
    });
    wc.on('will-navigate', (e, next) => { if (!isPaneUrl(next) || isAppUrl(next)) e.preventDefault(); });
    wc.on('will-redirect', (e, next) => { if (!isPaneUrl(next) || isAppUrl(next)) e.preventDefault(); });
    wc.on('render-process-gone', () => push());
    wc.on('audio-state-changed', () => push());
    wc.on('context-menu', (_e, p) => pageMenu(t, p));
    wc.loadURL(url).catch(() => {}); // failures show as an error page / did-fail-load
    return t;
  }

  function open(url, { background = false } = {}) {
    if (!isPaneUrl(url)) throw new Error('Only http(s) pages can open in the browser pane');
    if (tabs.size >= MAX_TABS) throw new Error(`The browser pane holds at most ${MAX_TABS} tabs; close some first`);
    if (isAppUrl(url)) throw new Error("Prompter's own address can't open in the browser pane");
    const t = create(url);
    if (!background || !activeId) activeId = t.id;
    place();
    push(!background);
    return t.id;
  }

  function searchUrl(q) {
    const base = String(prefs().searchEngineUrl || 'https://duckduckgo.com/?q=');
    return isWebUrl(base) ? base + encodeURIComponent(String(q).slice(0, 500)) : null;
  }
  const ask = payload => { if (!window.isDestroyed()) host().send('prompter:browser-ask', payload); };
  const short = (s, n = 28) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '...' : s; };
  const sep = { type: 'separator' };
  const tryOpen = (url, o) => { try { open(url, o); } catch {} };

  // Right-click inside a page: built natively from Chromium's params, Chrome's section order.
  // Only http(s)/mailto leave the app; other schemes from page content are never opened.
  function pageMenu(t, p) {
    const wc = wcOf(t);
    const sections = [];
    const link = p.linkURL;
    if (link) {
      const web = isWebUrl(link), mail = /^mailto:/i.test(link);
      sections.push([
        ...(web ? [{ label: 'Open link in new tab', click: () => tryOpen(link) }, { label: 'Open link in background tab', click: () => tryOpen(link, { background: true }) }] : []),
        ...(web || mail ? [{ label: 'Open link in default browser', click: () => shell.openExternal(link) }] : []),
        sep,
        { label: 'Copy link address', click: () => clipboard.writeText(link) },
        ...(p.linkText && p.linkText !== link ? [{ label: 'Copy link text', click: () => clipboard.writeText(p.linkText) }] : []),
        { label: 'Ask Claude about link', click: () => ask({ text: `[${p.linkText || link}](${link})`, url: wc.getURL(), title: wc.getTitle() }) },
      ]);
    }
    if (p.mediaType === 'image' && p.srcURL) {
      const web = isWebUrl(p.srcURL);
      sections.push([
        ...(web ? [{ label: 'Open image in new tab', click: () => tryOpen(p.srcURL) }] : []),
        { label: 'Save image as...', click: () => wc.downloadURL(p.srcURL) },
        { label: 'Copy image', click: () => wc.copyImageAt(p.x, p.y) },
        ...(web ? [{ label: 'Copy image address', click: () => clipboard.writeText(p.srcURL) }] : []),
      ]);
    } else if ((p.mediaType === 'video' || p.mediaType === 'audio') && p.srcURL && isWebUrl(p.srcURL)) {
      sections.push([
        { label: 'Open media in new tab', click: () => tryOpen(p.srcURL) },
        { label: 'Copy media address', click: () => clipboard.writeText(p.srcURL) },
        { label: 'Save media as...', click: () => wc.downloadURL(p.srcURL) },
      ]);
    }
    const sel = String(p.selectionText || '').trim();
    if (sel && !p.isEditable) {
      const su = sel.length <= 500 ? searchUrl(sel) : null;
      sections.push([
        { label: 'Copy', accelerator: 'CmdOrCtrl+C', registerAccelerator: false, click: () => wc.copy() },
        ...(su ? [{ label: `Search the web for "${short(sel)}"`, click: () => tryOpen(su) }] : []),
        { label: 'Ask Claude about selection', click: () => ask({ text: sel, url: wc.getURL(), title: wc.getTitle() }) },
      ]);
    }
    if (p.isEditable) sections.push(editSection(wc, p));
    const nh = wc.navigationHistory, url = wc.getURL();
    sections.push([
      { label: 'Back', accelerator: 'Alt+Left', registerAccelerator: false, enabled: nh.canGoBack(), click: () => nh.goBack() },
      { label: 'Forward', accelerator: 'Alt+Right', registerAccelerator: false, enabled: nh.canGoForward(), click: () => nh.goForward() },
      { label: 'Reload', accelerator: 'CmdOrCtrl+R', registerAccelerator: false, click: () => wc.reload() },
      sep,
      { label: 'Save page as...', click: () => savePage(wc) },
      { label: 'Print...', click: () => wc.print() },
      sep,
      ...(isWebUrl(url) ? [{ label: 'Open page in default browser', click: () => shell.openExternal(url) }] : []),
      { label: 'Copy page URL', enabled: !!url, click: () => clipboard.writeText(url) },
      { label: 'Ask Claude about this page', enabled: isWebUrl(url), click: () => ask({ text: `[${wc.getTitle() || url}](${url})`, url, title: wc.getTitle() }) },
    ]);
    if (devAllowed()) sections.push([
      { label: 'Inspect element', click: () => { wc.inspectElement(p.x, p.y); } },
      { label: 'Toggle developer tools', click: () => wc.toggleDevTools() },
    ]);
    const tpl = sections.filter(s => s.length).flatMap((s, i) => (i ? [sep, ...s] : s));
    Menu.buildFromTemplate(tpl).popup({ window });
  }

  // Downloads and saved pages always go through a save dialog; nothing is written silently.
  async function savePage(wc) {
    const title = (wc.getTitle() || 'page').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || 'page';
    const r = await dialog.showSaveDialog(window, { defaultPath: title + '.html', filters: [{ name: 'Web page, complete', extensions: ['html', 'htm'] }] });
    if (!r.canceled && r.filePath) await wc.savePage(r.filePath, 'HTMLComplete').catch(() => {});
  }

  function close(id) {
    const t = tabs.get(id);
    if (!t) return;
    const ids = [...tabs.keys()];
    const i = ids.indexOf(id);
    tabs.delete(id);
    const u = t.view.webContents.getURL();
    if (isWebUrl(u)) { closed.push(u); if (closed.length > MAX_CLOSED) closed.shift(); }
    if (attached === t.view) { try { window.contentView.removeChildView(t.view); } catch {} attached = null; }
    try { t.view.webContents.close(); } catch {}
    if (activeId === id) { const rest = [...tabs.keys()]; activeId = rest[Math.min(i, rest.length - 1)] || null; }
    place();
    push();
  }

  function withTab(id, fn) { const t = tabs.get(id); if (t) fn(t, wcOf(t)); push(); }

  /** Dispatch one renderer request. Arguments come from the page: validate everything. */
  function handle(op, a, b) {
    switch (op) {
      case 'list': return snapshot(false);
      case 'open': return open(String(a), { background: !!(b && b.background) });
      case 'duplicate': { const t = tabs.get(a); if (!t) return null; const u = wcOf(t).getURL(); return isPaneUrl(u) && !isAppUrl(u) ? open(u) : null; }
      case 'reopen': { const u = closed.pop(); push(); return u ? open(u) : null; }
      case 'closeOthers': for (const id of [...tabs.keys()]) if (id !== a) close(id); return;
      case 'closeRight': { const ids = [...tabs.keys()]; const i = ids.indexOf(a); if (i >= 0) for (const id of ids.slice(i + 1)) close(id); return; }
      case 'hardReload': return withTab(a, (_t, wc) => wc.reloadIgnoringCache());
      case 'mute': return withTab(a, (_t, wc) => wc.setAudioMuted(!!b));
      case 'print': return withTab(a, (_t, wc) => wc.print());
      case 'savePage': { const t = tabs.get(a); return t ? savePage(wcOf(t)) : null; }
      case 'devtools': if (!devAllowed()) throw new Error('developer tools are off'); return withTab(a, (_t, wc) => wc.toggleDevTools());
      case 'history': {
        const t = tabs.get(a); if (!t) return null;
        const nh = wcOf(t).navigationHistory;
        return { index: nh.getActiveIndex(), entries: nh.getAllEntries().map(e => ({ url: e.url, title: e.title })) };
      }
      case 'goTo': { const i = Number(b); return withTab(a, (_t, wc) => { if (Number.isInteger(i) && i >= 0 && i < wc.navigationHistory.length()) wc.navigationHistory.goToIndex(i); }); }
      case 'navigate': {
        const url = String(b);
        if (!isPaneUrl(url) || isAppUrl(url)) throw new Error('Only http(s) pages can open in the browser pane');
        if (!tabs.has(a)) return open(url);
        withTab(a, (_t, wc) => wc.loadURL(url).catch(() => {}));
        return a;
      }
      case 'back': return withTab(a, (_t, wc) => wc.navigationHistory.canGoBack() && wc.navigationHistory.goBack());
      case 'forward': return withTab(a, (_t, wc) => wc.navigationHistory.canGoForward() && wc.navigationHistory.goForward());
      case 'reload': return withTab(a, (_t, wc) => wc.reload());
      case 'stop': return withTab(a, (_t, wc) => wc.stop());
      case 'select': if (tabs.has(a)) { activeId = a; place(); } push(); return;
      case 'close': return close(a);
      case 'external': return withTab(a, (_t, wc) => { const u = wc.getURL(); if (isWebUrl(u)) shell.openExternal(u); });
      case 'layout': {
        const l = a || {};
        const r = l.rect;
        const ok = r && [r.x, r.y, r.width, r.height].every(n => Number.isFinite(n) && Math.abs(n) < 1e5);
        layout = { open: !!l.open, visible: !!l.visible, rect: ok ? r : null };
        place();
        return;
      }
      default: throw new Error('unknown browser op');
    }
  }

  function isOpen() { return layout.open; }

  // For the built-in MCP server's browser tools (mcp-bridge.js): the page behind a tab, and
  // bringing a tab to the front so the user sees what the agent is doing.
  const tabContents = id => { const t = tabs.get(id); return t ? wcOf(t) : null; };
  function reveal(id) { if (tabs.has(id)) { activeId = id; place(); } push(true); }
  const isShowing = id => { const t = tabs.get(id); return !!(t && attached === t.view); };

  function destroy() {
    for (const id of [...tabs.keys()]) close(id);
  }

  // Zoom changes move the page area without a renderer layout change.
  host().on('zoom-changed', () => setTimeout(place, 0));

  return { handle, open, isOpen, destroy, tabContents, reveal, isShowing, activeId: () => activeId };
}

module.exports = { createBrowserPane, isWebUrl, isLocalDevUrl, PARTITION };
