// Code view: an editor for the project next to the session, a view of the open session like Git
// (the buttons at the top right, Ctrl/Cmd+Shift+E). A column on the left shows the project's
// files, the middle the open files in tabs, and the chat stays in a column on the right, so
// what is read here can be pointed at in a prompt (prompt.js).
//
// The editor is Monaco (editor.js loads it on first use); this file is everything around it:
// the project and its tabs, loading and saving files, files that change on disk while they are
// open (agents edit them all the time), git's change markers, the status bar and the keys.
// Server side: src/server/code. Uses helpers from app.js ($, $$, esc, icon, IC, GL, toast,
// confirmDialog, getJSON, postJSON, openStream, store, S, CFG, tilde, copyText, BRIDGE), CM,
// GIT, CodeLogic, CodeEditor, CodeLsp, CodeTree and CodePalette.
'use strict';

// Icons of the Code view (also used by the chat for a message's code references).
Object.assign(IC, {
  code: '<path d="M8 6l-6 6 6 6M16 6l6 6-6 6"/>', locate: '<circle cx="12" cy="12" r="3.5"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>',
  collapse: '<path d="M7 4l5 4 5-4M7 20l5-4 5 4"/>', chat: '<path d="M21 12a8 8 0 01-11.6 7.1L4 20l1-4.6A8 8 0 1121 12z"/>',
  diff: '<path d="M12 3v18M5 8h4M7 6v4M15 16h4"/>', note: '<path d="M4 5h16v11H10l-4 4v-4H4z"/><path d="M8 9h8M8 12h5"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 018 0v4"/>', filePlus: '<path d="M14 3H6a2 2 0 00-2 2v14a2 2 0 002 2h12a2 2 0 002-2V9z"/><path d="M12 12v6M9 15h6"/>',
  folderPlus: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/><path d="M12 11v5M9.5 13.5h5"/>', sidebar: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/>',
  warnTri: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/>', atSign: '<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 006 0v-1a10 10 0 10-4 8"/>',
  termBox: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 10l3 2.5L7 15M12 15h4"/>',
});

