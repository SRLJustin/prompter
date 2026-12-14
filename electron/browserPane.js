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
 *   assistant: the name of the open chat's assistant, for the "Ask ... about" items.
 */
function createBrowserPane({ window, isAppUrl, prefs = () => ({}), devAllowed = () => false, assistant = () => '' }) {
  // "Ask <assistant> about ...": named after the open chat's provider (the window says which).
  const askLabel = what => `Ask ${assistant() || 'the agent'} about ${what}`;
  preparePartition();
  const tabs = new Map(); // id -> { id, view, scope }
  // Every chat has its own tabs: `scope` is the chat that is open (its session id, '' while a new
  // chat has none yet), and only its tabs are listed and shown. The others stay loaded behind, so
  // an agent in another chat keeps working with its pages, and coming back finds them as they were.
  let scope = '';
  const activeBy = new Map(); // scope -> the tab in front there
  const activeOf = sc => { const id = activeBy.get(sc); const t = id && tabs.get(id); return t && t.scope === sc ? id : null; };
  const inScope = sc => [...tabs.values()].filter(t => t.scope === sc);
  let layout = { open: false, visible: false, rect: null };
  let attached = null; // the view currently added to the window
  const closed = []; // recently closed tab URLs, newest last (Reopen closed tab)

  const wcOf = t => t.view.webContents;
  const host = () => window.webContents;

  function snapshot(reveal = false, sc = scope) {
    return {
      reveal,
      activeId: activeOf(sc),
      closedCount: closed.filter(c => c.scope === sc).length,
      tabs: inScope(sc).map(t => {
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
    const t = tabs.get(activeOf(scope));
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

  // Focus the window's own page again. webContents.focus() also raises the window on macOS and
  // Linux, so for a window in the background it waits until the window is used again.
  let owed = false;
  function giveBack() {
    // Not from inside the focus event: the page's focus is still being set and would win.
    setImmediate(() => {
      if (window.isDestroyed()) return;
      if (window.isFocused()) host().focus(); else owed = true;
    });
  }
  window.on('focus', () => { if (owed) { owed = false; host().focus(); } });

  function create(url, sc) {
    const id = crypto.randomUUID();
    const view = new WebContentsView({
      webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, spellcheck: true },
    });
    const t = { id, view, pendingUrl: url, scope: sc };
    tabs.set(id, t);
    const wc = view.webContents;
    for (const ev of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-fail-load']) wc.on(ev, () => push());
    // Popups and target=_blank links become new tabs in the pane (web URLs only).
    // Electron has no popup blocker, so cap the tab count: a page looping on window.open must
    // not be able to exhaust memory.
    wc.setWindowOpenHandler(({ url: next }) => {
      if (isPaneUrl(next) && !isAppUrl(next) && tabs.size < MAX_TABS) setImmediate(() => { try { open(next, { scope: t.scope }); } catch {} });
      return { action: 'deny' };
    });
    wc.on('will-navigate', (e, next) => { if (!isPaneUrl(next) || isAppUrl(next)) e.preventDefault(); });
    wc.on('will-redirect', (e, next) => { if (!isPaneUrl(next) || isAppUrl(next)) e.preventDefault(); });
    // A page that loads or reloads while the keyboard is elsewhere (the message box) must not
    // take it: Chromium focuses the new page, and pages focus themselves. From the start of a
    // load until shortly after its end, focus that arrives without a press on the page goes back
    // to the window's own page.
    let guard = false, guardTimer = null;
    wc.on('did-start-loading', () => { if (!wc.isFocused()) { clearTimeout(guardTimer); guard = true; } });
    wc.on('did-stop-loading', () => { if (guard) { clearTimeout(guardTimer); guardTimer = setTimeout(() => { guard = false; }, 500); } });
    wc.on('focus', () => { if (guard) giveBack(); });
    // The press may be reported after the focus it caused: hand the focus back to the page then.
    wc.on('input-event', (_e, ev) => {
      if (!guard || (ev.type !== 'mouseDown' && ev.type !== 'touchStart' && ev.type !== 'gestureTapDown')) return;
      guard = false; owed = false;
      if (!wc.isDestroyed() && !wc.isFocused() && window.isFocused()) wc.focus();
    });
    wc.on('before-input-event', (e, input) => {
      if (attached !== view || input.type !== 'keyDown' || input.key !== 'F5' ||
          input.control || input.meta || input.alt || input.shift) return;
      e.preventDefault();
      if (!input.isAutoRepeat) wc.reload();
    });
    wc.on('render-process-gone', () => push());
    wc.on('audio-state-changed', () => push());
    wc.on('context-menu', (_e, p) => pageMenu(t, p));
    wc.loadURL(url).catch(() => {}); // failures show as an error page / did-fail-load
    return t;
  }

  function open(url, { background = false, scope: sc = scope } = {}) {
    if (!isPaneUrl(url)) throw new Error('Only http(s) pages can open in the browser pane');
    if (tabs.size >= MAX_TABS) throw new Error(`The browser pane holds at most ${MAX_TABS} tabs; close some first`);
    if (isAppUrl(url)) throw new Error("Prompter's own address can't open in the browser pane");
    const t = create(url, sc);
    if (!background || !activeOf(sc)) activeBy.set(sc, t.id);
    place();
    push(!background && sc === scope); // a tab of another chat does not pull the pane open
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
        { label: askLabel('link'), click: () => ask({ text: `[${p.linkText || link}](${link})`, url: wc.getURL(), title: wc.getTitle() }) },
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
        { label: askLabel('selection'), click: () => ask({ text: sel, url: wc.getURL(), title: wc.getTitle() }) },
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
      { label: askLabel('this page'), enabled: isWebUrl(url), click: () => ask({ text: `[${wc.getTitle() || url}](${url})`, url, title: wc.getTitle() }) },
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
    const ids = inScope(t.scope).map(x => x.id);
    const i = ids.indexOf(id);
    tabs.delete(id);
    const u = t.view.webContents.getURL();
    if (isWebUrl(u)) { closed.push({ url: u, scope: t.scope }); if (closed.length > MAX_CLOSED) closed.shift(); }
    if (attached === t.view) { try { window.contentView.removeChildView(t.view); } catch {} attached = null; }
    try { t.view.webContents.close(); } catch {}
    if (activeBy.get(t.scope) === id) { const rest = inScope(t.scope).map(x => x.id); const next = rest[Math.min(i, rest.length - 1)]; if (next) activeBy.set(t.scope, next); else activeBy.delete(t.scope); }
    place();
    push();
  }

  function withTab(id, fn) { const t = tabs.get(id); if (t) fn(t, wcOf(t)); push(); }

  /** Dispatch one renderer request. Arguments come from the page: validate everything. */
  function handle(op, a, b) {
    switch (op) {
      case 'list': return snapshot(false);
      case 'open': return open(String(a), { background: !!(b && b.background) });
      case 'duplicate': { const t = tabs.get(a); if (!t) return null; const u = wcOf(t).getURL(); return isPaneUrl(u) && !isAppUrl(u) ? open(u, { scope: t.scope }) : null; }
      case 'reopen': { let i = closed.length - 1; while (i >= 0 && closed[i].scope !== scope) i--; const c = i >= 0 ? closed.splice(i, 1)[0] : null; push(); return c ? open(c.url) : null; }
      case 'closeOthers': { const t = tabs.get(a); if (t) for (const x of inScope(t.scope)) if (x.id !== a) close(x.id); return; }
      case 'closeRight': { const t = tabs.get(a); const ids = t ? inScope(t.scope).map(x => x.id) : []; const i = ids.indexOf(a); if (i >= 0) for (const id of ids.slice(i + 1)) close(id); return; }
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
      case 'select': if (tabs.has(a)) { activeBy.set(tabs.get(a).scope, a); place(); } push(); return;
      // The chat that is open now. `from`: the tabs of that scope come along (a new chat that just
      // got its session id keeps the tabs opened before it had one).
      case 'scope': {
        const to = typeof a === 'string' && a.length <= 100 ? a : '';
        const from = b && typeof b.from === 'string' ? b.from : null;
        if (from != null && from !== to) {
          for (const t of inScope(from)) t.scope = to;
          for (const c of closed) if (c.scope === from) c.scope = to;
          if (activeBy.has(from)) { if (!activeOf(to)) activeBy.set(to, activeBy.get(from)); activeBy.delete(from); }
        }
        const switched = from == null && to !== scope;
        scope = to;
        place();
        if (!window.isDestroyed()) host().send('prompter:browser-state', snapshot(false));
        // The window opens the pane for a chat that has tabs and hides it for one that has none.
        return { switched, tabs: inScope(to).length };
      }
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
  // A tab of the chat that is open comes to the front; one of another chat only becomes the tab
  // in front there, for when that chat is opened.
  function reveal(id) { const t = tabs.get(id); if (!t) return push(); activeBy.set(t.scope, id); if (t.scope === scope) { place(); push(true); } else push(); }
  /**
   * A picture of a tab's page. A view only paints while it is in the window, so one that is not
   * showing (its chat is not the open one, or the pane is closed) is put behind what shows, or
   * past the window's edge, for the moment it takes.
   */
  async function capture(id) {
    const t = tabs.get(id); if (!t || window.isDestroyed()) return null;
    if (attached === t.view) return wcOf(t).capturePage();
    const z = host().getZoomFactor() || 1, r = layout.rect;
    const cover = attached && r; // something of the open chat hides it
    const [ww] = window.getContentSize();
    const b = cover ? { x: Math.round(r.x * z), y: Math.round(r.y * z), width: Math.max(1, Math.round(r.width * z)), height: Math.max(1, Math.round(r.height * z)) } : { x: ww + 64, y: 0, width: 1280, height: 800 };
    t.view.setBounds(b);
    try { window.contentView.addChildView(t.view, 0); } catch { return null; }
    try { await new Promise(res => setTimeout(res, 350)); return await wcOf(t).capturePage(); }
    finally { if (attached !== t.view) { try { window.contentView.removeChildView(t.view); } catch {} } place(); }
  }
  const isShowing = id => { const t = tabs.get(id); return !!(t && attached === t.view); };

  function destroy() {
    for (const id of [...tabs.keys()]) close(id);
  }

  // Zoom changes move the page area without a renderer layout change.
  host().on('zoom-changed', () => setTimeout(place, 0));

  return { handle, open, isOpen, destroy, tabContents, reveal, isShowing, capture, snapshot: sc => snapshot(false, sc), scope: () => scope, tabScope: id => { const t = tabs.get(id); return t ? t.scope : null; }, activeId: (sc = scope) => activeOf(sc) };
}

module.exports = { createBrowserPane, isWebUrl, isLocalDevUrl, PARTITION };
