'use strict';
// Main-process side of the app_* MCP tools (src/server/mcp/appTools.js): look at Prompter's own
// window and act on it like a user. Clicks and keys are real input events sent to the window's
// web contents, so hover styles, focus, menus and shortcuts behave as they do for the user.
// Element lookup runs in the page (the app's own UI, never a web page from the browser pane).
//
// Input ops (click, type, key, navigate, reload) refuse while the window is hidden or minimized:
// the user must be able to see what an agent does. With a.guard (a session agent, allowed by the
// agentWindowControl pref) they also refuse anything inside a terminal (TERMINAL below). Who may
// call them at all is decided in src/server/mcp/appTools.js.

const MAX_LOG_LINES = 2000;
const MAX_CONSOLE_ERRORS = 50;
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Main-process log: console output kept in a ring buffer for app_logs. */
function captureMainLog() {
  const lines = [];
  const push = (level, args) => {
    const text = args.map(a => (typeof a === 'string' ? a : a instanceof Error ? (a.stack || a.message) : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' ');
    for (const l of text.split('\n')) lines.push(`${new Date().toISOString()} ${level} ${l}`.slice(0, 4000));
    if (lines.length > MAX_LOG_LINES) lines.splice(0, lines.length - MAX_LOG_LINES);
  };
  for (const level of ['log', 'info', 'warn', 'error']) {
    const orig = console[level].bind(console);
    console[level] = (...args) => { push(level, args); orig(...args); };
  }
  process.on('warning', w => push('warn', [w]));
  return { lines, push };
}

// Runs in the page: find the element for a selector / text target. Returns its centre in CSS
// pixels and a short description, or an error string.
const FIND = `(function find(t) {
  const visible = el => { const r = el.getBoundingClientRect(); if (r.width <= 0 || r.height <= 0) return false; const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0; };
  const label = el => [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('placeholder'), (el.innerText || el.value || '').trim()].filter(Boolean).map(s => String(s).replace(/\\s+/g, ' ').trim());
  const INTERACTIVE = 'button, a[href], input, textarea, select, [role=button], [role=menuitem], [role=menuitemradio], [role=menuitemcheckbox], [role=tab], [role=option], [role=radio], [contenteditable=true], [tabindex], [data-act], [data-id], [data-v], [data-m], summary, label';
  let list;
  if (t.selector) {
    try { list = [...document.querySelectorAll(t.selector)]; } catch (e) { return { error: 'bad selector: ' + e.message }; }
  } else {
    const want = String(t.text).replace(/\\s+/g, ' ').trim().toLowerCase();
    const all = [...document.querySelectorAll(INTERACTIVE)].concat([...document.querySelectorAll('body *')]);
    const seen = new Set(), exact = [], partial = [];
    for (const el of all) {
      if (seen.has(el)) continue; seen.add(el);
      const ls = label(el).map(s => s.toLowerCase());
      if (ls.some(s => s === want)) exact.push(el); else if (ls.some(s => s.includes(want))) partial.push(el);
    }
    // The innermost match wins (a button, not the toolbar that contains it).
    const inner = arr => arr.filter(el => !arr.some(o => o !== el && el.contains(o)));
    list = inner(exact).length ? inner(exact) : inner(partial);
  }
  const vis = list.filter(visible);
  const pool = vis.length ? vis : list;
  const el = pool[t.index || 0];
  if (!el) return { error: list.length ? 'only ' + pool.length + ' matching element(s)' : 'no element matches ' + (t.selector ? 'selector ' + t.selector : 'text "' + t.text + '"') };
  if (!visible(el)) { try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch {} }
  else { const r0 = el.getBoundingClientRect(); if (r0.bottom < 0 || r0.top > innerHeight || r0.right < 0 || r0.left > innerWidth) el.scrollIntoView({ block: 'center', inline: 'center' }); }
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return { error: 'the element is not visible' };
  const cx = Math.max(0, Math.min(innerWidth - 1, r.left + r.width / 2)), cy = Math.max(0, Math.min(innerHeight - 1, r.top + r.height / 2));
  const hit = document.elementFromPoint(cx, cy);
  if (t.guard && (el.closest(t.terminal) || (hit && hit.closest(t.terminal)))) return { error: 'refused: session agents may not act inside a terminal' };
  const desc = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.classList.length ? '.' + [...el.classList].slice(0, 3).join('.') : '') + (label(el)[0] ? ' "' + label(el)[0].slice(0, 80) + '"' : '');
  return { x: cx, y: cy, desc, matches: pool.length, covered: !!(hit && hit !== el && !el.contains(hit)) ? (hit.id ? '#' + hit.id : hit.tagName.toLowerCase() + '.' + [...hit.classList].slice(0, 2).join('.')) : null, el: true };
})`;

// Runs in the page: an indented outline of the visible UI.
const OUTLINE = `(function outline(o) {
  let root = document.body;
  if (o.selector) { try { root = document.querySelector(o.selector); } catch (e) { return { error: 'bad selector: ' + e.message }; } if (!root) return { error: 'no element matches ' + o.selector }; }
  if (o.redact && root.closest && root.closest('.xterm')) return { text: 'terminal: (contents hidden from session agents)', truncated: false };
  const SKIP = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE']);
  const INTER = new Set(['A', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'SUMMARY', 'LABEL']);
  const out = []; let size = 0, truncated = false;
  const hidden = el => { if (o.includeHidden) return false; if (el.hidden) return true; const s = getComputedStyle(el); if (s.display === 'none' || s.visibility === 'hidden') return true; const r = el.getBoundingClientRect(); return r.width === 0 && r.height === 0 && s.overflow !== 'visible'; };
  const clip = (s, n) => { s = String(s).replace(/\\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '...' : s; };
  function walk(el, depth) {
    if (truncated || SKIP.has(el.tagName) || hidden(el)) return;
    if (el.classList && el.classList.contains('xterm-helpers')) return;
    if (o.redact && el.classList && el.classList.contains('xterm')) { push(depth, el.tagName.toLowerCase() + '.xterm terminal: (contents hidden from session agents)'); return; }
    let line = el.tagName.toLowerCase();
    if (el.id) line += '#' + el.id;
    if (el.classList && el.classList.length) line += '.' + [...el.classList].slice(0, 4).join('.');
    if (el.tagName === 'svg') { push(depth, line); return; }
    const inter = INTER.has(el.tagName) || el.getAttribute('role') === 'button' || el.getAttribute('role') === 'menuitem' || el.hasAttribute('contenteditable') || el.hasAttribute('data-act');
    const attrs = [];
    for (const a of ['role', 'aria-label', 'title', 'placeholder', 'type', 'href', 'aria-expanded', 'aria-pressed', 'aria-selected', 'disabled']) if (el.hasAttribute(a)) attrs.push(a + '=' + clip(el.getAttribute(a) || 'true', 60));
    for (const a of el.getAttributeNames()) if (a.startsWith('data-') && attrs.length < 8) attrs.push(a + '=' + clip(el.getAttribute(a), 40));
    if ('value' in el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') && el.type !== 'password') attrs.push('value=' + JSON.stringify(clip(el.value, 120)));
    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) attrs.push(el.checked ? 'checked' : 'unchecked');
    if (attrs.length) line += ' [' + attrs.join(' ') + ']';
    const own = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join(' ');
    if (own.trim()) line += ' "' + clip(own, 160) + '"';
    if (el.classList && el.classList.contains('xterm-rows')) { line += ' terminal: "' + clip(el.innerText, 400) + '"'; push(depth, (inter ? '* ' : '') + line); return; }
    push(depth, (inter ? '* ' : '') + line);
    for (const c of el.children) walk(c, depth + 1);
  }
  function push(depth, line) { const l = '  '.repeat(Math.min(depth, 30)) + line; size += l.length + 1; if (size > o.maxChars) { truncated = true; return; } out.push(l); }
  walk(root, 0);
  return { text: out.join('\\n'), truncated };
})`;

// Terminals: the terminal pane (#dockHost) and every xterm (the session terminal view too).
const TERMINAL = '.xterm, #dockHost';
const FOCUS_IN_TERMINAL = `(() => { const el = document.activeElement; return !!(el && el.closest && el.closest(${JSON.stringify(TERMINAL)})); })()`;
const INPUT_OPS = new Set(['click', 'type', 'key', 'navigate', 'reload']);

const KEY_NAMES = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right' };

/**
 * @param {Object} o
 * @param {() => (import('electron').BrowserWindow|null)} o.getWindow
 * @param {() => object|null} o.getPane     The browser pane (electron/browserPane.js).
 * @param {{ lines: string[] }} o.log      captureMainLog()
 * @param {() => object} o.info            Static app info (version, platform, data dir).
 */
function createAppControl({ getWindow, getPane, log, info }) {
  const consoleErrors = [];
  /** Remember the window's console errors (app_state); call once per window. */
  function watch(win) {
    const wc = win.webContents;
    wc.on('console-message', details => {
      const level = details && details.level;
      if (level !== 'error' && level !== 3) return;
      consoleErrors.push({ at: new Date().toISOString(), message: String(details.message).slice(0, 2000), source: details.sourceId ? `${details.sourceId}:${details.lineNumber}` : undefined });
      if (consoleErrors.length > MAX_CONSOLE_ERRORS) consoleErrors.shift();
    });
    wc.on('did-fail-load', (_e, code, desc, url) => { consoleErrors.push({ at: new Date().toISOString(), message: `load failed ${code} ${desc} ${url}` }); });
  }

  function win() {
    const w = getWindow();
    if (!w || w.isDestroyed()) throw new Error('The Prompter window is not open.');
    return w;
  }
  const page = (w, code) => w.webContents.executeJavaScript(code, true);
  const zoom = w => w.webContents.getZoomFactor() || 1;

  async function find(w, t) {
    const r = await page(w, `${FIND}(${JSON.stringify({ selector: t.selector || null, text: t.text || null, index: t.index || 0, guard: !!t.guard, terminal: TERMINAL })})`);
    if (!r || r.error) throw new Error((r && r.error) || 'element lookup failed');
    return r;
  }
  function mouse(w, type, x, y, extra = {}) {
    const z = zoom(w);
    w.webContents.sendInputEvent({ type, x: Math.round(x * z), y: Math.round(y * z), ...extra });
  }
  async function press(w, key, modifiers = []) {
    const keyCode = KEY_NAMES[key] || key;
    w.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    const printable = keyCode.length === 1 || keyCode === 'Space' || keyCode === 'Enter';
    if (printable && !modifiers.some(m => m === 'control' || m === 'meta' || m === 'alt')) {
      w.webContents.sendInputEvent({ type: 'char', keyCode: keyCode === 'Space' ? ' ' : keyCode === 'Enter' ? '\r' : keyCode, modifiers });
    }
    w.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    await sleep(30);
  }

  /** With a.guard, refuse when the focused element is inside a terminal. */
  async function focusGuard(w, a) {
    if (a.guard && await page(w, FOCUS_IN_TERMINAL)) throw new Error('refused: the focus is in a terminal, and session agents may not type there');
  }

  async function app(op, a = {}) {
    const w = win();
    const wc = w.webContents;
    if (INPUT_OPS.has(op) && (!w.isVisible() || w.isMinimized())) {
      throw new Error('The Prompter window is hidden or minimized; agents can only act on it while the user can see it. Ask the user to show the window.');
    }
    switch (op) {
      case 'state': {
        let ui = null, uiError = null;
        try { ui = await page(w, 'window.PrompterAgent ? window.PrompterAgent.state() : null'); } catch (e) { uiError = e.message; }
        const pane = getPane();
        let browser = null;
        try { if (pane) { const s = pane.handle('list'); browser = { activeId: s.activeId, tabs: s.tabs.map(t => ({ id: t.id, url: t.url, title: t.title })) }; } } catch {}
        return {
          ...info(),
          window: { visible: w.isVisible(), focused: w.isFocused(), minimized: w.isMinimized(), maximized: w.isMaximized(), bounds: w.getBounds(), url: wc.getURL(), loading: wc.isLoading() },
          ui: ui || (uiError ? { error: uiError } : { error: 'the UI has not finished loading' }),
          browserPane: browser,
          consoleErrors: consoleErrors.slice(-20),
        };
      }
      case 'screenshot': {
        if (w.isMinimized()) throw new Error('The window is minimized; restore it first.');
        let img = await wc.capturePage();
        if (!img || img.isEmpty()) throw new Error('The window could not be captured (it may be hidden); try again.');
        const size = img.getSize();
        if (size.width > a.maxWidth) img = img.resize({ width: a.maxWidth, quality: 'good' });
        const out = img.getSize();
        return { data: img.toPNG().toString('base64'), width: out.width, height: out.height };
      }
      case 'dom': {
        const r = await page(w, `${OUTLINE}(${JSON.stringify({ selector: a.selector || null, maxChars: a.maxChars, includeHidden: !!a.includeHidden, redact: !!a.redact })})`);
        if (!r || r.error) throw new Error((r && r.error) || 'could not read the page');
        return r;
      }
      case 'click': {
        const t = await find(w, a);
        mouse(w, 'mouseMove', t.x, t.y);
        if (a.action === 'hover') { await sleep(150); return { hovered: t.desc, matches: t.matches, covered: t.covered }; }
        // The click is real input at the element's spot: with something on top (a dialog, a menu)
        // it would land on that instead. Refuse rather than report a click that did not happen.
        if (t.covered) throw new Error(`${t.desc} is covered by ${t.covered}, so a click would land on that instead. Close it first (its close button, or Escape once you have checked it is open: with nothing open, Escape stops the running reply), then click again.`);
        const button = a.action === 'right' ? 'right' : 'left';
        const clicks = a.action === 'double' ? [1, 2] : [1];
        for (const clickCount of clicks) {
          mouse(w, 'mouseDown', t.x, t.y, { button, clickCount });
          mouse(w, 'mouseUp', t.x, t.y, { button, clickCount });
        }
        await sleep(200);
        return { [a.action === 'right' ? 'rightClicked' : a.action === 'double' ? 'doubleClicked' : 'clicked']: t.desc, matches: t.matches, covered: t.covered };
      }
      case 'type': {
        let target = null;
        wc.focus();
        if (a.selector || a.text) {
          const t = await find(w, a);
          target = t.desc;
          // Focus by clicking, as a user would (also places the caret in xterm and editors).
          mouse(w, 'mouseMove', t.x, t.y);
          mouse(w, 'mouseDown', t.x, t.y, { button: 'left', clickCount: 1 });
          mouse(w, 'mouseUp', t.x, t.y, { button: 'left', clickCount: 1 });
          await sleep(80);
        }
        await focusGuard(w, a);
        if (a.clear) {
          await page(w, '(() => { const el = document.activeElement; if (el && typeof el.select === "function") el.select(); else document.execCommand("selectAll"); })()');
        }
        wc.insertText(a.value);
        await sleep(50);
        if (a.enter) await press(w, 'Enter');
        const focused = await page(w, '(() => { const el = document.activeElement; return el ? el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") : null; })()');
        return { typed: a.value.length, into: target || focused, enter: !!a.enter };
      }
      case 'key': {
        wc.focus();
        // Checked before every press: Tab could move the focus into a terminal.
        for (let i = 0; i < a.repeat; i++) { await focusGuard(w, a); await press(w, a.key, a.modifiers); }
        await sleep(100);
        return { pressed: [...a.modifiers, a.key].join('+'), times: a.repeat };
      }
      case 'navigate': {
        const r = await page(w, `window.PrompterAgent.navigate(${JSON.stringify({ to: a.to, sessionId: a.sessionId || null, repo: a.repo || null, file: a.file || null })})`);
        return { ok: true, state: r };
      }
      case 'reload': {
        const loaded = new Promise(resolve => { const t = setTimeout(() => resolve(false), 15000); wc.once('did-finish-load', () => { clearTimeout(t); resolve(true); }); });
        wc.reload();
        const ok = await loaded;
        await sleep(500);
        return { reloaded: ok, url: wc.getURL() };
      }
      case 'logs': {
        const f = a.filter ? a.filter.toLowerCase() : null;
        const lines = (f ? log.lines.filter(l => l.toLowerCase().includes(f)) : log.lines).slice(-a.lines);
        return { lines, filtered: !!f };
      }
      default: throw new Error('unknown app op');
    }
  }

  return { app, watch, consoleErrors };
}

module.exports = { createAppControl, captureMainLog };