const CodeView = (() => {
  if (window.SPLIT) return null; // the second chat of a split view has no Code view
  const L = CodeLogic, E = CodeEditor, enc = encodeURIComponent;
  const NBSP = String.fromCharCode(160);
  let M = null, editor = null, diffEd = null;


  // ================================================================ state
  // A tab: { path, name, preview, kind: null|'text'|'image'|'binary'|'big'|'missing', model, view,
  //   saved (the model's version when last saved), mtime, encoding, readonly, dirty, head, hunks,
  //   conflict: null|'changed'|'deleted', diff: bool, blame, pos (where to go once loaded) }
  const C = {
    on: false, root: store.get('prompter.code.root', null), extra: [], tabs: [], active: null, recent: [], closed: [],
    projects: store.get('prompter.code.projects', {}), recentProjects: store.get('prompter.code.recentProjects', []),
    git: null, chat: store.get('prompter.code.chat', true), watch: null, watchOk: false, nav: { back: [], fwd: [] }, lastEdit: null, loadingEditor: false,
  };
  const tabOf = p => C.tabs.find(t => t.path === p) || null;
  const cur = () => tabOf(C.active);
  // The project's folders: its own, then the ones added next to it (C.extra).
  const roots = () => (C.root ? [C.root, ...C.extra] : []);
  const rootOf = p => { let best = null; for (const r of roots()) if (L.isUnder(r, p) && (!best || r.length > best.length)) best = r; return best; };
  // A path as shown: relative to its folder, with the folder's name in front when there are several.
  const rel = p => { const top = rootOf(p); if (!top) return tilde(p); const r = L.relPath(top, p); return C.extra.length ? (r ? `${L.baseName(top)}/${r}` : L.baseName(top)) : r; };
  const fail = e => toast((e && e.message) || String(e), { ms: 6000 });
  /** A file or folder on GitHub (its branch's upstream, else the default branch), in the system browser. */
  async function viewOnGithub(p) {
    try {
      const { url } = await getJSON(`/api/git/web-url?path=${enc(p)}`);
      if (typeof CMA !== 'undefined' && CMA.openUrl) CMA.openUrl(url, { external: true }); else window.open(url, '_blank', 'noopener');
    } catch (e) { fail(e); }
  }
  const sessionCwd = () => { const c = S.current ? S.cwd : (CFG.newCwd && CFG.newCwd !== NOFOLDER ? CFG.newCwd : null); return c && !isScratch(c) ? c : null; };
  const accel = a => (typeof CM !== 'undefined' ? CM.fmtAccel(a) : a);

  // ================================================================ DOM scaffolding
  const side = document.createElement('div');
  side.id = 'codeSide';
  side.innerHTML = `<div class="cside-top">
      <button class="cproj" id="codeProjBtn" title="Switch project" aria-haspopup="listbox"><svg class="i" viewBox="0 0 24 24">${IC.folder}</svg><span class="t"><b id="codeProjName">No project</b><small id="codeProjSub"></small></span><span class="cfiles">Files</span><svg class="i chev" viewBox="0 0 24 24">${IC.chev}</svg></button>
      <button class="iconbtn sm" id="codeNewFile" title="New file">${icon('filePlus')}</button>
      <button class="iconbtn sm" id="codeTreeMore" title="More" aria-label="More" aria-haspopup="menu">${icon('more')}</button>
    </div>
    <div id="codeTree"></div>`;

  const main = document.createElement('section');
  main.id = 'codeMain'; main.setAttribute('aria-label', 'Code');
  main.innerHTML = `<div class="cwork">
      <div class="cbar">
        <button class="iconbtn sm" id="codeSideBtn" title="Project files">${icon('sidebar')}</button>
        <div class="ctabs" id="codeTabs" role="tablist" aria-label="Open files"></div>
        <div class="cbar-act">
          <button class="iconbtn sm" id="codeSearchBtn" title="Search files">${icon('search')}</button>
          <button class="iconbtn sm" id="codeSetBtn" title="Editor settings">${icon('gear')}</button>
        </div>
      </div>
      <div class="ccrumbs" id="codeCrumbs"></div>
      <div class="cbanner" id="codeBanner" hidden></div>
      <div class="cbody">
        <div id="codeEditor"></div>
        <div id="codeDiff"></div>
        <div id="codeOther"></div>
        <div id="codeEmpty"></div>
      </div>
      <div class="cstatus" id="codeStatus" role="status"></div>
    </div>`;
  // The project tree is a column of the view itself: the sidebar stays the session list.
  main.prepend(side);
  document.body.insertBefore(main, $('#center'));

  const chatSizer = document.createElement('div');
  chatSizer.className = 'sizer'; chatSizer.id = 'codeChatSizer'; chatSizer.setAttribute('role', 'separator'); chatSizer.setAttribute('aria-orientation', 'vertical'); chatSizer.setAttribute('aria-label', 'Resize the chat'); chatSizer.tabIndex = 0;
  chatSizer.title = 'Drag to resize, double-click to reset';
  $('#center').appendChild(chatSizer);

  const treeSizer = document.createElement('div');
  treeSizer.className = 'sizer'; treeSizer.id = 'codeTreeSizer'; treeSizer.setAttribute('role', 'separator'); treeSizer.setAttribute('aria-orientation', 'vertical'); treeSizer.setAttribute('aria-label', 'Resize the project tree'); treeSizer.tabIndex = 0;
  treeSizer.title = 'Drag to resize, double-click to reset';
  side.appendChild(treeSizer);

  const hunkPop = document.createElement('div'); hunkPop.id = 'codeHunk'; document.body.appendChild(hunkPop);

  // Keys typed in the Code view stay in it: the app's own shortcuts on the page (Escape stops a
  // reply, Ctrl+K starts a chat) are for the chat, and the editor has its own meaning for them.
  for (const el of [main, side]) el.addEventListener('keydown', e => e.stopPropagation());

  // ================================================================ project tree
  const tree = CodeTree({
    host: $('#codeTree'),
    on: {
      open: (p, o) => openFile(p, o),
      menu: (e, row, paths) => treeMenu(e, row, paths),
      changed: () => saveStateSoon(),
      focusEditor: () => editor && editor.focus(),
      remove: paths => removePaths(paths),
      rename: (from, to) => movePaths([{ from, to }]),
      move: (paths, dir) => movePaths(paths.filter(p => L.dirName(p) !== dir && p !== dir && !L.isUnder(p, dir) && !roots().includes(p)).map(p => ({ from: p, to: L.joinPath(dir, L.baseName(p)) }))),
      mention: p => api.mention(p),
      browse: () => E.settings.browseWithArrows,
    },
  });

  const palette = CodePalette({
    on: {
      roots, rel,
      open: (p, o) => openFile(p, { ...o, preview: !!o.preview }),
      reveal: p => { tree.reveal(p); tree.toggle(p, true); tree.focus(); },
      recent: () => { const open = C.tabs.map(t => t.path); return [...new Set([...C.recent, ...open])]; },
      projects: () => projectList(),
      pickProject: p => setProject(p),
      openFolder: () => openFolder(),
      selection: () => (editor && cur() && cur().kind === 'text' && !cur().diff ? editor.getModel().getValueInRange(editor.getSelection()) : ''),
    },
  });

  // ================================================================ projects
  function projectList() {
    const out = [], seen = new Set();
    const add = (p, note) => { if (!p || seen.has(p)) return; seen.add(p); out.push({ path: p, name: L.baseName(p), note }); };
    add(sessionCwd(), 'this session');
    for (const p of C.recentProjects) add(p, p === C.root ? 'open' : 'recent');
    if (typeof GIT !== 'undefined' && GIT) for (const r of GIT.state.repos || []) add(r.path, r.branch || 'repository');
    return out;
  }
  async function openFolder() {
    let p = null;
    if (BRIDGE?.dialog?.openFolder) { const r = await BRIDGE.dialog.openFolder({ defaultPath: C.root || undefined }); p = r && r[0]; }
    else p = (prompt('Folder to open (absolute path):', C.root || '') || '').trim();
    if (p) setProject(p);
  }
  function projectState() { return C.projects[C.root] || {}; }
  let saveT = 0;
  function saveStateSoon() { clearTimeout(saveT); saveT = setTimeout(saveState, 400); }
  function saveState() {
    clearTimeout(saveT);
    if (!C.root || tree.root !== C.root || C.restoring) return;
    snapshotView();
    const pos = {};
    for (const t of C.tabs) if (t.pos) pos[t.path] = t.pos;
    C.projects[C.root] = { extra: C.extra.slice(0, 12), tabs: C.tabs.filter(t => !t.preview && t.kind !== 'missing').map(t => t.path).slice(0, 60), active: C.active, expanded: tree.expanded().slice(0, 400), recent: C.recent.slice(0, 50), pos, at: Date.now() };
    // The twenty most recent projects are remembered.
    const keys = Object.keys(C.projects).sort((a, b) => (C.projects[b].at || 0) - (C.projects[a].at || 0));
    for (const k of keys.slice(20)) delete C.projects[k];
    store.set('prompter.code.projects', C.projects);
  }
  /** Switch the Code view to another project folder. */
  async function setProject(root, { quiet = false } = {}) {
    root = String(root || '').replace(/[\\/]+$/, '') || null;
    if (root === C.root && tree.root === root) return;
    // (At start-up C.root is only the remembered folder: nothing is loaded yet, nothing to save.)
    if (C.root && tree.root === C.root) { await saveAll({ quiet: true }); saveState(); }
    for (const t of C.tabs) disposeTab(t);
    C.tabs = []; C.active = null; C.nav = { back: [], fwd: [] }; C.git = null; C.closed = [];
    C.root = root; store.set('prompter.code.root', root);
    if (root) { C.recentProjects = L.touch(C.recentProjects, root, 15); store.set('prompter.code.recentProjects', C.recentProjects); }
    const st = projectState();
    C.extra = Array.isArray(st.extra) ? st.extra.filter(x => x && x !== root) : [];
    C.recent = Array.isArray(st.recent) ? st.recent.slice() : [];
    renderSideTop(); renderTabs(); show();
    title();
    await tree.setRoot(root, st.expanded || [], C.extra);
    if (!root) return;
    C.restoring = true;
    for (const p of st.tabs || []) C.tabs.push(newTab(p, { pos: st.pos && st.pos[p] }));
    C.restoring = false;
    renderTabs();
    const first = (st.active && tabOf(st.active)) || C.tabs[0];
    if (first && C.on) await activate(first, { focus: false });
    else show();
    if (C.on) { syncWatch(); refreshGit(); syncLsp(); }
    if (!quiet && C.on) toast(`Project: ${tilde(root)}`, { ms: 1500 });
  }
  function renderSideTop() {
    $('#codeProjName').textContent = C.root ? L.baseName(C.root) : 'No project';
    const g = C.git;
    $('#codeProjSub').textContent = C.root ? (C.extra.length ? `+ ${C.extra.length} more folder${C.extra.length === 1 ? '' : 's'}` : g && g.branch ? g.branch : tilde(L.dirName(C.root))) : 'Choose a folder';
    $('#codeProjBtn').title = C.root ? `${tilde(C.root)}\nSwitch project` : 'Choose a project folder';
  }
  const title = () => { if (C.on) document.title = `${cur() ? cur().name + ' ' + GL.dot + ' ' : ''}${C.root ? L.baseName(C.root) + ' ' + GL.dot + ' ' : ''}Code ${GL.dot} Prompter`; };

  // ================================================================ tabs
  function newTab(path, o = {}) { return { path, name: L.baseName(path), preview: !!o.preview, kind: null, model: null, view: null, saved: 0, mtime: 0, encoding: 'utf8', readonly: false, dirty: false, head: undefined, hunks: [], conflict: null, diff: false, blame: null, pos: o.pos || null, subs: [] }; }
  function disposeTab(t) {
    for (const d of t.subs) { try { d.dispose(); } catch {} } t.subs = [];
    clearTimeout(t.saveT); clearTimeout(t.gutterT);
    if (t.model) { if (editor && editor.getModel() === t.model) editor.setModel(null); t.model.dispose(); t.model = null; }
    if (t.headModel) { t.headModel.dispose(); t.headModel = null; }
  }
  function tabLabel(t) {
    // Two open files with one name are told apart by their folder.
    const twin = C.tabs.some(x => x !== t && x.name === t.name);
    return twin ? `${t.name} <small>${esc(L.baseName(L.dirName(t.path)))}</small>` : esc(t.name);
  }
  function renderTabs() {
    const el = $('#codeTabs');
    el.innerHTML = C.tabs.map(t => {
      const b = L.badge(t.name), st = tree.statusOf(t.path);
      return `<div class="etab${t.path === C.active ? ' on' : ''}${t.preview ? ' preview' : ''}${t.dirty ? ' dirty' : ''}${t.conflict ? ' conflict' : ''}${st ? ' st-' + st : ''}" role="tab" aria-selected="${t.path === C.active}" data-path="${esc(t.path)}" draggable="true" title="${esc(tilde(t.path))}">`
        + `${b.text ? `<span class="fic fic-${b.tone}">${esc(b.text)}</span>` : `<svg class="i tfile" viewBox="0 0 24 24">${IC.file}</svg>`}<span class="ct">${tabLabel(t)}</span>`
        + `<button class="cx" tabindex="-1" title="Close (${accel(viewKey('closeTab'))})" aria-label="Close ${esc(t.name)}"><span class="dot"></span><svg class="i" viewBox="0 0 24 24">${IC.x}</svg></button></div>`;
    }).join('');
    const on = el.querySelector('.etab.on'); if (on) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  function markTab(t) {
    const el = $(`#codeTabs .etab[data-path="${CSS.escape(t.path)}"]`);
    if (el) { el.classList.toggle('dirty', !!t.dirty); el.classList.toggle('preview', !!t.preview); el.classList.toggle('conflict', !!t.conflict); }
  }
  $('#codeTabs').addEventListener('click', e => {
    const el = e.target.closest('.etab'); if (!el) return;
    const t = tabOf(el.dataset.path); if (!t) return;
    if (e.target.closest('.cx')) { closeTab(t); return; }
    activate(t);
  });
  $('#codeTabs').addEventListener('dblclick', e => { const el = e.target.closest('.etab'); const t = el && tabOf(el.dataset.path); if (t && t.preview) { t.preview = false; markTab(t); saveStateSoon(); } });
  $('#codeTabs').addEventListener('auxclick', e => { const el = e.target.closest('.etab'); if (el && e.button === 1) { e.preventDefault(); closeTab(tabOf(el.dataset.path)); } });
  $('#codeTabs').addEventListener('wheel', e => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { $('#codeTabs').scrollLeft += e.deltaY; e.preventDefault(); } }, { passive: false });
  $('#codeTabs').addEventListener('contextmenu', e => {
    const el = e.target.closest('.etab'); if (!el) return;
    e.preventDefault(); e.stopPropagation();
    const t = tabOf(el.dataset.path); if (!t) return;
    const i = C.tabs.indexOf(t);
    menuAt(e, [
      { id: 'close', label: 'Close', accel: viewKey('closeTab'), run: () => closeTab(t) },
      { id: 'others', label: 'Close Other Tabs', enabled: C.tabs.length > 1, run: () => closeTabs(C.tabs.filter(x => x !== t)) },
      { id: 'right', label: 'Close Tabs to the Right', enabled: i < C.tabs.length - 1, run: () => closeTabs(C.tabs.slice(i + 1)) },
      { id: 'all', label: 'Close All Tabs', run: () => closeTabs(C.tabs.slice()) },
      CM.sep(),
      { id: 'prompt', label: 'Add File to Prompt', icon: 'atSign', run: () => api.addFiles([t.path]) },
      { id: 'reveal', label: 'Select in Project Tree', icon: 'locate', accel: viewKey('revealInTree'), run: () => { tree.reveal(t.path); tree.focus(); } },
      { id: 'copy', label: 'Copy Path', icon: 'copy', run: () => copyText(t.path, 'path') },
      { id: 'copyrel', label: 'Copy Relative Path', run: () => copyText(rel(t.path), 'path') },
      { id: 'finder', label: 'Reveal in Folder', icon: 'folder', run: () => postJSON('/api/open', { path: t.path, mode: 'reveal' }).catch(fail) },
      { id: 'github', label: 'View on GitHub', icon: 'globe', run: () => viewOnGithub(t.path) },
    ]);
  });
  // Tabs are reordered by dragging.
  { let drag = null;
    const tabsEl = $('#codeTabs');
    tabsEl.addEventListener('dragstart', e => { const el = e.target.closest('.etab'); if (!el) return; drag = el.dataset.path; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', api.mention(drag)); });
    tabsEl.addEventListener('dragover', e => { if (!drag) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; });
    tabsEl.addEventListener('drop', e => {
      if (!drag) return; e.preventDefault();
      const el = e.target.closest('.etab'), from = C.tabs.findIndex(t => t.path === drag);
      let to = el ? C.tabs.findIndex(t => t.path === el.dataset.path) : C.tabs.length - 1;
      if (from < 0 || to < 0 || from === to) { drag = null; return; }
      if (el) { const r = el.getBoundingClientRect(); if (e.clientX > r.left + r.width / 2 && to < from) to++; else if (e.clientX <= r.left + r.width / 2 && to > from) to--; }
      const [t] = C.tabs.splice(from, 1); C.tabs.splice(to, 0, t);
      drag = null; renderTabs(); saveStateSoon();
    });
    tabsEl.addEventListener('dragend', () => { drag = null; }); }

  function menuAt(e, items) {
    if (typeof CM === 'undefined') return;
    CM.open({ target: e.target, items: CM.normalize(items), x: e.clientX, y: e.clientY, source: 'mouse' });
  }

  async function closeTab(t, { force = false } = {}) {
    if (!t) return;
    if (t.dirty && !force) {
      if (E.settings.autoSave !== 'off' && !t.conflict) await save(t, { quiet: true });
      if (t.dirty) {
        const ok = await confirmDialog({ title: `Save ${t.name}?`, body: t.conflict ? 'The file changed on disk and has changes here too. Closing discards the changes made here.' : 'It has changes that are not saved. Closing discards them.', ok: t.conflict ? 'Discard changes' : 'Save and close', cancel: 'Keep open', danger: !!t.conflict });
        if (!ok) return;
        if (!t.conflict) { await save(t, { quiet: true }); if (t.dirty) return; }
      }
    }
    const i = C.tabs.indexOf(t); if (i < 0) return;
    if (t.path === C.active) snapshotView();
    C.tabs.splice(i, 1);
    if (!t.preview) C.closed = L.touch(C.closed, t.path, 20);
    const wasActive = t.path === C.active;
    disposeTab(t);
    if (wasActive) {
      C.active = null;
      // Back to the file used before this one, else the neighbour.
      const next = C.recent.map(tabOf).find(Boolean) || C.tabs[Math.min(i, C.tabs.length - 1)] || null;
      if (next) await activate(next); else { renderTabs(); show(); title(); }
    } else renderTabs();
    saveStateSoon(); syncLsp();
  }
  async function closeTabs(list) { for (const t of list) await closeTab(t); }

  // ================================================================ opening files
  /**
   * Open a file in a tab and show it.
   * o: { line, col, endLine, endCol, preview, background, keepFocus, focus }
   */
  async function openFile(path, o = {}) {
    if (!path) return null;
    if (!C.on && !o.background) await enter();
    await E.load().then(ensureEditor).catch(fail);
    let t = tabOf(path);
    const preview = !!o.preview && E.settings.previewTabs;
    if (!t) {
      t = newTab(path, { preview });
      const old = preview ? C.tabs.find(x => x.preview && !x.dirty) : null;
      if (old) { const i = C.tabs.indexOf(old); if (old.path === C.active) snapshotView(); disposeTab(old); C.tabs[i] = t; if (C.active === old.path) C.active = null; }
      else { const i = C.tabs.findIndex(x => x.path === C.active); C.tabs.splice(i < 0 ? C.tabs.length : i + 1, 0, t); }
    } else if (!preview && t.preview && !o.keepPreview) t.preview = false;
    if (o.line) t.pos = { line: o.line, col: o.col || 1, endLine: o.endLine || null, endCol: o.endCol || null, jump: true };
    if (o.background) { renderTabs(); saveStateSoon(); return t; }
    if (C.active && C.active !== path) pushNav();
    else if (C.active === path && o.line) pushNav();
    await activate(t, { focus: o.focus !== false && !o.keepFocus });
    saveStateSoon();
    return t;
  }
  /** "src/a.js:12-20", absolute or relative to the session folder or the project. */
  async function openLocation(str, cwd) {
    const loc = L.parseLocation(str);
    let p = loc.path;
    if (/^~[\\/]/.test(p) && typeof APP !== 'undefined' && APP?.paths?.home) p = APP.paths.home + p.slice(1);
    if (!/^([A-Za-z]:[\\/]|\/)/.test(p)) { const base = cwd || sessionCwd() || C.root; if (!base) { toast('No folder to find that file in'); return; } p = L.joinPath(base, p.replace(/^\.\//, '')); }
    if (!C.on) await enter({ project: !C.root || !L.isUnder(C.root, p) ? (cwd && L.isUnder(cwd, p) ? cwd : sessionCwd() && L.isUnder(sessionCwd(), p) ? sessionCwd() : C.root || L.dirName(p)) : null });
    return openFile(p, { line: loc.line, col: loc.col, endLine: loc.endLine });
  }

  async function loadTab(t) {
    let r;
    try { r = await getJSON(`/api/code/read?path=${enc(t.path)}`); }
    catch (e) { t.kind = 'missing'; t.error = e.message; return; }
    t.mtime = r.mtime; t.size = r.size;
    if (r.image) { t.kind = 'image'; t.image = r.image; return; }
    if (r.binary) { t.kind = 'binary'; return; }
    if (r.tooLarge) { t.kind = 'big'; return; }
    t.kind = 'text'; t.encoding = r.encoding; t.readonly = !!r.readonly;
    const uri = M.Uri.file(t.path);
    let model = M.editor.getModel(uri);
    if (model) { if (model.getValue() !== r.text) model.setValue(r.text); background.delete(t.path); }
    else model = M.editor.createModel(r.text, undefined, uri);
    t.model = model; t.saved = model.getAlternativeVersionId(); t.dirty = false;
    t.subs.push(model.onDidChangeContent(() => onEdit(t)));
  }

  function onEdit(t) {
    if (t.applying) return;
    const dirty = t.model.getAlternativeVersionId() !== t.saved;
    if (dirty !== t.dirty || t.preview) { t.dirty = dirty; if (dirty) t.preview = false; markTab(t); }
    if (dirty && E.settings.autoSave === 'afterDelay' && !t.conflict) { clearTimeout(t.saveT); t.saveT = setTimeout(() => save(t, { quiet: true }), Math.max(200, Number(E.settings.autoSaveDelay) || 1000)); }
    if (t.path === C.active) { C.lastEdit = { path: t.path, position: editor.getPosition() }; scheduleGutter(t); renderStatus(); }
  }

  // ---------------------------------------------------------------- showing a tab
  function snapshotView() {
    const t = cur();
    if (!t || t.kind !== 'text' || !editor || editor.getModel() !== t.model) return;
    t.view = editor.saveViewState();
    const p = editor.getPosition();
    if (p) t.pos = { line: p.lineNumber, col: p.column, top: editor.getScrollTop() };
  }
  let activating = 0;
  async function activate(t, { focus = true } = {}) {
    const seq = ++activating;
    if (C.active !== t.path) { snapshotView(); if (cur() && cur().blame) setBlame(cur(), false); if (E.settings.autoSave === 'onFocusChange' && cur() && cur().dirty) save(cur(), { quiet: true }); }
    hideHunk();
    C.active = t.path;
    if (typeof WS !== 'undefined' && WS) WS.sync();
    C.recent = L.touch(C.recent, t.path, 50);
    renderTabs();
    if (!t.kind || t.kind === 'missing') { show({ loading: true }); await E.load().then(ensureEditor); await loadTab(t); if (seq !== activating) return; }
    show();
    if (t.kind === 'text') {
      if (editor.getModel() !== t.model) {
        editor.setModel(t.model);
        if (t.view) editor.restoreViewState(t.view);
      }
      editor.updateOptions({ readOnly: !!t.readonly });
      if (t.pos && (t.pos.jump || !t.view)) {
        const p = t.pos, line = Math.min(Math.max(1, p.line), t.model.getLineCount());
        const col = Math.min(p.col || 1, t.model.getLineMaxColumn(line));
        if (p.endLine || p.endCol) editor.setSelection(new M.Range(line, col, Math.min(p.endLine || line, t.model.getLineCount()), p.endLine && !p.endCol ? t.model.getLineMaxColumn(Math.min(p.endLine, t.model.getLineCount())) : (p.endCol || col)));
        else editor.setPosition({ lineNumber: line, column: col });
        if (p.jump) editor.revealLineInCenterIfOutsideViewport(line, 1); else if (p.top != null) editor.setScrollTop(p.top);
        p.jump = false;
      }
      if (t.diff) showDiff(t);
      if (focus) (t.diff && diffEd ? diffEd : editor).focus();
      scheduleGutter(t, 0);
      api.paintRefs && api.paintRefs();
    }
    renderCrumbs(); renderBanner(); renderStatus(); title();
    if (E.settings.revealInTree) tree.reveal(t.path, { select: document.activeElement !== $('#codeTree'), quiet: true }); else tree.setActive(t.path);
    syncLsp();
  }

  /** Which of the main area's panes is visible: the editor, a diff, an image or message, or the start page. */
  function show(o = {}) {
    const t = cur();
    const pane = !t ? 'empty' : o.loading ? 'loading' : t.kind === 'text' ? (t.diff ? 'diff' : 'editor') : 'other';
    main.dataset.pane = pane;
    if (pane === 'empty') renderEmpty();
    else if (pane === 'loading') $('#codeOther').innerHTML = '<div class="gload"><span class="gspin"></span><span>Opening...</span></div>';
    else if (pane === 'other') {
      const open = `<button class="chip" data-cact="default">Open with the default app</button> <button class="chip" data-cact="reveal">Reveal in folder</button>`;
      $('#codeOther').innerHTML = t.kind === 'image' ? `<div class="cimg"><img src="${t.image}" alt="${esc(t.name)}"><div class="note">${esc(t.name)} ${GL.dot} ${fmtSize(t.size)}</div></div>`
        : t.kind === 'missing' ? `<div class="cmsg">${icon('warnTri')}<b>${esc(t.name)} cannot be opened</b><span>${esc(t.error || 'File not found')}</span><div><button class="chip" data-cact="close">Close tab</button></div></div>`
        : `<div class="cmsg">${icon('file')}<b>${esc(t.name)}</b><span>${t.kind === 'big' ? `This file is ${fmtSize(t.size)}, too large to edit here.` : 'This is not a text file.'}</span><div>${open}</div></div>`;
    }
    if (!t || t.kind !== 'text') { $('#codeCrumbs').innerHTML = ''; renderBanner(); renderStatus(); }
  }
  const fmtSize = n => (n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
  $('#codeOther').addEventListener('click', e => {
    const b = e.target.closest('[data-cact]'), t = cur(); if (!b || !t) return;
    if (b.dataset.cact === 'close') closeTab(t, { force: true });
    else postJSON('/api/open', { path: t.path, mode: b.dataset.cact === 'reveal' ? 'reveal' : 'default' }).catch(fail);
  });
  function renderEmpty() {
    const k = n => `<kbd>${esc(accel(viewKey(n)))}</kbd>`;
    const el = $('#codeEmpty');
    if (C.loadingEditor) { el.innerHTML = '<div class="gload"><span class="gspin"></span><span>Loading the editor...</span></div>'; return; }
    if (!C.root) {
      const list = projectList().slice(0, 8);
      el.innerHTML = `<div class="cstart"><h2>${icon('code')} Code</h2><p>Open a project folder to browse and edit its files next to the chat.</p>
        <div><button class="pill" data-cact="folder">${icon('folder')}<span>Open a folder...</span></button></div>
        ${list.length ? `<div class="cstart-list">${list.map(p => `<button class="mi" data-proj="${esc(p.path)}"><svg class="i" viewBox="0 0 24 24">${IC.folder}</svg><span class="mt"><b>${esc(p.name)}</b><small>${esc(tilde(p.path))}</small></span><kbd>${esc(p.note || '')}</kbd></button>`).join('')}</div>` : ''}</div>`;
      return;
    }
    el.innerHTML = `<div class="cstart"><h2>${icon('code')} ${esc(L.baseName(C.root))}</h2>
      <dl class="ckeys"><dt>Search everywhere</dt><dd><kbd>Shift</kbd> <kbd>Shift</kbd></dd><dt>Go to file</dt><dd>${k('goToFile')}</dd><dt>Recent files</dt><dd>${k('recent')}</dd>
      <dt>Find in files</dt><dd>${k('findInFiles')}</dd><dt>Project tree</dt><dd>${k('focusTree')}</dd><dt>Add selection to the prompt</dt><dd>${k('addToPrompt')}</dd><dt>Note on the selection for the prompt</dt><dd>${k('annotate')}</dd><dt>Every editor action</dt><dd><kbd>${esc(accel(E.keyOf('editor.action.quickCommand') || 'F1'))}</kbd></dd></dl></div>`;
  }
  $('#codeEmpty').addEventListener('click', e => {
    if (e.target.closest('[data-cact="folder"]')) openFolder();
    const p = e.target.closest('[data-proj]'); if (p) setProject(p.dataset.proj);
  });

  // ================================================================ the editor
  const background = new Map(); // path -> model, for files a language server pointed at (not in a tab)
  const bgDirty = new Set(); let bgT = 0, bgBusy = Promise.resolve();
  /** Write every changed file that has no tab. Resolves when all of them are on disk. */
  function flushBackground() {
    clearTimeout(bgT);
    const paths = [...bgDirty]; bgDirty.clear();
    if (!paths.length) return bgBusy;
    bgBusy = bgBusy.then(() => Promise.all(paths.map(async p => {
      const m = background.get(p); if (!m || tabOf(p)) return;
      try { await postJSON('/api/code/write', { path: p, text: m.getValue(), force: true }); } catch (e) { toast(`Could not save ${L.baseName(p)}: ${e.message}`, { ms: 6000 }); }
    }))).then(() => { refreshGitSoon(); });
    return bgBusy;
  }
  async function ensureModel(uri) {
    if (uri.scheme !== 'file' || M.editor.getModel(uri)) return;
    const p = uri.fsPath;
    const r = await getJSON(`/api/code/read?path=${enc(p)}`);
    if (r.text == null || M.editor.getModel(uri)) return;
    const model = M.editor.createModel(r.text, undefined, uri);
    background.set(p, model);
    // A refactoring edits files that are not open in a tab: those go straight back to disk.
    model.onDidChangeContent(() => { if (!tabOf(p) && background.get(p) === model) { bgDirty.add(p); clearTimeout(bgT); bgT = setTimeout(flushBackground, 60); } });
    // Only so many stay around.
    while (background.size > 150) { const [old, m] = background.entries().next().value; background.delete(old); if (!tabOf(old)) m.dispose(); }
  }
  function ensureEditor() {
    if (editor) return;
    M = E.monaco;
    editor = M.editor.create($('#codeEditor'), { ...E.FIXED, ...E.options(), model: null });
    E.onSettings((s, patch) => {
      editor.updateOptions(E.options());
      if (diffEd) diffEd.updateOptions(E.options());
      if ('changeMarkers' in patch) { const t = cur(); if (t) scheduleGutter(t, 0); }
      if ('languageServers' in patch) syncLsp();
      if ('keymap' in patch) { renderTabs(); if (!cur()) renderEmpty(); }
      renderStatus();
    });
    editor.onDidChangeCursorPosition(e => {
      renderStatus();
      // A jump (a click far away, go to definition) is a place to come back to.
      if (e.reason === M.editor.CursorChangeReason.Explicit && lastPos && Math.abs(e.position.lineNumber - lastPos.line) > 12 && cur() && lastPos.path === cur().path && e.source !== 'keyboard') pushNav(lastPos);
      if (cur()) lastPos = { path: cur().path, line: e.position.lineNumber, col: e.position.column };
    });
    editor.onDidChangeCursorSelection(() => { renderStatus(); api.selectionChanged && api.selectionChanged(); });
    editor.onDidBlurEditorWidget(() => { const t = cur(); if (t && t.dirty && E.settings.autoSave === 'onFocusChange') save(t, { quiet: true }); });
    editor.onDidChangeModelLanguage(() => { renderStatus(); syncLsp(); });
    editor.onMouseDown(e => {
      if (e.target.type === M.editor.MouseTargetType.GUTTER_LINE_DECORATIONS && e.target.position && /\bcg-/.test(e.target.element?.className || '')) showHunk(e.target.position.lineNumber, e.event);
    });
    M.editor.onDidChangeMarkers(() => renderStatus());
    // Go to definition (and anything else that opens another file) goes through the tabs.
    M.editor.registerEditorOpener({
      openCodeEditor(_src, uri, sel) {
        if (uri.scheme !== 'file') return false;
        const line = sel ? (sel.startLineNumber || sel.lineNumber) : null, col = sel ? (sel.startColumn || sel.column) : null;
        openFile(uri.fsPath, { line, col, endLine: sel && sel.endLineNumber !== sel.startLineNumber ? sel.endLineNumber : null, endCol: sel && sel.endColumn ? sel.endColumn : null, preview: true });
        return true;
      },
    });
    M.editor.registerLinkOpener({ open(uri) { if (uri.scheme === 'file') { openFile(uri.fsPath); return true; } if (/^https?$/.test(uri.scheme) && typeof CMA !== 'undefined' && CMA.openUrl) { CMA.openUrl(uri.toString(true)); return true; } return false; } });
    registerActions();
    CodeLsp.configure({ hooks: { ensureModel, status: renderStatus, applyEdit: (edit, label) => applyEdit(edit, { label, announce: true }) }, onChange: () => { renderStatus(); api.lspChanged && api.lspChanged(); } });
    api.editorReady && api.editorReady(editor, M);
  }
  let lastPos = null;

  // ---------------------------------------------------------------- navigation history
  function here() { const t = cur(); if (!t) return null; const p = t.kind === 'text' && editor && editor.getModel() === t.model ? editor.getPosition() : null; return { path: t.path, line: p ? p.lineNumber : 1, col: p ? p.column : 1 }; }
  function pushNav(at = here()) {
    if (!at) return;
    const last = C.nav.back[C.nav.back.length - 1];
    if (last && last.path === at.path && Math.abs(last.line - at.line) < 3) return;
    C.nav.back.push(at); if (C.nav.back.length > 100) C.nav.back.shift();
    C.nav.fwd = [];
  }
  async function navigate(dir) {
    const from = dir < 0 ? C.nav.back : C.nav.fwd, to = dir < 0 ? C.nav.fwd : C.nav.back;
    const at = from.pop(); if (!at) return;
    const h = here(); if (h) to.push(h);
    const keep = { back: C.nav.back, fwd: C.nav.fwd };
    let t = tabOf(at.path);
    if (!t) { t = newTab(at.path, { preview: true }); C.tabs.push(t); }
    t.pos = { line: at.line, col: at.col, jump: true };
    await activate(t);
    C.nav = keep;
  }

  // ================================================================ saving
  /** Save a tab. Resolves true when the file on disk now holds the editor's text. */
  async function save(t, { quiet = false, force = false } = {}) {
    if (!t || t.kind !== 'text' || !t.model) return false;
    clearTimeout(t.saveT);
    if (!t.dirty && !force) return true;
    if (t.readonly) { if (!quiet) toast(`${t.name} is read-only`); return false; }
    if (t.saving) { await t.saving; if (!t.dirty) return true; }
    const explicit = !quiet;
    t.saving = (async () => {
      if (explicit && t.path === C.active) await tidy(t);
      const version = t.model.getAlternativeVersionId(), text = t.model.getValue();
      const r = await window.prompter.api('POST', '/api/code/write', { path: t.path, text, mtime: force ? null : t.mtime, force, encoding: t.encoding, create: t.conflict === 'deleted' && force });
      if (r.status >= 400) {
        const j = r.json || {};
        if (r.status === 409 && j.conflict) { t.conflict = j.conflict; markTab(t); if (t.path === C.active) renderBanner(); return false; }
        if (!quiet || !t.saveFailed) toast(`Could not save ${t.name}: ${j.error || r.status}`, { ms: 6000 });
        t.saveFailed = true;
        return false;
      }
      t.saveFailed = false; t.mtime = r.json.mtime; t.saved = version; t.conflict = null;
      t.dirty = t.model.getAlternativeVersionId() !== t.saved;
      markTab(t);
      if (t.path === C.active) { renderBanner(); renderStatus(); }
      refreshGitSoon();
      return !t.dirty;
    })().catch(e => { if (!quiet) fail(e); return false; });
    const ok = await t.saving; t.saving = null;
    return ok;
  }
  /** What Save does to the text first: format, trim trailing spaces, end with a newline (each a setting). */
  async function tidy(t) {
    const s = E.settings;
    try {
      if (s.formatOnSave && editor.getModel() === t.model) await editor.getAction('editor.action.formatDocument')?.run();
      if (s.trimTrailingWhitespace && editor.getModel() === t.model) await editor.getAction('editor.action.trimTrailingWhitespace')?.run();
      if (s.insertFinalNewline) { const n = t.model.getLineCount(); if (t.model.getLineLength(n) > 0) t.model.pushEditOperations([], [{ range: new M.Range(n, t.model.getLineMaxColumn(n), n, t.model.getLineMaxColumn(n)), text: t.model.getEOL() }], () => null); }
    } catch {}
  }
  async function saveAll(o = {}) { const dirty = C.tabs.filter(t => t.dirty && !t.conflict); await Promise.all(dirty.map(t => save(t, { quiet: true, ...o }))); return dirty.length; }

  // ================================================================ files changing on disk
  /** Look at the open files again: `paths` that changed, or (null) all of them. */
  async function diskChanged(paths) {
    const tabs = C.tabs.filter(t => t.kind && t.kind !== 'missing' && (!paths || paths.some(p => p === t.path || L.isUnder(p, t.path))));
    // Files a language server made us load are simply dropped; they are read again when needed.
    for (const [p, m] of [...background]) if (!tabOf(p) && (!paths || paths.includes(p))) { background.delete(p); m.dispose(); }
    if (!tabs.length) return;
    let st;
    try { st = (await postJSON('/api/code/stat', { paths: tabs.map(t => t.path) })).files; } catch { return; }
    for (let i = 0; i < tabs.length; i++) {
      const t = tabs[i], f = st[i];
      if (!f || !tabOf(t.path)) continue;
      if (!f.exists) { if (t.conflict !== 'deleted') { t.conflict = 'deleted'; markTab(t); if (t.path === C.active) renderBanner(); } continue; }
      if (t.conflict === 'deleted') { t.conflict = null; markTab(t); }
      if (Math.abs(f.mtime - t.mtime) <= 1) continue;
      if (t.kind !== 'text') { t.kind = null; if (t.path === C.active) activate(t, { focus: false }); continue; }
      if (t.saving) continue;
      let r; try { r = await getJSON(`/api/code/read?path=${enc(t.path)}`); } catch { continue; }
      if (r.text == null || !t.model) continue;
      if (r.text === t.model.getValue()) { t.mtime = r.mtime; if (t.conflict) { t.conflict = null; markTab(t); if (t.path === C.active) renderBanner(); } continue; }
      if (t.dirty) { t.conflict = 'changed'; t.diskText = r.text; t.diskMtime = r.mtime; markTab(t); if (t.path === C.active) renderBanner(); continue; }
      applyDisk(t, r.text, r.mtime);
    }
    const a = cur(); if (a && a.kind === 'text') scheduleGutter(a, 0);
  }
  /** Bring a buffer in line with the file, as one edit: the caret stays and Undo takes it back. */
  function applyDisk(t, text, mtime) {
    const e = L.minimalEdit(t.model.getValue(), text);
    t.applying = true;
    try {
      if (e) { const a = t.model.getPositionAt(e.start), b = t.model.getPositionAt(e.end); t.model.pushStackElement(); t.model.pushEditOperations([], [{ range: new M.Range(a.lineNumber, a.column, b.lineNumber, b.column), text: e.text }], () => null); t.model.pushStackElement(); }
    } finally { t.applying = false; }
    t.mtime = mtime; t.saved = t.model.getAlternativeVersionId(); t.dirty = false; t.conflict = null; t.diskText = null;
    markTab(t);
    if (t.path === C.active) { renderBanner(); renderStatus(); scheduleGutter(t, 0); }
  }
  function renderBanner() {
    const el = $('#codeBanner'), t = cur();
    if (!t || t.kind !== 'text' || (!t.conflict && !t.readonly)) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    el.className = 'cbanner' + (t.conflict ? ' warn' : '');
    el.innerHTML = t.conflict === 'changed' ? `${icon('warnTri')}<span><b>${esc(t.name)}</b> changed on disk and has changes here that are not saved.</span><span class="sp"></span><button class="chip" data-ban="compare">Compare</button><button class="chip" data-ban="theirs">Load from disk</button><button class="chip" data-ban="mine">Keep mine</button>`
      : t.conflict === 'deleted' ? `${icon('warnTri')}<span><b>${esc(t.name)}</b> was deleted or moved on disk.</span><span class="sp"></span><button class="chip" data-ban="mine">Save it again</button><button class="chip" data-ban="close">Close tab</button>`
        : `${icon('lock')}<span>This file is read-only.</span>`;
  }
  $('#codeBanner').addEventListener('click', async e => {
    const b = e.target.closest('[data-ban]'), t = cur(); if (!b || !t) return;
    const act = b.dataset.ban;
    if (act === 'close') return closeTab(t, { force: true });
    if (act === 'mine') { await save(t, { force: true }); return; }
    if (act === 'theirs' || act === 'compare') {
      let text = t.diskText, mtime = t.diskMtime;
      if (text == null) { try { const r = await getJSON(`/api/code/read?path=${enc(t.path)}`); text = r.text; mtime = r.mtime; } catch (err) { return fail(err); } }
      if (act === 'theirs') return applyDisk(t, text, mtime);
      t.diff = true; t.diffBase = { text, label: 'On disk' }; activate(t);
    }
  });

  // ---------------------------------------------------------------- watching the project
  function syncWatch() {
    // One stream per folder of the project.
    const want = C.on && !document.hidden ? roots() : [];
    C.watches = C.watches || new Map();
    for (const [r, w] of [...C.watches]) if (!want.includes(r)) { w.s.close(); C.watches.delete(r); }
    const ok = () => { C.watchOk = C.watches.size > 0 && [...C.watches.values()].every(w => w.ok); };
    for (const r of want) {
      if (C.watches.has(r)) continue;
      const w = { ok: false, s: openStream('/api/code/watch?root=' + enc(r), { reconnectMs: 5000 }) };
      C.watches.set(r, w);
      w.s.onmessage = e => { if (C.watches.get(r) !== w) return; let ev; try { ev = JSON.parse(e.data); } catch { return; } if (ev.ready) { w.ok = !ev.partial; ok(); return; } onWatch(ev); };
      w.s.onopen = o => { if (C.watches.get(r) === w && o && o.reconnected) { diskChanged(null); tree.refresh(null); refreshGitSoon(); } };
      w.s.onerror = () => { w.ok = false; ok(); };
    }
    ok();
  }
  const pend = { paths: new Set(), all: false, kinds: new Set(), timer: 0 };
  function onWatch(ev) {
    for (const k of ev.kinds || []) pend.kinds.add(k);
    if ((ev.kinds || []).includes('worktree')) { if (!ev.paths) pend.all = true; else for (const p of ev.paths) pend.paths.add(p); }
    if (!pend.timer) pend.timer = setTimeout(flushWatch, 80);
  }
  function flushWatch() {
    pend.timer = 0;
    const paths = pend.all ? null : [...pend.paths], kinds = pend.kinds, tree2 = pend.all || pend.paths.size > 0;
    pend.paths = new Set(); pend.all = false; pend.kinds = new Set();
    if (!C.on) return;
    if (tree2) { diskChanged(paths); tree.refresh(paths); }
    // A commit, checkout or reset moves what the files are compared with.
    if (kinds.has('refs') || kinds.has('index') || kinds.has('state')) { for (const t of C.tabs) t.head = undefined; const a = cur(); if (a && a.kind === 'text') scheduleGutter(a, 0); if (kinds.has('refs')) diskChanged(null); }
    refreshGitSoon();
  }
  // Where change notices do not reach (a network folder, Linux past its watch limit), the open
  // files are looked at every few seconds instead, and whenever the window is focused again.
  setInterval(() => { if (C.on && !document.hidden && !C.watchOk && C.tabs.length) diskChanged(null); }, 3000);
  window.addEventListener('focus', () => { if (C.on) { diskChanged(null); if (!C.watchOk) { tree.refresh(null); refreshGitSoon(); } } });
  window.addEventListener('blur', () => { if (C.on && E.settings.autoSave !== 'off') saveAll(); });
  document.addEventListener('visibilitychange', () => { syncWatch(); if (!document.hidden && C.on) { diskChanged(null); tree.refresh(null); refreshGitSoon(); } });
  // The agent must read what the editor shows: everything is saved before a message goes out.
  $('#input').addEventListener('focus', () => { if (C.on && E.settings.autoSave !== 'off') saveAll(); });

  // ================================================================ git
  let gitT = 0, gitBusy = false, gitAgain = false;
  function refreshGitSoon() { clearTimeout(gitT); gitT = setTimeout(refreshGit, 250); }
  async function refreshGit() {
    clearTimeout(gitT);
    if (!C.root || !C.on) return;
    if (gitBusy) { gitAgain = true; return; }
    gitBusy = true;
    const root = C.root, all = roots();
    try {
      // The branch shown is the project's own; changed files come from every folder's repository.
      const infos = await Promise.all(all.map(r => getJSON(`/api/code/git?root=${enc(r)}`).catch(() => null)));
      if (root !== C.root || !infos[0]) return;
      const seen = new Set(), files = [];
      for (const i of infos) for (const f of (i && i.files) || []) if (!seen.has(f[0])) { seen.add(f[0]); files.push(f); }
      const g = { ...infos[0], files };
      const sig = JSON.stringify([g.branch, g.files]);
      if (sig !== C.gitSig) { C.gitSig = sig; C.git = g; tree.setGit(g.files); renderSideTop(); renderTabs(); renderStatus(); if (typeof WS !== 'undefined' && WS) WS.refresh(); }
    } catch {} finally { gitBusy = false; if (gitAgain) { gitAgain = false; refreshGitSoon(); } }
  }

  // ---------------------------------------------------------------- change markers in the gutter
  let gutter = null; // the editor's decorations for the open file's changes
  function scheduleGutter(t, ms = 250) { clearTimeout(t.gutterT); t.gutterT = setTimeout(() => updateGutter(t), ms); }
  async function updateGutter(t) {
    if (!editor || t.kind !== 'text' || !t.model) return;
    if (!E.settings.changeMarkers) { t.hunks = []; if (t.path === C.active && gutter) gutter.clear(); return; }
    if (t.head === undefined) {
      t.head = null;
      try { const r = await getJSON(`/api/code/head?path=${enc(t.path)}`); t.head = r.text; t.headLines = r.text == null ? null : L.splitLines(r.text); } catch {}
      if (!tabOf(t.path) || !t.model) return;
    }
    t.hunks = t.head == null ? [] : L.diffLines(t.headLines, t.model.getLinesContent());
    if (t.path !== C.active || editor.getModel() !== t.model) return;
    const n = t.model.getLineCount();
    const half = n => (L.toHex(tokenColor(n)) || '').slice(0, 7) + '80'; // the theme's colour, half transparent
    const col = { added: half('--cg-added'), modified: half('--cg-modified'), deleted: half('--cg-deleted') };
    const decos = t.hunks.map(h => {
      const kind = L.hunkKind(h);
      // Deleted lines show as a mark between the lines around them.
      const first = kind === 'deleted' ? Math.min(Math.max(1, h.b + 1), n) : h.b + 1, last = kind === 'deleted' ? first : h.b + h.bn;
      const cls = kind === 'deleted' ? (h.b >= n ? 'cg-deleted cg-below' : 'cg-deleted') : 'cg-' + kind;
      return { range: new M.Range(first, 1, last, 1), options: { isWholeLine: true, linesDecorationsClassName: cls, overviewRuler: { color: col[kind], position: M.editor.OverviewRulerLane.Left }, minimap: { color: col[kind], position: M.editor.MinimapPosition.Gutter } } };
    });
    if (!gutter) gutter = editor.createDecorationsCollection(decos); else gutter.set(decos);
    renderStatus();
  }
  function hunkAt(t, line) {
    const n = t.model.getLineCount();
    return t.hunks.find(h => (h.bn ? line >= h.b + 1 && line <= h.b + h.bn : line === Math.min(Math.max(1, h.b + 1), n))) || null;
  }
  function hideHunk() { hunkPop.classList.remove('on'); hunkPop.innerHTML = ''; }
  /** The popup of a change marker: what the lines were, with Revert. */
  function showHunk(line, ev) {
    const t = cur(), h = t && hunkAt(t, line); if (!h) return;
    const old = t.headLines.slice(h.a, h.a + h.an), kind = L.hunkKind(h), i = t.hunks.indexOf(h);
    hunkPop.innerHTML = `<div class="ch-bar"><b>${kind === 'added' ? 'Added' : kind === 'deleted' ? 'Deleted' : 'Changed'} ${kind === 'added' ? h.bn : h.an} line${(kind === 'added' ? h.bn : h.an) === 1 ? '' : 's'}</b><span class="sp"></span>
      <button class="iconbtn sm" data-h="prev" title="Previous change"${i > 0 ? '' : ' disabled'}><svg class="i" viewBox="0 0 24 24">${IC.up}</svg></button><button class="iconbtn sm" data-h="next" title="Next change"${i < t.hunks.length - 1 ? '' : ' disabled'}><svg class="i" viewBox="0 0 24 24">${IC.down}</svg></button>
      <button class="chip" data-h="revert">Revert</button>${old.length ? '<button class="chip" data-h="copy">Copy</button>' : ''}<button class="chip" data-h="diff">Show diff</button><button class="iconbtn sm" data-h="close" title="Close"><svg class="i" viewBox="0 0 24 24">${IC.x}</svg></button></div>
      ${old.length ? `<pre class="ch-old">${esc(old.join('\n'))}</pre>` : '<div class="ch-none">These lines are new since the last commit.</div>'}`;
    hunkPop.classList.add('on');
    const er = $('#codeEditor').getBoundingClientRect();
    const y = ev ? ev.posy : er.top + editor.getTopForLineNumber(line) - editor.getScrollTop() + 20;
    hunkPop.style.left = Math.round(er.left + 56) + 'px';
    hunkPop.style.maxWidth = Math.round(Math.max(320, er.width - 120)) + 'px';
    const hgt = hunkPop.offsetHeight;
    hunkPop.style.top = Math.round(y + 14 + hgt > innerHeight - 10 ? Math.max(10, y - hgt - 10) : y + 14) + 'px';
    hunkPop.onclick = e => {
      const b = e.target.closest('[data-h]'); if (!b) return;
      const act = b.dataset.h;
      if (act === 'close') return hideHunk();
      if (act === 'copy') return copyText(old.join('\n'), 'the previous text');
      if (act === 'diff') { hideHunk(); return toggleDiff(true); }
      if (act === 'prev' || act === 'next') { hideHunk(); return gotoChange(act === 'next' ? 1 : -1, true); }
      if (act === 'revert') { hideHunk(); revertHunk(t, h); }
    };
  }
  function revertHunk(t, h) {
    const m = t.model, n = m.getLineCount(), eol = m.getEOL();
    const old = t.headLines.slice(h.a, h.a + h.an);
    let range, text;
    if (h.bn === 0) { // put deleted lines back
      if (h.b >= n) { range = new M.Range(n, m.getLineMaxColumn(n), n, m.getLineMaxColumn(n)); text = eol + old.join(eol); }
      else { range = new M.Range(h.b + 1, 1, h.b + 1, 1); text = old.join(eol) + eol; }
    } else if (h.b + h.bn >= n) { // the changed lines reach the end of the file
      if (h.an === 0 && h.b > 0) { range = new M.Range(h.b, m.getLineMaxColumn(h.b), n, m.getLineMaxColumn(n)); text = ''; }
      else { range = new M.Range(h.b + 1, 1, n, m.getLineMaxColumn(n)); text = old.join(eol); }
    } else { range = new M.Range(h.b + 1, 1, h.b + h.bn + 1, 1); text = old.length ? old.join(eol) + eol : ''; }
    editor.pushUndoStop(); editor.executeEdits('prompter.revert', [{ range, text }]); editor.pushUndoStop();
    editor.focus();
  }
  function gotoChange(dir, popup) {
    const t = cur(); if (!t || t.kind !== 'text' || !t.hunks.length) { toast('No changes in this file'); return; }
    const line = editor.getPosition().lineNumber, n = t.model.getLineCount();
    const at = h => Math.min(Math.max(1, h.b + 1), n);
    const list = dir > 0 ? t.hunks : t.hunks.slice().reverse();
    const h = list.find(x => (dir > 0 ? at(x) > line : at(x) + Math.max(0, x.bn - 1) < line)) || list[0];
    editor.setPosition({ lineNumber: at(h), column: 1 }); editor.revealLineInCenterIfOutsideViewport(at(h)); editor.focus();
    if (popup) setTimeout(() => showHunk(at(h)), 30);
  }

  // ---------------------------------------------------------------- diff with the last commit
  async function toggleDiff(want) {
    const t = cur(); if (!t || t.kind !== 'text') return;
    const on = want == null ? !t.diff : want;
    if (on && !t.diffBase) {
      if (t.head === undefined) await updateGutter(t);
      if (t.head == null) { toast(`${t.name} is not in the last commit`); return; }
    }
    if (!on) { t.diffBase = null; snapshotDiff(); }
    t.diff = on;
    await activate(t);
  }
  function snapshotDiff() { if (diffEd) { const m = diffEd.getModifiedEditor(), p = m.getPosition(); const t = cur(); if (t && p) { t.pos = { line: p.lineNumber, col: p.column, jump: true }; t.view = null; } } }
  function showDiff(t) {
    if (!diffEd) {
      diffEd = M.editor.createDiffEditor($('#codeDiff'), { ...E.FIXED, ...E.options(), glyphMargin: false, originalEditable: false, renderSideBySide: true, useInlineViewWhenSpaceIsLimited: true, hideUnchangedRegions: { enabled: true }, ignoreTrimWhitespace: false, renderOverviewRuler: true });
      diffEd.getModifiedEditor().onDidChangeCursorPosition(() => renderStatus());
    }
    const base = t.diffBase || { text: t.head || '', label: 'Last commit' };
    if (t.headModel) t.headModel.dispose();
    t.headModel = M.editor.createModel(base.text, t.model.getLanguageId());
    diffEd.setModel({ original: t.headModel, modified: t.model });
    diffEd.getModifiedEditor().updateOptions({ readOnly: !!t.readonly });
    if (t.pos) { diffEd.getModifiedEditor().setPosition({ lineNumber: Math.min(t.pos.line, t.model.getLineCount()), column: 1 }); diffEd.getModifiedEditor().revealLineInCenter(Math.min(t.pos.line, t.model.getLineCount())); }
  }

  // ---------------------------------------------------------------- blame in the gutter
  async function setBlame(t, on) {
    if (!t || t.kind !== 'text') return;
    if (!on) { t.blame = null; if (editor.getModel() === t.model) editor.updateOptions({ lineNumbers: E.options().lineNumbers, lineNumbersMinChars: E.FIXED.lineNumbersMinChars }); renderCrumbs(); return; }
    if (t.dirty) await save(t, { quiet: true });
    let b; try { b = await getJSON(`/api/code/blame?path=${enc(t.path)}`); } catch (e) { return fail(e); }
    t.blame = b;
    const w = Math.min(14, Math.max(4, ...b.commits.map(c => c.author.length)));
    const fmt = n => {
      const c = b.commits[b.lines[n - 1]];
      const blank = NBSP.repeat(11 + w + 1);
      if (!c || /^0+$/.test(c.sha)) return blank + String(n).padStart(4, NBSP);
      const d = new Date(c.time), date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      return `${date}${NBSP}${c.author.slice(0, w).padEnd(w, NBSP)}${NBSP}${String(n).padStart(4, NBSP)}`;
    };
    if (editor.getModel() === t.model) editor.updateOptions({ lineNumbers: fmt, lineNumbersMinChars: 16 + w });
    renderCrumbs();
  }

  // ================================================================ breadcrumbs and status bar
  function renderCrumbs() {
    const t = cur(), el = $('#codeCrumbs');
    if (!t || t.kind !== 'text') { el.innerHTML = ''; return; }
    const top = rootOf(t.path), r = top ? L.relPath(top, t.path) : null;
    const parts = r != null ? r.split('/') : L.slash(tilde(t.path)).split('/').filter(Boolean);
    let acc = r != null ? top : null;
    const segs = parts.map((p, i) => {
      if (acc != null) acc = L.joinPath(acc, p);
      const last = i === parts.length - 1;
      return `<button class="cc${last ? ' last' : ''}"${acc != null ? ` data-path="${esc(acc)}"` : ''} tabindex="-1">${esc(p)}</button>`;
    }).join(`<svg class="i sep" viewBox="0 0 24 24">${IC.chev}</svg>`);
    const st = tree.statusOf(t.path);
    el.innerHTML = `<div class="cc-path">${segs}</div><span class="sp"></span>
      <button class="cc-act${t.diff ? ' on' : ''}" data-cr="diff" title="Compare with the last commit"${t.head === null && !t.diff ? ' disabled' : ''}>${icon('diff')}<span>Diff${st ? '' : ''}</span></button>
      <button class="cc-act${t.blame ? ' on' : ''}" data-cr="blame" title="Annotate with git blame: who last changed each line">${icon('user')}<span>Blame</span></button>
      <button class="cc-act" data-cr="prompt" title="Add this file to the prompt">${icon('atSign')}<span>Add to prompt</span></button>`;
  }
  $('#codeCrumbs').addEventListener('click', e => {
    const a = e.target.closest('[data-cr]'), t = cur();
    if (a && t) { if (a.dataset.cr === 'diff') toggleDiff(); else if (a.dataset.cr === 'blame') setBlame(t, !t.blame); else api.addFiles([t.path]); return; }
    const c = e.target.closest('.cc[data-path]'); if (c) { tree.reveal(c.dataset.path); tree.focus(); }
  });

  function renderStatus() {
    const el = $('#codeStatus'), t = cur();
    const g = C.git;
    const left = [];
    if (g && g.branch) left.push(`<button class="cs" data-st="git" title="Open the Git view">${icon('branch')}<span>${esc(g.branch)}</span>${g.files.length ? `<span class="cs-n">${g.files.length} changed</span>` : ''}</button>`);
    const right = [];
    if (t && t.kind === 'text' && t.model && M) {
      const ed = t.diff && diffEd ? diffEd.getModifiedEditor() : editor;
      const marks = M.editor.getModelMarkers({ resource: t.model.uri });
      const errs = marks.filter(m => m.severity === M.MarkerSeverity.Error).length, warns = marks.filter(m => m.severity === M.MarkerSeverity.Warning).length;
      left.push(`<button class="cs${errs ? ' err' : warns ? ' warn' : ''}" data-st="problems" title="Next problem (${esc(accel(E.keyOf('editor.action.marker.next') || 'F8'))})">${icon(errs || warns ? 'warnTri' : 'check')}<span>${errs || warns ? `${errs} error${errs === 1 ? '' : 's'}, ${warns} warning${warns === 1 ? '' : 's'}` : 'No problems'}</span></button>`);
      if (t.hunks.length) left.push(`<button class="cs" data-st="changes" title="Next change since the last commit">${t.hunks.length} change${t.hunks.length === 1 ? '' : 's'}</button>`);
      const lang = t.model.getLanguageId();
      const ls = CodeLsp.statusFor(lang);
      if (ls && E.settings.languageServers) right.push(`<button class="cs lsp-${ls.state}" data-st="lsp" title="${esc(ls.def.name)} language server: ${esc(ls.state === 'running' ? 'running' : ls.state === 'starting' ? 'starting' : ls.state === 'missing' ? 'not installed' : ls.state === 'off' ? 'turned off' : ls.error || 'not running')}">${ls.state === 'starting' || ls.busy ? '<span class="gspin sm"></span>' : `<span class="lsp-dot"></span>`}<span>${esc(ls.busy || ls.def.name)}</span></button>`);
      const p = ed.getPosition(), sel = ed.getSelection();
      if (p) {
        const chars = sel && !sel.isEmpty() ? t.model.getValueLengthInRange(sel) : 0;
        right.push(`<button class="cs" data-st="line" title="Go to line">${p.lineNumber}:${p.column}${chars ? ` (${chars} selected)` : ''}</button>`);
      }
      const o = t.model.getOptions();
      right.push(`<button class="cs" data-st="indent" title="Indentation of this file">${o.insertSpaces ? `${o.tabSize} spaces` : 'Tab'}</button>`);
      right.push(`<button class="cs" data-st="eol" title="Line endings: click to change">${t.model.getEOL() === '\n' ? 'LF' : 'CRLF'}</button>`);
      right.push(`<span class="cs">${{ utf8: 'UTF-8', utf8bom: 'UTF-8 BOM', utf16le: 'UTF-16 LE', utf16be: 'UTF-16 BE' }[t.encoding] || 'UTF-8'}</span>`);
      right.push(`<span class="cs">${esc(lang)}</span>`);
      if (t.readonly) right.push(`<span class="cs">${icon('lock')}</span>`);
      right.push(`<span class="cs ${t.dirty ? 'unsaved' : ''}">${t.dirty ? (t.conflict ? 'Conflict' : 'Unsaved') : 'Saved'}</span>`);
    }
    el.innerHTML = left.join('') + '<span class="sp"></span>' + right.join('');
  }
  $('#codeStatus').addEventListener('click', e => {
    const b = e.target.closest('[data-st]'), t = cur(); if (!b) return;
    const k = b.dataset.st;
    if (k === 'git') return act.gitView();
    if (k === 'lsp') return api.openSettings && api.openSettings('lsp');
    if (!t || !editor) return;
    if (k === 'problems') { editor.focus(); editor.trigger('status', 'editor.action.marker.next', null); }
    else if (k === 'changes') gotoChange(1, true);
    else if (k === 'line') { editor.focus(); editor.trigger('status', 'editor.action.gotoLine', null); }
    else if (k === 'eol') { t.model.pushEOL(t.model.getEOL() === '\n' ? M.editor.EndOfLineSequence.CRLF : M.editor.EndOfLineSequence.LF); renderStatus(); }
    else if (k === 'indent') { const o = t.model.getOptions(); menuAt(e, [2, 4, 8].map(n => ({ id: 's' + n, type: 'radio', label: `${n} spaces`, checked: o.insertSpaces && o.tabSize === n, run: () => { t.model.updateOptions({ insertSpaces: true, tabSize: n, indentSize: n }); renderStatus(); } })).concat([{ id: 'tab', type: 'radio', label: 'Tabs', checked: !o.insertSpaces, run: () => { t.model.updateOptions({ insertSpaces: false }); renderStatus(); } }])); }
  });

  // ================================================================ language servers
  function syncLsp() {
    if (!M || !C.on) return;
    const langs = new Set(C.tabs.filter(t => t.model).map(t => t.model.getLanguageId()));
    CodeLsp.sync(C.root, langs).then(renderStatus).catch(() => {});
  }

  // ================================================================ file operations (tree)
  // ================================================================ refactoring
  /**
   * Apply a language server's WorkspaceEdit: text edits in any number of files (open or not),
   * and files created, renamed or deleted. Every file touched is saved, so the agent, git and
   * the servers all see the result at once. Resolves with the number of files changed.
   */
  async function applyEdit(edit, { label = '', announce = false } = {}) {
    if (!edit || !M) return 0;
    const ops = [];
    if (Array.isArray(edit.documentChanges)) for (const d of edit.documentChanges) ops.push(d.kind ? d : { kind: 'text', uri: d.textDocument.uri, edits: d.edits });
    else for (const [uri, edits] of Object.entries(edit.changes || {})) ops.push({ kind: 'text', uri, edits });
    if (!ops.length) return 0;
    const pathOf = u => { try { const x = M.Uri.parse(u); return x.scheme === 'file' ? x.fsPath : null; } catch { return null; } };
    // Everything is read first, together; then the edits go in.
    await Promise.all(ops.filter(o => o.kind === 'text').map(o => ensureModel(M.Uri.parse(o.uri)).catch(() => {})));
    const before = new Map(); // path -> text as it was (Undo)
    for (const o of ops) {
      const p = pathOf(o.uri || o.oldUri); if (!p) continue;
      if (o.kind === 'text') {
        const m = M.editor.getModel(M.Uri.file(p)); if (!m || !o.edits.length) continue;
        if (!before.has(p)) before.set(p, m.getValue());
        const t = tabOf(p);
        m.pushStackElement();
        m.pushEditOperations([], o.edits.map(e => ({ range: new M.Range(e.range.start.line + 1, e.range.start.character + 1, e.range.end.line + 1, e.range.end.character + 1), text: e.newText })), () => null);
        m.pushStackElement();
        if (t) t.preview = false;
      } else if (o.kind === 'create') {
        try { await postJSON('/api/code/create', { path: p }); before.set(p, null); } catch (e) { if (!(o.options && (o.options.ignoreIfExists || o.options.overwrite))) console.warn(e.message); }
      } else if (o.kind === 'rename') {
        const to = pathOf(o.newUri); if (!to) continue;
        await persist([p]);
        try { await postJSON('/api/code/rename', { from: p, to }); pathMoved(p, to); } catch (e) { fail(e); }
      } else if (o.kind === 'delete') {
        try { await postJSON('/api/code/remove', { paths: [p] }); } catch (e) { fail(e); }
      }
    }
    await persist([...before.keys()]);
    tree.refresh(null); refreshGitSoon();
    const n = before.size;
    if (announce && n) toast(`${label || 'Refactored'}: ${n} file${n === 1 ? '' : 's'} changed`, { undo: () => restore(before) });
    return n;
  }
  /** Save these files now: tabs through their own save, the rest straight to disk. */
  async function persist(paths) {
    await Promise.all(paths.map(p => { const t = tabOf(p); return t && t.dirty ? save(t, { quiet: true }) : null; }));
    await flushBackground();
  }
  /** Put files back as they were before a refactoring. */
  async function restore(before) {
    for (const [p, text] of before) {
      if (text == null) { await postJSON('/api/code/remove', { paths: [p] }).catch(() => {}); continue; }
      const m = M.editor.getModel(M.Uri.file(p));
      if (m) { if (m.getValue() !== text) { m.pushStackElement(); m.pushEditOperations([], [{ range: m.getFullModelRange(), text }], () => null); m.pushStackElement(); } }
      else await postJSON('/api/code/write', { path: p, text, force: true }).catch(() => {});
    }
    await persist([...before.keys()]);
    tree.refresh(null); refreshGitSoon();
  }
  /**
   * Rename or move files and folders: [{ from, to }]. The language servers are asked first which
   * imports and references point at them; those edits and the moves happen together.
   */
  async function movePaths(moves) {
    moves = moves.filter(m => m.from !== m.to);
    if (!moves.length) return;
    await saveAll({ quiet: true });
    let edits = [];
    if (CodeLsp.canRename()) { try { edits = await CodeLsp.willRename(moves); } catch {} }
    let changed = 0;
    for (const e of edits) changed += await applyEdit(e);
    const done = [];
    for (const m of moves) {
      try { const r = await postJSON('/api/code/rename', m); pathMoved(m.from, r.path); done.push({ from: m.from, to: r.path }); }
      catch (e) { fail(e); }
    }
    if (done.length) CodeLsp.didRename(done);
    await tree.refresh(null); refreshGitSoon();
    if (done.length) { tree.reveal(done[0].to); toast(`${done.length === 1 ? `Moved to ${rel(done[0].to)}` : `Moved ${done.length} items`}${changed ? `, ${changed} file${changed === 1 ? '' : 's'} updated` : ''}`, { ms: 2600 }); }
    return done;
  }

  /** Tabs follow a file or folder that was renamed or moved. */
  function pathMoved(from, to) {
    for (const t of C.tabs.slice()) {
      if (t.path !== from && !L.isUnder(from, t.path)) continue;
      const np = t.path === from ? to : L.joinPath(to, L.relPath(from, t.path));
      const wasActive = t.path === C.active, text = t.model && t.dirty ? t.model.getValue() : null, pos = t.path === C.active ? here() : null;
      const i = C.tabs.indexOf(t);
      disposeTab(t);
      const nt = newTab(np, { pos: pos ? { line: pos.line, col: pos.col, jump: true } : t.pos });
      C.tabs[i] = nt; nt.restore = text;
      if (wasActive) { C.active = np; activate(nt).then(() => { if (nt.restore != null && nt.model) { nt.model.setValue(nt.restore); nt.restore = null; } }); }
    }
    C.recent = C.recent.map(p => (p === from ? to : L.isUnder(from, p) ? L.joinPath(to, L.relPath(from, p)) : p));
    renderTabs(); saveStateSoon(); refreshGitSoon();
  }
  async function removePaths(paths) {
    paths = paths.filter(p => !roots().includes(p)); // a project folder is taken out of the project, never deleted
    if (!paths.length) return;
    const names = paths.map(p => L.baseName(p));
    const ok = await confirmDialog({ title: paths.length === 1 ? `Delete ${names[0]}?` : `Delete ${paths.length} items?`, body: `${paths.length === 1 ? 'It moves' : 'They move'} to the trash.${paths.length > 1 ? '\n' + names.slice(0, 12).join('\n') + (names.length > 12 ? '\n...' : '') : ''}`, ok: 'Delete', danger: true });
    if (!ok) return;
    try {
      await postJSON('/api/code/remove', { paths });
      for (const t of C.tabs.slice()) if (paths.some(p => t.path === p || L.isUnder(p, t.path))) await closeTab(t, { force: true });
      await tree.refresh(paths); refreshGitSoon();
      toast(paths.length === 1 ? `Moved ${names[0]} to the trash` : `Moved ${paths.length} items to the trash`);
    } catch (e) { fail(e); }
  }
  function treeMenu(e, row, paths) {
    const one = row && paths.length <= 1, dir = row ? (row.dir ? row.path : L.dirName(row.path)) : C.root;
    const isRoot = !!row && roots().includes(row.path);
    paths = paths.filter(p => !roots().includes(p) || p === (row && row.path));
    menuAt(e, [
      { id: 'newfile', label: 'New File...', icon: 'filePlus', run: () => tree.startNew(dir, false) },
      { id: 'newdir', label: 'New Folder...', icon: 'folderPlus', run: () => tree.startNew(dir, true) },
      CM.sep(),
      { id: 'open', label: 'Open', visible: !!row && !row.dir && one, run: () => openFile(row.path) },
      { id: 'prompt', label: paths.length > 1 ? `Add ${paths.length} Items to Prompt` : 'Add to Prompt', icon: 'atSign', visible: !!row, run: () => api.addFiles(paths.length ? paths : [row.path]) },
      { id: 'find', label: 'Find in Files Here...', icon: 'search', visible: !!row && row.dir && one, run: () => findIn(rel(row.path) + '/') },
      CM.sep(),
      { id: 'rename', label: 'Rename...', icon: 'rename', accel: 'F2', visible: !!row && one && !isRoot, run: () => tree.startRename(row.path) },
      { id: 'dup', label: 'Duplicate', icon: 'copy', visible: !!row && one && !isRoot, run: async () => { try { const r = await postJSON('/api/code/copy', { from: row.path }); await tree.refresh([r.path]); tree.reveal(r.path); tree.startRename(r.path); } catch (err) { fail(err); } } },
      { id: 'delete', label: paths.length > 1 ? `Delete ${paths.length} Items` : 'Delete', icon: 'trash', danger: true, visible: !!row && !isRoot, run: () => removePaths(paths.length ? paths : [row.path]) },
      { id: 'unroot', label: 'Remove Folder from Project', icon: 'x', visible: isRoot && row.path !== C.root, run: () => removeFolder(row.path) },
      CM.sep(),
      { id: 'copy', label: 'Copy Path', icon: 'copy', visible: !!row && one, run: () => copyText(row.path, 'path') },
      { id: 'copyrel', label: 'Copy Relative Path', visible: !!row && one, run: () => copyText(rel(row.path), 'path') },
      { id: 'reveal', label: 'Reveal in Folder', icon: 'folder', visible: !!row && one, run: () => postJSON('/api/open', { path: row.path, mode: 'reveal' }).catch(fail) },
      { id: 'github', label: 'View on GitHub', icon: 'globe', visible: !!row && one, run: () => viewOnGithub(row.path) },
      { id: 'term', label: 'Open Terminal Here', icon: 'terminal', visible: one || !row, electronOnly: false, run: () => openTerminalAt(dir) },
      { id: 'session', label: 'New Session Here', icon: 'spark', visible: !!row && row.dir && one, run: () => { GIT.setMode('prompt'); newSession(row.path); } },
      CM.sep(),
      { id: 'addroot', label: 'Add Folder to Project...', icon: 'folderPlus', run: () => addFolder() },
      { id: 'refresh', label: 'Refresh', icon: 'refresh', run: () => { tree.refresh(null); refreshGit(); } },
    ]);
  }
  /** Another folder next to the project's own: in the tree, in search, watched for changes. */
  async function addFolder(p) {
    if (!C.root) return p ? setProject(p) : openFolder();
    if (!p) {
      if (BRIDGE?.dialog?.openFolder) { const r = await BRIDGE.dialog.openFolder({ defaultPath: L.dirName(C.root) }); p = r && r[0]; }
      else p = (prompt('Folder to add (absolute path):', L.dirName(C.root)) || '').trim();
    }
    p = String(p || '').replace(/[\\/]+$/, '');
    if (!p) return;
    if (roots().includes(p)) { toast('That folder is already in the project'); return; }
    C.extra.push(p);
    await tree.setExtra(C.extra);
    renderSideTop(); renderTabs(); saveState(); syncWatch(); refreshGit();
    tree.reveal(p); toast(`Added ${L.baseName(p)}`, { ms: 1500 });
  }
  async function removeFolder(p) {
    C.extra = C.extra.filter(x => x !== p);
    await tree.setExtra(C.extra);
    renderSideTop(); renderTabs(); saveState(); syncWatch(); refreshGit();
  }
  function findIn(include) { palette.open('text'); const inc = document.getElementById('cpalInclude'); if (inc) { inc.value = include; inc.dispatchEvent(new Event('input')); } }
  async function openTerminalAt(dir) {
    try { if (window.Panes && Panes.dock) await Panes.dock.newShell(dir); } catch (e) { fail(e); }
  }

  $('#codeNewFile').onclick = () => { if (!C.root) return openFolder(); const c = tree.cursor(), r = c && tree.row(c); tree.startNew(r ? (r.dir ? r.path : L.dirName(r.path)) : C.root, false); };
  // The tree's less used actions are one menu, so its header is the project, New file and "more".
  $('#codeTreeMore').onclick = e => {
    const b = e.currentTarget, q = b.getBoundingClientRect();
    if (typeof CM === 'undefined') return;
    CM.open({ target: b, x: q.left, y: q.bottom + 4, anchor: b, invoker: b, source: 'button', items: [
      { id: 'locate', label: 'Select the open file', icon: 'locate', enabled: !!cur(), run: () => { const t = cur(); if (t) { tree.reveal(t.path); tree.focus(); } } },
      { id: 'collapse', label: 'Collapse all folders', icon: 'collapse', run: () => tree.collapseAll() },
      CM.sep(),
      { id: 'add', label: 'Add another folder...', icon: 'folderPlus', run: () => addFolder() },
    ] });
  };
  $('#codeProjBtn').onclick = () => palette.open('projects');
  $('#codeSearchBtn').onclick = () => palette.open('files');
  $('#codeSetBtn').onclick = () => api.openSettings && api.openSettings();
  $('#codeSideBtn').onclick = () => setCollapsed(!document.body.classList.contains('collapsed'));

  // ================================================================ the chat column
  const CHAT = { def: 460, min: 320 };
  function chatWidth(px) {
    const w = Math.round(Math.max(CHAT.min, Math.min(Number(px) || CHAT.def, innerWidth - 420)));
    document.documentElement.style.setProperty('--codeChatW', w + 'px');
    return w;
  }
  let chatW = chatWidth(store.get('prompter.code.chatW', CHAT.def));
  // Whether the chat is beside the code is the window's choice of views (the bar at the top right, git.js).
  const G0 = () => (typeof GIT !== 'undefined' && GIT) || null;
  function chatTo(on, o) { if (G0() && C.on) { G0().setShown('prompt', on); if (on && o && o.focus) $('#input').focus(); } else setChat(on, o); }
  function setChat(on, { focus = false } = {}) {
    C.chat = !!on; store.set('prompter.code.chat', C.chat);
    document.body.classList.toggle('codechat', C.chat);
    requestAnimationFrame(() => { S.doFit && S.doFit(); });
    if (C.chat && focus) $('#input').focus();
  }
  chatSizer.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault(); chatSizer.setPointerCapture(e.pointerId);
    const x0 = e.clientX, w0 = chatW;
    chatSizer.classList.add('drag'); document.body.classList.add('resizing', 'rv');
    const move = ev => { chatW = chatWidth(w0 + x0 - ev.clientX); };
    const up = () => { chatSizer.removeEventListener('pointermove', move); chatSizer.removeEventListener('pointerup', up); chatSizer.removeEventListener('lostpointercapture', up); chatSizer.classList.remove('drag'); document.body.classList.remove('resizing', 'rv'); store.set('prompter.code.chatW', chatW); S.doFit && S.doFit(); };
    chatSizer.addEventListener('pointermove', move); chatSizer.addEventListener('pointerup', up); chatSizer.addEventListener('lostpointercapture', up);
  });
  chatSizer.addEventListener('dblclick', () => { chatW = chatWidth(CHAT.def); store.set('prompter.code.chatW', chatW); });
  // The project tree's width: unset is the stylesheet's (narrower on small windows).
  function treeWidth(px) {
    if (px == null) { document.documentElement.style.removeProperty('--codeTreeW'); return null; }
    const w = Math.round(Math.max(160, Math.min(Number(px), Math.max(160, innerWidth * 0.5))));
    document.documentElement.style.setProperty('--codeTreeW', w + 'px');
    return w;
  }
  treeWidth(store.get('prompter.code.treeW', null));
  const saveTree = w => { store.set('prompter.code.treeW', w); S.doFit && S.doFit(); };
  treeSizer.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault(); treeSizer.setPointerCapture(e.pointerId);
    const x0 = e.clientX, w0 = side.getBoundingClientRect().width; let w = w0;
    treeSizer.classList.add('drag'); document.body.classList.add('resizing', 'rv');
    const move = ev => { w = treeWidth(w0 + ev.clientX - x0); };
    const up = () => { treeSizer.removeEventListener('pointermove', move); treeSizer.removeEventListener('pointerup', up); treeSizer.removeEventListener('lostpointercapture', up); treeSizer.classList.remove('drag'); document.body.classList.remove('resizing', 'rv'); if (w !== w0) saveTree(w); };
    treeSizer.addEventListener('pointermove', move); treeSizer.addEventListener('pointerup', up); treeSizer.addEventListener('lostpointercapture', up);
  });
  treeSizer.addEventListener('keydown', e => {
    const d = (e.shiftKey ? 64 : 16) * (e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0); if (!d) return;
    e.preventDefault(); saveTree(treeWidth(side.getBoundingClientRect().width + d));
  });
  treeSizer.addEventListener('dblclick', () => { treeWidth(null); saveTree(null); });
  chatSizer.addEventListener('keydown', e => { if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return; e.preventDefault(); chatW = chatWidth(chatW + (e.key === 'ArrowLeft' ? 16 : -16) * (e.shiftKey ? 4 : 1)); store.set('prompter.code.chatW', chatW); });
  window.addEventListener('resize', () => { if (C.on) chatW = chatWidth(chatW); });

  // ================================================================ entering and leaving
  // The terminal pane sits under the editor while the Code view is open, as in an IDE.
  const dockHome = { parent: $('#dock').parentElement };
  function moveDock(into) {
    const dock = $('#dock'), rz = $('#dockResizer');
    const parent = into ? main.querySelector('.cwork') : dockHome.parent;
    if (dock.parentElement === parent) return;
    parent.appendChild(rz); parent.appendChild(dock);
    requestAnimationFrame(() => S.doFit && S.doFit());
  }
  let selfEnter = false;
  async function enter({ project = null, also = null } = {}) {
    // (Changing the mode announces it; that announcement must not enter a second time.)
    C.on = true;
    if (G0() && (also || !G0().has('code'))) { selfEnter = true; try { G0().setMode('code', also || []); } finally { selfEnter = false; } }
    setChat(G0() ? G0().has('prompt') : C.chat);
    moveDock(true);
    // The project follows the session, but a folder of the session opened here on purpose (one of
    // its repositories) stays open when the view is left and entered again.
    const sc = E.settings.followSession && sessionCwd();
    const glob = typeof WS !== 'undefined' && WS && WS.state.global; // the window's own Code view keeps its project
    const want = project || (sc && !(C.root && glob) && !(C.root && (L.isUnder(sc, C.root) || (typeof WS !== 'undefined' && WS && WS.has(C.root)))) ? sc : null) || C.root || sc;
    if (!E.monaco) { C.loadingEditor = true; show(); }
    try { await E.load(); ensureEditor(); } catch (e) { fail(e); } finally { C.loadingEditor = false; }
    if (!C.on) return;
    if (want && (want !== C.root || tree.root !== want)) await setProject(want, { quiet: true });
    else if (!tree.root && C.root) { const r = C.root; C.root = null; await setProject(r, { quiet: true }); }
    else { const t = cur(); if (t) await activate(t, { focus: false }); else show(); }
    title(); renderSideTop();
    syncWatch(); refreshGit(); diskChanged(null); syncLsp();
    requestAnimationFrame(() => editor && editor.layout());
  }
  /** A folder (a repository of the session) as the project of the Code view; `file`: a file to open in it. */
  async function showFolder(p, { file = null } = {}) {
    p = String(p || '').replace(/[\\/]+$/, '');
    if (!p) return;
    await enter({ project: p });
    if (file) await openFile(file);
  }
  function leave() {
    if (!C.on) return;
    C.on = false;
    saveAll(); saveState(); hideHunk(); palette.close({ refocus: false });
    moveDock(false);
    document.body.classList.remove('codechat');
    syncWatch();
  }
  window.addEventListener('prompter-mode', e => { if (G0() ? !G0().has('code') : e.detail !== 'code') leave(); else if (!selfEnter) enter(); });
  window.addEventListener('beforeunload', () => { if (C.on) saveState(); });

  // ================================================================ keys
  // The view's own shortcuts (the editor's are in editor.js). 'Mod' is Cmd on macOS, Ctrl elsewhere.
  const VIEW_KEYS = {
    intellij: {
      mac: { goToFile: ['Mod+Shift+O'], search: ['Mod+O'], recent: ['Mod+E'], findInFiles: ['Mod+Shift+F'], closeTab: ['Mod+W'], nextTab: ['Mod+Shift+BracketRight', 'Ctrl+Tab'], prevTab: ['Mod+Shift+BracketLeft', 'Ctrl+Shift+Tab'], back: ['Mod+BracketLeft', 'Mod+Alt+Left'], forward: ['Mod+BracketRight', 'Mod+Alt+Right'], focusTree: ['Mod+1'], save: ['Mod+S'], revealInTree: ['Alt+F1'], gitView: ['Mod+K', 'Mod+9'], settings: ['Mod+Comma'], addToPrompt: ['Mod+Shift+L'], annotate: ['Mod+Alt+N'], toggleChat: ['Mod+Alt+C'], copyPath: ['Mod+Shift+C'], copyRef: ['Mod+Alt+Shift+C'], hideAll: ['Mod+Shift+F12'], terminal: ['Alt+F12'], reopenTab: ['Mod+Shift+T'], toggleDiff: ['Mod+Shift+D'], nextChange: ['Ctrl+Alt+Shift+Down'], prevChange: ['Ctrl+Alt+Shift+Up'], newFile: ['Mod+N'] },
      pc: { goToFile: ['Mod+Shift+N'], search: ['Mod+N'], recent: ['Mod+E'], findInFiles: ['Mod+Shift+F'], closeTab: ['Mod+F4'], nextTab: ['Alt+Right', 'Mod+Tab'], prevTab: ['Alt+Left', 'Mod+Shift+Tab'], back: ['Mod+Alt+Left'], forward: ['Mod+Alt+Right'], focusTree: ['Alt+1'], save: ['Mod+S'], revealInTree: ['Alt+F1'], gitView: ['Mod+K', 'Alt+9'], settings: ['Mod+Alt+S'], addToPrompt: ['Mod+Shift+L'], annotate: ['Mod+Alt+N'], toggleChat: ['Mod+Alt+C'], copyPath: ['Mod+Shift+C'], copyRef: ['Mod+Alt+Shift+C'], hideAll: ['Mod+Shift+F12'], terminal: ['Alt+F12'], reopenTab: ['Mod+Shift+T'], toggleDiff: ['Mod+Shift+D'], nextChange: ['Mod+Alt+Shift+Down'], prevChange: ['Mod+Alt+Shift+Up'], newFile: ['Alt+Insert'] },
    },
    vscode: {
      mac: { goToFile: ['Mod+P'], search: ['Mod+T'], recent: ['Ctrl+Tab'], findInFiles: ['Mod+Shift+F'], closeTab: ['Mod+W'], nextTab: ['Mod+Alt+Right', 'Mod+Shift+BracketRight'], prevTab: ['Mod+Alt+Left', 'Mod+Shift+BracketLeft'], back: ['Ctrl+Minus'], forward: ['Ctrl+Shift+Minus'], focusTree: ['Mod+0'], save: ['Mod+S'], revealInTree: ['Mod+Shift+R'], gitView: ['Ctrl+Shift+G'], settings: ['Mod+Comma'], addToPrompt: ['Mod+Shift+L'], annotate: ['Mod+Alt+N'], toggleChat: ['Mod+Alt+C'], copyPath: ['Mod+Alt+Shift+C'], copyRef: [], hideAll: [], terminal: ['Ctrl+Backquote'], reopenTab: ['Mod+Shift+T'], toggleDiff: ['Mod+Shift+D'], nextChange: ['Alt+F3'], prevChange: ['Alt+Shift+F3'], newFile: ['Mod+N'] },
      pc: { goToFile: ['Mod+P'], search: ['Mod+T'], recent: ['Mod+Tab'], findInFiles: ['Mod+Shift+F'], closeTab: ['Mod+W', 'Mod+F4'], nextTab: ['Mod+PageDown'], prevTab: ['Mod+PageUp'], back: ['Alt+Left'], forward: ['Alt+Right'], focusTree: ['Mod+0'], save: ['Mod+S'], revealInTree: ['Mod+Shift+R'], gitView: [], settings: ['Mod+Comma'], addToPrompt: ['Mod+Shift+L'], annotate: ['Mod+Alt+N'], toggleChat: ['Mod+Alt+C'], copyPath: ['Alt+Shift+C'], copyRef: [], hideAll: [], terminal: ['Mod+Backquote'], reopenTab: ['Mod+Shift+T'], toggleDiff: ['Mod+Shift+D'], nextChange: ['Alt+F3'], prevChange: ['Alt+Shift+F3'], newFile: ['Mod+N'] },
    },
  };
  const keyTable = () => (VIEW_KEYS[E.settings.keymap] || VIEW_KEYS.intellij)[E.isMac() ? 'mac' : 'pc'];
  const viewKey = name => (keyTable()[name] || [])[0] || '';
  let keyIndex = null, keyIndexFor = '';
  function keyLookup(combo) {
    const sig = E.settings.keymap + (E.isMac() ? 'm' : 'p');
    if (keyIndexFor !== sig) { keyIndex = new Map(); for (const [name, list] of Object.entries(keyTable())) for (const k of list) keyIndex.set(k, name); keyIndexFor = sig; }
    return keyIndex.get(combo) || null;
  }
  const CODE_NAMES = { ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down' };
  function comboOf(e) {
    const mac = E.isMac(), parts = [];
    if (mac ? e.ctrlKey : false) parts.push('Ctrl');
    if (mac ? e.metaKey : e.ctrlKey) parts.push('Mod');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    const c = e.code || '';
    const key = /^Key[A-Z]$/.test(c) ? c.slice(3) : /^Digit\d$/.test(c) ? c.slice(5) : CODE_NAMES[c] || c;
    if (!key || /^(Shift|Control|Alt|Meta|OS)/.test(key)) return '';
    // Keymap strings list modifiers as Ctrl, Mod, Alt, Shift.
    return [...parts, key].join('+');
  }
  // Shortcuts that work wherever the focus is while the Code view is open (also in the chat box).
  const ANYWHERE = new Set(['goToFile', 'search', 'recent', 'findInFiles', 'focusTree', 'toggleChat', 'hideAll', 'terminal']);
  const act = {
    goToFile: () => palette.open('files'), search: () => palette.open('files'), recent: () => palette.open('recent'), findInFiles: () => palette.open('text'),
    closeTab: () => closeTab(cur()), nextTab: () => stepTab(1), prevTab: () => stepTab(-1), back: () => navigate(-1), forward: () => navigate(1),
    focusTree: () => { if (document.body.classList.contains('collapsed')) setCollapsed(false); if (document.activeElement === $('#codeTree') && editor && cur()) editor.focus(); else tree.focus(); },
    save: async () => { const t = cur(); if (!t) return; const n = await saveAll(); const ok = await save(t); if (t.kind === 'text') toast(t.conflict ? `${t.name} changed on disk: see the bar above the editor` : ok ? (n > 1 ? `Saved ${n} files` : `Saved ${t.name}`) : `${t.name} was not saved`, { ms: 1200 }); },
    revealInTree: () => { const t = cur(); if (t) { if (document.body.classList.contains('collapsed')) setCollapsed(false); tree.reveal(t.path); tree.focus(); } },
    gitView: () => { if (typeof GIT !== 'undefined' && GIT) GIT.switchMode('git'); },
    settings: () => api.openSettings && api.openSettings(), addToPrompt: () => api.addSelection && api.addSelection(), annotate: () => api.annotate && api.annotate(),
    toggleChat: () => chatTo(!C.chat, { focus: true }),
    copyPath: () => { const t = cur(); if (t) copyText(t.path, 'path'); },
    copyRef: () => { const t = cur(), h = here(); if (t && h) copyText(`${rel(t.path)}:${h.line}`, 'reference'); },
    hideAll: () => { const hide = !document.body.classList.contains('collapsed') || C.chat; setCollapsed(hide); chatTo(!hide); },
    terminal: () => { const d = window.Panes && Panes.dock; if (!d) return; if (d.isOpen()) d.hide(); else if (!d.tabs().length && C.root) d.newShell(C.root); else d.open(true); },
    reopenTab: () => { const p = C.closed.shift(); if (p) openFile(p); },
    toggleDiff: () => toggleDiff(), nextChange: () => gotoChange(1, true), prevChange: () => gotoChange(-1, true),
    newFile: () => $('#codeNewFile').click(),
  };
  function stepTab(d) { if (C.tabs.length < 2) return; const i = C.tabs.findIndex(t => t.path === C.active); activate(C.tabs[(i + d + C.tabs.length) % C.tabs.length]); }

  let shiftAt = 0, shiftClean = false;
  window.addEventListener('keydown', e => {
    if (!C.on) return;
    if (e.key === 'Shift' && !e.repeat) { shiftClean = !e.ctrlKey && !e.metaKey && !e.altKey; return; }
    shiftClean = false; shiftAt = 0;
    if (document.querySelector('.modal.on')) return;
    if (palette.isOpen()) return; // the popup has its own keys
    const combo = comboOf(e); if (!combo) return;
    const name = keyLookup(combo); if (!name) return;
    const t = e.target, inCode = !t || t === document.body || main.contains(t) || side.contains(t);
    if (!inCode && !ANYWHERE.has(name)) return;
    if (t && t.closest && t.closest('.xterm')) return; // a terminal's keys are the terminal's
    if (name === 'newFile' && !side.contains(t)) return;
    if (t && t.classList && t.classList.contains('tedit')) return;
    e.preventDefault(); e.stopPropagation();
    act[name]();
  }, true);
  // Shift pressed twice: Search Everywhere, as in a JetBrains IDE.
  window.addEventListener('keyup', e => {
    if (!C.on || e.key !== 'Shift' || !shiftClean) return;
    const now = performance.now();
    if (now - shiftAt < 380 && !document.querySelector('.modal.on') && !(e.target && e.target.closest && e.target.closest('.xterm'))) { shiftAt = 0; if (palette.isOpen()) palette.close(); else palette.open('files'); }
    else shiftAt = now;
  }, true);
  window.addEventListener('mousedown', e => { shiftAt = 0; if (hunkPop.classList.contains('on') && !hunkPop.contains(e.target)) hideHunk(); }, true);

  /** Editor actions of Prompter's own: in the editor's menu (right click) and in its list of every action. */
  function registerActions() {
    const add = (id, label, run, o = {}) => M.editor.addEditorAction({ id, label, run: () => run(), ...o });
    add('prompter.addToPrompt', 'Add Selection to Prompt', () => act.addToPrompt(), { contextMenuGroupId: '0_prompter', contextMenuOrder: 1 });
    add('prompter.annotate', 'Add Note for Prompt...', () => act.annotate(), { contextMenuGroupId: '0_prompter', contextMenuOrder: 2 });
    add('prompter.addFile', 'Add File to Prompt', () => { const t = cur(); if (t) api.addFiles([t.path]); }, { contextMenuGroupId: '0_prompter', contextMenuOrder: 3 });
    add('prompter.diff', 'Compare with Last Commit', () => toggleDiff(), { contextMenuGroupId: '8_prompter_git', contextMenuOrder: 1 });
    add('prompter.blame', 'Annotate with Git Blame', () => { const t = cur(); if (t) setBlame(t, !t.blame); }, { contextMenuGroupId: '8_prompter_git', contextMenuOrder: 2 });
    add('prompter.nextChange', 'Next Change', () => gotoChange(1, true));
    add('prompter.prevChange', 'Previous Change', () => gotoChange(-1, true));
    add('prompter.revealInTree', 'Select in Project Tree', () => act.revealInTree(), { contextMenuGroupId: '8_prompter_git', contextMenuOrder: 3 });
    add('prompter.copyRef', 'Copy Reference (path:line)', () => act.copyRef());
    add('prompter.findInFiles', 'Find in Files...', () => act.findInFiles());
    add('prompter.goToFile', 'Go to File...', () => act.goToFile());
    add('prompter.recent', 'Recent Files', () => act.recent());
    add('prompter.save', 'Save', () => act.save());
    add('prompter.settings', 'Editor Settings...', () => act.settings());
    add('prompter.toggleCase', 'Toggle Case', () => {
      const sels = editor.getSelections() || [], m = editor.getModel();
      const edits = sels.map(s => { const r = s.isEmpty() ? (m.getWordAtPosition(s.getPosition()) ? new M.Range(s.startLineNumber, m.getWordAtPosition(s.getPosition()).startColumn, s.startLineNumber, m.getWordAtPosition(s.getPosition()).endColumn) : null) : s; if (!r) return null; const tx = m.getValueInRange(r); return { range: r, text: tx === tx.toUpperCase() ? tx.toLowerCase() : tx.toUpperCase() }; }).filter(Boolean);
      if (edits.length) { editor.pushUndoStop(); editor.executeEdits('prompter.case', edits, sels); editor.pushUndoStop(); }
    });
    add('prompter.lastEdit', 'Last Edit Location', () => { const le = C.lastEdit; if (le) openFile(le.path, { line: le.position.lineNumber, col: le.position.column }); });
  }

  // ================================================================ public
  // prompt.js and settings.js add to this (addFiles, addSelection, annotate, openSettings ...).
  const api = {
    state: C, tree, palette, applyEdit, movePaths, enter, leave, showFolder, openFile, openLocation, setProject, openFolder, addFolder, removeFolder, roots, save, saveAll, closeTab, setChat, cur, tabOf, rel, here,
    refreshGit, syncLsp, viewKey, accel, act, renderStatus, menuAt, toggleDiff, gotoChange,
    get editor() { return editor; }, get monaco() { return M; },
    /** How a whole file is named in a prompt: "@path", relative to the session folder when inside it. */
    mention(p) { const c = sessionCwd(), r = c ? L.relPath(c, p) : null; const s = r != null && r !== '' ? r : L.slash(p); return /\s/.test(s) ? `@"${s}"` : '@' + s; },
    isOpen: () => C.on,
  };
  return api;
})();
