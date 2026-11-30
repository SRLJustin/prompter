'use strict';
// Browser-pane side of Prompter's built-in MCP server (src/server/mcp/).
//
// The server runs in this process and calls platformHooks.browser(op, args) directly: no
// network hop, no IPC to the renderer. Arguments are validated by the server's tool layer and
// again here where it matters (URLs go through the pane's own checks, which also keep
// Prompter's own address out). Every operation brings its tab to the front of the visible pane.
// Pages are only read (innerText in an isolated world) and captured; nothing from Prompter,
// least of all its token, is ever handed to page content.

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
  function resolveTab(p, tabId) {
    if (tabId != null) {
      if (typeof tabId !== 'string' || !UUID_RE.test(tabId) || !p.tabContents(tabId)) throw new Error(`No browser tab with id ${tabId}; use browser_tabs to list them.`);
      return tabId;
    }
    const id = p.activeId();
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
    const p = pane();
    switch (op) {
      case 'tabs': {
        const s = p.handle('list');
        return { activeId: s.activeId, tabs: s.tabs.map(t => ({ id: t.id, url: t.url, title: t.title, loading: t.loading, active: t.id === s.activeId })) };
      }
      case 'open': {
        const id = p.open(String(a.url)); // validates http(s) and refuses Prompter's own address
        return settle(p, id);
      }
      case 'navigate': {
        if (a.tabId == null && !p.activeId()) return settle(p, p.open(String(a.url)));
        const id = resolveTab(p, a.tabId);
        p.reveal(id);
        p.handle('navigate', id, String(a.url));
        return settle(p, id);
      }
      case 'back': case 'forward': case 'reload': {
        const id = resolveTab(p, a.tabId);
        const wc = p.tabContents(id);
        p.reveal(id);
        if (op === 'back' && !wc.navigationHistory.canGoBack()) throw new Error('This tab has no previous page.');
        if (op === 'forward' && !wc.navigationHistory.canGoForward()) throw new Error('This tab has no next page.');
        p.handle(op, id);
        return settle(p, id);
      }
      case 'read': {
        const id = resolveTab(p, a.tabId);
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
        const id = resolveTab(p, a.tabId);
        p.reveal(id);
        const meta = await settle(p, id);
        if (!(await shown(p, id))) throw new Error('The browser pane is hidden (a dialog may be open over it); try again.');
        let img = await p.tabContents(id).capturePage();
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

/**
 * Self-test for `npm run smoke`: drives the built-in MCP server over HTTP with the launch token,
 * exactly like an agent CLI would, against a local test page. Returns a small report.
 */
async function smokeMcp({ port, token, pageUrl, cwd }) {
  const http = require('http');
  let id = 0;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params });
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'Content-Length': Buffer.byteLength(body) } }, res => {
      let b = ''; res.on('data', c => { b += c; }); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    req.on('error', reject); req.end(body);
  });
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    if (r.error) throw new Error(`${name}: ${r.error.message}`);
    if (r.result.isError) throw new Error(`${name}: ${r.result.content[0].text}`);
    return r.result.content;
  };
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
  const tools = (await rpc('tools/list')).result.tools.length;
  const opened = JSON.parse((await call('browser_open', { url: pageUrl }))[0].text);
  const read = (await call('browser_read', { tabId: opened.tabId }))[0].text;
  const shot = (await call('browser_screenshot', { tabId: opened.tabId }))[0];
  const term = JSON.parse((await call('terminal_open', { cwd }))[0].text);
  await sleep(1000); // let the shell print its prompt
  const ran = (await call('terminal_run', { id: term.id, command: 'echo prompter-mcp-$((40+2))', waitMs: 3000 }))[0].text;
  const tail = (await call('terminal_read', { id: term.id, lines: 20 }))[0].text;
  const notified = (await call('notify', { title: 'Smoke test', body: 'MCP notify works' }))[0].text;
  return {
    protocolVersion: init.result.protocolVersion, tools,
    browser: { tabId: opened.tabId, title: opened.title, readOk: /\n\nok\s*$/.test(read), screenshot: shot.type === 'image' && shot.data.length > 100 },
    terminal: { ranOk: /prompter-mcp-42/.test(ran), readOk: /prompter-mcp-42/.test(tail) },
    notify: notified,
  };
}

module.exports.smokeMcp = smokeMcp;
