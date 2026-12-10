// Context menus for the terminals and the browser pane: the session terminal view (bar and
// surface), terminal-pane tabs and shells, browser-pane tabs, URL bar and navigation buttons.
// Pages inside the browser pane get a native menu from the main process (electron/browserPane.js).
'use strict';

(() => {
  const desktop = !!window.prompter;
  const bridge = window.prompter || null;
  const A = () => PROV().assistantName;
  const isMac = () => (APP ? APP.platform === 'darwin' : /Mac/.test(navigator.platform));
  const copyAccel = () => (isMac() ? 'Mod+C' : 'Mod+Shift+C');
  const pasteAccel = () => (isMac() ? 'Mod+V' : 'Mod+Shift+V');

  // ---------------------------------------------------------------- shared terminal surface items
  /** Paste with bracketed paste; shells get a confirmation for several lines (each could run). */
  async function pasteInto(xterm, { shell }) {
    let t = ''; try { t = await readClipboard(); } catch { throw new Error('Clipboard is not readable here; use your paste shortcut'); }
    if (!t) return;
    const n = t.replace(/\n$/, '').split('\n').length;
    if (shell && n > 1 && !(await confirmDialog({ title: `Paste ${n} lines?`, body: 'In a shell, each line may run as a command.', code: t.length > 600 ? t.slice(0, 600) + '\n...' : t, ok: 'Paste' }))) return;
    xterm.paste(t);
    xterm.focus();
  }
  function lastLines(xterm, n = 200) {
    const b = xterm.buffer.active, out = [];
    for (let i = Math.max(0, b.length - n); i < b.length; i++) out.push(b.getLine(i)?.translateToString(true) ?? '');
    return out.join('\n').replace(/\s+$/, '');
  }
  function surfaceItems(xterm, o) {
    const sel = xterm.hasSelection() ? xterm.getSelection() : '';
    return [
      { id: 'copy', label: 'Copy', icon: 'copy', accel: copyAccel(), enabled: !!sel, run: () => copyText(sel) },
      { id: 'paste', label: 'Paste', icon: 'copy', accel: pasteAccel(), enabled: o.alive, run: () => pasteInto(xterm, o) },
      { id: 'all', label: 'Select all', run: () => xterm.selectAll() },
      { id: 'clear', label: 'Clear scrollback', run: () => xterm.clear() },
      CM.sep(),
      { id: 'ask', label: `Ask ${A()} about selection`, icon: 'spark', visible: !!sel, run: () => CMA.quoteIntoComposer(sel, 'code', 'console') },
      { id: 'search', label: `Search the web for "${CMA.short(sel)}"`, icon: 'search', visible: !!sel && sel.length <= 500 && !!CMA.searchUrl(sel), run: () => CMA.openUrl(CMA.searchUrl(sel)) },
    ];
  }
  // Ctrl+Shift+C / Ctrl+Shift+V in terminals (macOS keeps Cmd+C / Cmd+V). Plain Ctrl+C copies when text is
  // selected (else it interrupts); plain Ctrl+V pastes in sign-in and install terminals only, since a CLI
  // agent reads Ctrl+V itself (image paste) and a shell uses it as literal-next. Returns true if handled.
  window.CMTermKey = (ev, tab) => {
    if (ev.type !== 'keydown' || isMac() || !ev.ctrlKey || ev.altKey || ev.metaKey) return false;
    const k = ev.key.toLowerCase(), x = tab ? tab.xterm : S.xterm;
    if (!x) return false;
    if (k === 'c' && x.hasSelection()) { ev.preventDefault(); copyText(x.getSelection()); if (!ev.shiftKey) x.clearSelection(); return true; }
    if (k === 'v' && (ev.shiftKey || (!tab && S.term && S.term.kind !== 'agent'))) { ev.preventDefault(); pasteInto(x, { shell: !!tab }).catch(e => toast(e.message)); return true; }
    return false;
  };

  // ---------------------------------------------------------------- S26 session terminal
  const endItem = () => ({ id: 'end', label: 'End process...', icon: 'trash', danger: true, visible: !!(S.term && !S.term.done), confirm: () => window.CMEndConfirm && CMEndConfirm(), run: () => killTerm() });
  const restartItem = () => ({ id: 'restart', label: 'Restart', icon: 'refresh', visible: !!S.term, run: () => $('#termRestart').click() });
  CM.register('termbar', {
    priority: 60, match: t => t.closest('#termBar'), label: 'Terminal',
    build: () => [
      { id: 'cmd', label: 'Copy command', icon: 'copy', visible: !!$('#termLabel').title, run: () => copyText($('#termLabel').title, 'command') },
      { id: 'sid', label: 'Copy session ID', icon: 'id', visible: !!S.term?.sessionId, run: () => copyText(S.term.sessionId, 'session ID') },
      { id: 'resume', label: 'Copy resume command', icon: 'copy', visible: !!S.term?.sessionId && !!PROV().resumeCommand, run: () => copyText(resumeCommand(S.term.cwd, S.term.sessionId), 'resume command') },
      CM.sep(),
      { id: 'chat', label: 'Switch to chat', icon: 'list', run: () => switchView('chat') },
      restartItem(), endItem(),
    ],
  });
  CM.register('termsurface', {
    priority: 60, match: t => t.closest('#termHost'), label: 'Terminal',
    build: () => {
      const x = S.xterm; if (!x) return [];
      const alive = !!(S.term && !S.term.done);
      const send = d => postJSON(`/api/term/${S.term.id}/input`, { data: d }).catch(() => {});
      return [...surfaceItems(x, { alive, shell: false }), CM.sep(),
        { id: 'esc', label: 'Send Escape', visible: alive, run: () => send('\x1b') },
        { id: 'ctrlc', label: 'Send Ctrl+C', visible: alive, run: () => send('\x03') },
        restartItem(), endItem()];
    },
  });

  // ---------------------------------------------------------------- S27/S28 terminal pane
  const P = () => window.Panes.dock;
  const tabOf = el => P().byKey(el.dataset.id);
  const procName = p => String(p || '').split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase();
  /** A tab is busy when its foreground program isn't the shell itself. */
  async function busy(t) {
    if (t.done) return null;
    try { const i = await P().info(t); const p = procName(i.process); return p && p !== procName(t.shell) ? p : null; } catch { return null; }
  }
  async function closeConfirm(tabs) {
    const running = (await Promise.all(tabs.map(async t => ({ t, p: await busy(t) })))).filter(x => x.p);
    if (!running.length) return null;
    return { title: running.length > 1 ? `Close ${tabs.length} tabs?` : 'Close this tab?', body: `Still running: ${running.map(x => x.p).join(', ')}. Closing ends ${running.length > 1 ? 'them' : 'it'}.`, ok: 'Close', danger: true };
  }
  const closeMany = tabs => tabs.forEach(t => P().close(t));
  function dockTabItems(t) {
    const tabs = P().tabs(), i = tabs.indexOf(t);
    const right = tabs.slice(i + 1), others = tabs.filter(x => x !== t);
    return [
      { id: 'new', label: 'New terminal', icon: 'plus', accel: 'Mod+Shift+`', run: () => P().newShell() },
      { id: 'samedir', label: 'New terminal in same folder', icon: 'plus', visible: !!t.cwd, run: async () => P().newShell((await P().info(t).catch(() => null))?.cwd || t.cwd) },
      { id: 'dup', label: 'Duplicate tab', icon: 'copy', run: () => P().newShell(t.cwd) },
      CM.sep(),
      { id: 'rename', label: 'Rename tab...', icon: 'rename', run: () => P().rename(t) },
      { id: 'left', label: 'Move left', enabled: i > 0, run: () => P().move(t, -1) },
      { id: 'right', label: 'Move right', enabled: i < tabs.length - 1, run: () => P().move(t, 1) },
      CM.sep(),
      { id: 'cwd', label: 'Copy current folder', icon: 'copy', visible: !!t.cwd, run: async () => copyText((await P().info(t).catch(() => null))?.cwd || t.cwd, 'folder') },
      { id: 'open', label: 'Open folder', icon: 'folder', visible: !!t.cwd, run: async () => CMA.openPath((await P().info(t).catch(() => null))?.cwd || t.cwd, 'default') },
      { id: 'ask', label: `Ask ${A()} about last output`, icon: 'spark', run: () => CMA.quoteIntoComposer(lastLines(t.xterm), 'code', 'console') },
      CM.sep(),
      { id: 'int', label: 'Interrupt (Ctrl+C)', visible: !t.done, run: () => postJSON(`/api/term/${t.termId}/signal`, { signal: 'SIGINT' }) },
      { id: 'kill', label: 'Kill process...', icon: 'trash', danger: true, visible: !t.done, confirm: async () => ({ title: 'Kill this terminal?', body: `Force-quits ${(await busy(t)) || t.shell} and everything it started (SIGKILL).`, ok: 'Kill', danger: true }), run: () => postJSON(`/api/term/${t.termId}/signal`, { signal: 'SIGKILL' }) },
      { id: 'close', label: 'Close tab', icon: 'trash', confirm: () => closeConfirm([t]), run: () => P().close(t) },
      { id: 'others', label: 'Close other tabs', visible: others.length > 0, confirm: () => closeConfirm(others), run: () => closeMany(others) },
      { id: 'toright', label: 'Close tabs to the right', visible: right.length > 0, confirm: () => closeConfirm(right), run: () => closeMany(right) },
    ];
  }
  CM.register('docktab', { priority: 60, match: t => t.closest('#dockTabs .ptab'), label: 'Terminal tab', build: ctx => { const t = tabOf(ctx.el); return t ? dockTabItems(t) : []; } });
  CM.register('dockstrip', {
    priority: 40, match: t => t.closest('#dock .panebar'), label: 'Terminal pane',
    build: () => [
      { id: 'new', label: 'New terminal', icon: 'plus', accel: 'Mod+Shift+`', run: () => P().newShell() },
      { id: 'sess', label: 'New terminal in session folder', icon: 'folder', visible: !!P().cwd(), run: () => P().newShell(P().cwd()) },
      { id: 'agent', label: `New ${PROV().cliName} terminal for this session`, icon: 'terminal', visible: !!S.current && PROV().capabilities?.terminal !== false, run: () => openTerminal() },
      CM.sep(),
      { id: 'hide', label: 'Hide terminal pane', accel: 'Mod+J', run: () => P().hide() },
    ],
  });
  CM.register('docksurface', {
    priority: 60, match: t => t.closest('#dockHost .dterm'), label: 'Terminal',
    build: ctx => {
      const t = P().tabs().find(x => x.el === ctx.el); if (!t) return [];
      return [...surfaceItems(t.xterm, { alive: !t.done, shell: true }), CM.sep(),
        { id: 'rename', label: 'Rename tab...', icon: 'rename', run: () => P().rename(t) },
        { id: 'cwd', label: 'Copy current folder', icon: 'copy', visible: !!t.cwd, run: async () => copyText((await P().info(t).catch(() => null))?.cwd || t.cwd, 'folder') },
        { id: 'here', label: 'New terminal here', icon: 'plus', run: async () => P().newShell((await P().info(t).catch(() => null))?.cwd || t.cwd) },
        { id: 'int', label: 'Interrupt (Ctrl+C)', visible: !t.done, run: () => postJSON(`/api/term/${t.termId}/signal`, { signal: 'SIGINT' }) },
        { id: 'kill', label: 'Kill process...', icon: 'trash', danger: true, visible: !t.done, confirm: { title: 'Kill this terminal?', body: 'Force-quits the shell and everything it started (SIGKILL).', ok: 'Kill', danger: true }, run: () => postJSON(`/api/term/${t.termId}/signal`, { signal: 'SIGKILL' }) },
        { id: 'restart', label: 'Restart shell', icon: 'refresh', confirm: () => closeConfirm([t]), run: () => P().restart(t) },
        { id: 'close', label: 'Close tab', icon: 'trash', confirm: () => closeConfirm([t]), run: () => P().close(t) }];
    },
  });

  // ---------------------------------------------------------------- S29/S30 browser pane
  if (!desktop || !bridge.browser) return;
  const BP = () => window.Panes.browser;
  const mdLink = t => `[${(t.title || t.url).replace(/[[\]]/g, '')}](${t.url})`;
  function browserTabItems(t) {
    const tabs = BP().tabs(), i = tabs.findIndex(x => x.id === t.id), web = CMA.isWeb(t.url || '');
    return [
      { id: 'new', label: 'New tab', icon: 'plus', run: () => bridge.browser.open('about:blank').then(() => $('#browserUrl').focus()) },
      { id: 'reload', label: 'Reload', icon: 'refresh', run: () => bridge.browser.reload(t.id) },
      { id: 'dup', label: 'Duplicate', icon: 'copy', visible: web, run: () => bridge.browser.duplicate(t.id) },
      { id: 'mute', label: t.muted ? 'Unmute tab' : 'Mute tab', visible: !!(t.audible || t.muted), run: () => bridge.browser.setMuted(t.id, !t.muted) },
      CM.sep(),
      { id: 'url', label: 'Copy page URL', icon: 'copy', visible: !!t.url, run: () => copyText(t.url, 'URL') },
      { id: 'md', label: 'Copy as Markdown link', icon: 'copy', visible: web, run: () => copyText(mdLink(t), 'Markdown link') },
      { id: 'ext', label: 'Open in default browser', icon: 'globe', visible: web, run: () => bridge.browser.external(t.id) },
      { id: 'ask', label: `Ask ${A()} about this page`, icon: 'spark', visible: web, run: () => CMA.quoteIntoComposer(mdLink(t), 'raw') },
      CM.sep(),
      { id: 'close', label: 'Close tab', icon: 'trash', run: () => bridge.browser.close(t.id) },
      { id: 'others', label: 'Close other tabs', visible: tabs.length > 1, run: () => bridge.browser.closeOthers(t.id) },
      { id: 'toright', label: 'Close tabs to the right', visible: i >= 0 && i < tabs.length - 1, run: () => bridge.browser.closeRight(t.id) },
      { id: 'reopen', label: 'Reopen closed tab', enabled: closedCount > 0, hint: 'No closed tabs', run: () => bridge.browser.reopenClosed() },
      { id: 'dev', label: 'Toggle developer tools', visible: devTools, run: () => bridge.browser.toggleDevTools(t.id) },
    ];
  }
  let closedCount = 0, devTools = false;
  bridge.browser.onState(s => { closedCount = s.closedCount || 0; });
  bridge.browser.list().then(s => { closedCount = s.closedCount || 0; }).catch(() => {});
  bridge.appInfo().then(i => { devTools = !!i.devTools; }).catch(() => {});
  CM.register('browsertab', { priority: 60, match: t => t.closest('#browserTabs .ptab'), label: 'Browser tab', build: ctx => { const t = BP().byId(ctx.el.dataset.id); return t ? browserTabItems(t) : []; } });
  CM.register('browserstrip', {
    priority: 40, match: t => t.closest('#browserPane .panebar'), label: 'Browser pane',
    build: () => [
      { id: 'new', label: 'New tab', icon: 'plus', run: () => bridge.browser.open('about:blank').then(() => $('#browserUrl').focus()) },
      { id: 'reopen', label: 'Reopen closed tab', enabled: closedCount > 0, hint: 'No closed tabs', run: () => bridge.browser.reopenClosed() },
      CM.sep(),
      { id: 'hide', label: 'Hide browser pane', accel: 'Mod+Shift+B', run: () => BP().hide() },
    ],
  });
  async function historyMenu(dir) {
    const a = BP().active(); if (!a) return [];
    const h = await bridge.browser.history(a.id); if (!h) return [];
    const idxs = [];
    for (let i = h.index + dir, n = 0; i >= 0 && i < h.entries.length && n < 15; i += dir, n++) idxs.push(i);
    return idxs.map(i => ({ id: 'h' + i, label: CMA.short(h.entries[i].title || h.entries[i].url, 60), title: h.entries[i].url, run: () => bridge.browser.goToIndex(a.id, i) }));
  }
  CM.register('browsernav', {
    priority: 70, match: t => t.closest('#browserBack, #browserFwd, #browserReload, #browserExternal'), label: 'Navigation',
    build: ctx => {
      const a = BP().active(); if (!a) return [];
      const id = ctx.el.id;
      if (id === 'browserBack' || id === 'browserFwd') return [{ id: 'hist', label: id === 'browserBack' ? 'Back history' : 'Forward history', submenu: () => historyMenu(id === 'browserBack' ? -1 : 1) }];
      if (id === 'browserReload') return [
        { id: 'reload', label: 'Reload', icon: 'refresh', run: () => bridge.browser.reload(a.id) },
        { id: 'hard', label: 'Hard reload', icon: 'refresh', run: () => bridge.browser.hardReload(a.id) },
        { id: 'stop', label: 'Stop', visible: !!a.loading, run: () => bridge.browser.stop(a.id) },
      ];
      return [
        { id: 'ext', label: 'Open in default browser', icon: 'globe', visible: CMA.isWeb(a.url || ''), run: () => bridge.browser.external(a.id) },
        { id: 'url', label: 'Copy URL', icon: 'copy', visible: !!a.url, run: () => copyText(a.url, 'URL') },
      ];
    },
  });
  // Back/Forward history straight away (no intermediate row): open the lazy submenu's items.
  for (const [btn, dir] of [['#browserBack', -1], ['#browserFwd', 1]]) {
    $(btn).addEventListener('contextmenu', async e => {
      e.preventDefault(); e.stopPropagation();
      const items = await historyMenu(dir);
      if (items.length) CM.open({ target: e.currentTarget, items, label: dir < 0 ? 'Back history' : 'Forward history', x: e.clientX, y: e.clientY, anchor: e.currentTarget, invoker: e.currentTarget });
    });
  }
  CM.field('browserUrl', () => {
    const a = BP().active();
    return [
      { id: 'pastego', label: 'Paste and go', icon: 'open', run: async () => {
        const t = String(await readClipboard()).trim(); if (!t) return;
        const url = BP().normalizeUrl(t) || CMA.searchUrl(t);
        if (url) (a ? bridge.browser.navigate(a.id, url) : bridge.browser.open(url)).catch(err => toast(err.message));
      } },
      { id: 'url', label: 'Copy page URL', icon: 'copy', enabled: !!a?.url, run: () => copyText(a.url, 'URL') },
      { id: 'md', label: 'Copy as Markdown link', icon: 'copy', enabled: !!a && CMA.isWeb(a.url || ''), run: () => copyText(mdLink(a), 'Markdown link') },
    ];
  });
  // "Ask <assistant> about..." from a page's native menu: quote it with a source line.
  bridge.browser.onAsk(({ text, url, title }) => {
    const src = url && CMA.isWeb(url) ? `\n\nSource: [${(title || url).replace(/[[\]]/g, '')}](${url})` : '';
    CMA.quoteIntoComposer(String(text || '') + src, /^\[.*\]\(.*\)$/.test(String(text)) ? 'raw' : 'quote');
  });
})();
