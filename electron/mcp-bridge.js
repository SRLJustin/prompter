'use strict';
// Browser-pane side of Prompter's built-in MCP server (src/server/mcp/).
//
// The MCP server runs in this process and calls platformHooks.browser(op, args) directly: no
// network hop, no IPC to the renderer. Arguments are validated by the MCP tool layer and
// again here where it matters (URLs go through the pane's own checks, which also keep
// Prompter's own address out). Every operation brings its tab to the front of the visible pane.
// Pages are only read (innerText in an isolated world) and captured; nothing from Prompter is
// ever handed to page content.

const LOAD_TIMEOUT_MS = 15000;
const SHOW_TIMEOUT_MS = 1500;
const MAX_SHOT_WIDTH = 1280;
const ISOLATED_WORLD = 1999; // anything but 0 (the page's own world)
const UUID_RE = /^[0-9a-f-]{36}$/i;

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** @param {{ getPane: () => (ReturnType<import('./browserPane').createBrowserPane>|null) }} o */
function createMcpBridge({ getPane }) {
  function pane() {
    const p = getPane();
    if (!p) throw new Error('The Prompter window is not open.');
    return p;
  }
  // The tabs an agent works with are those of its own chat (browserPane.js): `sc`.
  const scopeOf = (p, a) => (typeof a.scope === 'string' ? a.scope : p.scope());
  function resolveTab(p, tabId, sc) {
    if (tabId != null) {
      if (typeof tabId !== 'string' || !UUID_RE.test(tabId) || !p.tabContents(tabId) || p.tabScope(tabId) !== sc) throw new Error(`No browser tab with id ${tabId}; use browser_tabs to list them.`);
      return tabId;
    }
    const id = p.activeId(sc);
    if (!id) throw new Error('No browser tab is open; use browser_open first.');
    return id;
  }

  async function settle(p, id) {
    const wc = p.tabContents(id);
    const until = Date.now() + LOAD_TIMEOUT_MS;
    await sleep(150); // a navigation that was just started may not report isLoading() yet
    while (wc && !wc.isDestroyed() && wc.isLoading() && Date.now() < until) await sleep(100);
    return info(p, id);
  }
  function info(p, id) {
    const wc = p.tabContents(id);
    if (!wc || wc.isDestroyed()) throw new Error('The tab was closed.');
    return { tabId: id, url: wc.getURL(), title: wc.getTitle(), loading: wc.isLoading() };
  }
  /** The view only paints once the renderer has laid the pane out; give it a moment. */
  async function shown(p, id) {
    const until = Date.now() + SHOW_TIMEOUT_MS;
    while (!p.isShowing(id) && Date.now() < until) await sleep(50);
    return p.isShowing(id);
  }

  async function browser(op, a = {}) {
    const p = pane(), sc = scopeOf(p, a);
    switch (op) {
      case 'tabs': {
        const s = p.snapshot(sc);
        return { activeId: s.activeId, tabs: s.tabs.map(t => ({ id: t.id, url: t.url, title: t.title, loading: t.loading, active: t.id === s.activeId })) };
      }
      case 'open': {
        const id = p.open(String(a.url), { scope: sc }); // validates http(s) and refuses Prompter's own address
        return settle(p, id);
      }
      case 'navigate': {
        if (a.tabId == null && !p.activeId(sc)) return settle(p, p.open(String(a.url), { scope: sc }));
        const id = resolveTab(p, a.tabId, sc);
        p.reveal(id);
        p.handle('navigate', id, String(a.url));
        return settle(p, id);
      }
      case 'back': case 'forward': case 'reload': {
        const id = resolveTab(p, a.tabId, sc);
        const wc = p.tabContents(id);
        p.reveal(id);
        if (op === 'back' && !wc.navigationHistory.canGoBack()) throw new Error('This tab has no previous page.');
        if (op === 'forward' && !wc.navigationHistory.canGoForward()) throw new Error('This tab has no next page.');
        p.handle(op, id);
        return settle(p, id);
      }
      case 'read': {
        const id = resolveTab(p, a.tabId, sc);
        p.reveal(id);
        const meta = await settle(p, id);
        const wc = p.tabContents(id);
        // An isolated world: the page's own scripts can't hook what we call, and we expose nothing.
        const max = Number.isInteger(a.maxChars) && a.maxChars > 0 && a.maxChars <= 200000 ? a.maxChars : 20000;
        // Truncated inside the page, so a huge page doesn't cross into this process whole.
        const r = await wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: `(() => { const e = document.body || document.documentElement; const t = e ? String(e.innerText || "") : ""; return { text: t.slice(0, ${max}), length: t.length, title: String(document.title || "").slice(0, 1000) }; })()` }]);
        const text = String((r && r.text) || '').slice(0, max);
        const length = r && Number.isInteger(r.length) ? r.length : text.length;
        return { ...meta, title: (r && r.title) || meta.title, text, length, truncated: length > max };
      }
      case 'screenshot': {
        const id = resolveTab(p, a.tabId, sc);
        p.reveal(id);
        const meta = await settle(p, id);
        // The open chat's own tab is given a moment to show; any other is captured behind the scenes.
        if (p.tabScope(id) === p.scope() && p.isOpen()) await shown(p, id);
        let img = await p.capture(id);
        if (!img || img.isEmpty()) throw new Error('The page could not be captured (it may not have painted yet); try again.');
        const size = img.getSize();
        if (size.width > MAX_SHOT_WIDTH) img = img.resize({ width: MAX_SHOT_WIDTH, quality: 'good' });
        const out = img.getSize();
        return { ...meta, data: img.toPNG().toString('base64'), width: out.width, height: out.height };
      }
      default: throw new Error('unknown browser op');
    }
  }

  return { browser };
}

module.exports = { createMcpBridge };
