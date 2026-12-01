// Git view: a GitHub Desktop-style client for the repositories next to Prompter's sessions.
// Prompting vs Git is a top-level mode (sidebar footer switch, Ctrl+Shift+G). In Git mode the
// sidebar lists repositories (favourites, then by owner) and the main area shows the chosen one:
// toolbar (repository, branch, fetch/pull/push), Changes, History and Actions tabs.
// Server side: src/server/git (every git/gh call happens there, never in the page).
// Uses helpers from app.js ($, $$, esc, icon, IC, toast, confirmDialog, getJSON, postJSON, ago,
// dur, tilde, copyText, store, S, newSession, setView) and CM / CMA / Panes when present.
'use strict';

const GIT = (() => {
  Object.assign(IC, {
    branch: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="7" r="2"/><path d="M6 7v10M18 9c0 5-6 4-12 8"/>',
    repo: '<path d="M5 4a2 2 0 012-2h12v16H7a2 2 0 00-2 2zM5 20a2 2 0 002 2h12v-4"/>',
    star: '<path d="M12 3l2.7 5.6 6.1.8-4.5 4.2 1.1 6.1L12 16.8 6.6 19.7l1.1-6.1L3.2 9.4l6.1-.8z"/>',
    commit: '<circle cx="12" cy="12" r="3.5"/><path d="M3 12h5.5M15.5 12H21"/>',
    up: '<path d="M12 19V5M6 11l6-6 6 6"/>', down: '<path d="M12 5v14M6 13l6 6 6-6"/>',
    sync: '<path d="M20 11a8 8 0 00-14.3-4.9M4 13a8 8 0 0014.3 4.9M5 3v4h4M19 21v-4h-4"/>',
    play: '<circle cx="12" cy="12" r="9"/><path d="M10 8.5v7l5.5-3.5z"/>', xcircle: '<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>',
    okcircle: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.7 2.7L16 9.8"/>', clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    skip: '<circle cx="12" cy="12" r="9"/><path d="M8 12h8"/>', pr: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="19" r="2"/><path d="M6 7v10M18 17V9a3 3 0 00-3-3h-4M13 3.5L10.5 6 13 8.5"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0116 0"/>', merge: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="12" r="2"/><path d="M6 7v10M6 7c0 4 4 5 10 5"/>',
    undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 010 12h-3"/>',
  });

  const G = {
    mode: store.get('prompter.mode', 'prompt'), repos: [], favs: [], roots: [], customRoots: false, loaded: false,
    repo: store.get('prompter.git.repo', null), tab: store.get('prompter.git.tab', 'changes'), query: '',
    status: null, sel: null, excluded: new Set(), hunkOff: new Map(), hunkCount: new Map(), diff: null,
    hist: { commits: [], sel: null, info: null, file: null, more: true, loading: false },
    runs: { list: null, sel: null, detail: null, branchOnly: false, logs: new Map() },
    branches: null, prs: null, identity: null, accounts: null, emails: null, fetchedAt: null,
    busy: null, closed: new Set(store.get('prompter.git.closed', [])),
  };
  const enc = encodeURIComponent;
  const api = (name, params = {}) => getJSON(`/api/git/${name}?` + Object.entries(params).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}=${enc(v)}`).join('&'));
  const post = (name, body) => postJSON(`/api/git/${name}`, body);
  const cur = () => G.repos.find(r => r.path === G.repo) || null;
  const relTime = ms => (ms ? (ago(ms) === 'now' ? 'just now' : ago(ms) + ' ago') : '');
  const fmtDur = ms => (ms == null ? '' : ms < 60000 ? Math.max(1, Math.round(ms / 1000)) + 's' : dur(ms));
  const ghUrl = (r, suffix = '') => (r && r.host && r.owner ? `https://${r.host}/${r.owner}/${r.remoteName || r.name}${suffix}` : null);
  function openUrl(u) { if (!u) return; if (typeof CMA !== 'undefined' && CMA.openUrl) CMA.openUrl(u, { external: true }); else window.open(u, '_blank', 'noopener'); }
  const fail = e => toast((e && e.message) || String(e), { ms: 6000 });

  // ================================================================ DOM scaffolding
  const side = document.createElement('div');
  side.id = 'gitSide';
  side.innerHTML = `<div class="gside-top">
      <div class="search"><svg class="i" viewBox="0 0 24 24">${IC.search}</svg><input id="gitSearch" data-ctx-field="search" placeholder="Filter repositories" autocomplete="off"></div>
      <button class="iconbtn" id="gitAddBtn" title="Add repository" aria-haspopup="menu">${icon('plus')}</button>
      <button class="iconbtn" id="gitCollapseBtn" title="Hide sidebar (Ctrl+B)"><svg class="i" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/></svg></button>
    </div>
    <div id="gitRepoList" role="listbox" aria-label="Repositories"></div>`;
  $('#side').insertBefore(side, $('#list'));
  $('#gitCollapseBtn').onclick = () => (typeof setCollapsed === 'function' ? setCollapsed(true) : $('#collapseBtn')?.click());

  const seg = document.createElement('div');
  seg.className = 'seg modeseg'; seg.id = 'modeSeg'; seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', 'Mode');
  seg.title = 'Prompting or Git (Ctrl+Shift+G)';
  seg.innerHTML = `<button data-m="prompt" title="Prompting" aria-label="Prompting">${icon('spark')}</button><button data-m="git" title="Git (Ctrl+Shift+G)" aria-label="Git">${icon('branch')}</button>`;
  const vs = $('#viewSeg');
  if (vs) vs.after(seg); else $('#sidefoot').prepend(seg);

  const main = document.createElement('section');
  main.id = 'gitMain'; main.setAttribute('aria-label', 'Git');
  $('#center').insertBefore(main, $('#main'));

  const openBtn = document.createElement('button');
  openBtn.className = 'iconbtn'; openBtn.id = 'gitOpenBtn'; openBtn.hidden = true;
  openBtn.title = 'Open in Git view (Ctrl+Shift+G)'; openBtn.innerHTML = icon('branch');
  $('#paneToggles')?.prepend(openBtn);

  const pop = document.createElement('div');
  pop.className = 'menu gpop'; pop.id = 'gitPop';
  document.body.appendChild(pop);

  const modal = document.createElement('div');
  modal.className = 'modal'; modal.id = 'gitModal'; modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true');
  modal.innerHTML = '<div class="mbox narrow"><header><b id="gitModalTitle"></b><span class="sp"></span><button class="iconbtn" data-gclose>' + GL.cross + '</button></header><form class="mbody" id="gitModalBody" autocomplete="off"></form><footer><span class="note" id="gitModalNote"></span><span class="sp"></span><button class="linkbtn" type="button" data-gclose>Cancel</button><button class="pill" id="gitModalOk" type="button">OK</button></footer></div>';
  document.body.appendChild(modal);

  /** A small form dialog. Resolves with the form's values (an object) or null when cancelled. */
  function dialog({ title, html, ok = 'OK', danger = false, wide = false, onOpen, validate }) {
    return new Promise(resolve => {
      $('#gitModalTitle').textContent = title;
      const body = $('#gitModalBody');
      body.innerHTML = html; $('#gitModalNote').textContent = '';
      modal.querySelector('.mbox').classList.toggle('wide', wide);
      const okBtn = $('#gitModalOk'); okBtn.textContent = ok; okBtn.classList.toggle('danger', danger); okBtn.disabled = false;
      const prev = document.activeElement;
      const done = v => { modal.classList.remove('on'); modal.onclick = modal.onkeydown = okBtn.onclick = body.onsubmit = null; if (prev && prev.focus) prev.focus({ preventScroll: true }); resolve(v); };
      const values = () => { const o = {}; for (const el of body.querySelectorAll('[name]')) { if ((el.type === 'radio' || el.type === 'checkbox') && !el.checked) continue; o[el.name] = el.value; } return o; };
      const submit = async () => {
        const v = values();
        if (validate) { const err = await validate(v); if (err) { $('#gitModalNote').textContent = err; return; } }
        done(v);
      };
      okBtn.onclick = submit;
      body.onsubmit = e => { e.preventDefault(); submit(); };
      modal.onclick = e => { if (e.target === modal || e.target.closest('[data-gclose]')) done(null); };
      modal.onkeydown = e => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } };
      modal.classList.add('on');
      if (onOpen) onOpen(body, { note: t => { $('#gitModalNote').textContent = t; }, ok: okBtn });
      (body.querySelector('input:not([type=radio]):not([type=checkbox]), textarea, select') || okBtn).focus();
    });
  }

  // ================================================================ mode
  function setMode(m) {
    G.mode = m === 'git' ? 'git' : 'prompt';
    store.set('prompter.mode', G.mode);
    document.body.classList.toggle('gitmode', G.mode === 'git');
    $$('#modeSeg button').forEach(b => b.classList.toggle('on', b.dataset.m === G.mode));
    closePop();
    if (G.mode === 'git') {
      document.title = (cur() ? cur().name + ' ' + GL.dot + ' ' : '') + 'Git ' + GL.dot + ' Prompter';
      if (!G.loaded) loadRepos(); else { renderSide(); render(); refreshRepo(); }
      loadAccounts();
    } else document.title = S.meta?.title ? `${S.meta.title} ${GL.dot} Prompter` : 'Prompter';
    syncOpenBtn();
  }
  seg.addEventListener('click', e => { const b = e.target.closest('button[data-m]'); if (b) setMode(b.dataset.m); });
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'g') { e.preventDefault(); setMode(G.mode === 'git' ? 'prompt' : 'git'); }
    if (e.key === 'Escape' && pop.classList.contains('on')) { e.stopPropagation(); closePop(); }
  }, true);

  // ================================================================ repository list (sidebar)
  async function loadRepos({ refresh = false, fast = false } = {}) {
    try {
      const d = await api('repos', { refresh: refresh ? 1 : null, fast: fast ? 1 : null });
      if (fast && G.loaded) return;
      G.repos = d.repos; G.favs = d.favourites; G.roots = d.roots; G.customRoots = d.customRoots; G.loaded = !fast;
    } catch (e) { if (G.mode === 'git') fail(e); return; }
    if (G.repo && !G.repos.some(r => r.path === G.repo)) G.repo = null;
    syncOpenBtn();
    if (G.mode !== 'git') return;
    renderSide();
    if (!G.status && G.repo) selectRepo(G.repo); else renderToolbar();
    if (!G.repo) render();
  }
  function groups() {
    const q = G.query.trim().toLowerCase();
    const hit = r => !q || [r.name, r.owner, r.path].some(x => String(x || '').toLowerCase().includes(q));
    const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    const list = G.repos.filter(hit), out = [];
    const favs = list.filter(r => r.favourite).sort(byName);
    if (favs.length) out.push({ key: '__fav', name: 'Favourites', repos: favs });
    const owners = new Map();
    for (const r of list) { if (r.favourite) continue; const k = r.owner || ''; if (!owners.has(k)) owners.set(k, []); owners.get(k).push(r); }
    [...owners.keys()].sort((a, b) => (a === '') - (b === '') || a.localeCompare(b, undefined, { sensitivity: 'base' }))
      .forEach(k => out.push({ key: k || '__other', name: k || 'Other', repos: owners.get(k).sort(byName) }));
    return out;
  }
  const abBadges = r => (r.ahead ? `<span class="gab" title="${r.ahead} to push">${icon('up')}${r.ahead}</span>` : '') + (r.behind ? `<span class="gab" title="${r.behind} to pull">${icon('down')}${r.behind}</span>` : '');
  function renderSide() {
    const el = $('#gitRepoList');
    if (!G.loaded) { el.innerHTML = '<div class="gempty-side">Looking for repositories...</div>'; return; }
    const gs = groups();
    if (!gs.length) {
      el.innerHTML = `<div class="gempty-side">${G.query ? 'No repositories match.' : `No repositories found in ${G.roots.map(r => esc(tilde(r))).join(', ') || 'the scanned folders'}.`}<br><button class="chip" data-gact="add">Add existing repository...</button> <button class="chip" data-gact="clone">Clone...</button></div>`;
      return;
    }
    el.innerHTML = gs.map(g => `<div class="group${G.closed.has(g.key) && !G.query ? ' closed' : ''}" data-key="${esc(g.key)}">
      <div class="ghead" data-gtoggle="${esc(g.key)}">${icon('chev', 'i chev')}<span class="name">${g.key === '__fav' ? icon('star', 'i gstar') : ''}${esc(g.name)}</span><span class="count">${g.repos.length}</span></div>
      <div class="gitems">${g.repos.map(r => `<div class="item grepo${r.path === G.repo ? ' active' : ''}" role="option" tabindex="-1" aria-selected="${r.path === G.repo}" data-path="${esc(r.path)}" title="${esc(tilde(r.path))}">
        ${icon('repo')}<span class="t">${esc(r.name)}${r.branch ? `<small>${esc(r.branch)}</small>` : ''}</span>${abBadges(r)}${r.favourite ? icon('star', 'i gstar') : ''}
        <button class="more" data-gmore title="Repository actions" aria-haspopup="menu">${icon('more')}</button></div>`).join('')}</div></div>`).join('');
  }
  $('#gitRepoList').addEventListener('click', e => {
    const t = e.target.closest('[data-gtoggle]');
    if (t) { const k = t.dataset.gtoggle; if (G.closed.has(k)) G.closed.delete(k); else G.closed.add(k); store.set('prompter.git.closed', [...G.closed]); renderSide(); return; }
    const a = e.target.closest('[data-gact]');
    if (a) { if (a.dataset.gact === 'add') addExisting(); else cloneDialog(); return; }
    const it = e.target.closest('.grepo');
    if (!it) return;
    if (e.target.closest('[data-gmore]')) { e.stopPropagation(); return typeof CM !== 'undefined' && CM.openFor(it, e.target.closest('[data-gmore]')); }
    selectRepo(it.dataset.path);
  });
  $('#gitSearch').addEventListener('input', e => { G.query = e.target.value; renderSide(); });
  $('#gitAddBtn').addEventListener('click', e => menuAt(e.currentTarget, [
    { id: 'add', label: 'Add existing repository...', icon: 'folder', run: addExisting },
    { id: 'clone', label: 'Clone repository...', icon: 'down', run: cloneDialog },
    CM.sep(),
    { id: 'roots', label: 'Repository folders...', icon: 'sliders', run: rootsDialog },
    { id: 'refresh', label: 'Refresh list', icon: 'refresh', run: () => loadRepos({ refresh: true }) },
  ]));
  function menuAt(anchor, items) {
    if (typeof CM === 'undefined') return;
    const r = anchor.getBoundingClientRect();
    CM.open({ target: anchor, items, x: r.left, y: r.bottom + 4, anchor, invoker: anchor, source: 'button' });
  }

  async function addExisting() {
    let p = null;
    if (BRIDGE?.dialog?.openFolder) { const r = await BRIDGE.dialog.openFolder({ defaultPath: G.roots[0] }); p = r && r[0]; if (!p) return; }
    else {
      const v = await dialog({ title: 'Add existing repository', ok: 'Add repository', html: `<p class="note">The folder of a git repository on this computer (or any folder inside one).</p><label class="gfield"><span>Local path</span><input name="path" placeholder="${esc(G.roots[0] ? G.roots[0] + '/my-project' : '/path/to/repo')}" spellcheck="false"></label>`, validate: v => (v.path.trim() ? '' : 'Enter a folder path') });
      if (!v) return; p = v.path.trim();
    }
    try { const r = await post('repo-add', { path: p }); toast(`Added ${r.name}`); await loadRepos({ refresh: true }); selectRepo(r.path); } catch (e) { fail(e); }
  }
  async function rootsDialog() {
    const v = await dialog({
      title: 'Repository folders', ok: 'Save', wide: true,
      html: `<p class="note">Prompter lists the git repositories directly inside these folders. By default it uses the parent folders of the folders your sessions use.</p>
        <label class="gfield"><span>Folders (one per line)</span><textarea name="roots" rows="6" spellcheck="false">${esc(G.roots.join('\n'))}</textarea></label>
        <label class="gcheck"><input type="checkbox" name="reset" value="1"${G.customRoots ? '' : ' checked'}> Use the default (session folders' parents)</label>`,
    });
    if (!v) return;
    try { await post('roots', { roots: v.reset ? null : v.roots.split('\n').map(s => s.trim()).filter(Boolean) }); await loadRepos({ refresh: true }); toast('Repository folders saved'); } catch (e) { fail(e); }
  }
  async function cloneDialog() {
    let owners = [];
    const v = await dialog({
      title: 'Clone a repository', ok: 'Clone', wide: true,
      html: `<div class="gclone-top"><select name="owner" id="gcOwner"><option value="">Loading accounts...</option></select><input id="gcFilter" placeholder="Filter" spellcheck="false"></div>
        <div class="gclone-list" id="gcList"><div class="note">Loading your GitHub repositories (gh repo list)...</div></div>
        <label class="gfield"><span>Clone into folder</span><input name="dir" id="gcDir" value="${esc(G.roots[0] || '')}" spellcheck="false"></label>
        <input type="hidden" name="fullName" id="gcFull">`,
      validate: v => (!v.fullName ? 'Choose a repository' : !v.dir.trim() ? 'Choose a folder' : ''),
      onOpen: async (body, ui) => {
        let list = [];
        const draw = () => {
          const f = $('#gcFilter').value.trim().toLowerCase();
          const rows = list.filter(r => !f || r.fullName.toLowerCase().includes(f) || r.description.toLowerCase().includes(f));
          $('#gcList').innerHTML = rows.length ? rows.map(r => `<label class="gclone-row${r.cloned ? ' cloned' : ''}"><input type="radio" name="pick" value="${esc(r.fullName)}"${r.cloned ? ' disabled' : ''}>
            <span class="t"><b>${esc(r.name)}</b>${r.private ? '<span class="gtag">private</span>' : ''}${r.fork ? '<span class="gtag">fork</span>' : ''}${r.archived ? '<span class="gtag">archived</span>' : ''}${r.cloned ? '<span class="gtag">already here</span>' : ''}<small>${esc(r.description)}</small></span>
            <span class="ago">${esc(relTime(r.updatedAt))}</span></label>`).join('') : '<div class="note">No repositories.</div>';
        };
        const load = async owner => {
          $('#gcList').innerHTML = '<div class="note">Loading...</div>';
          try { list = (await api('remote-repos', { owner })).repos; draw(); } catch (e) { $('#gcList').innerHTML = `<div class="errbox">${esc(e.message)}</div>`; }
        };
        $('#gcFilter').oninput = draw;
        $('#gcList').onchange = e => { if (e.target.name === 'pick') $('#gcFull').value = e.target.value; ui.note(''); };
        try {
          const o = await api('remote-owners'); owners = o.owners;
          $('#gcOwner').innerHTML = owners.map(x => `<option value="${esc(x)}">${esc(x)}${x === o.login ? ' (you)' : ''}</option>`).join('');
          $('#gcOwner').onchange = e => load(e.target.value);
          load(owners[0]);
        } catch (e) { $('#gcOwner').innerHTML = '<option value="">GitHub CLI not signed in</option>'; $('#gcList').innerHTML = `<div class="errbox">${esc(e.message)}</div><p class="note">Sign in with <code>gh auth login</code> (Accounts > Add account).</p>`; }
      },
    });
    if (!v) return;
    const dest = v.dir.trim().replace(/[\\/]+$/, '') + (APP?.paths?.sep || '/') + v.fullName.split('/')[1];
    toast(`Cloning ${v.fullName}...`, { ms: 60000 });
    try { const r = await post('clone', { fullName: v.fullName, dest }); toast(`Cloned into ${tilde(r.path)}`); await loadRepos({ refresh: true }); selectRepo(r.path); } catch (e) { fail(e); }
  }

  // ================================================================ choosing a repository
  async function selectRepo(p) {
    if (!G.repos.some(r => r.path === p)) { await loadRepos({ refresh: true }); if (!G.repos.some(r => r.path === p)) return fail(new Error('That repository is not in the list')); }
    if (G.repo !== p) {
      G.status = null; G.sel = null; G.diff = null; G.excluded.clear(); G.hunkOff.clear(); G.hunkCount.clear();
      G.hist = { commits: [], sel: null, info: null, file: null, more: true, loading: false };
      G.runs = { list: null, sel: null, detail: null, branchOnly: G.runs.branchOnly, logs: new Map() };
      G.branches = null; G.prs = null; G.identity = null; G.emails = null; G.fetchedAt = null;
    }
    G.repo = p; store.set('prompter.git.repo', p);
    if (G.mode !== 'git') setMode('git');
    document.title = (cur() ? cur().name + ' ' + GL.dot + ' ' : '') + 'Git ' + GL.dot + ' Prompter';
    renderSide(); render();
    refreshRepo();
  }
  async function refreshRepo({ quiet = false } = {}) {
    const repo = G.repo;
    if (!repo || G.mode !== 'git') return;
    try {
      const s = await api('status', { repo });
      if (G.repo !== repo) return;
      const prevPaths = new Set((G.status?.files || []).map(f => f.path));
      G.status = s;
      const now = new Set(s.files.map(f => f.path));
      for (const p of [...G.excluded]) if (!now.has(p)) G.excluded.delete(p);
      for (const p of [...G.hunkOff.keys()]) if (!now.has(p)) G.hunkOff.delete(p);
      if (G.sel && !now.has(G.sel)) { G.sel = null; G.diff = null; }
      if (!G.sel && s.files.length) G.sel = s.files[0].path;
      const r = cur();
      if (r) Object.assign(r, { branch: s.branch.head, detached: s.branch.detached, ahead: s.branch.ahead, behind: s.branch.behind, upstream: !!s.branch.upstream });
      renderSide(); renderToolbar();
      if (G.tab === 'changes') { renderChanges(); if (G.sel && (!quiet || !G.diff || !prevPaths.has(G.sel))) loadDiff(); else if (quiet && G.sel) loadDiff(true); }
    } catch (e) { if (!quiet) { main.querySelector('#gLeft') && ($('#gLeft').innerHTML = `<div class="errbox">${esc(e.message)}</div>`); fail(e); } }
    api('fetched', { repo }).then(d => { if (G.repo === repo) { G.fetchedAt = d.at; renderToolbar(); } }).catch(() => {});
    if (!G.identity) loadIdentity();
    if (G.tab === 'history' && !G.hist.commits.length) loadHistory();
    if (G.tab === 'actions' && !G.runs.list) loadRuns();
  }

  // ================================================================ main area
  // GitHub sign-in: a clear banner when gh is missing or has no account. Sign in runs
  // `gh auth login --web`, which opens the system browser; Prompter never sees the token.
  function loadAccounts(force) {
    if (G.accounts && !force) return ghBanner();
    api('accounts').then(d => { G.accounts = d; ghBanner(); }).catch(e => { G.accounts = { gh: false, error: e.message, accounts: [] }; ghBanner(); });
  }
  function ghBanner() {
    main.querySelector('.signinbar')?.remove();
    const A = G.accounts;
    if (G.mode !== 'git' || !A || (A.gh && (A.accounts || []).length)) return;
    const bar = document.createElement('div');
    bar.className = 'signinbar gsignin';
    bar.innerHTML = !A.gh
      ? `${icon('terminal')}<span class="t"><b>GitHub CLI (gh) is not installed.</b> Install it to sign in, see pull requests and Actions.</span><a class="pill" href="https://cli.github.com/" target="_blank" rel="noopener">Get gh</a>`
      : `${icon('login')}<span class="t"><b>You are not signed in to GitHub.</b> Sign in to push, pull, see pull requests and Actions. Your browser opens to finish.</span><button class="pill primary">${icon('login')}Sign in to GitHub</button>`;
    const b = bar.querySelector('button');
    if (b) b.onclick = () => addAccount('github.com');
    main.prepend(bar);
  }
  { let last = 0; addEventListener('focus', () => { if (G.mode === 'git' && G.accounts && !(G.accounts.accounts || []).length && Date.now() - last > 5000) { last = Date.now(); loadAccounts(true); } }); }

  function render() {
    closePop();
    queueMicrotask(ghBanner);
    if (!G.repo || !cur()) {
      main.innerHTML = `<div class="gnorepo"><div class="gnorepo-card">${icon('repo', 'i big')}<h2>No repository selected</h2>
        <p class="note">Pick one on the left, or bring one in.</p>
        <div class="gnorepo-acts"><button class="pill" data-gact="add">${icon('folder')}Add existing repository...</button><button class="pill" data-gact="clone">${icon('down')}Clone a repository...</button></div></div></div>`;
      main.querySelectorAll('[data-gact]').forEach(b => { b.onclick = () => (b.dataset.gact === 'add' ? addExisting() : cloneDialog()); });
      return;
    }
    main.innerHTML = `<div class="gtoolbar" id="gToolbar"></div>
      <div class="gbody">
        <div class="gleft">
          <div class="gtabs" role="tablist">
            <button role="tab" data-gtab="changes">Changes<span class="gcount" id="gChangesCount"></span></button>
            <button role="tab" data-gtab="history">History</button>
            <button role="tab" data-gtab="actions">Actions</button>
          </div>
          <div class="gleftbody" id="gLeft" tabindex="0"></div>
          <div class="gcommit" id="gCommit"></div>
        </div>
        <div class="gright" id="gRight"></div>
      </div>`;
    main.querySelector('.gtabs').onclick = e => { const b = e.target.closest('[data-gtab]'); if (b) setTab(b.dataset.gtab); };
    renderToolbar(); setTab(G.tab, true);
  }
  function setTab(t, initial) {
    G.tab = ['changes', 'history', 'actions'].includes(t) ? t : 'changes';
    store.set('prompter.git.tab', G.tab);
    main.querySelectorAll('[data-gtab]').forEach(b => { b.classList.toggle('on', b.dataset.gtab === G.tab); b.setAttribute('aria-selected', b.dataset.gtab === G.tab); });
    main.classList.toggle('tab-changes', G.tab === 'changes');
    if (G.tab === 'changes') { renderChanges(); renderDiffPane(); if (!initial && G.sel) loadDiff(); }
    if (G.tab === 'history') { renderHistory(); renderCommitPane(); if (!G.hist.commits.length) loadHistory(); }
    if (G.tab === 'actions') { renderRuns(); renderRunPane(); if (!G.runs.list) loadRuns(); }
  }

  // ---------------------------------------------------------------- toolbar
  function renderToolbar() {
    const tb = $('#gToolbar'); if (!tb) return;
    const r = cur(); if (!r) return;
    const b = G.status?.branch;
    const branch = b ? (b.detached ? 'Detached HEAD' : b.head) : (r.branch || '...');
    const ahead = b ? b.ahead : r.ahead || 0, behind = b ? b.behind : r.behind || 0;
    const hasUp = b ? !!b.upstream : r.upstream;
    let sync;
    if (G.busy) sync = { act: null, ic: 'sync', title: G.busy, sub: 'Working...' };
    else if (b && !b.detached && !hasUp) sync = { act: 'push', ic: 'up', title: 'Publish branch', sub: 'Publish this branch to the remote' };
    else if (behind) sync = { act: 'pull', ic: 'down', title: 'Pull origin', sub: G.fetchedAt ? 'Last fetched ' + relTime(G.fetchedAt) : '' };
    else if (ahead) sync = { act: 'push', ic: 'up', title: 'Push origin', sub: G.fetchedAt ? 'Last fetched ' + relTime(G.fetchedAt) : '' };
    else sync = { act: 'fetch', ic: 'sync', title: 'Fetch origin', sub: G.fetchedAt ? 'Last fetched ' + relTime(G.fetchedAt) : 'Never fetched' };
    const id = G.identity?.effective;
    tb.innerHTML = `
      <button class="gtb" id="gRepoBtn" aria-haspopup="menu" title="${esc(tilde(r.path))}">${icon('repo')}<span class="gtbt"><small>Current repository</small><b>${esc(r.name)}</b></span>${icon('chev', 'i chev')}</button>
      <button class="gtb" id="gBranchBtn" aria-haspopup="dialog">${icon('branch')}<span class="gtbt"><small>Current branch</small><b>${esc(branch)}</b></span>${icon('chev', 'i chev')}</button>
      <button class="gtb${G.busy ? ' busy' : ''}" id="gSyncBtn"${G.busy ? ' disabled' : ''}>${icon(sync.ic)}<span class="gtbt"><small>${esc(sync.title)}</small><b>${esc(sync.sub)}</b></span>${behind ? `<span class="gab">${icon('down')}${behind}</span>` : ''}${ahead ? `<span class="gab">${icon('up')}${ahead}</span>` : ''}</button>
      <button class="iconbtn gtb-more" id="gSyncMore" title="Fetch, pull or push" aria-haspopup="menu"${G.busy ? ' disabled' : ''}>${icon('chev', 'i chev')}</button>
      <span class="sp"></span>
      <button class="chip" id="gSession" title="Start a Prompter session in this repository">${icon('spark')}<span class="lbl">Start session here</span></button>
      <button class="gtb gacct" id="gAcctBtn" aria-haspopup="dialog" title="Commit identity and GitHub accounts">${icon('user')}<span class="gtbt"><small>${esc(id?.name || 'Identity')}</small><b>${esc(id?.email || 'not set')}</b></span></button>`;
    $('#gRepoBtn').onclick = e => menuAt(e.currentTarget, repoItems(r));
    $('#gBranchBtn').onclick = e => branchPopover(e.currentTarget);
    $('#gSyncBtn').onclick = () => sync.act && remoteOp(sync.act);
    $('#gSyncMore').onclick = e => menuAt(e.currentTarget, [
      { id: 'fetch', label: 'Fetch', icon: 'sync', run: () => remoteOp('fetch') },
      { id: 'pull', label: `Pull${behind ? ` (${behind})` : ''}`, icon: 'down', enabled: hasUp, run: () => remoteOp('pull') },
      { id: 'push', label: hasUp ? `Push${ahead ? ` (${ahead})` : ''}` : 'Publish branch', icon: 'up', run: () => remoteOp('push') },
    ]);
    $('#gSession').onclick = () => startSession(r.path);
    $('#gAcctBtn').onclick = e => identityPopover(e.currentTarget);
    const cc = $('#gChangesCount'); if (cc) cc.textContent = G.status ? String(G.status.files.length || '') : '';
  }
  async function remoteOp(op) {
    const repo = G.repo;
    G.busy = op === 'fetch' ? 'Fetching...' : op === 'pull' ? 'Pulling...' : 'Pushing...'; renderToolbar();
    try { await post(op, { repo }); toast(op === 'fetch' ? 'Fetched' : op === 'pull' ? 'Pulled' : 'Pushed'); }
    catch (e) { fail(e); }
    finally { G.busy = null; if (G.repo === repo) { G.hist.commits = []; await refreshRepo(); if (G.tab === 'history') loadHistory(); } }
  }
  function startSession(p) { setMode('prompt'); if (typeof setView === 'function' && S.view === 'term') setView('chat'); newSession(p); toast(`New session in ${tilde(p)}`); }

  // ---------------------------------------------------------------- branch popover
  function placePop(anchor, w = 380) {
    const r = anchor.getBoundingClientRect();
    pop.style.width = w + 'px';
    pop.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px';
    pop.style.top = (r.bottom + 6) + 'px';
    pop.style.maxHeight = Math.max(240, innerHeight - r.bottom - 20) + 'px';
    pop.classList.add('on'); pop._anchor = anchor;
  }
  function closePop() { pop.classList.remove('on'); pop.innerHTML = ''; pop._anchor = null; }
  document.addEventListener('mousedown', e => { if (pop.classList.contains('on') && !pop.contains(e.target) && !(pop._anchor && pop._anchor.contains(e.target)) && !e.target.closest('#cmenu, .ctxmenu, .modal')) closePop(); });

  async function branchPopover(anchor) {
    if (pop.classList.contains('on') && pop._anchor === anchor) return closePop();
    const repo = G.repo;
    let tab = 'branches', filter = '';
    placePop(anchor, 400);
    const draw = () => {
      if (G.repo !== repo) return;
      const B = G.branches;
      const f = filter.toLowerCase();
      let body = '';
      if (tab === 'branches') {
        if (!B) body = '<div class="note gpad">Loading branches...</div>';
        else {
          const localNames = new Set(B.local.map(b => b.name));
          const loc = B.local.filter(b => !f || b.name.toLowerCase().includes(f));
          const rem = B.remote.filter(b => !localNames.has(b.branch) && (!f || b.name.toLowerCase().includes(f)));
          const row = (b, remote) => `<div class="gbr${b.current ? ' on' : ''}" data-branch="${esc(remote ? b.name : b.name)}" data-remote="${remote ? 1 : ''}" tabindex="0">
            ${icon(b.current ? 'check' : 'branch')}<span class="t">${esc(b.name)}${B.defaultBranch === b.name ? '<span class="gtag">default</span>' : ''}${b.gone ? '<span class="gtag">upstream gone</span>' : ''}</span>
            ${!remote && (b.ahead || b.behind) ? `<span class="gabs">${b.ahead ? icon('up') + b.ahead : ''}${b.behind ? icon('down') + b.behind : ''}</span>` : ''}
            <span class="ago">${esc(relTime(b.at))}</span>${remote ? '' : `<button class="more" data-bmore title="Branch actions">${icon('more')}</button>`}</div>`;
          body = (loc.length ? `<div class="mh">Local</div>${loc.map(b => row(b, false)).join('')}` : '') + (rem.length ? `<div class="mh">Remote</div>${rem.map(b => row(b, true)).join('')}` : '') || '<div class="note gpad">No branches match.</div>';
        }
      } else {
        if (!G.prs) body = '<div class="note gpad">Loading pull requests (gh pr list)...</div>';
        else if (G.prs.error) body = `<div class="errbox">${esc(G.prs.error)}</div>`;
        else {
          const list = G.prs.prs.filter(p => !f || p.title.toLowerCase().includes(f) || String(p.number).includes(f) || p.branch.toLowerCase().includes(f));
          body = list.length ? list.map(p => `<div class="gbr gpr" data-pr="${p.number}" tabindex="0">${stateIcon(p.checks || 'neutral')}<span class="t">${esc(p.title)}<small>#${p.number} opened by ${esc(p.author)}${p.draft ? ' ' + GL.dot + ' draft' : ''} ${GL.dot} ${esc(p.branch)} > ${esc(p.base)}</small></span><span class="ago">${esc(relTime(p.updatedAt))}</span><button class="more" data-propen title="Open on GitHub">${icon('open')}</button></div>`).join('') : '<div class="note gpad">No open pull requests.</div>';
        }
      }
      pop.innerHTML = `<div class="gpop-head"><div class="mtabs"><button data-ptab="branches" class="${tab === 'branches' ? 'on' : ''}">Branches</button><button data-ptab="prs" class="${tab === 'prs' ? 'on' : ''}">Pull requests${G.prs?.prs ? ` <span class="gcount">${G.prs.prs.length}</span>` : ''}</button></div></div>
        <div class="gpop-tools"><div class="search"><svg class="i" viewBox="0 0 24 24">${IC.search}</svg><input id="gBrFilter" placeholder="Filter" value="${esc(filter)}" spellcheck="false"></div>${tab === 'branches' ? `<button class="pill" id="gNewBranch">${icon('plus')}New branch</button>` : ''}</div>
        <div class="gpop-list">${body}</div>
        ${tab === 'branches' && B && G.status?.branch?.head ? `<div class="gpop-foot"><button class="linkbtn" id="gMergeInto">${icon('merge')}Choose a branch to merge into <b>${esc(G.status.branch.head)}</b></button></div>` : ''}`;
      const fi = $('#gBrFilter'); fi.oninput = () => { filter = fi.value; const pos = fi.selectionStart; draw(); const n = $('#gBrFilter'); n.focus(); n.setSelectionRange(pos, pos); };
      pop.querySelectorAll('[data-ptab]').forEach(b => { b.onclick = () => { tab = b.dataset.ptab; draw(); if (tab === 'prs' && !G.prs) loadPrs(); }; });
      $('#gNewBranch') && ($('#gNewBranch').onclick = () => { closePop(); newBranchDialog(null, filter); });
      $('#gMergeInto') && ($('#gMergeInto').onclick = () => { closePop(); mergeDialog(); });
    };
    const loadPrs = () => api('prs', { repo }).then(d => { G.prs = d; draw(); }).catch(e => { G.prs = { error: e.message }; draw(); });
    pop.onclick = async e => {
      const pr = e.target.closest('[data-pr]');
      if (pr) {
        const p = G.prs.prs.find(x => String(x.number) === pr.dataset.pr);
        if (e.target.closest('[data-propen]')) return openUrl(p.url);
        closePop();
        if (!(await confirmDialog({ title: `Check out pull request #${p.number}?`, body: `Switches to its branch (${p.branch}) with gh pr checkout.`, ok: 'Check out' }))) return;
        return mutate('pr-checkout', { number: p.number }, `Checked out #${p.number}`);
      }
      const row = e.target.closest('[data-branch]');
      if (!row) return;
      const name = row.dataset.branch;
      if (e.target.closest('[data-bmore]')) { e.stopPropagation(); return menuAt(e.target.closest('[data-bmore]'), branchItems(name)); }
      if (row.classList.contains('on')) return closePop();
      closePop();
      checkout(row.dataset.remote ? name : name);
    };
    pop.oncontextmenu = e => { const row = e.target.closest('[data-branch]:not([data-remote="1"])'); if (row) { e.preventDefault(); e.stopPropagation(); menuAt(row, branchItems(row.dataset.branch)); } };
    draw(); $('#gBrFilter').focus();
    try { G.branches = await api('branches', { repo }); } catch (e) { fail(e); }
    if (pop.classList.contains('on')) { const v = $('#gBrFilter')?.value; filter = v || ''; draw(); $('#gBrFilter')?.focus(); }
  }
  function branchItems(name) {
    const curB = G.status?.branch?.head;
    return [
      { id: 'switch', label: 'Switch to branch', icon: 'branch', enabled: name !== curB, run: () => { closePop(); checkout(name); } },
      { id: 'merge', label: curB ? `Merge into ${curB}` : 'Merge into current branch', icon: 'merge', enabled: !!curB && name !== curB, run: () => { closePop(); mergeBranch(name); } },
      { id: 'newfrom', label: 'New branch from here...', icon: 'plus', run: () => { closePop(); newBranchDialog(name); } },
      { id: 'copy', label: 'Copy branch name', icon: 'copy', run: () => copyText(name, 'branch name') },
      CM.sep(),
      { id: 'delete', label: 'Delete...', icon: 'trash', danger: true, enabled: name !== curB, run: () => { closePop(); deleteBranch(name); } },
    ];
  }
  async function mutate(op, body, done) {
    const repo = G.repo;
    try { const r = await post(op, { repo, ...body }); if (done) toast(done); return r; }
    catch (e) { fail(e); return null; }
    finally { if (G.repo === repo) { G.branches = null; G.prs = null; G.hist = { commits: [], sel: null, info: null, file: null, more: true, loading: false }; G.runs.list = null; await refreshRepo(); if (G.tab === 'history') { renderHistory(); renderCommitPane(); loadHistory(); } if (G.tab === 'actions') loadRuns(); loadRepos({ fast: false }); } }
  }
  const checkout = name => mutate('checkout', { branch: name }, `Switched to ${name.replace(/^[^/]+\//, '')}`);
  async function newBranchDialog(start, suggested = '') {
    const curB = G.status?.branch?.head || 'HEAD';
    const v = await dialog({
      title: 'Create a branch', ok: 'Create branch',
      html: `<label class="gfield"><span>Name</span><input name="name" value="${esc(suggested)}" spellcheck="false"></label><p class="note">Based on <b>${esc(start || curB)}</b>${start && /^[0-9a-f]{7,}$/i.test(start) ? ' (commit)' : ''}. You will switch to it.</p>`,
      validate: v => (/^\s*$/.test(v.name) ? 'Enter a branch name' : /\s/.test(v.name.trim()) ? 'Branch names cannot contain spaces' : ''),
    });
    if (!v) return;
    mutate('branch-create', { name: v.name.trim(), start: start || null }, `Created ${v.name.trim()}`);
  }
  async function mergeDialog() {
    const B = G.branches || await api('branches', { repo: G.repo }).catch(() => null);
    const curB = G.status?.branch?.head;
    if (!B || !curB) return;
    const opts = [...B.local.filter(b => b.name !== curB).map(b => b.name), ...B.remote.map(b => b.name)];
    const v = await dialog({ title: `Merge into ${curB}`, ok: 'Merge', html: `<label class="gfield"><span>Branch to merge</span><select name="branch">${opts.map(n => `<option>${esc(n)}</option>`).join('')}</select></label>` });
    if (v) mergeBranch(v.branch);
  }
  async function mergeBranch(name) {
    const curB = G.status?.branch?.head;
    if (!(await confirmDialog({ title: `Merge ${name} into ${curB}?`, body: 'Creates a merge commit when the branches have diverged. Conflicts, if any, show up under Changes.', ok: 'Merge' }))) return;
    const r = await mutate('merge', { branch: name });
    if (r) toast(r.conflicts ? 'Merge has conflicts: resolve them under Changes, then commit' : `Merged ${name} into ${curB}`, { ms: 6000 });
  }
  async function deleteBranch(name) {
    const ok = await confirmDialog({ title: `Delete branch ${name}?`, body: 'Deletes the local branch. If it has commits that are not merged anywhere, you will be asked again before they are discarded.', ok: 'Delete', danger: true });
    if (!ok) return;
    const repo = G.repo;
    try { await post('branch-delete', { repo, name }); toast(`Deleted ${name}`); }
    catch (e) {
      if (/not fully merged/i.test(e.message) && await confirmDialog({ title: `${name} is not fully merged`, body: 'Its commits are not on any other branch. Delete it anyway? Those commits can only be recovered from the reflog.', ok: 'Delete anyway', danger: true })) {
        try { await post('branch-delete', { repo, name, force: true }); toast(`Deleted ${name}`); } catch (e2) { fail(e2); }
      } else if (!/not fully merged/i.test(e.message)) fail(e);
    }
    G.branches = null; loadRepos();
  }

  // ---------------------------------------------------------------- identity and accounts
  async function loadIdentity() {
    const repo = G.repo;
    try { const id = await api('identity', { repo }); if (G.repo === repo) { G.identity = id; renderToolbar(); renderCommitBox(); } } catch {}
  }
  async function identityPopover(anchor) {
    if (pop.classList.contains('on') && pop._anchor === anchor) return closePop();
    const repo = G.repo, r = cur();
    placePop(anchor, 380);
    let st = { name: G.identity?.effective?.name || '', email: G.identity?.effective?.email || '', scope: G.identity?.isLocal ? 'local' : 'global', custom: false, saving: false };
    const draw = () => {
      if (!pop.classList.contains('on')) return;
      const host = r.host || 'github.com';
      const accs = G.accounts?.accounts || [];
      const hostAccs = accs.filter(a => a.host === host);
      const active = hostAccs.find(a => a.active);
      const emails = (G.emails?.emails || []).map(x => x.email);
      if (st.email && !emails.includes(st.email)) emails.unshift(st.email);
      const id = G.identity;
      pop.innerHTML = `<div class="gid">
        <div class="mh">GitHub account <span>${esc(host)}</span></div>
        <div class="gid-row">${G.accounts == null ? '<span class="note">Checking gh auth status...</span>' : !G.accounts.gh ? `<span class="note">GitHub CLI (gh) not available: ${esc(G.accounts.error || '')}</span>` : `
          <select id="gidAcct" aria-label="Account on ${esc(host)}">${!active ? '<option value="" selected disabled>Choose an account</option>' : ''}${hostAccs.map(a => `<option value="${esc(a.login)}"${a.active ? ' selected' : ''}>@${esc(a.login)}${a.ok ? '' : ' (signed out)'}</option>`).join('')}</select>`}
          <button class="iconbtn" id="gidAdd" title="Add an account on ${esc(host)} (gh auth login --web)">${icon('plus')}</button></div>
        ${accs.filter(a => a.host !== host).length ? `<div class="note">${accs.filter(a => a.host !== host).map(a => `@${esc(a.login)} on ${esc(a.host)}${a.active ? ' (active)' : ''}`).join(' ' + GL.dot + ' ')}</div>` : ''}
        ${G.emails?.scopeMissing ? '<div class="note">gh cannot read your account emails (the token lacks the user:email scope); showing emails from git config and history. <button class="linkbtn" id="gidScope">Grant access</button></div>' : ''}
        <div class="mh">Commit as</div>
        <label class="gfield"><span>Name</span><input id="gidName" value="${esc(st.name)}" spellcheck="false"></label>
        <label class="gfield"><span>Email</span>${st.custom ? `<input id="gidEmail" value="${esc(st.email)}" spellcheck="false">` : `<select id="gidEmailSel">${emails.map(e => `<option${e === st.email ? ' selected' : ''}>${esc(e)}</option>`).join('')}<option value="__other">Other...</option></select>`}</label>
        ${st.scope === 'global' && id?.isLocal ? '<div class="note">This repository has its own name and email; they still win over the global ones.</div>' : ''}
        <div class="gid-actions"><div class="seg" role="radiogroup" aria-label="Save for"><button data-scope="local" class="${st.scope === 'local' ? 'on' : ''}" role="radio" aria-checked="${st.scope === 'local'}">This repo</button><button data-scope="global" class="${st.scope === 'global' ? 'on' : ''}" role="radio" aria-checked="${st.scope === 'global'}">Global</button></div><span class="sp"></span><button class="pill" id="gidSave"${st.saving ? ' disabled' : ''}>Save</button></div>
        <div class="note gid-cur">Global: ${esc(id?.global?.name || '-')} &lt;${esc(id?.global?.email || '-')}&gt;${id?.isLocal ? `<br>This repo: ${esc(id.local.name || '-')} &lt;${esc(id.local.email || '-')}&gt;` : ''}</div>
      </div>`;
      const sel = $('#gidAcct');
      if (sel) sel.onchange = async () => {
        const login = sel.value;
        try { G.accounts = await post('account-switch', { host, login }); toast(`gh now uses @${login} on ${host}`); G.emails = null; loadEmails(); } catch (e) { fail(e); }
        draw();
      };
      $('#gidAdd').onclick = () => { closePop(); addAccount(host); };
      $('#gidScope') && ($('#gidScope').onclick = () => { closePop(); runInTerminal(`gh auth refresh -h ${host} -s user:email`, 'Grant the user:email scope'); });
      $('#gidName').oninput = e => { st.name = e.target.value; };
      const es = $('#gidEmailSel');
      if (es) es.onchange = () => { if (es.value === '__other') { st.custom = true; draw(); $('#gidEmail').focus(); } else st.email = es.value; };
      $('#gidEmail') && ($('#gidEmail').oninput = e => { st.email = e.target.value; });
      pop.querySelectorAll('[data-scope]').forEach(b => { b.onclick = () => { st.scope = b.dataset.scope; draw(); }; });
      $('#gidSave').onclick = async () => {
        st.saving = true; draw();
        try { G.identity = await post('identity', { repo, scope: st.scope, name: st.name.trim(), email: st.email.trim() }); toast(st.scope === 'local' ? 'Saved for this repository' : 'Saved globally'); closePop(); renderToolbar(); renderCommitBox(); }
        catch (e) { st.saving = false; fail(e); draw(); }
      };
    };
    const loadEmails = () => api('emails', { repo }).then(d => { G.emails = d; draw(); }).catch(() => { G.emails = { emails: [] }; draw(); });
    draw();
    if (!G.accounts) api('accounts').then(d => { G.accounts = d; draw(); }).catch(e => { G.accounts = { gh: false, error: e.message, accounts: [] }; draw(); });
    if (!G.emails) loadEmails();
  }
  async function runInTerminal(cmd, what) {
    if (!window.Panes) return toast('No terminal pane available');
    const ok = await confirmDialog({ title: `${what}?`, body: 'Runs in a terminal tab so you can follow the prompts (a browser window opens for GitHub sign-in). Prompter never sees your token.', code: cmd, ok: 'Open terminal' });
    if (!ok) return;
    const t = await Panes.dock.newShell(G.repo || undefined);
    if (t) setTimeout(() => Panes.dock.sendText(cmd, { enter: true }).catch(fail), 400);
    G.accounts = null; G.emails = null;
  }
  const addAccount = host => runInTerminal(`gh auth login --web --hostname ${host || 'github.com'}`, 'Add a GitHub account');

  // ---------------------------------------------------------------- changes
  const KIND_IC = { added: ['plus', 'gk-add', 'Added'], untracked: ['plus', 'gk-add', 'New'], modified: ['dot', 'gk-mod', 'Modified'], deleted: ['skip', 'gk-del', 'Deleted'], renamed: ['chev', 'gk-ren', 'Renamed'], copied: ['chev', 'gk-ren', 'Copied'], typechange: ['dot', 'gk-mod', 'Type changed'], conflicted: ['xcircle', 'gk-del', 'Conflicted'] };
  const kindBadge = k => { const [ic, cls, label] = KIND_IC[k] || KIND_IC.modified; return `<span class="gkind ${cls}" title="${label}">${icon(ic)}</span>`; };
  const splitPath = p => { const i = p.lastIndexOf('/'); return i < 0 ? ['', p] : [p.slice(0, i + 1), p.slice(i + 1)]; };
  function fileState(f) {
    if (G.excluded.has(f.path)) return 'off';
    const off = G.hunkOff.get(f.path);
    return off && off.size ? (off.size >= (G.hunkCount.get(f.path) || Infinity) ? 'off' : 'mixed') : 'on';
  }
  function renderChanges() {
    const left = $('#gLeft'); if (!left || G.tab !== 'changes') return;
    if (!G.status) { left.innerHTML = '<div class="note gpad">Loading changes...</div>'; renderCommitBox(); return; }
    const files = G.status.files;
    const nOn = files.filter(f => fileState(f) !== 'off').length;
    left.innerHTML = `${G.status.state ? `<div class="gbanner">${icon('merge')}<span>${esc(G.status.state[0].toUpperCase() + G.status.state.slice(1))} in progress${files.some(f => f.conflicted) ? ': resolve the conflicted files, then commit' : ''}.</span></div>` : ''}
      <div class="ghdr"><label class="gcb"><input type="checkbox" id="gAll"${nOn === files.length && files.length ? ' checked' : ''}${files.length ? '' : ' disabled'}></label><span>${files.length ? `${files.length} changed file${files.length === 1 ? '' : 's'}` : 'No local changes'}</span><span class="sp"></span>${files.length ? `<button class="iconbtn sm" id="gDiscardAll" title="Discard all changes...">${icon('undo')}</button>` : ''}</div>
      <div class="gfiles" role="listbox" aria-label="Changed files">${files.map(f => { const [d, n] = splitPath(f.path); const s = fileState(f); return `<div class="gfile${f.path === G.sel ? ' sel' : ''}" role="option" aria-selected="${f.path === G.sel}" data-path="${esc(f.path)}" title="${esc(f.origPath ? f.origPath + ' ' + GL.right + ' ' + f.path : f.path)}">
        <label class="gcb"><input type="checkbox" data-fcb${s !== 'off' ? ' checked' : ''}${s === 'mixed' ? ' data-mixed="1"' : ''}></label><span class="t"><span class="gdir">${esc(d)}</span>${esc(n)}</span>${kindBadge(f.kind)}</div>`; }).join('')}</div>`;
    const all = $('#gAll'); if (all) all.indeterminate = nOn > 0 && nOn < files.length;
    left.querySelectorAll('[data-mixed]').forEach(cb => { cb.indeterminate = true; });
    if (!files.length) left.insertAdjacentHTML('beforeend', `<div class="gclean">${icon('okcircle', 'i big')}<p>Nothing to commit on <b>${esc(G.status.branch.head || 'this branch')}</b>.</p>${G.status.branch.ahead ? `<button class="pill" data-gpush>${icon('up')}Push ${G.status.branch.ahead} commit${G.status.branch.ahead === 1 ? '' : 's'}</button>` : ''}<button class="pill ghost" data-gopen>${icon('folder')}Show in folder</button></div>`);
    left.querySelector('[data-gpush]') && (left.querySelector('[data-gpush]').onclick = () => remoteOp('push'));
    left.querySelector('[data-gopen]') && (left.querySelector('[data-gopen]').onclick = () => openPath(G.repo));
    renderCommitBox(); renderToolbar();
  }
  function onChangesClick(e) {
    if (e.target.id === 'gAll') { const on = e.target.checked; G.excluded.clear(); G.hunkOff.clear(); if (!on) for (const f of G.status.files) G.excluded.add(f.path); renderChanges(); renderDiffPane(); return; }
    if (e.target.closest('#gDiscardAll')) return discardFiles(G.status.files.map(f => f.path));
    const row = e.target.closest('.gfile'); if (!row) return;
    const p = row.dataset.path;
    if (e.target.matches('[data-fcb]')) { if (e.target.checked) { G.excluded.delete(p); G.hunkOff.delete(p); } else G.excluded.add(p); renderChanges(); if (p === G.sel) renderDiffPane(); return; }
    if (e.target.closest('.gcb')) return;
    if (G.sel !== p) { G.sel = p; G.diff = null; renderChanges(); loadDiff(); }
  }
  main.addEventListener('click', e => { if (G.tab === 'changes' && e.target.closest('#gLeft')) onChangesClick(e); });
  main.addEventListener('keydown', e => {
    if (!e.target.closest || !e.target.closest('#gLeft') || !['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    const d = e.key === 'ArrowDown' ? 1 : -1;
    if (G.tab === 'changes' && G.status) { const fs = G.status.files; const i = fs.findIndex(f => f.path === G.sel); const n = fs[Math.max(0, Math.min(fs.length - 1, i + d))]; if (n) { G.sel = n.path; renderChanges(); loadDiff(); } }
    if (G.tab === 'history') { const cs = G.hist.commits; const i = cs.findIndex(c => c.sha === G.hist.sel); const n = cs[Math.max(0, Math.min(cs.length - 1, i + d))]; if (n) selectCommit(n.sha); }
    $('#gLeft').focus();
  });

  async function loadDiff(quiet) {
    const repo = G.repo, p = G.sel;
    const f = G.status?.files.find(x => x.path === p);
    if (!f) { G.diff = null; return renderDiffPane(); }
    if (!quiet) { G.diff = { loading: true, path: p }; renderDiffPane(); }
    try {
      const d = await api('diff', { repo, path: p, untracked: f.untracked ? 1 : null, orig: f.origPath });
      if (G.repo !== repo || G.sel !== p) return;
      const n = d.files[0]?.hunks.length || 0;
      if (G.hunkCount.get(p) !== n) { G.hunkCount.set(p, n); G.hunkOff.delete(p); }
      G.diff = { ...d, path: p };
    } catch (e) { G.diff = { error: e.message, path: p }; }
    renderDiffPane();
  }
  function renderDiffPane() {
    const right = $('#gRight'); if (!right || G.tab !== 'changes') return;
    if (!G.sel) { right.innerHTML = G.status && !G.status.files.length ? '' : '<div class="gnodiff note">Select a file to see its changes.</div>'; return; }
    const f = G.status?.files.find(x => x.path === G.sel);
    const d = G.diff;
    const head = `<div class="gdhead"><span class="t">${f && f.origPath ? `${esc(f.origPath)} ${GL.right} ` : ''}<b>${esc(G.sel)}</b></span>${f ? kindBadge(f.kind) : ''}</div>`;
    if (!d || d.loading) { right.innerHTML = head + '<div class="note gpad">Loading diff...</div>'; return; }
    if (d.error) { right.innerHTML = head + `<div class="errbox">${esc(d.error)}</div>`; return; }
    const partial = !!(f && !f.untracked && f.kind === 'modified');
    right.innerHTML = head + diffHtml(d, { selectable: partial, off: G.hunkOff.get(G.sel) || new Set(), fileOff: G.excluded.has(G.sel) });
    right.querySelectorAll('[data-hcb]').forEach(cb => { cb.onchange = () => {
      const i = +cb.dataset.hcb, p = G.sel;
      if (G.excluded.has(p)) { G.excluded.delete(p); G.hunkOff.set(p, new Set([...Array(G.hunkCount.get(p) || 0).keys()])); }
      const off = G.hunkOff.get(p) || new Set();
      if (cb.checked) off.delete(i); else off.add(i);
      if (off.size >= (G.hunkCount.get(p) || 0)) { G.hunkOff.delete(p); G.excluded.add(p); } else G.hunkOff.set(p, off);
      renderChanges(); renderDiffPane();
    }; });
  }
  /** Unified diff with old/new line numbers; hunks get a checkbox when they can be committed alone. */
  function diffHtml(d, o = {}) {
    if (d.tooLarge) return '<div class="gnodiff note">This diff is too large to show.</div>';
    const file = d.files[0];
    if (!file) return '<div class="gnodiff note">No changes to show (the file may only have changed mode or line endings).</div>';
    if (file.binary) return '<div class="gnodiff note">Binary file changed.</div>';
    if (!file.hunks.length) return `<div class="gnodiff note">${file.oldPath !== file.newPath ? 'Renamed without changes.' : 'No textual changes.'}</div>`;
    return `<div class="gdiff">${file.hunks.map((h, i) => `<div class="ghunk${o.selectable && (o.fileOff || o.off.has(i)) ? ' off' : ''}">
      <div class="ghh">${o.selectable ? `<label class="gcb" title="Include this hunk in the commit"><input type="checkbox" data-hcb="${i}"${o.fileOff || o.off.has(i) ? '' : ' checked'}></label>` : ''}<span>${esc(h.header.replace(/^(@@[^@]*@@).*/, '$1'))}</span><span class="gsec">${esc(h.section)}</span></div>
      ${h.lines.map(l => `<div class="gl ${l.type}"><span class="gn">${l.oldNo ?? ''}</span><span class="gn">${l.newNo ?? ''}</span><span class="gm">${l.type === 'add' ? '+' : l.type === 'del' ? '-' : ''}</span><span class="gc">${esc(l.type === 'meta' ? l.text.replace(/^\\ /, '') : l.text) || ' '}</span></div>`).join('')}</div>`).join('')}</div>`;
  }

  // ---------------------------------------------------------------- commit box
  function renderCommitBox() {
    const box = $('#gCommit'); if (!box) return;
    if (G.tab !== 'changes' || !G.status) { box.innerHTML = ''; return; }
    const files = G.status.files.filter(f => fileState(f) !== 'off');
    const branch = G.status.branch.head;
    const prevS = $('#gSummary')?.value ?? G.draftS ?? '', prevD = $('#gDesc')?.value ?? G.draftD ?? '';
    const id = G.identity?.effective;
    const initial = (id?.name || id?.email || '?').trim()[0]?.toUpperCase() || '?';
    const conflicts = G.status.files.some(f => f.conflicted && fileState(f) !== 'off');
    box.innerHTML = `<div class="gcommit-row"><button class="avatar gavatar" id="gIdBtn" title="${esc(id ? `Committing as ${id.name || '?'} <${id.email || '?'}>` : 'Set your commit name and email')}" aria-haspopup="dialog">${esc(initial)}</button>
        <input id="gSummary" placeholder="Summary (required)" maxlength="1000" spellcheck="true" value="${esc(prevS)}"></div>
      <textarea id="gDesc" rows="3" placeholder="Description" spellcheck="true">${esc(prevD)}</textarea>
      <button class="gcommit-btn" id="gCommitBtn" disabled>${files.length ? `Commit ${files.length} file${files.length === 1 ? '' : 's'} to <b>${esc(branch || 'HEAD')}</b>` : `Commit to <b>${esc(branch || 'HEAD')}</b>`}</button>
      ${conflicts ? '<div class="note warn">Some chosen files still have conflicts.</div>' : ''}`;
    const sync = () => { G.draftS = $('#gSummary').value; G.draftD = $('#gDesc').value; $('#gCommitBtn').disabled = !files.length || !$('#gSummary').value.trim(); };
    $('#gSummary').oninput = sync; $('#gDesc').oninput = sync; sync();
    $('#gSummary').onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) doCommit(); };
    $('#gDesc').onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) doCommit(); };
    $('#gIdBtn').onclick = e => identityPopover(e.currentTarget);
    $('#gCommitBtn').onclick = doCommit;
  }
  async function doCommit() {
    const btn = $('#gCommitBtn'); if (!btn || btn.disabled) return;
    const repo = G.repo;
    const files = G.status.files.filter(f => fileState(f) !== 'off').map(f => {
      const off = G.hunkOff.get(f.path);
      return off && off.size ? { path: f.path, hunks: [...Array(G.hunkCount.get(f.path) || 0).keys()].filter(i => !off.has(i)) } : { path: f.path };
    });
    btn.disabled = true; btn.textContent = 'Committing...';
    try {
      const r = await post('commit', { repo, summary: $('#gSummary').value, description: $('#gDesc').value, files });
      G.draftS = ''; G.draftD = ''; $('#gSummary').value = ''; $('#gDesc').value = '';
      G.hunkOff.clear(); G.excluded.clear();
      toast(`Committed ${r.sha.slice(0, 7)}`, { undo: null });
      G.hist.commits = [];
    } catch (e) { fail(e); }
    if (G.repo === repo) refreshRepo();
  }

  async function discardFiles(paths) {
    if (!paths.length) return;
    const ok = await confirmDialog({
      title: paths.length === 1 ? 'Discard changes?' : `Discard changes to ${paths.length} files?`,
      body: `${paths.length === 1 ? paths[0] : paths.slice(0, 8).join('\n') + (paths.length > 8 ? `\n...and ${paths.length - 8} more` : '')}\n\nThe files go back to the last commit (new files are removed). A copy of each is kept in Prompter's trash folder.`,
      ok: 'Discard changes', danger: true,
    });
    if (!ok) return;
    try { const r = await post('discard', { repo: G.repo, files: paths }); toast(`Discarded ${r.discarded} file${r.discarded === 1 ? '' : 's'} (copies in Prompter's trash)`, { ms: 4000 }); } catch (e) { fail(e); }
    refreshRepo();
  }

  // ---------------------------------------------------------------- history
  async function loadHistory(more) {
    const repo = G.repo;
    if (G.hist.loading) return;
    G.hist.loading = true;
    try {
      const d = await api('log', { repo, skip: more ? G.hist.commits.length : 0, limit: 100 });
      if (G.repo !== repo) return;
      G.hist.commits = more ? [...G.hist.commits, ...d.commits] : d.commits;
      G.hist.more = d.commits.length === 100;
      if (!G.hist.sel && G.hist.commits.length) selectCommit(G.hist.commits[0].sha, true);
    } catch (e) { fail(e); }
    finally { G.hist.loading = false; }
    renderHistory();
  }
  function renderHistory() {
    const left = $('#gLeft'); if (!left || G.tab !== 'history') return;
    const cs = G.hist.commits;
    if (!cs.length) { left.innerHTML = `<div class="note gpad">${G.hist.loading || G.hist.more ? 'Loading history...' : 'No commits yet.'}</div>`; return; }
    left.innerHTML = `<div class="gcommits" role="listbox" aria-label="Commits">${cs.map(c => `<div class="gcommit-item${c.sha === G.hist.sel ? ' sel' : ''}" role="option" aria-selected="${c.sha === G.hist.sel}" data-sha="${c.sha}">
        <span class="t"><b>${esc(c.summary)}</b><small>${esc(c.author.name)} ${GL.dot} ${esc(relTime(c.author.at))}</small></span>${c.refs.filter(r => !r.startsWith('HEAD')).slice(0, 2).map(r => `<span class="gtag" title="${esc(r)}">${esc(r.replace(/^tag: /, ''))}</span>`).join('')}${c.unpushed ? `<span class="gab" title="Not pushed yet">${icon('up')}</span>` : ''}</div>`).join('')}
      ${G.hist.more ? '<button class="linkbtn gmore" id="gMoreHist">Load more...</button>' : ''}</div>`;
    left.onclick = e => {
      if (G.tab !== 'history') return;
      if (e.target.id === 'gMoreHist') return loadHistory(true);
      const it = e.target.closest('.gcommit-item'); if (it) selectCommit(it.dataset.sha);
    };
  }
  async function selectCommit(sha, quiet) {
    G.hist.sel = sha; G.hist.info = null; G.hist.file = null; G.hist.diff = null;
    if (!quiet) renderHistory();
    renderCommitPane();
    const repo = G.repo;
    try {
      const info = await api('commit', { repo, sha });
      if (G.repo !== repo || G.hist.sel !== sha) return;
      G.hist.info = info;
      if (info.files.length) { G.hist.file = info.files[0].path; loadCommitDiff(); }
    } catch (e) { G.hist.info = { error: e.message }; }
    renderCommitPane();
  }
  async function loadCommitDiff() {
    const repo = G.repo, sha = G.hist.sel, p = G.hist.file;
    const f = G.hist.info?.files?.find(x => x.path === p);
    G.hist.diff = { loading: true }; renderCommitPane();
    try { const d = await api('commit-diff', { repo, sha, path: p, orig: f?.origPath }); if (G.hist.sel === sha && G.hist.file === p) G.hist.diff = d; }
    catch (e) { G.hist.diff = { error: e.message }; }
    renderCommitPane();
  }
  function renderCommitPane() {
    const right = $('#gRight'); if (!right || G.tab !== 'history') return;
    const c = G.hist.commits.find(x => x.sha === G.hist.sel);
    if (!c) { right.innerHTML = '<div class="gnodiff note">Select a commit.</div>'; return; }
    const info = G.hist.info;
    const d = G.hist.diff;
    right.innerHTML = `<div class="gch"><h3>${esc(c.summary)}</h3>${c.body ? `<pre class="gbody-text">${esc(c.body)}</pre>` : ''}
        <div class="gmeta">${icon('user')}<span>${esc(c.author.name)}</span><span class="gdim">${esc(relTime(c.author.at))}</span>${icon('commit')}<button class="linkbtn gsha" data-gsha title="Copy full SHA">${esc(c.short)}</button>${info?.files ? `<span class="gdim">${info.files.length} changed file${info.files.length === 1 ? '' : 's'}</span>` : ''}</div></div>
      <div class="gsplit"><div class="gcfiles">${!info ? '<div class="note gpad">Loading...</div>' : info.error ? `<div class="errbox">${esc(info.error)}</div>` : info.files.map(f => { const [dd, n] = splitPath(f.path); return `<div class="gfile${f.path === G.hist.file ? ' sel' : ''}" data-cpath="${esc(f.path)}" title="${esc(f.origPath ? f.origPath + ' ' + GL.right + ' ' + f.path : f.path)}"><span class="t"><span class="gdir">${esc(dd)}</span>${esc(n)}</span>${kindBadge(f.kind)}</div>`; }).join('')}</div>
        <div class="gcdiff">${!d ? '' : d.loading ? '<div class="note gpad">Loading diff...</div>' : d.error ? `<div class="errbox">${esc(d.error)}</div>` : diffHtml(d)}</div></div>`;
    right.querySelector('[data-gsha]').onclick = () => copyText(c.sha, 'SHA');
    right.querySelector('.gcfiles').onclick = e => { const f = e.target.closest('[data-cpath]'); if (f && f.dataset.cpath !== G.hist.file) { G.hist.file = f.dataset.cpath; loadCommitDiff(); } };
  }

  // ---------------------------------------------------------------- actions (workflow runs)
  const STATE_IC = { success: ['okcircle', 'gs-ok'], failure: ['xcircle', 'gs-err'], cancelled: ['skip', 'gs-dim'], skipped: ['skip', 'gs-dim'], running: ['sync', 'gs-run'], queued: ['clock', 'gs-warn'], neutral: ['dot', 'gs-dim'] };
  const stateIcon = s => { const [ic, cls] = STATE_IC[s] || STATE_IC.neutral; return `<span class="gstate ${cls}" title="${esc(s)}">${icon(ic)}</span>`; };
  async function loadRuns() {
    const repo = G.repo;
    G.runs.error = null;
    try {
      const d = await api('runs', { repo, branch: G.runs.branchOnly ? G.status?.branch?.head : null, limit: 40 });
      if (G.repo !== repo) return;
      G.runs.list = d.runs;
      if (!G.runs.sel && d.runs.length) selectRun(d.runs[0].id, true);
      else if (G.runs.sel) loadRunDetail(true);
    } catch (e) { G.runs.list = []; G.runs.error = e.message; }
    renderRuns();
  }
  function renderRuns() {
    const left = $('#gLeft'); if (!left || G.tab !== 'actions') return;
    const R = G.runs;
    left.innerHTML = `<div class="ghdr"><span>Workflow runs</span><span class="sp"></span>
        <label class="gcheck" title="Only runs for the current branch"><input type="checkbox" id="gRunBranch"${R.branchOnly ? ' checked' : ''}> This branch</label>
        <button class="iconbtn sm" id="gRunRefresh" title="Refresh">${icon('refresh')}</button></div>
      ${R.error ? `<div class="errbox">${esc(R.error)}</div><p class="note gpad">Actions need the GitHub CLI signed in and a GitHub remote.</p>` : !R.list ? '<div class="note gpad">Loading runs (gh run list)...</div>' : !R.list.length ? '<div class="note gpad">No workflow runs.</div>' :
      `<div class="gruns">${R.list.map(r => `<div class="grun${r.id === R.sel ? ' sel' : ''}" data-run="${r.id}">${stateIcon(r.state)}<span class="t"><b>${esc(r.title)}</b><small>${esc(r.workflow)}${r.number ? ` #${r.number}` : ''} ${GL.dot} ${esc(r.branch)} ${GL.dot} ${esc(r.event)}</small></span><span class="ago">${esc(relTime(r.createdAt))}<small>${esc(fmtDur(r.duration))}</small></span></div>`).join('')}</div>`}`;
    $('#gRunBranch').onchange = e => { R.branchOnly = e.target.checked; R.list = null; R.sel = null; R.detail = null; renderRuns(); renderRunPane(); loadRuns(); };
    $('#gRunRefresh').onclick = () => { R.list = null; renderRuns(); loadRuns(); };
    left.onclick = e => { if (G.tab !== 'actions') return; const it = e.target.closest('[data-run]'); if (it) selectRun(+it.dataset.run); };
  }
  function selectRun(id, quiet) { G.runs.sel = id; G.runs.detail = null; if (!quiet) renderRuns(); renderRunPane(); loadRunDetail(); }
  async function loadRunDetail(quiet) {
    const repo = G.repo, id = G.runs.sel;
    try { const d = await api('run', { repo, id }); if (G.repo === repo && G.runs.sel === id) G.runs.detail = d; }
    catch (e) { if (!quiet) G.runs.detail = { error: e.message }; }
    renderRunPane();
  }
  function renderRunPane() {
    const right = $('#gRight'); if (!right || G.tab !== 'actions') return;
    const R = G.runs, run = R.list?.find(x => x.id === R.sel), d = R.detail;
    if (!run) { right.innerHTML = '<div class="gnodiff note">Select a workflow run.</div>'; return; }
    const r = d?.run || run;
    const active = r.state === 'running' || r.state === 'queued';
    const failed = d?.jobs?.some(j => j.state === 'failure');
    right.innerHTML = `<div class="gch"><h3>${stateIcon(r.state)} ${esc(r.title)}</h3>
        <div class="gmeta"><span>${esc(r.workflow)}${r.number ? ` #${r.number}` : ''}</span><span class="gdim">${esc(r.branch)} ${GL.dot} ${esc(r.event)} ${GL.dot} ${esc(relTime(r.createdAt))}${r.duration != null ? ` ${GL.dot} ${esc(fmtDur(r.duration))}` : ''}</span></div>
        <div class="gacts">${active ? `<button class="pill danger" data-ract="cancel">${icon('xcircle')}Cancel run</button>` : `<button class="pill" data-ract="rerun">${icon('refresh')}Re-run all jobs</button>${failed ? `<button class="pill" data-ract="rerun-failed">${icon('refresh')}Re-run failed jobs</button>` : ''}`}
          <button class="pill ghost" data-ract="open">${icon('open')}Open in browser</button><button class="iconbtn" data-ract="reload" title="Refresh">${icon('refresh')}</button></div></div>
      <div class="gjobs">${!d ? '<div class="note gpad">Loading jobs...</div>' : d.error ? `<div class="errbox">${esc(d.error)}</div>` : d.jobs.map(j => {
        const log = R.logs.get(j.id);
        return `<details class="gjob" data-job="${j.id}"${log ? ' open' : ''}><summary>${stateIcon(j.state)}<span class="t">${esc(j.name)}</span><span class="ago">${esc(fmtDur(j.duration))}</span></summary>
          <div class="gsteps">${j.steps.map(s => `<div class="gstep">${stateIcon(s.state)}<span>${esc(s.name)}</span></div>`).join('')}</div>
          <div class="gjob-acts"><button class="chip" data-log="${j.id}">${icon('list')}${log ? 'Reload log' : 'View log'}</button>${j.state === 'failure' ? `<button class="chip" data-log="${j.id}" data-failed="1">${icon('xcircle')}Failed steps only</button>` : ''}${j.url ? `<button class="chip" data-jurl="${esc(j.url)}">${icon('open')}Open job</button>` : ''}</div>
          ${log ? (log.loading ? '<div class="note gpad">Downloading log...</div>' : log.error ? `<div class="errbox">${esc(log.error)}</div>` : `${log.truncated ? `<div class="note">Showing the last lines of ${log.lines}.</div>` : ''}<pre class="glog">${esc(log.text.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /gm, ''))}</pre>`) : ''}</details>`;
      }).join('')}</div>`;
    right.onclick = async e => {
      const a = e.target.closest('[data-ract]');
      if (a) {
        const act = a.dataset.ract;
        if (act === 'open') return openUrl(r.url);
        if (act === 'reload') { R.detail = null; renderRunPane(); return loadRunDetail(); }
        const label = act === 'cancel' ? 'Cancel this run?' : act === 'rerun' ? 'Re-run all jobs?' : 'Re-run the failed jobs?';
        if (!(await confirmDialog({ title: label, body: `${r.title} (${r.workflow}) on ${r.branch}. This starts or stops work on GitHub Actions.`, ok: act === 'cancel' ? 'Cancel run' : 'Re-run', cancel: 'Keep', danger: act === 'cancel' }))) return;
        try { await post(act === 'cancel' ? 'run-cancel' : 'run-rerun', { repo: G.repo, id: r.id, failed: act === 'rerun-failed' }); toast(act === 'cancel' ? 'Cancel requested' : 'Re-run requested'); } catch (err) { return fail(err); }
        setTimeout(() => loadRuns(), 1500);
        return;
      }
      const lb = e.target.closest('[data-log]');
      if (lb) { e.preventDefault(); return loadLog(+lb.dataset.log, !!lb.dataset.failed); }
      const ju = e.target.closest('[data-jurl]');
      if (ju) { e.preventDefault(); openUrl(ju.dataset.jurl); }
    };
  }
  async function loadLog(jobId, failed) {
    const R = G.runs, repo = G.repo;
    R.logs.set(jobId, { loading: true }); renderRunPane();
    try { const d = await api('job-log', { repo, job: jobId, failed: failed ? 1 : null, tail: 4000 }); R.logs.set(jobId, d); }
    catch (e) { R.logs.set(jobId, { error: e.message }); }
    if (G.repo === repo) renderRunPane();
  }

  // ================================================================ context menus
  function openPath(p, mode = 'default') { return postJSON('/api/open', { path: p, mode }).then(r => { if (r.reason) toast(r.reason); }).catch(fail); }
  function repoItems(r) {
    const url = ghUrl(r);
    return [
      { id: 'term', label: 'Open in terminal', icon: 'terminal', visible: !!window.Panes, run: () => Panes.dock.newShell(r.path) },
      { id: 'folder', label: 'Show in folder', icon: 'folder', run: () => openPath(r.path) },
      { id: 'editor', label: 'Open in editor', icon: 'edit', run: () => openPath(r.path, 'editor') },
      { id: 'github', label: 'View on GitHub', icon: 'globe', visible: !!url, run: () => openUrl(url) },
      { id: 'copy', label: 'Copy repository path', icon: 'copy', run: () => copyText(r.path, 'path') },
      CM.sep(),
      { id: 'session', label: 'Start a Prompter session here', icon: 'spark', run: () => startSession(r.path) },
      { id: 'fav', type: 'checkbox', label: 'Favourite', checked: !!r.favourite, run: async () => { try { await post('favourite', { path: r.path, on: !r.favourite }); r.favourite = !r.favourite; renderSide(); } catch (e) { fail(e); } } },
      CM.sep(),
      { id: 'remove', label: 'Remove from list...', icon: 'trash', danger: true, run: async () => {
        if (!(await confirmDialog({ title: `Remove ${r.name} from the list?`, body: 'Only hides it in Prompter. Nothing on disk is deleted; add it again any time.', ok: 'Remove' }))) return;
        try { await post('repo-remove', { path: r.path }); if (G.repo === r.path) { G.repo = null; store.set('prompter.git.repo', null); } await loadRepos({ refresh: true }); render(); } catch (e) { fail(e); }
      } },
    ];
  }
  function fileItems(p) {
    const f = G.status?.files.find(x => x.path === p);
    const abs = G.repo + (APP?.paths?.sep || '/') + p;
    const ext = (p.match(/(\.[^./]+)$/) || [])[1];
    return [
      { id: 'discard', label: 'Discard changes...', icon: 'undo', danger: true, run: () => discardFiles([p]) },
      { id: 'ignore', label: 'Ignore file (add to .gitignore)', icon: 'eye', visible: !!f?.untracked, run: async () => { try { const r = await post('ignore', { repo: G.repo, path: p }); toast(r.added ? `Added ${r.pattern} to .gitignore` : 'Already ignored'); refreshRepo(); } catch (e) { fail(e); } } },
      { id: 'ignoreext', label: `Ignore all ${ext} files`, icon: 'eye', visible: !!(f?.untracked && ext), run: async () => { try { await post('ignore', { repo: G.repo, path: '*' + ext }); refreshRepo(); } catch (e) { fail(e); } } },
      CM.sep(),
      { id: 'copy', label: 'Copy file path', icon: 'copy', run: () => copyText(abs, 'path') },
      { id: 'copyrel', label: 'Copy relative path', icon: 'copy', run: () => copyText(p, 'relative path') },
      CM.sep(),
      { id: 'open', label: 'Open with default program', icon: 'open', visible: f?.kind !== 'deleted', run: () => openPath(abs) },
      { id: 'editor', label: 'Open in editor', icon: 'edit', visible: f?.kind !== 'deleted', run: () => openPath(abs, 'editor') },
      { id: 'reveal', label: 'Show in folder', icon: 'folder', visible: f?.kind !== 'deleted', run: () => openPath(abs, 'reveal') },
    ];
  }
  function commitItems(sha) {
    const c = G.hist.commits.find(x => x.sha === sha), r = cur();
    return [
      { id: 'sha', label: 'Copy SHA', icon: 'copy', run: () => copyText(sha, 'SHA') },
      { id: 'summary', label: 'Copy summary', icon: 'copy', run: () => copyText(c?.summary || '', 'summary') },
      { id: 'github', label: 'View on GitHub', icon: 'globe', visible: !!ghUrl(r), enabled: !c?.unpushed, run: () => openUrl(ghUrl(r, `/commit/${sha}`)) },
      CM.sep(),
      { id: 'branch', label: 'Create branch from commit...', icon: 'branch', run: () => newBranchDialog(sha) },
      { id: 'revert', label: 'Revert changes in commit...', icon: 'undo', run: async () => {
        if (!(await confirmDialog({ title: 'Revert this commit?', body: `Creates a new commit that undoes "${c?.summary || sha.slice(0, 7)}". Nothing is rewritten.`, ok: 'Revert' }))) return;
        mutate('revert', { sha }, 'Reverted');
      } },
    ];
  }
  if (typeof CM !== 'undefined') {
    CM.register('git-repo', { priority: 60, match: t => t.closest('#gitRepoList .grepo[data-path]'), label: el => 'Repository: ' + (G.repos.find(r => r.path === el.dataset.path)?.name || ''), build: ctx => { const r = G.repos.find(x => x.path === ctx.el.dataset.path); return r ? repoItems(r) : []; } });
    CM.register('git-file', { priority: 60, match: t => t.closest('#gitMain #gLeft .gfile[data-path]'), label: el => 'File: ' + el.dataset.path, build: ctx => fileItems(ctx.el.dataset.path) });
    CM.register('git-commit', { priority: 60, match: t => t.closest('#gitMain .gcommit-item[data-sha]'), label: el => 'Commit ' + el.dataset.sha.slice(0, 7), build: ctx => commitItems(ctx.el.dataset.sha) });
    CM.register('git-run', {
      priority: 60, match: t => t.closest('#gitMain .grun[data-run]'), label: 'Workflow run',
      build: ctx => { const run = G.runs.list?.find(x => String(x.id) === ctx.el.dataset.run); if (!run) return []; return [
        { id: 'open', label: 'Open in browser', icon: 'open', run: () => openUrl(run.url) },
        { id: 'copy', label: 'Copy run URL', icon: 'copy', run: () => copyText(run.url, 'URL') },
      ]; },
    });
    CM.register('git-modeseg', { priority: 50, match: t => t.closest('#modeSeg'), label: 'Mode', build: () => [
      { id: 'prompt', type: 'radio', label: 'Prompting', checked: G.mode === 'prompt', run: () => setMode('prompt') },
      { id: 'git', type: 'radio', label: 'Git', checked: G.mode === 'git', accel: 'Mod+Shift+G', run: () => setMode('git') },
    ] });
  }

  // ================================================================ chat integration
  // "Open in Git view" next to the pane toggles while a session in a known repository is open.
  let lastCwd;
  function repoForCwd(cwd) {
    if (!cwd) return null;
    const c = String(cwd).replace(/\\/g, '/');
    return G.repos.filter(r => c === r.path.replace(/\\/g, '/') || c.startsWith(r.path.replace(/\\/g, '/') + '/')).sort((a, b) => b.path.length - a.path.length)[0] || null;
  }
  function syncOpenBtn() { openBtn.hidden = G.mode === 'git' || !S.current || !repoForCwd(S.cwd); }
  openBtn.onclick = async () => {
    try { const r = await post('repo-open-path', { path: S.cwd }); if (!G.repos.some(x => x.path === r.path)) await loadRepos({ refresh: true }); G.tab = 'changes'; selectRepo(r.path); } catch (e) { fail(e); }
  };
  setInterval(() => {
    if (S.cwd !== lastCwd || openBtn.hidden !== (G.mode === 'git' || !S.current || !repoForCwd(S.cwd))) { lastCwd = S.cwd; syncOpenBtn(); }
  }, 800);

  // ================================================================ refresh
  window.addEventListener('focus', () => { if (G.mode === 'git' && G.repo) refreshRepo({ quiet: true }); });
  setInterval(() => { if (G.mode === 'git' && G.repo && !document.hidden && !G.busy) refreshRepo({ quiet: true }); }, 6000);
  setInterval(() => { if (G.mode === 'git' && !document.hidden) loadRepos(); }, 90000);
  setInterval(() => { if (G.mode === 'git' && G.tab === 'actions' && !document.hidden && G.runs.list?.some(r => r.state === 'running' || r.state === 'queued')) loadRuns(); }, 15000);

  // Context-menu file rows need the files' own menu, not the session list's.
  document.body.classList.toggle('gitmode', G.mode === 'git');
  $$('#modeSeg button').forEach(b => b.classList.toggle('on', b.dataset.m === G.mode));
  if (G.mode === 'git') setTimeout(() => setMode('git'), 0); else loadRepos({ fast: true });

  return { setMode, selectRepo, state: G, refresh: refreshRepo };
})();
