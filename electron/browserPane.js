'use strict';
// In-app browser pane: tabs of WebContentsViews laid over the right-hand pane of the app window.
//
// The renderer draws the tab strip and URL bar and tells us where the page area is (setLayout);
// we own the actual web contents. Pages run in their own session partition, sandboxed, with no
// preload and no Node, so a site opened here can't reach Prompter's UI, cookies or server token.

const { WebContentsView, session, shell } = require('electron');
const crypto = require('crypto');

const PARTITION = 'persist:prompter-browser';
const MAX_TABS = 30;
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
 * @param {{ window: import('electron').BrowserWindow, isAppUrl: (url:string) => boolean }} o
 *   isAppUrl: true for Prompter's own server, which must never load inside the pane (the pane's
 *   session has no token, and keeping them apart is the point).
 */
function createBrowserPane({ window, isAppUrl }) {
  preparePartition();
  const tabs = new Map(); // id -> { id, view }
  let activeId = null;
  let layout = { open: false, visible: false, rect: null };
  let attached = null; // the view currently added to the window

  const wcOf = t => t.view.webContents;
  const host = () => window.webContents;

  function snapshot(reveal = false) {
    return {
      reveal,
      activeId,
      tabs: [...tabs.values()].map(t => {
        const wc = wcOf(t);
        return {
          id: t.id, url: wc.getURL() || t.pendingUrl || '', title: wc.getTitle() || '', loading: wc.isLoading(),
          canGoBack: wc.navigationHistory.canGoBack(), canGoForward: wc.navigationHistory.canGoForward(),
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
    wc.loadURL(url).catch(() => {}); // failures show as an error page / did-fail-load
    return t;
  }

  function open(url) {
    if (!isPaneUrl(url)) throw new Error('Only http(s) pages can open in the browser pane');
    if (tabs.size >= MAX_TABS) throw new Error(`The browser pane holds at most ${MAX_TABS} tabs; close some first`);
    if (isAppUrl(url)) throw new Error("Prompter's own address can't open in the browser pane");
    const t = create(url);
    activeId = t.id;
    place();
    push(true);
    return t.id;
  }

  function close(id) {
    const t = tabs.get(id);
    if (!t) return;
    const ids = [...tabs.keys()];
    const i = ids.indexOf(id);
    tabs.delete(id);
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
      case 'open': return open(String(a));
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

  function destroy() {
    for (const id of [...tabs.keys()]) close(id);
  }

  // Zoom changes move the page area without a renderer layout change.
  host().on('zoom-changed', () => setTimeout(place, 0));

  return { handle, open, isOpen, destroy };
}

module.exports = { createBrowserPane, isWebUrl, isLocalDevUrl, PARTITION };
