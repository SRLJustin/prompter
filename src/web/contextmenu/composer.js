// Context menus for the composer and the dialogs: the message box's extras (native edit menu in
// the desktop app, the + button everywhere), the pills under it (right-click = quick actions,
// left-click unchanged), the cache warning bar, the sidebar search box, the settings and
// advanced-options dialogs, the instructions viewer and the new-session hero.
'use strict';

(() => {
  const desktop = !!window.prompter;
  const caps = () => PROV().capabilities || {};
  const inp = () => $('#input');

  // ---------------------------------------------------------------- S23 composer extras
  function slashItems() {
    const use = CFG.slashUse || {};
    const all = slashList();
    const top = [...all].sort((a, b) => (use[b.name] || 0) - (use[a.name] || 0) || a.name.localeCompare(b.name)).slice(0, 12);
    return [...top.map(c => ({ id: c.name, label: '/' + c.name, sub: (c.desc || '').slice(0, 60), run: () => { inp().value = '/' + c.name + ' '; inp().focus(); autosize(); validateSend(); } })),
      CM.sep(), { id: 'all', label: 'All commands...', run: () => { inp().value = '/'; inp().focus(); autosize(); validateSend(); updateSlash(true); } }];
  }
  const curCwd = () => (S.current ? S.cwd : CFG.newCwd !== NOFOLDER ? CFG.newCwd : null);
  function mention(p) {
    const cwd = curCwd(), sep = APP?.paths.sep || '/';
    const r = cwd && p.startsWith(cwd + sep) ? p.slice(cwd.length + 1).split(sep).join('/') : p;
    return '@' + (/\s/.test(r) ? `"${r}"` : r);
  }
  async function attach(kind) {
    const paths = kind === 'folder' ? await window.prompter.dialog.openFolder({ defaultPath: curCwd() || undefined }) : await window.prompter.dialog.openFile({ defaultPath: curCwd() || undefined, multi: true });
    if (paths && paths.length) CMA.insertAtCaret(paths.map(mention).join(' '));
  }
  async function fromClipboard(kind) {
    let t = ''; try { t = await readClipboard(); } catch { throw new Error('Clipboard is not readable here; paste with Ctrl+V'); }
    if (!t.trim()) throw new Error('Clipboard is empty');
    CMA.quoteIntoComposer(t, kind);
  }
  function composerExtras() {
    const v = inp().value;
    return [
      { id: 'slash', label: 'Insert slash command', icon: 'list', enabled: !!(S.catalog?.commands?.length || slashList().length), submenu: slashItems },
      { id: 'file', label: 'Attach file...', icon: 'file', electronOnly: true, run: () => attach('file') },
      { id: 'folder', label: 'Attach folder...', icon: 'folder', electronOnly: true, run: () => attach('folder') },
      { id: 'clipq', label: 'Insert clipboard as quote', icon: 'copy', run: () => fromClipboard('quote') },
      { id: 'clipc', label: 'Insert clipboard as code block', icon: 'copy', run: () => fromClipboard('code') },
      CM.sep(),
      { id: 'clear', label: 'Clear draft', icon: 'trash', enabled: !!v, run: () => { const old = inp().value; S.cleared = { text: old, att: ATT.list.slice() }; inp().value = ''; autosize(); validateSend(); toast('Draft cleared', { undo: () => { inp().value = old; autosize(); validateSend(); inp().focus(); } }); } },
      { id: 'send', label: 'Send', icon: 'open', accel: 'Enter', enabled: !$('#sendBtn').disabled && !S.runId, run: () => send() },
      { id: 'sendterm', label: 'Send in terminal', icon: 'terminal', visible: caps().terminal !== false, enabled: !!v.trim() && (!!S.current || !!CFG.newCwd), run: () => { const t = inp().value; inp().value = ''; autosize(); validateSend(); openTerminal({ then: t.trim() }); } },
    ];
  }
  CM.field('composer', composerExtras);
  $('#extrasBtn').addEventListener('click', e => {
    e.stopPropagation();
    const b = e.currentTarget, r = b.getBoundingClientRect();
    CM.open({ target: b, items: composerExtras(), label: 'Insert', x: r.left, y: r.top, anchor: b, invoker: b, ctx: { ...CM.makeCtx(b, r.left, r.top, 'button') } });
  });
  CM.field('search', () => [{ id: 'clear', label: 'Clear search', enabled: !!$('#search').value, run: () => { $('#search').value = ''; $('#search').dispatchEvent(new Event('input', { bubbles: true })); $('#search').focus(); } }]);

  // ---------------------------------------------------------------- S24 pills
  const pill = (sel, name, build) => CM.register(name, { priority: 60, match: t => t.closest(sel), label: name, build });
  const openDrop = id => () => toggleMenu(id, true);
  pill('#modelBtn', 'Model', () => {
    const favs = CFG.favModels.map(findModel).filter(Boolean);
    const sel = findModel(effectiveModel().use || CFG.model || S.models?.settingsModel);
    const cat = sel?.catalog;
    const levels = cat?.supportedEffortLevels || PROV().efforts || S.catalog?.efforts || ['low', 'medium', 'high', 'xhigh', 'max'];
    const pcap = PROV().capabilities || {};
    const fastOk = cat ? !!cat.supportsFastMode : !!sel?.pricing?.fast;
    const pick = id => { CFG.model = id; CFG.customModel = ''; if (!findModel(id)?.has1m) CFG.ctx1m = false; saveCfg(); syncPills(); updateCache(); };
    return [
      { id: 'open', label: 'Open model menu', icon: 'spark', run: openDrop('modelMenu') },
      CM.sep(),
      ...favs.map(m => ({ id: 'fav-' + m.id, type: 'radio', label: m.label, checked: CFG.model === m.id && !CFG.customModel, run: () => pick(m.id) })),
      { id: 'default', type: 'radio', label: 'Settings default', sub: prettyModel(''), checked: !CFG.model && !CFG.customModel, run: () => pick('') },
      { id: 'effort', label: 'Effort', visible: !!pcap.effort, enabled: !(cat && cat.supportsEffort === false), hint: 'This model has no effort setting', submenu: [['', 'Auto'], ...levels.map(l => [l, l[0].toUpperCase() + l.slice(1)])].map(([v, t]) => ({ id: 'e-' + (v || 'auto'), type: 'radio', label: t, checked: CFG.effort === v, run: () => { CFG.effort = v; saveCfg(); syncPills(); } })) },
      { id: 'fast', label: 'Fast mode', visible: fastOk, submenu: [['', 'Auto'], ['on', 'On'], ['off', 'Off']].map(([v, t]) => ({ id: 'f-' + (v || 'auto'), type: 'radio', label: t, checked: CFG.fast === v, run: () => { CFG.fast = v; saveCfg(); syncPills(); } })) },
      { id: 'ctx1m', type: 'checkbox', label: '1M context', visible: !!sel?.has1m, checked: !!CFG.ctx1m, run: () => { CFG.ctx1m = !CFG.ctx1m; saveCfg(); syncPills(); updateCache(); } },
      CM.sep(),
      { id: 'reset', label: 'Reset to settings default', visible: !!(CFG.model || CFG.customModel), run: () => { CFG.model = ''; CFG.customModel = ''; saveCfg(); syncPills(); updateCache(); } },
      { id: 'perm', label: 'Permission mode', icon: 'shield', submenu: () => permList().map(([v, t, d, , danger]) => ({ id: 'p-' + (v || 'default'), type: 'radio', label: t, sub: d, checked: curPerm() === v, danger, enabled: !permUnavailable(sel)[v], hint: permUnavailable(sel)[v], run: () => setPerm(v) })) },
      { id: 'instr', label: 'Instructions', icon: 'list', visible: instrOptions().length > 0, submenu: instrRadio },
      { id: 'append', label: 'Edit extra instructions...', icon: 'edit', visible: instrOptions().length > 0, run: () => { $('#modelMenu').dataset.append = '1'; toggleMenu('modelMenu', true); setTimeout(() => $('#appendText')?.focus(), 50); } },
      { id: 'adv', label: 'Advanced options...', icon: 'sliders', run: () => openAdvanced() },
      { id: 'providers', label: 'Providers...', icon: 'plug', run: () => openSettings(PROV().id) },
      { id: 'copy', label: 'Copy model ID', icon: 'copy', visible: !!(selModel() || sel), run: () => copyText(selModel() || sel.id, 'model ID') },
    ];
  });
  function instrRadio() {
    const v = curInstr();
    return instrOptions().map(o => ({ id: 'i-' + o.v, type: 'radio', label: o.t, sub: o.d, checked: v === o.v, run: () => {
      setInstr(o.v);
      if (o.v === 'custom') { toggleMenu('modelMenu', true); setTimeout(() => $('#customText')?.focus(), 50); }
    } }));
  }
  function recentFolders(n) {
    const seen = new Set(), out = [];
    for (const s of [...S.sessions].sort((a, b) => b.mtime - a.mtime)) if (s.cwd && !isScratch(s.cwd) && !seen.has(s.cwd)) { seen.add(s.cwd); out.push(s.cwd); if (out.length >= n) break; }
    return out;
  }
  async function chooseFolder() { const [d] = await window.prompter.dialog.openFolder({ defaultPath: CFG.newCwd && CFG.newCwd !== NOFOLDER ? CFG.newCwd : undefined }); if (d) pickFolder(d); }
  pill('#folderBtn', 'Folder', () => {
    if (S.current) {
      const real = S.cwd && !isScratch(S.cwd);
      return [
        { type: 'header', label: S.cwd ? base(S.cwd) : 'Unknown folder', sub: S.cwd ? tilde(S.cwd) : '' },
        { id: 'copy', label: 'Copy path', icon: 'copy', visible: !!S.cwd, run: () => copyText(S.cwd, 'path') },
        { id: 'open', label: 'Open folder', icon: 'folder', visible: !!S.cwd, run: () => postJSON(`/api/session/${S.current}/open-folder`) },
        { id: 'shell', label: 'Open terminal here', icon: 'terminal', visible: !!S.cwd && !!window.Panes, run: () => Panes.dock.newShell(S.cwd) },
        { id: 'resume', label: 'Resume in terminal', icon: 'terminal', visible: caps().terminal !== false, run: () => openTerminal() },
        { id: 'cmd', label: 'Copy resume command', icon: 'copy', visible: !!PROV().resumeCommand, run: () => copyText(resumeCommand(S.cwd, S.current), 'resume command') },
        { id: 'new', label: 'New session in this folder', icon: 'plus', visible: real, run: () => newSession(S.cwd) },
      ];
    }
    return [
      { id: 'open', label: 'Open folder menu', icon: 'folder', run: openDrop('folderMenu') },
      CM.sep(),
      ...recentFolders(8).map(c => ({ id: c, type: 'radio', label: base(c), sub: tilde(c), checked: CFG.newCwd === c, run: () => pickFolder(c) })),
      { id: 'none', type: 'radio', label: 'No folder', checked: CFG.newCwd === NOFOLDER, run: () => pickFolder(NOFOLDER) },
      { id: 'choose', label: 'Choose folder...', icon: 'folder', electronOnly: true, run: chooseFolder },
      CM.sep(),
      { id: 'clear', label: 'Clear choice', visible: !!CFG.newCwd, run: () => { CFG.newCwd = ''; saveCfg(); syncFolder(); validateSend(); renderSetup(); } },
    ];
  });
  function costTable() {
    const c = S.cost; if (!c) return '';
    const rows = Object.entries(c.byModel).sort((a, b) => b[1].usd - a[1].usd);
    return ['| Model | Replies | Input | Cache read | Output | Cost |', '|---|---:|---:|---:|---:|---:|',
      ...rows.map(([m, r]) => `| ${prettyModel(m)} | ${r.replies} | ${fmtK(r.inp + r.cw)} | ${fmtK(r.cr)} | ${fmtK(r.out)} | ${r.priced ? money(r.usd) : 'no price'} |`), `| **Total** | | | | | **${money(c.total)}** |`].join('\n');
  }
  function ctxSummary() {
    const c = S.ctx?.context; if (!c) return '';
    return [`Context${c.percentage != null ? ` ${c.percentage}%` : ''} ${GL.dot} ${fmtK(c.totalTokens)}${c.maxTokens ? ` of ${fmtK(c.maxTokens)}` : ''} tokens`, ...(c.categories || []).filter(x => x.tokens > 0).map(x => `${x.name}: ${fmtK(x.tokens)}`)].join('\n');
  }
  const compactItem = () => ({ id: 'compact', label: 'Compact conversation', icon: 'refresh', visible: !!S.current && !!(caps().compact || PROV().terminalCommands?.compact), enabled: !S.runId, hint: 'Wait for the reply to finish', run: () => { if (!routeToTerminal('/compact')) dispatch('/compact'); } });
  const newHere = () => ({ id: 'new', label: 'New session in this folder', icon: 'plus', visible: !!S.cwd && !isScratch(S.cwd), run: () => newSession(S.cwd) });
  pill('#ctxBtn', 'Context and cost', () => [
    { id: 'open', label: 'Show details', icon: 'list', run: openDrop('ctxMenu') },
    { id: 'refresh', label: 'Refresh', icon: 'refresh', visible: !!S.current, run: async () => { if (!S.runId) loadContext(S.current, true); S.cost = await getJSON(`/api/session/${S.current}/cost`); renderCost(); } },
    { id: 'copy', label: 'Copy context summary', icon: 'copy', visible: !!S.ctx?.context, run: () => copyText(ctxSummary(), 'summary') },
    { id: 'total', label: 'Copy cost total', icon: 'copy', visible: !!S.cost, run: () => copyText(money(S.cost.total), 'total') },
    { id: 'table', label: 'Copy cost breakdown as table', icon: 'copy', visible: !!S.cost, run: () => copyText(costTable(), 'table') },
    CM.sep(), compactItem(), newHere(),
  ]);
  // Send / Stop: no menu (not even the browser's).
  for (const id of ['#sendBtn', '#stopBtn']) $(id).addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); });

  // ---------------------------------------------------------------- S25 cache warning bar
  CM.register('cachebar', {
    priority: 60, match: t => t.closest('#cacheBar'), label: 'Cache warning',
    build: ctx => {
      const c = cacheState();
      return [
        { id: 'why', label: ctx.el.classList.contains('explain') ? 'Hide explanation' : 'Why is this shown?', icon: 'eye', run: () => {
          const on = ctx.el.classList.toggle('explain');
          ctx.el.querySelector('.why')?.remove();
          if (on) ctx.el.insertAdjacentHTML('beforeend', `<div class="why note">${esc(ctx.el.title)} Replies reuse a cached copy of the conversation for a while (5 minutes or 1 hour); after that, or after a model or instructions change, the whole conversation is sent and billed again.</div>`);
        } },
        compactItem(), newHere(),
        { id: 'dismiss', label: 'Dismiss for this session', visible: !!S.current && !!c, run: () => { CFG.cacheDismissed = { ...(CFG.cacheDismissed || {}), [S.current]: cacheReason(c) }; saveCfg(); updateCache(); } },
      ];
    },
  });

  // ---------------------------------------------------------------- S32 settings dialog
  CM.field('settingsText', () => {
    // The editor of the provider whose card it is in (not the message bar's provider).
    const ta = document.activeElement?.id === 'setText' ? document.activeElement : $('#setText'), box = ta?.closest('[data-setprov]'), id = box?.dataset.setprov;
    if (!ta || !box) return [];
    let ok = true; try { JSON.parse(ta.value); } catch { ok = false; }
    const pp = (APP?.providers || []).find(p => p.id === id)?.paths || {};
    return [
      { id: 'format', label: 'Format JSON', enabled: ok, hint: 'Not valid JSON', run: () => { ta.value = JSON.stringify(JSON.parse(ta.value), null, 2) + '\n'; } },
      { id: 'revert', label: 'Revert', run: () => box.querySelector('#setRevert').click() },
      { id: 'save', label: 'Save file', accel: 'Mod+S', run: () => box.querySelector('#setSave').click() },
      CM.sep(),
      { id: 'editor', label: 'Open in editor', icon: 'edit', run: () => CMA.openSpecial('settings', 'editor', id) },
      { id: 'backup', label: 'Show backup file', icon: 'folder', electronOnly: true, visible: !!pp.settingsBackup, run: () => CMA.openSpecial('settingsBackup', 'reveal', id) },
    ];
  });
  document.addEventListener('keydown', e => {
    if (e.target.id === 'setText' && (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 's') { e.preventDefault(); e.target.closest('[data-setprov]')?.querySelector('#setSave')?.click(); }
  });
  function showInSettingsText(key, box) {
    const ta = (box || document).querySelector('#setText'); if (!ta) return;
    const last = key.split('.').pop(), i = ta.value.indexOf(`"${last}"`);
    ta.focus();
    if (i >= 0) { ta.setSelectionRange(i, i + last.length + 2); const lines = ta.value.slice(0, i).split('\n').length; ta.scrollTop = Math.max(0, (lines - 3) * 18); }
    else toast(`${key} is not set in the file`);
  }
  CM.register('setfield', {
    priority: 70, match: t => t.closest('#setModal [data-set]'), label: 'Setting',
    build: ctx => {
      const el = ctx.el, key = el.dataset.set;
      return [
        { id: 'reset', label: 'Reset to "Not set"', icon: 'refresh', enabled: !!el.value, run: () => { el.value = ''; saveSetting(el); } },
        { id: 'key', label: 'Copy setting key', icon: 'copy', run: () => copyText(key, 'key') },
        { id: 'value', label: 'Copy value', icon: 'copy', enabled: !!el.value, run: () => copyText(el.value, 'value') },
        CM.sep(),
        { id: 'show', label: 'Show in the settings file', icon: 'eye', run: () => showInSettingsText(key, el.closest('[data-setprov]')) },
      ];
    },
  });
  const PREF_DEFAULTS = { autoTrust: ['autoTrust', true], unpinHours: ['unpinAfterHours', 24], cacheWarn: ['cacheWarn', 'both'], confirmTokens: ['confirmAboveTokens', 50000], compactAt: ['compactAtTokens', 0], ctxWarn: ['contextWarnTokens', 400000] };
  CM.register('prefreset', {
    priority: 70, match: t => { const el = t.closest('#setModal #autoTrust, #setModal #unpinHours, #setModal #cacheWarn, #setModal #confirmTokens, #setModal #compactAt, #setModal #ctxWarn'); return el || (t.closest('#setModal label') && t.closest('#setModal label').querySelector('#autoTrust')); }, label: 'Preference',
    build: ctx => {
      const [k, v] = PREF_DEFAULTS[ctx.el.id] || [];
      return k ? [{ id: 'reset', label: 'Reset to default', icon: 'refresh', run: async () => { S.prefs = await postJSON('/api/prefs', { [k]: v }); renderSettings(); updateCache(); toast('Reset'); } }] : [];
    },
  });
  CM.register('setacct', {
    priority: 70, match: t => t.closest('#setModal .acctrow [data-provauth]') ? t.closest('#setModal .prov') : null, label: 'Account',
    build: ctx => [
      { id: 'login', label: 'Sign in / switch account...', icon: 'login', run: () => ProvidersUI.auth(ctx.el.dataset.prov, 'login') },
      { id: 'logout', label: 'Sign out...', icon: 'logout', run: () => ProvidersUI.auth(ctx.el.dataset.prov, 'logout') },
      { id: 'email', label: 'Copy email', icon: 'copy', visible: !!S.auth?.json?.email, run: () => copyText(S.auth.json.email, 'email') },
    ],
  });

  // ---------------------------------------------------------------- S33 advanced options
  const q = s => (/[\s"'$`\\]/.test(s) ? `'${String(s).replace(/'/g, "'\\''")}'` : s);
  CM.register('flag', {
    priority: 70, match: t => t.closest('#advBody .flag'), label: 'Option',
    build: ctx => {
      const cb = ctx.el.querySelector('[data-flag]'); if (!cb) return [];
      const f = cb.dataset.flag, on = flagOn(f), v = flagVal(f);
      const vals = v.split('\n').map(x => x.trim()).filter(Boolean);
      const arg = [f, ...(vals.length ? vals.map(q) : [])].join(' ');
      return [
        { id: 'toggle', type: 'checkbox', label: 'Enabled', checked: on, run: () => { setFlag(f, !on); renderAdvanced(); } },
        { id: 'reset', label: 'Reset', icon: 'refresh', visible: !!ADV().flags[f], run: () => { delete ADV().flags[f]; saveCfg(); syncPills(); renderAdvanced(); } },
        { id: 'name', label: 'Copy flag name', icon: 'copy', run: () => copyText(f, 'flag') },
        { id: 'arg', label: 'Copy as CLI argument', icon: 'copy', run: () => copyText(arg, 'argument') },
        { id: 'help', label: ctx.el.classList.contains('showhelp') ? 'Hide help text' : 'Show help text', icon: 'eye', run: () => ctx.el.classList.toggle('showhelp') },
      ];
    },
  });
  function moveFallback(i, to) {
    const a = ADV().fallback; if (to < 0 || to >= a.length || i === to) return;
    const [x] = a.splice(i, 1); a.splice(to, 0, x); saveCfg(); syncPills(); renderAdvanced();
  }
  CM.register('fallback', {
    priority: 70, match: t => t.closest('#advBody .ditem[data-fbi]'), label: 'Fallback model',
    build: ctx => {
      const i = +ctx.el.dataset.fbi, n = ADV().fallback.length;
      return [
        { id: 'top', label: 'Move to top', enabled: i > 0, run: () => moveFallback(i, 0) },
        { id: 'up', label: 'Move up', accel: 'Alt+Up', enabled: i > 0, run: () => moveFallback(i, i - 1) },
        { id: 'down', label: 'Move down', accel: 'Alt+Down', enabled: i < n - 1, run: () => moveFallback(i, i + 1) },
        CM.sep(),
        { id: 'copy', label: 'Copy model ID', icon: 'copy', run: () => copyText(ADV().fallback[i], 'model ID') },
        { id: 'remove', label: 'Remove', icon: 'trash', danger: true, run: () => { ADV().fallback.splice(i, 1); saveCfg(); syncPills(); renderAdvanced(); } },
      ];
    },
  });
  // Keyboard alternative to dragging fallbacks.
  $('#advBody').addEventListener('keydown', e => {
    const it = e.target.closest && e.target.closest('.ditem[data-fbi]');
    if (!it || !e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault(); const i = +it.dataset.fbi, to = i + (e.key === 'ArrowUp' ? -1 : 1);
    moveFallback(i, to); $(`#advBody .ditem[data-fbi="${Math.max(0, Math.min(ADV().fallback.length - 1, to))}"]`)?.focus();
  });
  new MutationObserver(() => $$('#advBody .ditem[data-fbi]').forEach(x => { if (!x.hasAttribute('tabindex')) x.tabIndex = 0; })).observe($('#advBody'), { childList: true });
  CM.register('tag', {
    priority: 80, match: t => t.closest('#advBody .tag2'), label: 'Value',
    build: ctx => [
      { id: 'copy', label: 'Copy', icon: 'copy', run: () => copyText(ctx.el.firstChild.textContent) },
      { id: 'remove', label: 'Remove', icon: 'trash', run: () => ctx.el.querySelector('[data-untag]').click() },
    ],
  });
  CM.register('cmdprev', { priority: 70, match: t => t.closest('#advBody .cmdprev'), label: 'Command', build: ctx => [{ id: 'copy', label: 'Copy command', icon: 'copy', run: () => copyText(ctx.el.textContent, 'command') }] });

  // ---------------------------------------------------------------- S34 instructions viewer
  CM.register('pblock', {
    priority: 60, match: t => t.closest('#viewBody pre.ptext'), label: 'Instructions block',
    build: ctx => [
      { id: 'copy', label: 'Copy block', icon: 'copy', run: () => copyText(ctx.el.textContent, 'block') },
      { id: 'all', label: 'Copy all blocks', icon: 'copy', run: () => copyText($$('#viewBody pre.ptext').map(p => p.textContent).join('\n\n'), 'instructions') },
    ],
  });
  CM.register('ptool', {
    priority: 60, match: t => t.closest('#viewBody .ptools code'), label: 'Tool',
    build: ctx => [
      { id: 'copy', label: 'Copy tool name', icon: 'copy', run: () => copyText(ctx.el.textContent) },
      { id: 'all', label: 'Copy all tool names', icon: 'copy', run: () => copyText($$('#viewBody .ptools code').map(c => c.textContent).join('\n'), 'tool names') },
    ],
  });

  // ---------------------------------------------------------------- S35 new-session hero
  CM.register('hero', {
    priority: 20, match: t => (document.body.classList.contains('home') ? t.closest('#hero') : null), label: 'New session',
    build: () => [
      { id: 'folder', label: 'New session in folder', icon: 'folder', submenu: () => [...recentFolders(10).map(c => ({ id: c, label: base(c), sub: tilde(c), run: () => pickFolder(c) })), { id: 'none', label: 'No folder', run: () => pickFolder(NOFOLDER) }] },
      { id: 'choose', label: 'Choose folder...', icon: 'folder', electronOnly: true, run: chooseFolder },
      { id: 'instr', label: 'Instructions', icon: 'list', submenu: instrRadio },
      { id: 'model', label: 'Model', icon: 'spark', visible: CFG.favModels.length > 0, submenu: () => [...CFG.favModels.map(findModel).filter(Boolean).map(m => ({ id: m.id, type: 'radio', label: m.label, checked: CFG.model === m.id, run: () => { CFG.model = m.id; saveCfg(); syncPills(); } })), { id: 'def', type: 'radio', label: 'Settings default', checked: !CFG.model, run: () => { CFG.model = ''; saveCfg(); syncPills(); } }] },
    ],
  });
})();
