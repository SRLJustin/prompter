// Side panes, modeled on Claude desktop's Code tab:
//  - Terminal pane (bottom): tabs of plain shells in the current session's folder. The shells
//    run in pseudo-terminals in the Electron main process.
//  - Browser pane (right): the page is a native Electron view that the main
//    process lays over #browserHost; this file draws the tabs and URL bar and reports where the
//    view should sit.
// Uses helpers from app.js ($, $$, esc, toast, store, postJSON, getJSON, base, tilde, S, CFG, xtermTheme).
'use strict';

(() => {
  const bridge = window.prompter || null;
  if (bridge) document.body.classList.add('desktop');
  // The second chat of a split view (split.js) has no panes of its own: it uses the window's.
  if (window.SPLIT) { window.Panes = parent.Panes; return; }

  // ---------------------------------------------------------- drag-to-resize
  function dragResize(handle, axis, { onMove, onStart, onEnd }) {
    handle.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      handle.classList.add('drag');
      document.body.classList.add('resizing', axis === 'h' ? 'rh' : 'rv');
      if (onStart) onStart();
      const move = ev => onMove(ev);
      const up = () => {
        handle.removeEventListener('pointermove', move);
        handle.classList.remove('drag');
        document.body.classList.remove('resizing', 'rh', 'rv');
        if (onEnd) onEnd();
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up, { once: true });
      handle.addEventListener('pointercancel', up, { once: true });
    });
  }

  /** Ctrl/Cmd+J, Ctrl/Cmd+Shift+` and (desktop) Ctrl/Cmd+Shift+B. */
  function isPaneShortcut(e) {
    if (e.type !== 'keydown' || !(e.ctrlKey || e.metaKey) || e.altKey) return false;
    const k = String(e.key || '').toLowerCase();
    return (!e.shiftKey && k === 'j') || (e.shiftKey && e.code === 'Backquote') || (e.shiftKey && k === 'b' && !!bridge);
  }

  // ========================================================== terminal pane
  const D = { tabs: [], active: null, seq: 0 };
  const dockHost = $('#dockHost');

  function setDockHeight(px) {
    const h = Math.max(90, Math.min(Math.round(px), Math.round(innerHeight * 0.8)));
    document.documentElement.style.setProperty('--dockH', h + 'px');
    return h;
  }
  setDockHeight(store.get('prompter.dockH', 260));

  function dockCwd() {
    const cwd = S.current ? S.cwd : CFG.newCwd;
    return cwd && cwd !== '__nofolder' ? cwd : null;
  }

  // A tab an agent opened belongs to its chat (`scope`: a session id, or 'run:<id>' for a new chat
  // whose id is not known yet) and shows only while that chat is open; the user's own shells
  // (no scope) show everywhere.
  function chatScope() { return typeof S === 'undefined' ? '' : S.current || (S.runId ? 'run:' + S.runId : ''); }
  function shown(t) {
    if (!t.scope) return true;
    if (typeof S !== 'undefined' && S.current && S.runId && t.scope === 'run:' + S.runId) t.scope = S.current;
    return t.scope === chatScope();
  }
  const shownTabs = () => D.tabs.filter(shown);

  function renderDockTabs() {
    $('#dockTabs').innerHTML = shownTabs().map(t => `<div class="ptab ${t === D.active ? 'on' : ''} ${t.done ? 'dead' : ''}" data-id="${t.key}" tabindex="${t === D.active ? 0 : -1}" title="${esc(t.cwd || '')}"><span class="pt">${esc(t.customTitle || t.title)}</span><span class="px" data-x="1" title="Close (ends the shell)">${GL.cross}</span></div>`).join('');
    $('#dockToggle').classList.toggle('on', document.body.classList.contains('dockopen'));
  }

  function fitTab(t) {
    if (!t || !document.body.classList.contains('dockopen')) return;
    try { t.fit.fit(); } catch { return; }
    if (!t.done && (t.cols !== t.xterm.cols || t.rows !== t.xterm.rows)) {
      t.cols = t.xterm.cols; t.rows = t.xterm.rows;
      postJSON(`/api/term/${t.termId}/resize`, { cols: t.cols, rows: t.rows }).catch(() => {});
    }
  }

  function makeTab(termId, { cwd, shell, scope = null, command = null }) {
    const el = document.createElement('div');
    el.className = 'dterm';
    dockHost.appendChild(el);
    const xterm = new Terminal({ fontFamily: '"JetBrains Mono", ui-monospace, Menlo, Consolas, monospace', fontSize: 13, cursorBlink: true, scrollback: 5000, rightClickSelectsWord: /Mac/.test(navigator.platform), theme: xtermTheme() });
    const fit = new FitAddon.FitAddon();
    xterm.loadAddon(fit);
    xterm.open(el);
    // Pane shortcuts must not also reach the shell (Ctrl+J is a newline: it would run the line).
    const t = { key: 'd' + (++D.seq), termId, el, xterm, fit, cwd, shell: shell || 'shell', scope, command, done: false, lastOutputAt: 0, title: command ? command.slice(0, 40) : `${shell || 'shell'}${cwd ? ` ${GL.dot} ` + base(cwd) : ''}` };
    // An agent's command: show what runs, as a shell would have echoed it.
    if (command) xterm.write(`\x1b[2m$ ${command.replace(/[\x00-\x1f\x7f]/g, ' ')}\x1b[0m\r\n`);
    // Ctrl+Shift+C / V copy and paste (handled by the context-menu module, loaded later).
    xterm.attachCustomKeyEventHandler(ev => !isPaneShortcut(ev) && !(window.CMTermKey && window.CMTermKey(ev, t)));
    // Keystrokes are posted in order; anything typed while a post is in flight is batched.
    let chain = Promise.resolve(), pending = '';
    xterm.onData(data => {
      if (t.done) return;
      pending += data;
      chain = chain.then(() => { if (!pending) return; const d = pending; pending = ''; return postJSON(`/api/term/${termId}/input`, { data: d }); }).catch(() => {});
    });
    const es = openStream(`/api/term/${termId}/stream`);
    t.es = es;
    es.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.d) {
        const bin = atob(m.d), bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        xterm.write(bytes); t.lastOutputAt = Date.now();
      }
      if (m.exit !== undefined) {
        t.done = true; es.close();
        xterm.write(`\r\n\x1b[2m[${t.command ? 'command ended' : 'shell exited'}${m.exit ? ' with code ' + m.exit : ''}]\x1b[0m\r\n`);
        renderDockTabs();
        // An agent's tab closes by itself a little after it ended (the agent is told the result).
        if (t.command || t.scope) setTimeout(() => { if (D.tabs.includes(t)) closeDockTab(t); }, m.exit ? 15000 : 4000);
      }
    };
    D.tabs.push(t);
    return t;
  }

  function selectDockTab(t) {
    D.active = t || null;
    for (const x of D.tabs) x.el.classList.toggle('on', x === D.active && shown(x));
    renderDockTabs();
    if (D.active) requestAnimationFrame(() => { fitTab(D.active); D.active.xterm.focus(); });
  }

  async function newShell(cwdOverride) {
    openDock(false);
    const cwd = typeof cwdOverride === 'string' ? cwdOverride : dockCwd();
    let data;
    try { data = await postJSON('/api/term', { kind: 'shell', cwd, cols: 100, rows: 24 }); }
    catch (e) { toast(e.message || 'Could not start a terminal'); return null; }
    const t = makeTab(data.termId, { cwd: data.cwd, shell: data.shell });
    selectDockTab(t);
    return t;
  }

  function closeDockTab(t) {
    if (!t.done) postJSON(`/api/term/${t.termId}/kill`).catch(() => {});
    t.done = true;
    try { t.es.close(); } catch {}
    t.xterm.dispose();
    t.el.remove();
    const i = D.tabs.indexOf(t);
    D.tabs.splice(i, 1);
    const rest = shownTabs();
    if (D.active === t) selectDockTab(rest[Math.min(i, rest.length - 1)] || rest[rest.length - 1]);
    else renderDockTabs();
    if (!rest.length) closeDock(true);
  }

  function openDock(spawnIfEmpty = true) {
    document.body.classList.add('dockopen');
    store.set('prompter.dockOpen', true);
    renderDockTabs();
    if (!shownTabs().length && spawnIfEmpty) return newShell();
    if (D.active) requestAnimationFrame(() => { fitTab(D.active); D.active.xterm.focus(); });
  }
  // `auto`: closed because nothing is left to show here, not by the user; the choice is not kept.
  function closeDock(auto) {
    document.body.classList.remove('dockopen');
    if (auto !== true) store.set('prompter.dockOpen', false);
    renderDockTabs();
  }
  const toggleDock = () => (document.body.classList.contains('dockopen') ? closeDock() : openDock());

  // A tab strip is redrawn whenever its state changes (a page's title, a load, a command's end): a
  // click whose press and release fall on either side of a redraw never fires. So a press and a
  // release on the same part of the same tab count as the click.
  function tabClicks(strip, act) {
    let down = null;
    const at = e => { const el = e.target.closest('.ptab'); return el ? { id: el.dataset.id, x: !!e.target.closest('[data-x]') } : null; };
    strip.addEventListener('mousedown', e => { down = e.button === 0 ? at(e) : null; });
    strip.addEventListener('mouseup', e => {
      const d = down, u = e.button === 0 ? at(e) : null; down = null;
      if (d && u && d.id === u.id && d.x === u.x) act(u.id, u.x);
    });
  }
  tabClicks($('#dockTabs'), (id, x) => {
    const t = D.tabs.find(k => k.key === id); if (!t) return;
    if (x) closeDockTab(t); else selectDockTab(t);
  });
  $('#dockTabs').addEventListener('auxclick', e => {
    const el = e.target.closest('.ptab');
    if (el && e.button === 1) { const t = D.tabs.find(x => x.key === el.dataset.id); if (t) closeDockTab(t); }
  });
  $('#dockNew').onclick = () => newShell();

  // Used by the context menus (src/web/contextmenu/panes.js).
  /** Paste text into the active live shell, starting one in `cwd` when there is none. */
  /**
   * The active live shell, or a new one in `cwd`, once it can take input. A shell that has just
   * started is waited for (its prompt printed, then quiet): text pasted before its line editor is
   * up sits in the terminal's input instead, where the first program that asks for something (a
   * password prompt) would read it. `bracketed` says whether the shell takes a paste as one piece.
   */
  async function readyShell(cwd = null) {
    let t = D.active && !D.active.done && !D.active.command && shown(D.active) ? D.active : null;
    if (!t) {
      t = await newShell(cwd || undefined);
      if (!t) throw new Error('Could not start a terminal');
      let last = -1, quiet = 0;
      for (let i = 0; i < 30 && quiet < 2; i++) {
        await new Promise(r => setTimeout(r, 150));
        let w = 0; try { w = (await getJSON(`/api/term/${t.termId}/info`)).written || 0; } catch { break; }
        quiet = w > 0 && w === last ? quiet + 1 : 0; last = w;
      }
    }
    return { tab: t, bracketed: !!(t.xterm.modes && t.xterm.modes.bracketedPasteMode) };
  }
  async function sendText(text, { enter = false, cwd = null } = {}) {
    const { tab: t } = await readyShell(cwd);
    openDock(false); selectDockTab(t);
    // xterm's paste uses bracketed paste when the shell asked for it, so lines don't run early.
    t.xterm.paste(String(text));
    // Enter goes through xterm's own input path so it is posted after the pasted text.
    if (enter) { if (typeof t.xterm.input === 'function') t.xterm.input('\r', true); else setTimeout(() => postJSON(`/api/term/${t.termId}/input`, { data: '\r' }).catch(() => {}), 150); }
    return t;
  }
  /**
   * The open chat changed (app.js, with the browser pane's scope). `from`: a new chat's
   * 'run:<id>' that became session `id`. Its agent's tabs show, the others' hide; the pane
   * opens for a chat with an agent's tab and closes when nothing is left to show.
   */
  function setDockScope(id, from) {
    if (from) for (const t of D.tabs) if (t.scope === from) t.scope = id || from;
    const vis = shownTabs();
    if (!vis.includes(D.active)) selectDockTab(vis.find(t => t.scope) || vis[0] || null);
    else renderDockTabs();
    for (const t of D.tabs) t.el.classList.toggle('on', t === D.active && shown(t));
    const isOpen = document.body.classList.contains('dockopen');
    if (!vis.length) { if (isOpen) closeDock(true); }
    else if (!isOpen && (store.get('prompter.dockOpen', false) || vis.some(t => t.scope && !t.done))) openDock(false);
  }
  /** Show a dock tab by terminal id (from a "Run in terminal" status line). */
  function focusTerm(termId) { const t = D.tabs.find(x => x.termId === termId); if (!t) return false; openDock(false); selectDockTab(t); return true; }
  function moveDockTab(t, dir) {
    const i = D.tabs.indexOf(t), j = i + dir;
    if (i < 0 || j < 0 || j >= D.tabs.length) return;
    D.tabs.splice(i, 1); D.tabs.splice(j, 0, t);
    renderDockTabs();
  }
  function renameDockTab(t) {
    const el = $(`#dockTabs .ptab[data-id="${t.key}"] .pt`); if (!el) return;
    const inp = document.createElement('input');
    inp.className = 'ptrename'; inp.value = t.customTitle || t.title; inp.setAttribute('aria-label', 'Tab name');
    el.replaceWith(inp); inp.focus(); inp.select();
    const done = save => { if (save) t.customTitle = inp.value.trim() || null; renderDockTabs(); };
    inp.onkeydown = e => { e.stopPropagation(); if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); };
    inp.onblur = () => done(true);
    inp.onclick = e => e.stopPropagation();
  }
  async function restartShell(t) {
    const cwd = (await termInfo(t).catch(() => null))?.cwd || t.cwd;
    const i = D.tabs.indexOf(t);
    closeDockTab(t);
    const nt = await newShell(cwd);
    if (nt && i >= 0) { D.tabs.splice(D.tabs.indexOf(nt), 1); D.tabs.splice(Math.min(i, D.tabs.length), 0, nt); nt.customTitle = t.customTitle; renderDockTabs(); }
  }
  const termInfo = t => getJSON(`/api/term/${t.termId}/info`);
  $('#dockClose').onclick = closeDock;
  $('#dockToggle').onclick = toggleDock;
  new ResizeObserver(() => requestAnimationFrame(() => fitTab(D.active))).observe(dockHost);

  let dragStart = null;
  dragResize($('#dockResizer'), 'h', {
    onStart: () => { dragStart = $('#dock').getBoundingClientRect().bottom; },
    onMove: e => setDockHeight(dragStart - e.clientY),
    onEnd: () => store.set('prompter.dockH', $('#dock').getBoundingClientRect().height),
  });

  // Shells survive a UI reload (they belong to the server): reattach to the ones still running.
  (async () => {
    let live = [];
    try { live = await getJSON('/api/terms'); } catch {}
    for (const x of live) if (!D.tabs.some(t => t.termId === x.id)) makeTab(x.id, { cwd: x.cwd, shell: x.label, scope: x.scope || null, command: x.kind === 'command' ? x.title || '' : null });
    if (shownTabs().length) selectDockTab(shownTabs()[0]);
    if ((store.get('prompter.dockOpen', false) || shownTabs().some(t => t.scope)) && shownTabs().length) openDock(false);
    renderDockTabs();
  })();

  // Events from Prompter's built-in MCP server (docs/MCP.md): a shell the agent opened or ran a
  // command in comes to the front, and its notifications show as a toast (plus a system
  // notification when this window isn't focused).
  function mcpEvent(m) {
    if (m.type === 'terminal' && typeof m.termId === 'string') {
      let t = D.tabs.find(x => x.termId === m.termId);
      if (!t) t = makeTab(m.termId, { cwd: m.cwd, shell: m.shell, scope: m.scope || null, command: m.kind === 'command' ? String(m.command || '') : null });
      // Brought to the front only in its own chat; another chat finds it there when it is opened.
      if (shown(t)) { openDock(false); selectDockTab(t); } else { t.el.classList.remove('on'); renderDockTabs(); }
    } else if (m.type === 'notify') {
      const title = String(m.title || '').slice(0, 120), body = String(m.body || '').slice(0, 1000);
      toast(body ? `${title}: ${body}` : title, { ms: 6000 });
      if (document.hidden || !document.hasFocus()) { try { if (Notification.permission === 'granted') new Notification(title, { body, icon: '/icon.svg' }); } catch {} }
    } else if (m.type === 'permission') {
      // A chat turn asks permission for a tool call, or got its answer (the card is in that
      // session's chat): the sidebar marks the session, and unless the card is in view right now
      // a toast says so, plus a system notification when this window isn't focused.
      if (typeof loadSessions === 'function') loadSessions();
      const away = document.hidden || !document.hasFocus();
      if (!m.pending || ((S.runId === m.runId || (window.Split && Split.session() === m.sessionId)) && !away)) return;
      const s = (S.sessions || []).find(x => x.id === m.sessionId || x.running === m.runId);
      const text = m.kind === 'question' ? `${s ? s.title : 'A session'} has a question for you` : `${s ? s.title : 'A session'} asks permission: ${String(m.tool || 'a tool').slice(0, 80)}`;
      toast(text, { ms: 6000 });
      if (away) { try { if (Notification.permission === 'granted') new Notification('Prompter', { body: text, icon: '/icon.svg' }); } catch {} }
    } else if (m.type === 'wake') {
      // A session's agent set a wake-up, or one fired or was cancelled (src/server/wakes.js).
      if (typeof window.onWakeEvent === 'function') window.onWakeEvent(m);
      if (window.Split) Split.wake(m);
    } else if (m.type === 'agent-input') {
      // An app_* input tool acted on this window (src/server/mcp/appTools.js): always say so.
      toast(String(m.text || 'An agent used the Prompter window').slice(0, 200), { ms: 4000 });
    }
  }
  // The stream only ends when the back end shuts it; it reopens by itself (like EventSource), and
  // after a reconnect the session list is refreshed, since events may have been missed meanwhile.
  const mcpEvents = openStream('/api/mcp/events', { reconnectMs: 3000 });
  mcpEvents.onmessage = e => { try { mcpEvent(JSON.parse(e.data)); } catch {} };
  mcpEvents.onopen = e => { if (e && e.reconnected && typeof loadSessions === 'function') loadSessions(); };

  // ========================================================== browser pane
  // `scope`: the open chat (its tabs are the ones shown). `userHid`: chats whose pane the user
  // closed although it has tabs; coming back to one of those does not open it again.
  const B = { tabs: [], activeId: null, scope: '', scopeSeq: 0, userHid: new Set() };
  const browserHost = $('#browserHost');
  const browserOpen = () => document.body.classList.contains('browseropen');

  // The native view always paints above the page, so hide it whenever something of ours has to
  // show on top (dialogs). The pane's width belongs to the right sidebar (resize.js); while its
  // divider is dragged the view follows the new bounds live (ResizeObserver below).
  function syncBrowserView() {
    if (!bridge) return;
    const r = browserHost.getBoundingClientRect();
    const blocked = $$('.modal.on').length > 0;
    bridge.browser.setLayout({
      open: browserOpen(),
      visible: browserOpen() && !blocked && r.width > 0 && r.height > 0,
      rect: { x: r.left, y: r.top, width: r.width, height: r.height },
    }).catch(() => {});
  }

  function activeBrowserTab() { return B.tabs.find(t => t.id === B.activeId) || null; }

  function renderBrowser() {
    const html = B.tabs.map(t => {
      let label = t.title || '';
      if (!label) { try { label = new URL(t.url).host || t.url; } catch { label = t.url || 'New tab'; } }
      return `<div class="ptab ${t.id === B.activeId ? 'on' : ''}" data-id="${t.id}" title="${esc(t.url || '')}">${t.loading ? spinHtml() : ''}<span class="pt">${esc(label || 'New tab')}</span><span class="px" data-x="1" title="Close tab">${GL.cross}</span></div>`;
    }).join('');
    if (html !== B.html) $('#browserTabs').innerHTML = B.html = html;
    const a = activeBrowserTab();
    $('#browserBack').disabled = !a || !a.canGoBack;
    $('#browserFwd').disabled = !a || !a.canGoForward;
    $('#browserExternal').disabled = !a || !/^https?:/.test(a.url || '');
    $('#browserReload').title = a && a.loading ? 'Stop' : 'Reload (F5)';
    const input = $('#browserUrl');
    if (document.activeElement !== input) input.value = a && a.url !== 'about:blank' ? a.url : '';
    $('#browserEmpty').style.display = a ? 'none' : '';
    $('#browserToggle').classList.toggle('on', browserOpen());
  }

  function showBrowser() {
    if (!bridge) return;
    B.userHid.delete(B.scope);
    document.body.classList.add('browseropen');
    store.set('prompter.browserOpen', true);
    renderBrowser();
    requestAnimationFrame(syncBrowserView);
    if (!B.tabs.length) $('#browserUrl').focus();
  }
  function hideBrowser(auto) {
    if (auto !== true && B.tabs.length) B.userHid.add(B.scope);
    document.body.classList.remove('browseropen');
    store.set('prompter.browserOpen', false);
    renderBrowser();
    syncBrowserView();
  }
  const toggleBrowser = () => (browserOpen() ? hideBrowser() : showBrowser());
  // Each chat has its own tabs: tell the pane which chat is open (see electron/browserPane.js).
  // The pane follows the chat: open for one that has tabs, hidden for a new chat or one without.
  // `from`: that scope's tabs move to `id` (a new chat got its session id); the pane stays as it is.
  function setBrowserScope(id, from) {
    if (!bridge || !bridge.browser.setScope) return;
    id = id || '';
    if (from != null && B.userHid.delete(from)) B.userHid.add(id);
    B.scope = id;
    const seq = ++B.scopeSeq;
    bridge.browser.setScope(id, from).then(r => {
      if (!r || !r.switched || seq !== B.scopeSeq) return;
      if (r.tabs && !B.userHid.has(id)) { if (!browserOpen()) showBrowser(); }
      else if (browserOpen()) hideBrowser(true);
    }).catch(() => {});
  }

  // "localhost:3000" -> http://localhost:3000, "example.com" -> https://example.com.
  function normalizeUrl(text) {
    const s = String(text || '').trim();
    if (!s) return null;
    if (/^(https?:|about:blank$)/i.test(s)) return s;
    if (/^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|[\w-]+\.localhost)(:\d+)?(\/|$)/i.test(s) || /^:\d+/.test(s)) return 'http://' + (s.startsWith(':') ? 'localhost' + s : s);
    if (/^[^\s/]+\.[^\s/]+/.test(s)) return 'https://' + s;
    return null;
  }

  if (bridge) {
    bridge.browser.onState(state => {
      const had = B.tabs.length;
      B.tabs = state.tabs || [];
      B.activeId = state.activeId || null;
      if (state.reveal && !browserOpen()) showBrowser();
      // The last tab was closed: the pane closes with it.
      if (had && !B.tabs.length && browserOpen()) hideBrowser(true); else renderBrowser();
      if (state.reveal) syncBrowserView();
    });
    $('#browserPane').addEventListener('keydown', e => {
      if (e.key !== 'F5' || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      e.preventDefault();
      const a = activeBrowserTab();
      if (a && !e.repeat) bridge.browser.reload(a.id);
    });
    $('#browserForm').addEventListener('submit', e => {
      e.preventDefault();
      const url = normalizeUrl($('#browserUrl').value);
      if (!url) { toast('Enter a web address, e.g. localhost:3000'); return; }
      $('#browserUrl').blur();
      const a = activeBrowserTab();
      (a ? bridge.browser.navigate(a.id, url) : bridge.browser.open(url)).catch(err => toast(err.message || String(err)));
    });
    $('#browserUrl').addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); renderBrowser(); e.target.blur(); } });
    $('#browserBack').onclick = () => { const a = activeBrowserTab(); if (a) bridge.browser.back(a.id); };
    $('#browserFwd').onclick = () => { const a = activeBrowserTab(); if (a) bridge.browser.forward(a.id); };
    $('#browserReload').onclick = () => { const a = activeBrowserTab(); if (a) (a.loading ? bridge.browser.stop(a.id) : bridge.browser.reload(a.id)); };
    $('#browserExternal').onclick = () => { const a = activeBrowserTab(); if (a) bridge.browser.external(a.id); };
    $('#browserNew').onclick = () => bridge.browser.open('about:blank').then(() => $('#browserUrl').focus());
    $('#browserClose').onclick = () => hideBrowser();
    $('#browserToggle').onclick = toggleBrowser;
    tabClicks($('#browserTabs'), (id, x) => { if (x) bridge.browser.close(id); else bridge.browser.select(id); });
    $('#browserTabs').addEventListener('auxclick', e => { const el = e.target.closest('.ptab'); if (el && e.button === 1) bridge.browser.close(el.dataset.id); });

    new ResizeObserver(() => syncBrowserView()).observe(browserHost);
    // Switching to or from the Git view shows or hides the native view with the rest of the pane.
    // (The Code view keeps the pane, at another place and width: the view moves with it.)
    const modeOf = () => ['gitmode', 'codemode', 'codechat', 'viewchat'].filter(c => document.body.classList.contains(c)).join(' ');
    let wasMode = modeOf();
    new MutationObserver(() => { const g = modeOf(); if (g !== wasMode) { wasMode = g; requestAnimationFrame(syncBrowserView); } }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    window.addEventListener('resize', syncBrowserView);
    const mo = new MutationObserver(syncBrowserView);
    $$('.modal').forEach(m => mo.observe(m, { attributes: true, attributeFilter: ['class'] }));
    // The chat that was open before this script ran (app.js tells every later change).
    try { if (!window.SPLIT && bridge.browser.setScope && typeof S !== 'undefined') { B.scope = S.current || ''; bridge.browser.setScope(B.scope); } } catch {}
    bridge.browser.list().then(state => {
      B.tabs = state.tabs || []; B.activeId = state.activeId || null;
      // An empty pane is not brought back: it opens again with the chat's first page.
      if (store.get('prompter.browserOpen', false) && B.tabs.length) showBrowser(); else renderBrowser();
    }).catch(() => {});
  }

  window.Panes = {
    dock: {
      tabs: () => D.tabs.slice(), active: () => D.active, byKey: k => D.tabs.find(x => x.key === k) || null,
      newShell, close: closeDockTab, select: selectDockTab, open: openDock, hide: closeDock, isOpen: () => document.body.classList.contains('dockopen'),
      sendText, readyShell, focusTerm, scope: setDockScope, move: moveDockTab, rename: renameDockTab, restart: restartShell, info: termInfo, cwd: dockCwd,
    },
    browser: {
      tabs: () => B.tabs.slice(), active: activeBrowserTab, byId: id => B.tabs.find(x => x.id === id) || null,
      show: showBrowser, hide: () => hideBrowser(), isOpen: browserOpen, normalizeUrl,
      scope: setBrowserScope,
    },
  };

  // ========================================================== shortcuts + menu commands
  const commands = {
    'toggle-terminal': toggleDock,
    'new-terminal': newShell,
    'toggle-browser': () => bridge && toggleBrowser(),
  };
  document.addEventListener('keydown', e => {
    if (!isPaneShortcut(e)) return;
    // In the session terminal Ctrl+J is the agent CLI's own newline key; leave it to the CLI.
    if (e.target && e.target.closest && e.target.closest('#termHost')) return;
    if (!e.shiftKey && e.key.toLowerCase() === 'j') { e.preventDefault(); commands['toggle-terminal'](); }
    else if (e.shiftKey && e.code === 'Backquote') { e.preventDefault(); commands['new-terminal'](); }
    else if (e.shiftKey && e.key.toLowerCase() === 'b' && bridge) { e.preventDefault(); commands['toggle-browser'](); }
  });
  if (bridge && bridge.onCommand) bridge.onCommand(name => { if (commands[name]) commands[name](); });

  // xterm reads colors once; repaint terminals when the theme changes (setting or OS flip).
  window.addEventListener('prompter-theme', () => { for (const t of D.tabs) t.xterm.options.theme = xtermTheme(); });
})();
