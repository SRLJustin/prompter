// Git view: a GitHub Desktop-style client for the repositories next to Prompter's sessions.
// Code and Git are views of the open session (the two buttons at the top right; Ctrl+Shift+G for
// Git, Ctrl+Shift+E for the Code view, src/web/code/view.js; which view a session shows and its
// repositories are src/web/workspace.js). In Git mode a column next to the session list
// sidebar lists repositories (favourites, then by owner) and the main area shows the chosen one:
// toolbar (repository, branch, fetch/pull/push), Changes, History and Actions tabs.
// Server side: src/server/git (every git/gh call happens there, never in the page).
// Uses helpers from app.js ($, $$, esc, icon, IC, toast, confirmDialog, getJSON, postJSON, ago,
// dur, tilde, copyText, store, S, newSession, setView) and CM / CMA / Panes when present.
'use strict';

const GIT = (() => {
  Object.assign(IC, {
    back: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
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
    code: '<path d="M8 6l-6 6 6 6M16 6l6 6-6 6"/>', sidebar: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/>',
  });

  // What belongs to one repository. Switching repositories parks it in repoCache, so going back
  // to one shows its last state at once (and refreshes it in the background).
  const freshHist = () => ({ commits: [], sel: null, info: null, file: null, more: true, loading: false });
  const perRepo = () => ({
    status: null, sel: null, excluded: new Set(), hunkOff: new Map(), hunkCount: new Map(), diff: null,
    hist: freshHist(), runs: { list: null, sel: null, detail: null, branchOnly: false, logs: new Map() },
    branches: null, prs: null, identity: null, emails: null, fetchedAt: null, draftS: '', draftD: '', leftScroll: 0,
  });
  const PER_REPO_KEYS = Object.keys(perRepo());
  const repoCache = new Map();
  const G = {
    mode: window.SPLIT ? 'prompt' : store.get('prompter.mode', 'prompt'), also: new Set(window.SPLIT ? [] : store.get('prompter.also', [])), repos: [], favs: [], roots: [], customRoots: false, loaded: false,
    repo: store.get('prompter.git.repo', null), tab: store.get('prompter.git.tab', 'changes'), query: '',
    ...perRepo(), accounts: null, closed: new Set(store.get('prompter.git.closed', [])),
  };
  // A fetch, pull or push in flight, per repository (path -> 'Pushing...'): it goes on, and is shown
  // as such, whichever repository is on screen.
  const busy = new Map();
  function swapRepo(from, to) {
    const prevId = G.identity;
    if (from) {
      G.leftScroll = $('#gLeft')?.scrollTop || 0;
      const snap = {}; for (const k of PER_REPO_KEYS) snap[k] = G[k];
      repoCache.delete(from); repoCache.set(from, snap);
      while (repoCache.size > 16) repoCache.delete(repoCache.keys().next().value);
    }
    const cached = repoCache.get(to);
    repoCache.delete(to);
    const branchOnly = G.runs.branchOnly;
    Object.assign(G, cached || perRepo());
    G.runs.branchOnly = branchOnly;
    // Anything that was loading for this repository when it was left was dropped; lists shown
    // from the cache get reloaded.
    G.hist.loading = false; G.hist.stale = !!cached; G.runs.stale = !!cached;
    if (G.diff && G.diff.loading) G.diff = null;
    if (G.hist.diff && G.hist.diff.loading) G.hist.diff = null;
    if (G.hist.info && G.hist.info.error) G.hist.info = null;
    G.branches = null; G.prs = null;
    // Until this repository's identity loads, show the global one (the same for every repository
    // without its own), so the commit box doesn't flash "Loading".
    if (!cached && prevId?.global) G.identity = { global: prevId.global, local: { name: null, email: null }, effective: prevId.global, isLocal: false, provisional: true };
    return !!cached;
  }
  // Hovering a repository in the list starts loading its status, so a click usually finds it
  // ready. One request per repository per 10 s, at most a few kept.
  const warm = new Map(); // path -> { at, status: Promise }
  function warmRepo(p) {
    if (!p || p === G.repo || repoCache.has(p) || !gitOn()) return;
    const w = warm.get(p);
    if (w && Date.now() - w.at < 10000) return;
    const status = api('status', { repo: p });
    status.catch(() => {});
    warm.set(p, { at: Date.now(), status });
    while (warm.size > 4) warm.delete(warm.keys().next().value);
  }
  function takeWarm(p) { const w = warm.get(p); warm.delete(p); return w && Date.now() - w.at < 10000 ? w.status : null; }
  // The last changes list of recent repositories, kept across restarts: a repository opened for the
  // first time this run is drawn from it at once (marked stale, Commit off) while git status runs,
  // which takes seconds on a big tree or a slow drive. Small lists only, a few repositories.
  const LAST_KEY = 'prompter.git.lastStatus', LAST_FILES = 400, LAST_REPOS = 12;
  function saveLast(repo, s, sel) {
    const all = store.get(LAST_KEY, {}) || {};
    delete all[repo];
    if (s.files.length <= LAST_FILES) all[repo] = { branch: s.branch, files: s.files, state: s.state, sig: s.sig, sel };
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - LAST_REPOS))) delete all[k];
    store.set(LAST_KEY, all);
  }
  function seedLast(repo) {
    const s = (store.get(LAST_KEY, {}) || {})[repo];
    if (!s || !Array.isArray(s.files) || !s.branch) return;
    G.status = { branch: s.branch, files: s.files, state: s.state || null, sig: s.sig, stale: true };
    G.sel = s.files.some(f => f.path === s.sel) ? s.sel : s.files[0]?.path || null;
  }
  const countHtml = () => (G.status && !G.status.stale ? esc(String(G.status.files.length || '')) : '<span class="gspin sm" aria-hidden="true"></span>');

  const enc = encodeURIComponent;
  const api = (name, params = {}) => getJSON(`/api/git/${name}?` + Object.entries(params).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}=${enc(v)}`).join('&'));
  const post = (name, body) => postJSON(`/api/git/${name}`, body);
  const cur = () => G.repos.find(r => r.path === G.repo) || null;
  const relTime = ms => (ms ? (ago(ms) === 'now' ? 'just now' : ago(ms) + ' ago') : '');
  const fmtDur = ms => (ms == null ? '' : ms < 60000 ? Math.max(1, Math.round(ms / 1000)) + 's' : dur(ms));
  const ghUrl = (r, suffix = '') => (r && r.host && r.owner ? `https://${r.host}/${r.owner}/${r.remoteName || r.name}${suffix}` : null);
  /** A file on GitHub at `ref` (branch or SHA): the path's segments escaped one by one. */
  const blobUrl = (r, ref, p) => (ref && p ? ghUrl(r, `/blob/${encodeURIComponent(ref)}/${String(p).split('/').map(encodeURIComponent).join('/')}`) : null);
  function openUrl(u) { if (!u) return; if (typeof CMA !== 'undefined' && CMA.openUrl) CMA.openUrl(u, { external: true }); else window.open(u, '_blank', 'noopener'); }
  const fail = e => toast((e && e.message) || String(e), { ms: 6000 });
  // GitHub profile pictures (fetched by the back end, see service.avatar) with the initial as the
  // fallback. avatarHtml() draws whichever is known now; paintAvatars() swaps pictures in later.
  const avatars = new Map(); // login (lower case) -> data: URL | null | Promise
  function avatarHtml(login, initial, cls = '') {
    const k = login ? login.toLowerCase() : '';
    const d = k && avatars.get(k);
    if (k && d === undefined) loadAvatar(k);
    return `<span class="avatar gavatar ${cls}"${k ? ` data-av="${esc(k)}"` : ''}>${typeof d === 'string' ? `<img src="${d}" alt="">` : esc(initial || '?')}</span>`;
  }
  function loadAvatar(k) {
    avatars.set(k, api('avatar', { login: k }).then(r => { avatars.set(k, r.data || null); paintAvatars(); }).catch(() => avatars.set(k, null)));
  }
  function paintAvatars() {
    for (const el of document.querySelectorAll('[data-av]')) {
      const d = avatars.get(el.dataset.av);
      if (typeof d === 'string' && !el.querySelector('img')) el.innerHTML = `<img src="${d}" alt="">`;
    }
  }
  /** The GitHub login behind a commit identity: a noreply address names it, else the account gh uses. */
  function loginFor(email, host) {
    const m = /^(?:\d+\+)?([A-Za-z0-9-]+)@users\.noreply\.github\.com$/i.exec(email || '');
    if (m) return m[1];
    if ((host || 'github.com') !== 'github.com') return null;
    const a = (G.accounts?.accounts || []).find(x => x.active && x.host === 'github.com');
    return a ? a.login : null;
  }
  const spinner = text => `<div class="gload"><span class="gspin" aria-hidden="true"></span><span>${esc(text)}</span></div>`;

  // ================================================================ DOM scaffolding
  const side = document.createElement('div');
  side.id = 'gitSide';
  side.innerHTML = `<div class="gside-top">
      <div class="search"><svg class="i" viewBox="0 0 24 24">${IC.search}</svg><input id="gitSearch" data-ctx-field="search" placeholder="Filter repositories" autocomplete="off"><button class="sclear" type="button" title="Clear" aria-label="Clear search" tabindex="-1"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
      <button class="iconbtn" id="gitAddBtn" title="Add repository" aria-haspopup="menu">${icon('plus')}</button>
    </div>
    <div id="gitRepoList" role="listbox" aria-label="Repositories"></div>`;

  // The views of the open session are switched at the top right of the window, in three groups of
  // buttons: the views (Prompt, Code, Git), the form of the Prompt view (Chat, or Terminal: the
  // same session in its own CLI) and the panes (terminal, browser). For the views a
  // click shows that view alone; Ctrl+click (Cmd, Shift) adds it beside the ones on screen, or
  // takes it away again. The bar is one element, fixed to the window, so its buttons are in the
  // same place in every view (the views' own bars leave the corner free for it). What a session
  // shows is remembered for it (workspace.js). The Git button carries a dot while the session has
  // changes or commits; its menu (right-click) lists the session's repositories and commits.
  const VIEWS = ['prompt', 'code', 'git'];
  const vbtn = (v, label, key, svg) => `<button class="iconbtn" data-view="${v}" data-label="${label}${key ? ` (${key})` : ''}" aria-label="${label}" aria-pressed="false">${svg}</button>`;
const viewTogs = () => `<span class="viewtogs tgroup" role="group" aria-label="View">${vbtn('prompt', 'Prompt', '', '<svg class="i" viewBox="0 0 24 24"><path d="M21 12a8 8 0 01-11.6 7.1L4 20l1-4.6A8 8 0 1121 12z"/></svg>')}${window.SPLIT ? '' : vbtn('code', 'Code', 'Ctrl+Shift+E', icon('code'))}${vbtn('git', 'Git', 'Ctrl+Shift+G', icon('branch') + '<i class="vdot" hidden></i>')}</span>`
    // The two forms of the Prompt view: the chat, or the same session in its own CLI.
    + `<span class="viewtogs formtogs tgroup" role="group" aria-label="Prompt as">${vbtn('chat', 'Chat', '', '<svg class="i" viewBox="0 0 24 24"><path d="M5 7h14M5 12h14M5 17h9"/></svg>')}${vbtn('term', 'Terminal view', 'Ctrl+`', '<svg class="i" viewBox="0 0 24 24"><path d="M4 17l6-5-6-5M12 19h8"/></svg>')}</span>`;
  /** True while a view is on screen (alone or beside others). */
  const has = v => G.mode === v || G.also.has(v);
  const gitOn = () => has('git');
  function syncTogs() {
    const glob = !!ws()?.state.global, term = typeof S !== 'undefined' && S.view === 'term';
    $$('.viewtogs [data-view]').forEach(b => {
      const v = b.dataset.view;
      const on = !glob && (v === 'chat' ? has('prompt') && !term : v === 'term' ? has('prompt') && term : has(v));
      b.classList.toggle('on', on); b.setAttribute('aria-pressed', on);
      if (v === 'term') b.disabled = !!$('#termViewBtn')?.hidden; // a provider without a CLI of its own
      if (v === 'chat' || v === 'term') b.title = b.dataset.label; else if (v !== 'git') b.title = `${b.dataset.label}\nCtrl+click: beside the others`;
    });
  }
  if (!window.SPLIT && $('#paneToggles')) { $('#paneToggles').insertAdjacentHTML('afterbegin', viewTogs()); const r = $('#right'); if (r) r.before($('#paneToggles')); else document.body.appendChild($('#paneToggles')); }
  document.addEventListener('click', e => { const b = e.target.closest('.viewtogs [data-view]'); if (b) clickView(b.dataset.view, e.ctrlKey || e.metaKey || e.shiftKey); });
  // On macOS Ctrl+click arrives as a context-menu request, not a click: taken as the Ctrl+click it is.
  document.addEventListener('contextmenu', e => { const b = e.ctrlKey && e.button === 0 && e.target.closest && e.target.closest('.viewtogs [data-view]'); if (b) { e.preventDefault(); e.stopPropagation(); clickView(b.dataset.view, true); } }, true);

  const main = document.createElement('section');
  main.id = 'gitMain'; main.setAttribute('aria-label', 'Git');
  // The repository list is a column of the view itself: the sidebar stays the session list.
  const wrap = document.createElement('div');
  wrap.id = 'gitWrap';
  wrap.append(side, main);
  $('#center').insertBefore(wrap, $('#main'));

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
  /** Show view `m`, with the views of `also` beside it (none: `m` alone). */
  function setMode(m, also = []) {
    // The second chat of a split view has no Git view: the window's own opens instead.
    if (window.SPLIT) { if (m === 'git') parent.Split.git(G.repo); return; }
    const sig = () => G.mode + '|' + [...G.also].sort().join(','), was = sig();
    G.mode = VIEWS.includes(m) ? m : 'prompt';
    G.also = new Set((also || []).filter(v => VIEWS.includes(v) && v !== G.mode));
    // Beside another view the chat is the one "beside": the mode is the other view.
    if (G.mode === 'prompt' && G.also.size) { G.mode = G.also.has('code') ? 'code' : 'git'; G.also.delete(G.mode); G.also.add('prompt'); }
    store.set('prompter.mode', G.mode); store.set('prompter.also', [...G.also]);
    document.body.classList.toggle('gitmode', gitOn());
    document.body.classList.toggle('codemode', has('code'));
    document.body.classList.toggle('viewchat', G.mode !== 'prompt' && has('prompt'));
    if (typeof syncViewSide === 'function') syncViewSide();
    // The Code view listens (it loads its editor on first use, and saves when it is left).
    if (was !== sig() || has('code')) window.dispatchEvent(new CustomEvent('prompter-mode', { detail: G.mode }));
    syncTogs();
    closePop();
    if (gitOn()) {
      if (G.mode === 'git') document.title = (cur() ? cur().name + ' ' + GL.dot + ' ' : '') + 'Git ' + GL.dot + ' Prompter';
      if (!G.loaded) loadRepos(); else { renderSide(); render(); refreshRepo(); }
      loadAccounts();
    } else if (G.mode === 'prompt') document.title = S.meta?.title ? `${S.meta.title} ${GL.dot} Prompter` : 'Prompter';
    syncGitBtn(); syncWatch(); ws()?.sync();
    requestAnimationFrame(() => { S.doFit && S.doFit(); });
  }
  const ws = () => (typeof WS !== 'undefined' && WS) || null;
  const alone = v => G.mode === v && !G.also.size;
  /** A view beside the ones on screen (on), or taken away again (the last one stays). */
  function setShown(v, on) {
    if (!VIEWS.includes(v) || has(v) === !!on) return;
    const set = new Set([G.mode, ...G.also]);
    if (on) set.add(v); else { if (set.size === 1) return; set.delete(v); }
    const first = on && v !== 'prompt' ? v : set.has(G.mode) ? G.mode : [...set][0];
    // Git comes up on the repository in front (the Code view's, else the session's).
    const p = on && v === 'git' ? ws()?.gitTarget() || (S.current && repoForCwd(S.cwd) ? S.cwd : null) : null;
    setMode(first, [...set].filter(x => x !== first));
    if (p) openRepoAt(p);
  }
  /** A button of the bar. `multi`: Ctrl+click. Prompt and Terminal are the two forms of the chat. */
  function clickView(b, multi) {
    const form = b === 'term' || b === 'chat' ? b : null, v = form ? 'prompt' : b;
    if (ws()?.state.global) setMode('prompt'); // from the window's own view (the eye button): back to the session
    const toForm = () => { if (form && typeof switchView === 'function' && S.view !== form) switchView(form); };
    if (multi) {
      if (form && has('prompt') && S.view !== form) return toForm(); // the other form of the chat, not "off"
      setShown(v, !has(v));
    } else if (v === 'prompt') { if (!alone('prompt')) setMode('prompt'); }
    else switchMode(v);
    toForm(); syncTogs();
  }
  /** The shortcuts: the view alone, and back to the chat when it already is. */
  function toggleView(v) {
    if (ws()?.state.global) { setMode('prompt'); return switchMode(v); }
    return alone(v) ? setMode('prompt') : switchMode(v);
  }
  // A view alone, on the repository the other one shows: Git opens the one the Code view shows
  // (or the session's), Code opens the one the Git view shows.
  function switchMode(m) {
    if (alone(m)) return;
    if (m === 'git' && !gitOn()) {
      const p = ws()?.gitTarget();
      if (p) return openRepoAt(p);
      if (S.current && repoForCwd(S.cwd)) return openSessionRepo();
    }
    if (m === 'code' && gitOn() && !has('code') && G.repo && cur() && ws()) return ws().openCode(G.repo);
    setMode(m);
  }
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'g') {
      e.preventDefault();
      toggleView('git');
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'e' && !window.SPLIT) {
      e.preventDefault();
      toggleView('code');
    }
    if (e.key === 'Escape' && pop.classList.contains('on')) { e.stopPropagation(); closePop(); }
  }, true);

  // ================================================================ repository list (sidebar)
  async function loadRepos({ refresh = false, fast = false } = {}) {
    try {
      const d = await api('repos', { refresh: refresh ? 1 : null, fast: fast ? 1 : null });
      if (fast && G.loaded) return;
      G.repos = d.repos; G.favs = d.favourites; G.roots = d.roots; G.customRoots = d.customRoots; G.loaded = !fast;
    } catch (e) { if (gitOn()) fail(e); return; }
    if (G.repo && !G.repos.some(r => r.path === G.repo)) G.repo = null;
    syncGitBtn();
    if (!gitOn()) return;
    renderSide();
    if (!G.status && G.repo) selectRepo(G.repo); else renderToolbar();
    if (!G.repo) render();
  }
  function groups() {
    const q = G.query.trim().toLowerCase();
    const hit = r => !q || [r.name, r.owner, fullName(r), r.path].some(x => String(x || '').toLowerCase().includes(q));
    const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    const act = activeRepos(), out = [];
    // The open session's repositories lead the list as a group of their own (workspace.js), also
    // the ones not added to the Git view yet; they are left out of the groups below.
    const srs = ws() ? ws().repos() : [], mine = new Set(srs.map(r => r.path));
    if (srs.length && !ws().state.global) {
      const all = srs.filter(hit), front = ws().inFront().filter(hit);
      const fold = !q && all.length - front.length >= 2;
      if (all.length) out.push({ key: '__session', name: (S.current && S.meta?.title) || (S.current ? 'This session' : 'This folder'), repos: fold && !G.sessAll ? front : all, total: all.length, more: fold ? all.length - front.length : 0 });
    }
    const rest = ws()?.state.global ? G.repos : G.repos.filter(r => !mine.has(r.path));
    const live = rest.filter(r => act.has(r.path) && hit(r)).sort((a, b) => act.get(b.path).running - act.get(a.path).running || act.get(b.path).at - act.get(a.path).at);
    if (live.length) out.push({ key: '__active', name: 'Active', repos: live });
    const list = rest.filter(r => !act.has(r.path) && hit(r));
    const favs = list.filter(r => r.favourite).sort((a, b) => fullName(a).localeCompare(fullName(b), undefined, { sensitivity: 'base' }));
    if (favs.length) out.push({ key: '__fav', name: 'Favourites', repos: favs });
    const owners = new Map();
    for (const r of list) { if (r.favourite) continue; const k = r.owner || ''; if (!owners.has(k)) owners.set(k, []); owners.get(k).push(r); }
    [...owners.keys()].sort((a, b) => (a === '') - (b === '') || a.localeCompare(b, undefined, { sensitivity: 'base' }))
      .forEach(k => out.push({ key: k || '__other', name: k || 'Other', repos: owners.get(k).sort(byName) }));
    return out;
  }
  // Active, as in the session list: repositories with a session whose agent is running or whose
  // prompt cache is still warm. They sit on top, out of their usual group, until that ends.
  // path -> { running, count, at }
  function activeRepos() {
    const out = new Map();
    for (const x of S.sessions || []) {
      if (x.archived || !isActive(x)) continue;
      const r = repoForCwd(x.cwd); if (!r) continue;
      const a = out.get(r.path) || { running: 0, count: 0, at: 0 };
      a.count++; if (x.running) a.running++; a.at = Math.max(a.at, x.lastApiAt || x.mtime || 0);
      out.set(r.path, a);
    }
    return out;
  }
  const activeSig = () => [...activeRepos()].map(([p, a]) => `${p}:${a.running}:${a.count}`).sort().join('|');
  let sideSig = '';
  // The repository being dragged (to the favourites); the list is not redrawn under a drag.
  let dragRepo = null, dragDirty = false;
  setInterval(() => { if (gitOn() && G.loaded && !document.hidden && activeSig() !== sideSig) renderSide(); }, 1500);
  /** owner/repo for a GitHub (or other host) remote, else the folder name. */
  const fullName = r => (r.owner ? `${r.owner}/${r.remoteName || r.name}` : r.name);
  async function toggleFavourite(p) {
    const r = G.repos.find(x => x.path === p); if (!r) return;
    const on = !r.favourite;
    r.favourite = on; renderSide(); renderToolbar();
    try { await post('favourite', { path: p, on }); toast(on ? `Added ${fullName(r)} to favourites` : `Removed ${fullName(r)} from favourites`, { ms: 2000 }); }
    catch (e) { r.favourite = !on; renderSide(); renderToolbar(); fail(e); }
  }
  const abBadges = r => (r.ahead ? `<span class="gab" title="${r.ahead} to push">${icon('up')}${r.ahead}</span>` : '') + (r.behind ? `<span class="gab" title="${r.behind} to pull">${icon('down')}${r.behind}</span>` : '');
  function renderSide() {
    const el = $('#gitRepoList');
    if (dragRepo) { dragDirty = true; return; }
    if (!G.loaded) { el.innerHTML = '<div class="gempty-side">Looking for repositories...</div>'; return; }
    const gs = groups(), act = activeRepos(), known = new Set(G.repos.map(r => r.path));
    sideSig = activeSig();
    const agents = r => { const a = act.get(r.path); return a ? `<span class="gagents" title="${a.running ? `${a.running} agent${a.running === 1 ? '' : 's'} running` : 'No agent running'}, ${a.count} active session${a.count === 1 ? '' : 's'}">${a.running ? spinHtml() : ''}${a.count > 1 ? a.count : ''}</span>` : ''; };
    if (!gs.length) {
      el.innerHTML = `<div class="gempty-side">${G.query ? 'No repositories match.' : `No repositories found in ${G.roots.map(r => esc(tilde(r))).join(', ') || 'the scanned folders'}.`}<br><button class="chip" data-gact="add">Add existing repository...</button> <button class="chip" data-gact="scan">Scan a folder...</button> <button class="chip" data-gact="clone">Clone...</button></div>`;
      return;
    }
    el.innerHTML = gs.map(g => `<div class="group${G.closed.has(g.key) && !G.query ? ' closed' : ''}" data-key="${esc(g.key)}">
      <div class="ghead" data-gtoggle="${esc(g.key)}"${g.key === '__active' ? ' title="Repositories with an agent running, or a chat whose prompt cache is still warm"' : g.key === '__session' ? ` title="Repositories of ${S.current ? 'this session' : 'this folder'}"` : ''}>${icon('chev', 'i chev')}${g.key === '__active' ? icon('bolt', 'i') : g.key === '__session' ? icon('spark', 'i') : ''}<span class="name">${g.key === '__fav' ? icon('star', 'i gstar') : ''}${esc(g.name)}</span><span class="count">${g.total || g.repos.length}</span></div>
      <div class="gitems">${g.repos.map(r => { const fav = g.key === '__fav' || (g.key === '__active' && r.favourite); return `<div class="item grepo${r.path === G.repo ? ' active' : ''}${r.favourite ? ' isfav' : ''}" role="option" tabindex="-1" aria-selected="${r.path === G.repo}" data-path="${esc(r.path)}"${g.key === '__session' ? ' data-sess' : ''}${!r.favourite && known.has(r.path) ? ' draggable="true"' : ''} title="${esc(tilde(r.path))}">
        <span class="gicon">${icon('repo', 'i grepo-ic')}</span><span class="t"><span class="gname">${fav && r.owner ? `<span class="gown">${esc(r.owner)}/</span>${esc(r.remoteName || r.name)}` : esc(g.key === '__session' ? ws().label(r) : r.name)}</span>${g.key === '__session' ? ws().wtTag(r) : ''}${r.branch ? `<span class="gbranch" title="Branch ${esc(r.branch)}">${esc(r.branch)}</span>` : ''}</span><span class="gend"><button class="more" data-gmore title="Repository actions" aria-haspopup="menu">${icon('more')}</button>${agents(r)}${busy.has(r.path) ? `<span class="gspin sm" title="${esc(busy.get(r.path))}"></span>` : ''}${g.key === '__session' && r.changes ? `<span class="wsn" title="${r.changes} changed file${r.changes === 1 ? '' : 's'}">${r.changes}</span>` : ''}${abBadges(r)}</span></div>`; }).join('')}${g.more ? `<div class="showmore" data-gact="sessall" role="button">${G.sessAll ? 'Show fewer' : `Show ${g.more} more`}</div>` : ''}</div></div>`).join('');
  }
  $('#gitRepoList').addEventListener('click', e => {
    const t = e.target.closest('[data-gtoggle]');
    if (t) { const k = t.dataset.gtoggle; if (G.closed.has(k)) G.closed.delete(k); else G.closed.add(k); store.set('prompter.git.closed', [...G.closed]); renderSide(); return; }
    const a = e.target.closest('[data-gact]');
    if (a) { if (a.dataset.gact === 'sessall') { G.sessAll = !G.sessAll; return renderSide(); } if (a.dataset.gact === 'add') addExisting(); else if (a.dataset.gact === 'scan') scanForRepos(); else cloneDialog(); return; }
    const it = e.target.closest('.grepo');
    if (!it) return;
    if (e.target.closest('[data-gmore]')) { e.stopPropagation(); return typeof CM !== 'undefined' && CM.openFor(it, e.target.closest('[data-gmore]')); }
    if (it.dataset.sess != null) openRepoAt(it.dataset.path); else selectRepo(it.dataset.path);
  });
  $('#gitSearch').addEventListener('input', e => { G.query = e.target.value; renderSide(); });
  // A repository dragged onto the Favourites group becomes a favourite; with no such group yet the
  // drop zone lies over the filter row (favDrop in app.js).
  const showFavDrop = favDrop(side.querySelector('.gside-top'), () => !!dragRepo, () => { const p = dragRepo; endRepoDrag(); toggleFavourite(p); });
  const favGroup = e => (dragRepo ? e.target.closest('#gitRepoList .group[data-key="__fav"]') : null);
  function endRepoDrag() {
    if (!dragRepo) return;
    dragRepo = null; showFavDrop(false);
    $$('#gitRepoList .dragging, #gitRepoList .dropin').forEach(x => x.classList.remove('dragging', 'dropin'));
    if (dragDirty) { dragDirty = false; renderSide(); }
  }
  $('#gitRepoList').addEventListener('dragstart', e => {
    const it = e.target.closest('.grepo[draggable]'); if (!it) return;
    const p = dragRepo = it.dataset.path;
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', p); } catch {}
    // After dragstart has returned (a row that changes during it ends the drag at once).
    setTimeout(() => { if (dragRepo !== p) return; it.classList.add('dragging'); showFavDrop(!$('#gitRepoList .group[data-key="__fav"]')); }, 0);
  });
  $('#gitRepoList').addEventListener('dragover', e => { const g = favGroup(e); if (!g) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; g.classList.add('dropin'); });
  $('#gitRepoList').addEventListener('dragleave', e => { const g = favGroup(e); if (g && !g.contains(e.relatedTarget)) g.classList.remove('dropin'); });
  $('#gitRepoList').addEventListener('drop', e => { if (!favGroup(e)) return; e.preventDefault(); const p = dragRepo; endRepoDrag(); toggleFavourite(p); });
  $('#gitRepoList').addEventListener('dragend', endRepoDrag);
  { let t = 0, over = null;
    $('#gitRepoList').addEventListener('mouseover', e => {
      const it = e.target.closest('.grepo'); if (!it || it === over) return;
      over = it; clearTimeout(t); t = setTimeout(() => { if (over === it) warmRepo(it.dataset.path); }, 90);
    });
    $('#gitRepoList').addEventListener('mouseleave', () => { over = null; clearTimeout(t); }); }
  $('#gitAddBtn').addEventListener('click', e => menuAt(e.currentTarget, [
    { id: 'add', label: 'Add existing repository...', icon: 'folder', run: addExisting },
    { id: 'scan', label: 'Scan a folder for repositories...', icon: 'search', run: scanForRepos },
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
  // Pick a folder; every repository anywhere under it is found and added (src/server/git/service.js scanFolder).
  async function scanForRepos() {
    let p = null;
    if (BRIDGE?.dialog?.openFolder) { const r = await BRIDGE.dialog.openFolder({ defaultPath: G.roots[0] }); p = r && r[0]; if (!p) return; }
    else {
      const v = await dialog({ title: 'Scan for repositories', ok: 'Scan', html: `<p class="note">Every git repository in this folder and its subfolders is added.</p><label class="gfield"><span>Folder</span><input name="path" placeholder="${esc(G.roots[0] || '/path/to/projects')}" spellcheck="false"></label>`, validate: v => (v.path.trim() ? '' : 'Enter a folder path') });
      if (!v) return; p = v.path.trim();
    }
    toast(`Scanning ${tilde(p)} for repositories...`);
    try {
      const r = await post('repo-scan', { path: p });
      const secs = (r.ms / 1000).toFixed(1);
      const more = r.stopped ? ` (stopped early: ${r.stopped === 'time' ? 'took too long' : 'too many folders'}; scan a smaller folder for the rest)` : '';
      toast(r.found ? `Found ${r.found} repositor${r.found === 1 ? 'y' : 'ies'} (${r.added} new) in ${r.dirs.toLocaleString()} folders, ${secs}s${more}` : `No repositories in ${tilde(p)} (${r.dirs.toLocaleString()} folders, ${secs}s)${more}`);
      await loadRepos({ refresh: true });
    } catch (e) { fail(e); }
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
    const switching = G.repo !== p;
    if (switching) { closePop(); swapRepo(G.repo, p); }
    if (!G.status) seedLast(p);
    G.repo = p; store.set('prompter.git.repo', p);
    if (!gitOn()) setMode('git');
    document.title = (cur() ? cur().name + ' ' + GL.dot + ' ' : '') + 'Git ' + GL.dot + ' Prompter';
    // Drawn at once: from the cache when this repository was open before, else with spinners
    // that fill in as each part arrives.
    markActiveRepo(); render();
    const left = $('#gLeft'); if (left && G.leftScroll) { left.scrollTop = G.leftScroll; drawFiles(); }
    resumeLoads();
    refreshRepo({ cached: !!G.status && !G.status.stale, warm: switching ? takeWarm(p) : null });
    if (switching) loadIdentity();
    syncWatch(); ws()?.sync();
  }
  /** The Git view on the repository of a folder, known or not yet (tab: 'changes' | 'history' | 'actions'; default: as it was). */
  async function openRepoAt(p, tab) {
    try {
      let r = G.repos.find(x => x.path === p);
      if (!r) { r = await post('repo-open-path', { path: p }); if (!G.repos.some(x => x.path === r.path)) await loadRepos({ refresh: true }); }
      if (tab) G.tab = tab;
      await selectRepo(r.path);
      if (tab && G.tab !== tab) setTab(tab);
    } catch (e) { fail(e); }
  }
  const openInCode = (rel, o) => ws()?.openCode(G.repo, { file: rel ? G.repo + (APP?.paths?.sep || '/') + rel : null, ...o });
  /** Re-request whatever the shown tab still lacks (a load cut short by a repository switch). */
  function resumeLoads() {
    if (G.tab === 'changes' && G.status && G.sel && (!G.diff || G.diff.path !== G.sel)) loadDiff(true);
    const h = G.hist;
    if (G.tab === 'history' && h.sel) {
      if (!h.info) selectCommit(h.sel, true);
      else if (h.file && (!h.diff || h.diff.loading)) loadCommitDiff();
    }
  }
  function markActiveRepo(p = G.repo) {
    for (const el of $$('#gitRepoList .grepo')) { const on = el.dataset.path === p; el.classList.toggle('active', on); el.setAttribute('aria-selected', on); }
  }
  // How long the last status took: big working trees (thousands of changed files) are polled less often.
  let statusMs = 0, statusInflight = null, statusEnd = 0;
  /**
   * Fetch the status again. `diff: false` skips reloading the open diff when nothing changed
   * (a change notice that didn't touch the selected file); `warm` is a status request already
   * started by hovering the repository.
   */
  async function refreshRepo({ quiet = false, cached = false, diff = true, warm = null } = {}) {
    const repo = G.repo;
    if (!repo || !gitOn()) return;
    if (quiet && statusInflight === repo) return;
    statusInflight = repo;
    const t0 = performance.now();
    try {
      let s = warm ? await warm.catch(() => null) : null;
      if (!s) s = await api('status', { repo, since: G.status?.stale ? null : G.status?.sig });
      if (G.repo !== repo) return;
      if (!warm) statusMs = performance.now() - t0;
      if (G.fetchedAt !== s.fetchedAt) { if (G.fetchedAt != null) G.hist.stale = true; G.fetchedAt = s.fetchedAt; renderToolbar(); }
      if (s.unchanged || (s.sig && s.sig === G.status?.sig && !G.status.stale)) { if (diff && G.tab === 'changes' && G.sel) loadDiff(true); }
      else applyStatus(s);
    } catch (e) {
      if (G.repo === repo && !G.status) { const r = $('#gRight'); if (r && G.tab === 'changes') r.innerHTML = ''; }
      if (!quiet && !cached) { main.querySelector('#gLeft') && ($('#gLeft').innerHTML = `<div class="errbox">${esc(e.message)}</div>`); fail(e); }
    }
    finally { if (statusInflight === repo) statusInflight = null; statusEnd = performance.now(); }
    if (G.repo !== repo) return;
    if (!G.identity) loadIdentity();
    if (G.tab === 'history' && (!G.hist.commits.length || G.hist.stale)) loadHistory();
    if (G.tab === 'actions' && (!G.runs.list || G.runs.stale)) loadRuns();
  }
  function applyStatus(s) {
    // The branch tip, the checked-out branch or the distance to the upstream moved: a commit,
    // checkout, pull or push the watcher did not report (made while the window was hidden or the
    // Prompting view was open, when nothing is watched). The loaded history is out of date.
    const was = G.status && G.status.branch, b = s.branch;
    if (was && (was.oid !== b.oid || was.head !== b.head || was.ahead !== b.ahead || was.behind !== b.behind || was.upstream !== b.upstream)) { G.hist.stale = true; G.branches = null; G.prs = null; }
    G.status = s;
    saveLast(G.repo, s, G.sel);
    const now = new Set(s.files.map(f => f.path));
    for (const p of [...G.excluded]) if (!now.has(p)) G.excluded.delete(p);
    for (const p of [...G.hunkOff.keys()]) if (!now.has(p)) G.hunkOff.delete(p);
    if (G.sel && !now.has(G.sel)) { G.sel = null; G.diff = null; }
    if (!G.sel && s.files.length) G.sel = s.files[0].path;
    const r = cur();
    if (r) {
      const next = { branch: s.branch.head, detached: s.branch.detached, ahead: s.branch.ahead, behind: s.branch.behind, upstream: !!s.branch.upstream };
      const changed = Object.keys(next).some(k => r[k] !== next[k]);
      Object.assign(r, next);
      if (changed) renderSide();
    }
    renderToolbar();
    // The open diff is reloaded without a "Loading" flash when it is for the same file.
    if (G.tab === 'changes') { renderChanges(); if (G.sel) loadDiff(!!(G.diff && G.diff.path === G.sel && !G.diff.error && !G.diff.loading)); else renderDiffPane(); }
  }

  // ================================================================ main area
  // GitHub sign-in: a clear banner when gh is missing or has no account. Sign in runs
  // `gh auth login --web`, which opens the system browser; Prompter never sees the token.
  function loadAccounts(force) {
    if (G.accounts && !force) return ghBanner();
    api('accounts').then(d => { G.accounts = d; ghBanner(); renderCommitBox(); }).catch(e => { G.accounts = { gh: false, error: e.message, accounts: [] }; ghBanner(); });
  }
  function ghBanner() {
    main.querySelector('.signinbar')?.remove();
    const A = G.accounts;
    if (!gitOn() || !A || (A.gh && (A.accounts || []).length)) return;
    const bar = document.createElement('div');
    bar.className = 'signinbar gsignin';
    // How this computer would install gh (src/server/install.js), asked once it turns out to be missing.
    if (!A.gh && G.ghInstall === undefined) { G.ghInstall = null; getJSON('/api/install/gh').then(i => { G.ghInstall = i; ghBanner(); }).catch(() => {}); }
    const how = !A.gh && G.ghInstall && G.ghInstall.methods.length ? G.ghInstall.methods[0] : null;
    bar.innerHTML = !A.gh
      ? `${icon('terminal')}<span class="t"><b>GitHub CLI (gh) is not installed.</b> Install it to sign in, see pull requests and Actions.</span>${how ? `<button class="pill primary" title="${esc('Runs in a terminal you can watch:\n' + how.command)}">${icon('download')}Install gh</button>` : '<a class="pill" href="https://cli.github.com/" target="_blank" rel="noopener">Get gh</a>'}`
      : `${icon('login')}<span class="t"><b>You are not signed in to GitHub.</b> Sign in to push, pull, see pull requests and Actions. Your browser opens to finish.</span><button class="pill primary">${icon('login')}Sign in to GitHub</button>`;
    const b = bar.querySelector('button');
    if (b) b.onclick = () => (A.gh ? addAccount('github.com') : installTool('gh', null, { then: () => { G.ghInstall = undefined; loadAccounts(true); } }));
    main.prepend(bar);
  }
  { let last = 0; addEventListener('focus', () => { if (gitOn() && G.accounts && !(G.accounts.accounts || []).length && Date.now() - last > 5000) { last = Date.now(); loadAccounts(true); } }); }

  function render() {
    closePop();
    queueMicrotask(ghBanner);
    if (!G.repo || !cur()) {
      main.innerHTML = `<div class="gnorepo"><div class="gnorepo-card">${icon('repo', 'i big')}<h2>No repository selected</h2>
        <p class="note">Pick one on the left, or bring one in.</p>
        <div class="gnorepo-acts"><button class="pill" data-gact="add">${icon('folder')}Add existing repository...</button><button class="pill" data-gact="scan">${icon('search')}Scan a folder for repositories...</button><button class="pill" data-gact="clone">${icon('down')}Clone a repository...</button></div></div></div>`;
      main.querySelectorAll('[data-gact]').forEach(b => { b.onclick = () => (b.dataset.gact === 'add' ? addExisting() : b.dataset.gact === 'scan' ? scanForRepos() : cloneDialog()); });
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
    let raf = 0;
    $('#gLeft').addEventListener('scroll', () => { if (G.tab === 'changes' && !raf) raf = requestAnimationFrame(() => { raf = 0; drawFiles(); }); }, { passive: true });
    renderToolbar(); setTab(G.tab, true);
  }
  function setTab(t, initial) {
    G.tab = ['changes', 'history', 'actions'].includes(t) ? t : 'changes';
    store.set('prompter.git.tab', G.tab);
    main.querySelectorAll('[data-gtab]').forEach(b => { b.classList.toggle('on', b.dataset.gtab === G.tab); b.setAttribute('aria-selected', b.dataset.gtab === G.tab); });
    main.classList.toggle('tab-changes', G.tab === 'changes');
    if (G.tab === 'changes') { renderChanges(); renderDiffPane(); if (!initial && G.sel) loadDiff(); }
    if (G.tab === 'history') { renderHistory(); renderCommitPane(); if (!G.hist.commits.length || G.hist.stale) loadHistory(); if (!initial) resumeLoads(); }
    if (G.tab === 'actions') { renderRuns(); renderRunPane(); if (!G.runs.list || G.runs.stale) loadRuns(); }
  }

  // ---------------------------------------------------------------- toolbar
  function renderToolbar() {
    const tb = $('#gToolbar'); if (!tb) return;
    const r = cur(); if (!r) return;
    const b = G.status?.branch;
    const branch = b ? (b.detached ? 'Detached HEAD' : b.head) : (r.branch || '...');
    const ahead = b ? b.ahead : r.ahead || 0, behind = b ? b.behind : r.behind || 0;
    const hasUp = b ? !!b.upstream : r.upstream;
    const working = busy.get(r.path);
    let sync;
    if (working) sync = { act: null, ic: 'sync', title: working, sub: 'Working...' };
    else if (b && !b.detached && !hasUp) sync = { act: 'push', ic: 'up', title: 'Publish branch', sub: 'Publish this branch to the remote' };
    else if (behind) sync = { act: 'pull', ic: 'down', title: 'Pull origin', sub: G.fetchedAt ? 'Last fetched ' + relTime(G.fetchedAt) : '' };
    else if (ahead) sync = { act: 'push', ic: 'up', title: 'Push origin', sub: G.fetchedAt ? 'Last fetched ' + relTime(G.fetchedAt) : '' };
    else sync = { act: 'fetch', ic: 'sync', title: 'Fetch origin', sub: G.fetchedAt ? 'Last fetched ' + relTime(G.fetchedAt) : G.status ? 'Never fetched' : '...' };
    // Redrawn only when it changed: a status arrives with every file an agent writes, and a button
    // replaced between the press and the release of a click never gets that click.
    const html = `
      <button class="iconbtn" id="gSideBtn" title="Show sidebar (Ctrl+B)">${icon('sidebar')}</button>
      <div class="gtb-grp gtb-repo${r.favourite ? ' isfav' : ''}"><span class="gicon gtb-fav">${icon('repo', 'i grepo-ic')}</span><button class="gtb" id="gRepoBtn" aria-haspopup="menu" title="${esc(tilde(r.path))}"><span class="gtbt"><small>Current repository</small><b>${esc(r.name)}</b></span>${icon('chev', 'i chev')}</button></div>
      <button class="gtb" id="gBranchBtn" aria-haspopup="dialog">${icon('branch')}<span class="gtbt"><small>Current branch</small><b>${esc(branch)}</b></span>${icon('chev', 'i chev')}</button>
      <div class="gtb-grp gtb-split"><button class="gtb${working ? ' busy' : ''}" id="gSyncBtn"${working ? ' disabled' : ''}>${icon(sync.ic)}<span class="gtbt"><small>${esc(sync.title)}</small><b>${esc(sync.sub)}</b></span>${behind ? `<span class="gab">${icon('down')}${behind}</span>` : ''}${ahead ? `<span class="gab">${icon('up')}${ahead}</span>` : ''}</button>
<button class="gtb-more" id="gSyncMore" title="Fetch, pull or push" aria-haspopup="menu"${working ? ' disabled' : ''}>${icon('chev', 'i chev')}</button></div>
      <span class="sp"></span>
      <button class="chip" id="gSession" title="Start a Prompter session in this repository">${icon('spark')}<span class="lbl">Start session here</span></button>`;
    if (tb._html !== html) tb.innerHTML = tb._html = html;
    $('#gSideBtn').onclick = () => typeof setCollapsed === 'function' && setCollapsed(false);
    $('#gRepoBtn').onclick = e => menuAt(e.currentTarget, repoItems(r, { switcher: true }));
    $('#gBranchBtn').onclick = e => branchPopover(e.currentTarget);
    $('#gSyncBtn').onclick = () => sync.act && remoteOp(sync.act);
    $('#gSyncMore').onclick = e => menuAt(e.currentTarget, [
      { id: 'fetch', label: 'Fetch', icon: 'sync', run: () => remoteOp('fetch') },
      { id: 'pull', label: `Pull${behind ? ` (${behind})` : ''}`, icon: 'down', enabled: hasUp, run: () => remoteOp('pull') },
      { id: 'push', label: hasUp ? `Push${ahead ? ` (${ahead})` : ''}` : 'Publish branch', icon: 'up', run: () => remoteOp('push') },
    ]);
    $('#gSession').onclick = () => startSession(r.path);
    const cc = $('#gChangesCount'); if (cc) cc.innerHTML = countHtml();
  }
  /** Redraw what shows that a repository is fetching, pulling or pushing: its row, the toolbar, the push button of a clean tree. */
  function drawBusy(repo) {
    renderSide();
    if (G.repo !== repo) return;
    renderToolbar();
    if (G.tab === 'changes' && G.status && !G.status.files.length) renderChanges();
  }
  async function remoteOp(op, repo = G.repo) {
    if (!repo || busy.has(repo)) return;
    const name = G.repos.find(x => x.path === repo)?.name || '';
    busy.set(repo, op === 'fetch' ? 'Fetching...' : op === 'pull' ? 'Pulling...' : 'Pushing...'); drawBusy(repo);
    let r = null, err = null;
    try { r = await post(op, { repo }); } catch (e) { err = e; }
    busy.delete(repo);
    // The answer says where the branch stands now: the button, the counts and the pushed commits
    // change first, then the notice shows. Status and history catch up behind them. A repository
    // that is no longer on screen gets the same, in the list and in what is kept of it.
    if (r) applySynced(repo, r, op);
    drawBusy(repo);
    const shown = G.repo === repo;
    if (shown) {
      if (G.tab === 'history') loadHistory(); else G.hist.stale = true;
      refreshRepo();
    }
    const done = op === 'fetch' ? 'Fetched' : op === 'pull' ? 'Pulled' : 'Pushed';
    if (err) fail(shown || !name ? err : new Error(`${name}: ${err.message || err}`)); else toast(shown || !name ? done : `${done} ${name}`);
  }
  function applySynced(repo, r, op) {
    const st = repo === G.repo ? G : repoCache.get(repo);
    if (st) {
      const b = st.status && st.status.branch;
      if (b) Object.assign(b, { ahead: r.ahead, behind: r.behind, upstream: r.upstream ? b.upstream || true : null });
      if (r.fetchedAt) st.fetchedAt = r.fetchedAt;
      if (op === 'push' && !r.ahead && st.hist.commits.some(x => x.unpushed)) { for (const x of st.hist.commits) x.unpushed = false; if (st === G) renderHistory(); }
    }
    const now = { ahead: r.ahead, behind: r.behind, upstream: r.upstream };
    const c = G.repos.find(x => x.path === repo);
    if (c) Object.assign(c, now);
    // The session's rows are records of their own (workspace.js).
    ws()?.patch(repo, { ahead: r.ahead, behind: r.behind });
  }
  function startSession(p) { setMode('prompt'); if (typeof setView === 'function' && S.view === 'term') setView('chat'); newSession(p); toast(`New session in ${tilde(p)}`); }

  // ---------------------------------------------------------------- branch popover
  function placePop(anchor, w = 380) {
    const r = anchor.getBoundingClientRect();
    pop.style.width = w + 'px';
    pop.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px';
    // Anchors in the lower part of the window (the commit box) open the popover upwards.
    const up = innerHeight - r.bottom < 360 && r.top > innerHeight - r.bottom;
    pop.style.top = up ? '' : (r.bottom + 6) + 'px';
    pop.style.bottom = up ? (innerHeight - r.top + 6) + 'px' : '';
    pop.style.maxHeight = Math.max(240, up ? r.top - 20 : innerHeight - r.bottom - 20) + 'px';
    pop.classList.add('on'); pop._anchor = anchor; anchor.setAttribute('aria-expanded', 'true');
  }
  function closePop() { pop._anchor?.setAttribute('aria-expanded', 'false'); pop.classList.remove('on'); pop.innerHTML = ''; pop._anchor = null; }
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
        if (!B) body = spinner('Loading branches...');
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
        if (!G.prs) body = spinner('Loading pull requests...');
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
    finally { if (G.repo === repo) { G.branches = null; G.prs = null; G.hist = freshHist(); G.runs.list = null; await refreshRepo(); if (G.tab === 'history') { renderHistory(); renderCommitPane(); loadHistory(); } if (G.tab === 'actions') loadRuns(); loadRepos({ fast: false }); } }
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
    try { const id = await api('identity', { repo }); if (G.repo === repo) { G.identity = id; renderCommitBox(); } } catch {}
  }
  // Who commits here: the GitHub account gh uses for this repository's host, and the name and
  // email git writes into commits, saved either for this repository or for all of them.
  async function identityPopover(anchor) {
    if (pop.classList.contains('on') && pop._anchor === anchor) return closePop();
    const repo = G.repo, r = cur();
    placePop(anchor, 360);
    const id0 = G.identity;
    let st = { name: id0?.effective?.name || '', email: id0?.effective?.email || '', scope: id0?.isLocal ? 'local' : 'global', custom: false, saving: false };
    const draw = () => {
      if (!pop.classList.contains('on')) return;
      const host = r.host || 'github.com';
      const accs = G.accounts?.accounts || [];
      const hostAccs = accs.filter(a => a.host === host);
      const active = hostAccs.find(a => a.active);
      const others = accs.filter(a => a.host !== host);
      const emails = (G.emails?.emails || []).map(x => x.email);
      if (st.email && !emails.includes(st.email)) emails.unshift(st.email);
      const id = G.identity, eff = id?.effective || {};
      const base = st.scope === 'local' && id?.isLocal ? id.local : st.scope === 'local' ? eff : id?.global || {};
      const dirty = st.name.trim() !== (base.name || '') || st.email.trim() !== (base.email || '') || (st.scope === 'local') !== !!id?.isLocal;
      const initial = (st.name || st.email || '?').trim()[0]?.toUpperCase() || '?';
      const callouts = [];
      if (G.accounts && !G.accounts.gh) callouts.push(`<div class="gcallout">${icon('terminal')}<span>GitHub CLI (gh) isn't available${G.accounts.error ? `: ${esc(G.accounts.error)}` : ''}.</span></div>`);
      else if (G.accounts && !active) callouts.push(`<div class="gcallout">${icon('login')}<span>No GitHub account is active on ${esc(host)}.</span><button class="linkbtn" data-idact="add">Sign in</button></div>`);
      if (G.emails?.scopeMissing) callouts.push(`<div class="gcallout">${icon('eye')}<span>Only emails from git config and history are listed: gh can't read your GitHub emails.</span><button class="linkbtn" data-idact="scope">Allow</button></div>`);
      if (st.scope === 'global' && id?.isLocal) callouts.push(`<div class="gcallout">${icon('repo')}<span>${esc(r.name)} has its own name and email, which win over the global ones.</span><button class="linkbtn" data-idact="reset">Use global</button></div>`);
      pop.innerHTML = `<div class="gid">
        <div class="gid-head">
          ${avatarHtml(loginFor(st.email, host), initial, 'lg')}
          <span class="gid-who"><b>${esc(eff.name || 'No name set')}</b><small>${esc(eff.email || 'No email set')}</small></span>
          ${G.accounts == null ? '<span class="gspin sm" title="Checking gh auth status"></span>' : G.accounts.gh ? `<button class="gid-acct${st.acctOpen ? ' open' : ''}" id="gidAcct" aria-haspopup="listbox" aria-expanded="${!!st.acctOpen}" title="GitHub account gh uses on ${esc(host)}">${active ? `${avatarHtml(active.login, active.login[0].toUpperCase(), 'xs')}<span>@${esc(active.login)}</span>` : `${icon('user')}<span>Choose account</span>`}${icon('chev', 'i chev')}</button>` : ''}
        </div>
        ${st.acctOpen ? `<div class="gid-accts" role="listbox" aria-label="GitHub accounts">
          ${hostAccs.map(a => `<button class="gid-arow${a.active ? ' on' : ''}" role="option" aria-selected="${!!a.active}" data-login="${esc(a.login)}">${avatarHtml(a.login, a.login[0].toUpperCase(), 'sm')}<span class="t">@${esc(a.login)}${a.ok ? '' : '<small>signed out</small>'}</span>${a.active ? icon('check') : ''}</button>`).join('')}
          ${others.map(a => `<div class="gid-arow dim" title="Used for repositories on ${esc(a.host)}">${avatarHtml(null, a.login[0].toUpperCase(), 'sm')}<span class="t">@${esc(a.login)}<small>${esc(a.host)}</small></span></div>`).join('')}
          <button class="gid-arow add" data-idact="add">${icon('plus')}<span class="t">Add account on ${esc(host)}...</span></button>
        </div>` : ''}
        <div class="gid-form">
          <label for="gidName">Name</label><input id="gidName" value="${esc(st.name)}" spellcheck="false" autocomplete="off">
          <label for="${st.custom ? 'gidEmail' : 'gidEmailSel'}">Email</label>${st.custom ? `<input id="gidEmail" value="${esc(st.email)}" spellcheck="false" autocomplete="off" placeholder="you@example.com">` : `<select id="gidEmailSel">${emails.map(e => `<option${e === st.email ? ' selected' : ''}>${esc(e)}</option>`).join('')}<option value="__other">Other email...</option></select>`}
          <span class="gid-lbl">Use for</span><div class="seg gid-scope" role="radiogroup" aria-label="Use for"><button data-scope="local" class="${st.scope === 'local' ? 'on' : ''}" role="radio" aria-checked="${st.scope === 'local'}" title="Saved in this repository's .git/config">${esc(r.name)}</button><button data-scope="global" class="${st.scope === 'global' ? 'on' : ''}" role="radio" aria-checked="${st.scope === 'global'}" title="Saved in your global git config">All repositories</button></div>
        </div>
        ${callouts.join('')}
        <div class="gid-foot"><span class="note">${st.scope === 'local' ? `Only commits in ${esc(r.name)}` : 'Every repository without its own'}</span><span class="sp"></span><button class="pill primary" id="gidSave"${st.saving || !dirty ? ' disabled' : ''}>${st.saving ? 'Saving...' : 'Save'}</button></div>
      </div>`;
      const ab = $('#gidAcct');
      if (ab) ab.onclick = () => { st.acctOpen = !st.acctOpen; draw(); };
      pop.querySelectorAll('.gid-arow[data-login]').forEach(b => { b.onclick = async () => {
        const login = b.dataset.login;
        st.acctOpen = false;
        if (login === active?.login) return draw();
        try { G.accounts = await post('account-switch', { host, login }); toast(`gh now uses @${login} on ${host}`); G.emails = null; loadEmails(); renderCommitBox(); } catch (e) { fail(e); }
        draw();
      }; });
      pop.querySelectorAll('[data-idact]').forEach(b => { b.onclick = async () => {
        const act = b.dataset.idact;
        if (act === 'add') { closePop(); addAccount(host); }
        else if (act === 'scope') { closePop(); runInTerminal(`gh auth refresh -h ${host} -s user:email`, 'Let gh read your GitHub emails'); }
        else if (act === 'reset') {
          try { G.identity = await post('identity', { repo, scope: 'local', clear: true }); toast(`${r.name} now uses the global name and email`); st = { ...st, name: G.identity.effective.name || '', email: G.identity.effective.email || '', scope: 'global' }; renderCommitBox(); draw(); }
          catch (e) { fail(e); }
        }
      }; });
      const nameIn = $('#gidName');
      nameIn.oninput = () => { st.name = nameIn.value; syncSave(); };
      const es = $('#gidEmailSel');
      if (es) es.onchange = () => { if (es.value === '__other') { st.custom = true; st.email = ''; draw(); $('#gidEmail').focus(); } else { st.email = es.value; syncSave(); } };
      const ei = $('#gidEmail'); if (ei) ei.oninput = () => { st.email = ei.value; syncSave(); };
      pop.querySelectorAll('[data-scope]').forEach(b => { b.onclick = () => {
        st.scope = b.dataset.scope;
        // Switching scope shows what that scope holds now, so Save only means a real change.
        const src = st.scope === 'local' ? (id?.isLocal ? id.local : eff) : id?.global || {};
        if (!dirty) { st.name = src.name || ''; st.email = src.email || ''; }
        draw();
      }; });
      function syncSave() {
        const btn = $('#gidSave'); if (!btn) return;
        const changed = st.name.trim() !== (base.name || '') || st.email.trim() !== (base.email || '') || (st.scope === 'local') !== !!id?.isLocal;
        btn.disabled = st.saving || !changed || !st.name.trim() || !st.email.trim();
      }
      syncSave();
      $('#gidSave').onclick = async () => {
        st.saving = true; draw();
        try { G.identity = await post('identity', { repo, scope: st.scope, name: st.name.trim(), email: st.email.trim() }); toast(st.scope === 'local' ? `Saved for ${r.name}` : 'Saved for all repositories'); closePop(); renderCommitBox(); }
        catch (e) { st.saving = false; fail(e); draw(); }
      };
      pop.onkeydown = e => { if (e.key === 'Enter' && e.target.matches('input') && !$('#gidSave').disabled) { e.preventDefault(); $('#gidSave').click(); } };
    };
    const loadEmails = () => api('emails', { repo }).then(d => { G.emails = d; draw(); }).catch(() => { G.emails = { emails: [] }; draw(); });
    draw();
    $('#gidName')?.focus();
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
  // The file list only puts the rows in view (plus a margin) in the DOM: a working tree with
  // thousands of changes stays as quick as one with three.
  const ROW_H = 26, ROW_PAD = 30;
  const fileRow = f => { const [d, n] = splitPath(f.path); const s = fileState(f); return `<div class="gfile${f.path === G.sel ? ' sel' : ''}" role="option" aria-selected="${f.path === G.sel}" data-path="${esc(f.path)}" title="${esc(f.origPath ? f.origPath + ' ' + GL.right + ' ' + f.path : f.path)}">
        <label class="gcb"><input type="checkbox" data-fcb${s !== 'off' ? ' checked' : ''}${s === 'mixed' ? ' data-mixed="1"' : ''}></label><span class="t"><span class="gdir">${esc(d)}</span>${esc(n)}</span>${kindBadge(f.kind)}</div>`; };
  function drawFiles(force) {
    const left = $('#gLeft'), list = left?.querySelector('.gfiles');
    if (!list || !G.status || G.tab !== 'changes') return;
    const files = G.status.files;
    const top = Math.max(0, left.scrollTop - list.offsetTop);
    const first = Math.max(0, Math.floor(top / ROW_H) - ROW_PAD);
    const last = Math.min(files.length, Math.ceil((top + left.clientHeight) / ROW_H) + ROW_PAD);
    const key = first + ':' + last;
    if (!force && list._range === key) return;
    list._range = key;
    const win = list.firstElementChild;
    win.style.transform = `translateY(${first * ROW_H}px)`;
    win.innerHTML = files.slice(first, last).map(fileRow).join('');
    win.querySelectorAll('[data-mixed]').forEach(cb => { cb.indeterminate = true; });
  }
  function revealFile(i) {
    const left = $('#gLeft'), list = left?.querySelector('.gfiles'); if (!list || i < 0) return;
    const y = list.offsetTop + i * ROW_H, head = list.offsetTop - (left.querySelector('.ghdr')?.offsetTop ?? 0);
    if (y - head < left.scrollTop) left.scrollTop = y - head;
    else if (y + ROW_H > left.scrollTop + left.clientHeight) left.scrollTop = y + ROW_H - left.clientHeight;
  }
  function renderChanges() {
    const left = $('#gLeft'); if (!left || G.tab !== 'changes') return;
    if (!G.status) { left.innerHTML = spinner('Reading changes...'); renderCommitBox(); return; }
    const files = G.status.files;
    const nOn = files.filter(f => fileState(f) !== 'off').length;
    // A clean tree is drawn once per state, so its Push button is not replaced under a click (see renderToolbar).
    const clean = files.length ? null : [G.repo, G.status.state, G.status.branch.head, G.status.branch.ahead, busy.get(G.repo)].join('|');
    if (clean && left._clean === clean && left.querySelector('.gclean')) { renderCommitBox(); const c = $('#gChangesCount'); if (c) c.innerHTML = countHtml(); return; }
    left._clean = clean;
    left.innerHTML = `${G.status.state ? `<div class="gbanner">${icon('merge')}<span>${esc(G.status.state[0].toUpperCase() + G.status.state.slice(1))} in progress${files.some(f => f.conflicted) ? ': resolve the conflicted files, then commit' : ''}.</span></div>` : ''}
      <div class="ghdr"><label class="gcb"><input type="checkbox" id="gAll"${nOn === files.length && files.length ? ' checked' : ''}${files.length ? '' : ' disabled'}></label><span>${files.length ? `${files.length} changed file${files.length === 1 ? '' : 's'}` : 'No local changes'}</span><span class="sp"></span>${files.length ? `<button class="iconbtn sm" id="gDiscardAll" title="Discard all changes...">${icon('undo')}</button>` : ''}</div>
      <div class="gfiles" role="listbox" aria-label="Changed files" style="height:${files.length * ROW_H}px"><div class="gfwin"></div></div>`;
    const all = $('#gAll'); if (all) all.indeterminate = nOn > 0 && nOn < files.length;
    drawFiles(true);
    if (!files.length) left.insertAdjacentHTML('beforeend', `<div class="gclean">${icon('okcircle', 'i big')}<p>Nothing to commit on <b>${esc(G.status.branch.head || 'this branch')}</b>.</p>${G.status.branch.ahead ? `<button class="pill" data-gpush${busy.has(G.repo) ? ' disabled' : ''}>${icon('up')}${busy.has(G.repo) ? esc(busy.get(G.repo)) : `Push ${G.status.branch.ahead} commit${G.status.branch.ahead === 1 ? '' : 's'}`}</button>` : ''}<button class="pill ghost" data-gopen>${icon('folder')}Show in folder</button></div>`);
    left.querySelector('[data-gpush]') && (left.querySelector('[data-gpush]').onclick = () => remoteOp('push'));
    left.querySelector('[data-gopen]') && (left.querySelector('[data-gopen]').onclick = () => openPath(G.repo));
    renderCommitBox();
    const cc = $('#gChangesCount'); if (cc) cc.innerHTML = countHtml();
  }
  /** Selection moved: redraw the rows in view and load the diff (not the whole list). */
  function selectFile(p) {
    if (G.sel === p && G.diff && !G.diff.error && !G.diff.loading) return;
    G.sel = p; G.diff = null;
    const i = G.status.files.findIndex(f => f.path === p);
    revealFile(i); drawFiles(true); loadDiff();
  }
  function onChangesClick(e) {
    if (e.target.id === 'gAll') { const on = e.target.checked; G.excluded.clear(); G.hunkOff.clear(); if (!on) for (const f of G.status.files) G.excluded.add(f.path); renderChanges(); renderDiffPane(); return; }
    if (e.target.closest('#gDiscardAll')) return discardFiles(G.status.files.map(f => f.path));
    const row = e.target.closest('.gfile'); if (!row) return;
    const p = row.dataset.path;
    if (e.target.matches('[data-fcb]')) { if (e.target.checked) { G.excluded.delete(p); G.hunkOff.delete(p); } else G.excluded.add(p); renderChanges(); if (p === G.sel) renderDiffPane(); return; }
    if (e.target.closest('.gcb')) return;
    selectFile(p);
  }
  main.addEventListener('click', e => { if (G.tab === 'changes' && e.target.closest('#gLeft')) onChangesClick(e); });
  // A double click on a changed file opens it in the Code view.
  main.addEventListener('dblclick', e => {
    const row = G.tab === 'changes' && !e.target.closest('.gcb') && e.target.closest('#gLeft .gfile[data-path]');
    if (row && G.status?.files.find(f => f.path === row.dataset.path)?.kind !== 'deleted') openInCode(row.dataset.path);
  });
  main.addEventListener('keydown', e => {
    if (!e.target.closest || !e.target.closest('#gLeft') || !['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    const d = e.key === 'ArrowDown' ? 1 : -1;
    if (G.tab === 'changes' && G.status) { const fs = G.status.files; const i = fs.findIndex(f => f.path === G.sel); const n = fs[Math.max(0, Math.min(fs.length - 1, i + d))]; if (n) selectFile(n.path); }
    if (G.tab === 'history') { const cs = G.hist.commits; const i = cs.findIndex(c => c.sha === G.hist.sel); const n = cs[Math.max(0, Math.min(cs.length - 1, i + d))]; if (n) selectCommit(n.sha); }
    $('#gLeft').focus();
  });

  // "Loading" placeholders only show when a load is slow; a quick one swaps the content directly.
  const SPIN_MS = 150;
  const later = (still, fn) => setTimeout(() => { if (still()) fn(); }, SPIN_MS);
  async function loadDiff(quiet) {
    const repo = G.repo, p = G.sel;
    const f = G.status?.files.find(x => x.path === p);
    if (!f) { G.diff = null; return renderDiffPane(); }
    if (!quiet) { const mark = G.diff = { loading: true, path: p }; later(() => G.diff === mark, renderDiffPane); }
    try {
      const d = await api('diff', { repo, path: p, untracked: f.untracked ? 1 : null, orig: f.origPath });
      if (G.repo !== repo || G.sel !== p) return;
      const key = JSON.stringify(d);
      if (quiet && G.diff && G.diff.path === p && G.diff.key === key) return;
      const n = d.files[0]?.hunks.length || 0;
      if (G.hunkCount.get(p) !== n) { G.hunkCount.set(p, n); G.hunkOff.delete(p); }
      G.diff = { ...d, path: p, key };
    } catch (e) { if (G.repo !== repo || G.sel !== p || (quiet && G.diff && !G.diff.error)) return; G.diff = { error: e.message, path: p }; }
    renderDiffPane();
  }
  function renderDiffPane() {
    const right = $('#gRight'); if (!right || G.tab !== 'changes') return;
    if (!G.sel) { right.innerHTML = !G.status ? spinner('Loading diff...') : !G.status.files.length ? '' : '<div class="gnodiff note">Select a file to see its changes.</div>'; return; }
    const f = G.status?.files.find(x => x.path === G.sel);
    if (G.status && !f) { right.innerHTML = '<div class="gnodiff note">Select a file to see its changes.</div>'; return; }
    const d = G.diff;
    const head = `<div class="gdhead"><span class="t">${f && f.origPath ? `${esc(f.origPath)} ${GL.right} ` : ''}<b>${esc(G.sel)}</b></span>${f ? kindBadge(f.kind) : ''}</div>`;
    if (!d || d.loading) { right.innerHTML = head + spinner('Loading diff...'); return; }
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
    if (!box.querySelector('#gSummary')) {
      box.innerHTML = `<button class="gwho" id="gIdBtn" aria-haspopup="dialog"></button>
        <input id="gSummary" placeholder="Summary (required)" maxlength="1000" spellcheck="true">
        <textarea id="gDesc" rows="3" placeholder="Description" spellcheck="true"></textarea>
        <button class="gcommit-btn" id="gCommitBtn" disabled></button>
        <div class="note warn" id="gConflictNote" hidden>Some chosen files still have conflicts.</div>`;
      $('#gSummary').value = G.draftS || ''; $('#gDesc').value = G.draftD || '';
      const sync = () => { G.draftS = $('#gSummary').value; G.draftD = $('#gDesc').value; syncCommitBtn(); };
      $('#gSummary').oninput = sync; $('#gDesc').oninput = sync;
      const ctrlEnter = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) doCommit(); };
      $('#gSummary').onkeydown = ctrlEnter; $('#gDesc').onkeydown = ctrlEnter;
      $('#gIdBtn').onclick = e => identityPopover(e.currentTarget);
      $('#gCommitBtn').onclick = doCommit;
    }
    // Who commits: the effective git identity, with the GitHub account gh uses for this host.
    const id = G.identity?.effective, r = cur();
    const acct = (G.accounts?.accounts || []).find(a => a.active && a.host === (r?.host || 'github.com'));
    const initial = (id?.name || id?.email || '?').trim()[0]?.toUpperCase() || '?';
    const unset = G.identity && !(id?.name && id?.email);
    const who = $('#gIdBtn');
    who.classList.toggle('warn', !!unset);
    who.title = id?.email ? `Committing as ${id.name || '?'} <${id.email}>${G.identity?.isLocal ? ' (this repository)' : ''}. Click to change.` : 'Set the name and email your commits use';
    who.innerHTML = `${avatarHtml(loginFor(id?.email, r?.host), initial)}<span class="gwho-t"><b>${esc(id?.name || (G.identity ? 'Set your commit identity' : 'Loading identity...'))}</b><small>${esc(id?.email || (G.identity ? 'Commits need a name and email' : ''))}</small></span>${G.identity?.isLocal ? '<span class="gtag" title="Set for this repository only">repo</span>' : ''}${acct ? `<span class="gtag" title="GitHub account gh uses on ${esc(acct.host)}">@${esc(acct.login)}</span>` : ''}${icon('chev', 'i chev')}`;
    syncCommitBtn();
  }
  function syncCommitBtn() {
    const btn = $('#gCommitBtn'); if (!btn || !G.status) return;
    if (btn.dataset.busy) return;
    const chosen = G.status.files.filter(f => fileState(f) !== 'off');
    const branch = esc(G.status.branch.head || 'HEAD');
    const label = chosen.length ? `Commit ${chosen.length} file${chosen.length === 1 ? '' : 's'} to <b>${branch}</b>` : `Commit to <b>${branch}</b>`;
    if (btn.innerHTML !== label) btn.innerHTML = label;
    btn.disabled = !!G.status.stale || !chosen.length || !$('#gSummary').value.trim();
    $('#gConflictNote').hidden = !chosen.some(f => f.conflicted);
  }
  async function doCommit() {
    const btn = $('#gCommitBtn'); if (!btn || btn.disabled) return;
    const repo = G.repo;
    const files = G.status.files.filter(f => fileState(f) !== 'off').map(f => {
      const off = G.hunkOff.get(f.path);
      return off && off.size ? { path: f.path, hunks: [...Array(G.hunkCount.get(f.path) || 0).keys()].filter(i => !off.has(i)) } : { path: f.path };
    });
    btn.disabled = true; btn.dataset.busy = '1'; btn.textContent = 'Committing...';
    try {
      const r = await post('commit', { repo, summary: $('#gSummary').value, description: $('#gDesc').value, files });
      if (G.repo === repo) {
        G.draftS = ''; G.draftD = ''; $('#gSummary').value = ''; $('#gDesc').value = '';
        G.hunkOff.clear(); G.excluded.clear();
        G.hist = freshHist();
      }
      toast(`Committed ${r.sha.slice(0, 7)}`, { undo: null });
    } catch (e) { fail(e); }
    delete btn.dataset.busy;
    if (G.repo === repo) { syncCommitBtn(); refreshRepo(); }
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
    const repo = G.repo, h = G.hist;
    if (h.loading) { if (!more) h.again = true; return; } // asked again mid-load: reload when it ends
    h.loading = true; h.again = false;
    try {
      const d = await api('log', { repo, skip: more ? h.commits.length : 0, limit: more ? 100 : Math.max(100, h.commits.length) });
      if (G.repo !== repo || G.hist !== h) return;
      h.commits = more ? [...h.commits, ...d.commits] : d.commits;
      h.more = d.commits.length >= (more ? 100 : Math.max(100, h.commits.length)); h.stale = false;
      if (h.sel && h.sel !== h.pinned && !h.commits.some(c => c.sha === h.sel)) { h.sel = null; h.info = null; h.file = null; h.diff = null; }
      if (!h.sel && h.commits.length) selectCommit(h.commits[0].sha, true);
      h.error = null;
    } catch (e) { h.error = e.message; if (G.repo === repo) fail(e); }
    finally { h.loading = false; }
    if (G.repo !== repo || G.hist !== h) return;
    renderHistory();
    if (h.again) loadHistory();
  }
  function renderHistory() {
    const left = $('#gLeft'); if (!left || G.tab !== 'history') return;
    const cs = G.hist.commits;
    if (!cs.length) { left.innerHTML = G.hist.error ? `<div class="errbox">${esc(G.hist.error)}</div>` : G.hist.loading || G.hist.more ? spinner('Loading history...') : '<div class="note gpad">No commits yet.</div>'; return; }
    left.innerHTML = `<div class="gcommits" role="listbox" aria-label="Commits">${cs.map(c => `<div class="gcommit-item${c.sha === G.hist.sel ? ' sel' : ''}" role="option" aria-selected="${c.sha === G.hist.sel}" data-sha="${c.sha}">
        <span class="t"><b>${esc(c.summary)}</b><small>${esc(c.author.name)} ${GL.dot} ${esc(relTime(c.author.at))}</small></span>${c.refs.filter(r => !r.startsWith('HEAD')).slice(0, 2).map(r => `<span class="gtag" title="${esc(r)}">${esc(r.replace(/^tag: /, ''))}</span>`).join('')}${c.unpushed ? `<span class="gab unpushed" title="Not pushed yet">${icon('up')}</span>` : ''}</div>`).join('')}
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
    later(() => G.hist.sel === sha && !G.hist.info, renderCommitPane);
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
    const mark = G.hist.diff = { loading: true };
    for (const el of $$('#gRight .gcfiles [data-cpath]')) el.classList.toggle('sel', el.dataset.cpath === p);
    later(() => G.hist.diff === mark, renderCommitPane);
    try { const d = await api('commit-diff', { repo, sha, path: p, orig: f?.origPath }); if (G.hist.sel === sha && G.hist.file === p) G.hist.diff = d; }
    catch (e) { if (G.hist.sel === sha && G.hist.file === p) G.hist.diff = { error: e.message }; }
    renderCommitPane();
  }
  function renderCommitPane() {
    const right = $('#gRight'); if (!right || G.tab !== 'history') return;
    const info = G.hist.info;
    // A commit opened from a session may be older than the loaded part of the history.
    const c = G.hist.commits.find(x => x.sha === G.hist.sel) || (info?.commit?.sha === G.hist.sel ? info.commit : null);
    if (!c) { right.innerHTML = G.hist.sel && !info ? spinner('Loading commit...') : '<div class="gnodiff note">Select a commit.</div>'; return; }
    const d = G.hist.diff;
    right.innerHTML = `<div class="gch"><h3>${esc(c.summary)}</h3>${c.body ? `<pre class="gbody-text">${esc(c.body)}</pre>` : ''}
        <div class="gmeta">${icon('user')}<span>${esc(c.author.name)}</span><span class="gdim">${esc(relTime(c.author.at))}</span>${icon('commit')}<button class="linkbtn gsha" data-gsha title="Copy full SHA">${esc(c.short)}</button>${info?.files ? `<span class="gdim">${info.files.length} changed file${info.files.length === 1 ? '' : 's'}</span>` : ''}</div></div>
      <div class="gsplit"><div class="gcfiles">${!info ? spinner('Loading files...') : info.error ? `<div class="errbox">${esc(info.error)}</div>` : info.files.map(f => { const [dd, n] = splitPath(f.path); return `<div class="gfile${f.path === G.hist.file ? ' sel' : ''}" data-cpath="${esc(f.path)}" title="${esc(f.origPath ? f.origPath + ' ' + GL.right + ' ' + f.path : f.path)}"><span class="t"><span class="gdir">${esc(dd)}</span>${esc(n)}</span>${kindBadge(f.kind)}</div>`; }).join('')}</div>
        <div class="gcdiff">${!d ? '' : d.loading ? spinner('Loading diff...') : d.error ? `<div class="errbox">${esc(d.error)}</div>` : diffHtml(d)}</div></div>`;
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
      G.runs.list = d.runs; G.runs.stale = false;
      if (G.runs.sel && !d.runs.some(r => r.id === G.runs.sel)) { G.runs.sel = null; G.runs.detail = null; }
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
      ${R.error ? `<div class="errbox">${esc(R.error)}</div><p class="note gpad">Actions need the GitHub CLI signed in and a GitHub remote.</p>` : !R.list ? spinner('Loading workflow runs...') : !R.list.length ? '<div class="note gpad">No workflow runs.</div>' :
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
      <div class="gjobs">${!d ? spinner('Loading jobs...') : d.error ? `<div class="errbox">${esc(d.error)}</div>` : d.jobs.map(j => {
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
  /**
   * The repository menu (toolbar button, row "...", right-click). From the toolbar it also lists
   * a few repositories to switch to: favourites, then the ones opened most recently.
   */
  function repoItems(r, { switcher = false } = {}) {
    const url = ghUrl(r);
    const items = [];
    if (switcher) {
      const seen = new Set([r.path]), picks = [];
      const add = x => { if (x && !seen.has(x.path)) { seen.add(x.path); picks.push(x); } };
      G.repos.filter(x => x.favourite).sort((a, b) => fullName(a).localeCompare(fullName(b))).forEach(add);
      [...repoCache.keys()].reverse().forEach(p => add(G.repos.find(x => x.path === p)));
      if (picks.length) {
        items.push({ type: 'header', label: 'Switch to' });
        for (const x of picks.slice(0, 6)) items.push({ id: 'to:' + x.path, label: fullName(x), sub: x.branch || undefined, icon: x.favourite ? 'star' : 'repo', run: () => selectRepo(x.path) });
        items.push(CM.sep());
      }
    }
    items.push(
      { id: 'code', label: 'Open in Code view', icon: 'code', visible: !!ws(), run: () => ws().openCode(r.path) },
      { id: 'term', label: 'Open in terminal', icon: 'terminal', visible: !!window.Panes, run: () => Panes.dock.newShell(r.path) },
      { id: 'folder', label: 'Show in folder', icon: 'folder', run: () => openPath(r.path) },
      { id: 'github', label: 'View on GitHub', icon: 'globe', visible: !!url, run: () => openUrl(url) },
      { id: 'copy', label: 'Copy repository path', icon: 'copy', run: () => copyText(r.path, 'path') },
      CM.sep(),
      { id: 'fav', label: r.favourite ? 'Remove from favourites' : 'Add to favourites', icon: 'star', run: () => toggleFavourite(r.path) },
      CM.sep(),
      { id: 'remove', label: 'Remove from list...', icon: 'trash', danger: true, run: async () => {
        if (!(await confirmDialog({ title: `Remove ${r.name} from the list?`, body: 'Only hides it in Prompter. Nothing on disk is deleted; add it again any time.', ok: 'Remove' }))) return;
        try { await post('repo-remove', { path: r.path }); if (G.repo === r.path) { G.repo = null; store.set('prompter.git.repo', null); } await loadRepos({ refresh: true }); render(); } catch (e) { fail(e); }
      } },
    );
    return items;
  }
  function fileItems(p) {
    const f = G.status?.files.find(x => x.path === p);
    const abs = G.repo + (APP?.paths?.sep || '/') + p;
    const ext = (p.match(/(\.[^./]+)$/) || [])[1];
    const up = G.status?.branch?.upstream, pushed = up ? up.slice(up.indexOf('/') + 1) : null;
    return [
      { id: 'discard', label: 'Discard changes...', icon: 'undo', danger: true, run: () => discardFiles([p]) },
      { id: 'ignore', label: 'Ignore file (add to .gitignore)', icon: 'eye', visible: !!f?.untracked, run: async () => { try { const r = await post('ignore', { repo: G.repo, path: p }); toast(r.added ? `Added ${r.pattern} to .gitignore` : 'Already ignored'); refreshRepo(); } catch (e) { fail(e); } } },
      { id: 'ignoreext', label: `Ignore all ${ext} files`, icon: 'eye', visible: !!(f?.untracked && ext), run: async () => { try { await post('ignore', { repo: G.repo, path: '*' + ext }); refreshRepo(); } catch (e) { fail(e); } } },
      CM.sep(),
      { id: 'copy', label: 'Copy file path', icon: 'copy', run: () => copyText(abs, 'path') },
      { id: 'copyrel', label: 'Copy relative path', icon: 'copy', run: () => copyText(p, 'relative path') },
      CM.sep(),
      { id: 'code', label: 'Open in Code view', icon: 'code', visible: f?.kind !== 'deleted' && !!ws(), run: () => openInCode(p) },
      { id: 'open', label: 'Open with default program', icon: 'open', visible: f?.kind !== 'deleted', run: () => openPath(abs) },
      { id: 'reveal', label: 'Show in folder', icon: 'folder', visible: f?.kind !== 'deleted', run: () => openPath(abs, 'reveal') },
      { id: 'github', label: 'View on GitHub', icon: 'globe', visible: !!(pushed && !f?.untracked && f?.kind !== 'added'), run: () => openUrl(blobUrl(cur(), pushed, p)) },
    ];
  }
  /** A file of a commit (History, the commit's file list). The open items act on the file as it is now. */
  function commitFileItems(p) {
    const sha = G.hist.sel, f = G.hist.info?.files?.find(x => x.path === p), r = cur();
    const c = G.hist.commits.find(x => x.sha === sha), abs = G.repo + (APP?.paths?.sep || '/') + p;
    const gone = f?.kind === 'deleted', onGh = !!ghUrl(r), unpushed = !!c?.unpushed;
    // GitHub names a file's diff on a commit page by the SHA-256 of its path.
    const diffUrl = async () => {
      let h = '';
      try { h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(p)))].map(b => b.toString(16).padStart(2, '0')).join(''); } catch { /* no anchor */ }
      return ghUrl(r, `/commit/${sha}${h ? '#diff-' + h : ''}`);
    };
    return [
      { id: 'code', label: 'Open in Code view', icon: 'code', visible: !gone && !!ws(), run: () => openInCode(p) },
      { id: 'open', label: 'Open with default program', icon: 'open', visible: !gone, run: () => openPath(abs) },
      { id: 'reveal', label: 'Show in folder', icon: 'folder', visible: !gone, run: () => openPath(abs, 'reveal') },
      CM.sep(),
      { id: 'github', label: 'View file on GitHub', sub: 'at this commit', icon: 'globe', visible: onGh && !gone, enabled: !unpushed, hint: unpushed ? 'This commit is not pushed yet' : undefined, run: () => openUrl(blobUrl(r, sha, p)) },
      { id: 'ghdiff', label: 'View change on GitHub', icon: 'globe', visible: onGh, enabled: !unpushed, hint: unpushed ? 'This commit is not pushed yet' : undefined, run: async () => openUrl(await diffUrl()) },
      { id: 'ghhist', label: 'File history on GitHub', icon: 'clock', visible: onGh && !gone, enabled: !unpushed, hint: unpushed ? 'This commit is not pushed yet' : undefined, run: () => openUrl(ghUrl(r, `/commits/${sha}/${p.split('/').map(encodeURIComponent).join('/')}`)) },
      CM.sep(),
      { id: 'copy', label: 'Copy file path', icon: 'copy', run: () => copyText(abs, 'path') },
      { id: 'copyrel', label: 'Copy relative path', icon: 'copy', run: () => copyText(p, 'relative path') },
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
    CM.register('git-repo', { priority: 60, match: t => t.closest('#gitRepoList .grepo[data-path]'), label: el => 'Repository: ' + (G.repos.find(r => r.path === el.dataset.path)?.name || ''), build: ctx => { const p = ctx.el.dataset.path, r = G.repos.find(x => x.path === p), s = ws()?.repos().find(x => x.path === p); return r ? repoItems(r) : s ? ws().items(s) : []; } });
    CM.register('git-file', { priority: 60, match: t => t.closest('#gitMain #gLeft .gfile[data-path]'), label: el => 'File: ' + el.dataset.path, build: ctx => fileItems(ctx.el.dataset.path) });
    CM.register('git-cfile', { priority: 60, match: t => t.closest('#gitMain #gRight .gcfiles [data-cpath]'), label: el => 'File: ' + el.dataset.cpath, build: ctx => commitFileItems(ctx.el.dataset.cpath) });
    CM.register('git-commit', { priority: 60, match: t => t.closest('#gitMain .gcommit-item[data-sha]'), label: el => 'Commit ' + el.dataset.sha.slice(0, 7), build: ctx => commitItems(ctx.el.dataset.sha) });
    CM.register('git-run', {
      priority: 60, match: t => t.closest('#gitMain .grun[data-run]'), label: 'Workflow run',
      build: ctx => { const run = G.runs.list?.find(x => String(x.id) === ctx.el.dataset.run); if (!run) return []; return [
        { id: 'open', label: 'Open in browser', icon: 'open', run: () => openUrl(run.url) },
        { id: 'copy', label: 'Copy run URL', icon: 'copy', run: () => copyText(run.url, 'URL') },
      ]; },
    });
CM.register('git-modeseg', { priority: 50, match: t => t.closest('.viewtogs'), label: 'View', build: ctx => {
      const glob = !!ws()?.state.global, term = S.view === 'term', extra = ctx.target?.closest?.('[data-view="git"]') ? sessionItems() : [];
      return [
        { id: 'prompt', type: 'radio', label: 'Prompt', checked: !glob && alone('prompt'), run: () => clickView('prompt') },
        { id: 'code', type: 'radio', label: 'Code', checked: !glob && alone('code'), accel: 'Mod+Shift+E', visible: !window.SPLIT, run: () => clickView('code') },
        { id: 'git', type: 'radio', label: 'Git', checked: !glob && alone('git'), accel: 'Mod+Shift+G', run: () => clickView('git') },
        CM.sep(),
        ...VIEWS.filter(v => v !== 'code' || !window.SPLIT).map(v => ({ id: 'also:' + v, type: 'checkbox', label: `Show ${v === 'prompt' ? 'Prompt' : v === 'code' ? 'Code' : 'Git'} beside`, checked: !glob && has(v), disabled: glob || alone(v), run: () => setShown(v, !has(v)) })),
        CM.sep(),
        { id: 'chat', type: 'radio', label: 'Prompt as chat', checked: !term, run: () => clickView('chat', has('prompt')) },
        { id: 'term', type: 'radio', label: 'Prompt as terminal', checked: term, accel: 'Mod+`', visible: !$('#termViewBtn')?.hidden, run: () => clickView('term', has('prompt')) },
        ...(extra.length ? [CM.sep(), ...extra] : []),
      ];
    } });
  }

  // ================================================================ chat integration
  // "Open in Git view" next to the pane toggles while a session in a known repository is open.
  let lastCwd;
  function repoForCwd(cwd) {
    if (!cwd) return null;
    const c = String(cwd).replace(/\\/g, '/');
    return G.repos.filter(r => c === r.path.replace(/\\/g, '/') || c.startsWith(r.path.replace(/\\/g, '/') + '/')).sort((a, b) => b.path.length - a.path.length)[0] || null;
  }
  const sessionCommits = () => (S.current && S.commits) || [];
  const sessionRepos = () => ws()?.repos() || [];
  let lastSig = '';
  const openSig = () => sessionCommits().length + '|' + sessionRepos().map(r => r.path + ':' + (r.changes || 0)).join(',');
  /** The bar's Git button: a dot while the session has changes or commits, and what they are in its tip. */
  function syncGitBtn() {
    lastSig = openSig();
    const n = sessionCommits().length, rs = sessionRepos(), ch = rs.reduce((a, r) => a + (r.changes || 0), 0);
    const what = [rs.length > 1 ? `${rs.length} repos` : '', ch ? `${ch} changed` : '', n ? `${n} commit${n === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ');
    $$('.viewtogs [data-view="git"]').forEach(b => {
      const dot = b.querySelector('.vdot'); if (dot) dot.hidden = !(ch || n);
      b.title = `${b.dataset.label}${what ? '\n' + what : ''}\nCtrl+click: beside the others`;
    });
  }
  /** The Git view on the open session's repository (tab: 'changes' | 'history'; default: as it was). */
  async function openSessionRepo(tab) {
    // A plain folder with repositories inside it: the first of them.
    const first = !repoForCwd(S.cwd) && sessionRepos()[0];
    return openRepoAt(first ? first.path : S.cwd, tab);
  }
  /**
   * A commit's diff in the Git view (History). `dirs`: folders the commit may have been made in,
   * likeliest first (a session can commit in a nested repository); repositories under the
   * session folder are tried after them.
   */
  async function openCommit(id, dirs = []) {
    const cwd = S.cwd ? String(S.cwd).replace(/\\/g, '/') : null;
    const cands = [...dirs, ...(cwd ? G.repos.filter(r => r.path.replace(/\\/g, '/').startsWith(cwd + '/')).map(r => r.path) : [])];
    const tried = new Set(); let hit = null;
    for (const d of cands) {
      try {
        const r = await post('repo-open-path', { path: d });
        if (tried.has(r.path)) continue; tried.add(r.path);
        const info = await api('commit', { repo: r.path, sha: id });
        hit = { repo: r.path, sha: info.commit.sha }; break;
      } catch {}
    }
    if (!hit) return fail(new Error(`Commit ${String(id).slice(0, 7)} was not found in this session's repositories (it may have been rewritten)`));
    if (!G.repos.some(x => x.path === hit.repo)) await loadRepos({ refresh: true });
    await selectRepo(hit.repo);
    G.hist.pinned = hit.sha;
    if (G.tab !== 'history') setTab('history');
    selectCommit(hit.sha);
  }
  // The menu of the bar's Git button: the session's repositories (Changes, History, Actions, Code
  // for each) and the commits the session made.
  function sessionItems() {
    const cs = sessionCommits(), rs = sessionRepos();
    const views = (p, r) => [
      { id: 'changes', label: 'Changes', sub: r && r.changes ? String(r.changes) : undefined, icon: 'branch', accel: rs.length > 1 ? undefined : 'Mod+Shift+G', run: () => openRepoAt(p, 'changes') },
      { id: 'history', label: 'History', icon: 'clock', run: () => openRepoAt(p, 'history') },
      { id: 'actions', label: 'Actions', icon: 'play', run: () => openRepoAt(p, 'actions') },
      { id: 'code', label: 'Code', icon: 'code', visible: !!ws(), run: () => ws().openCode(p) },
    ];
    const row = r => ({ id: 'r:' + r.path, label: ws().label(r), sub: [r.worktreeOf ? 'worktree' : '', r.branch, r.changes ? `${r.changes} changed` : ''].filter(Boolean).join(', ') || undefined, icon: 'repo', submenu: views(r.path, r) });
    let items;
    if (rs.length > 1) {
      // The ones the session works in; the others one step away.
      const front = ws().inFront(), rest = rs.filter(r => !front.includes(r)), fold = rest.length >= 2;
      items = [{ type: 'header', label: 'Repositories', sub: `${rs.length}` }, ...(fold ? front : rs).map(row)];
      if (fold) items.push({ id: 'rest', label: `${rest.length} more`, icon: 'more', submenu: rest.map(row) });
    } else items = views(rs[0] ? rs[0].path : S.cwd, rs[0]);
    if (cs.length) items.push(CM.sep(), { type: 'header', label: 'Committed by this session', sub: `${cs.length}` },
      ...cs.slice(-30).reverse().map(c => ({ id: 'c:' + c.sha, label: (c.summary || '(no message)').slice(0, 70), sub: c.sha.slice(0, 7), icon: 'commit', run: () => openCommit(c.sha, c.dirs) })));
    return rs.length || cs.length || (S.current && repoForCwd(S.cwd)) ? items : [];
  }
  setInterval(() => {
    if (S.cwd !== lastCwd || lastSig !== openSig()) { lastCwd = S.cwd; syncGitBtn(); }
  }, 800);

  // ================================================================ refresh
  // Live changes: while the Git view is open and the window visible, the back end watches the
  // open repository (src/server/git/watch.js) and says when something changed, so a commit or
  // edit made by an agent or a terminal shows up within a fraction of a second. Nothing is
  // watched in the Prompting view, for other repositories, or while the window is hidden.
  let watch = null, watchFor = null, watchOk = false;
  function syncWatch() {
    const want = gitOn() && G.repo && !document.hidden ? G.repo : null;
    if (want === watchFor) return;
    if (watch) { watch.close(); watch = null; }
    watchFor = want; watchOk = false;
    if (!want || typeof openStream !== 'function') return;
    const s = watch = openStream('/api/git/watch?repo=' + enc(want), { reconnectMs: 5000 });
    s.onmessage = e => { if (watch !== s) return; let ev; try { ev = JSON.parse(e.data); } catch { return; } onWatch(ev); };
    s.onopen = o => { if (watch === s && o && o.reconnected) refreshRepo({ quiet: true }); };
    s.onerror = () => { if (watch === s) watchOk = false; };
  }
  const ev = { kinds: new Set(), paths: new Set(), all: false, timer: 0 };
  function onWatch(e) {
    if (e.ready) { watchOk = !e.partial; return; }
    for (const k of e.kinds || []) ev.kinds.add(k);
    if (!e.paths) ev.all = true; else for (const p of e.paths) ev.paths.add(p);
    if (!ev.timer) ev.timer = setTimeout(applyWatch, 0);
  }
  // A slow status (a huge working tree) is not rerun back to back while files keep changing:
  // the next one waits twice as long as the last took (at most 5 s).
  async function applyWatch() {
    ev.timer = 0;
    const wait = statusInflight ? 100 : statusEnd + Math.min(5000, statusMs * 2) - performance.now();
    if (wait > 0) { ev.timer = setTimeout(applyWatch, wait); return; }
    const kinds = ev.kinds, paths = [...ev.paths], all = ev.all;
    ev.kinds = new Set(); ev.paths = new Set(); ev.all = false;
    if (!gitOn() || !G.repo) return;
    const sel = G.sel;
    const touchesSel = all || kinds.has('index') || kinds.has('refs') || (!!sel && paths.some(p => p === sel || sel.startsWith(p + '/')));
    await refreshRepo({ quiet: true, diff: touchesSel });
    if (kinds.has('refs') || kinds.has('state')) {
      G.branches = null; G.prs = null;
      if (G.tab === 'history') loadHistory(); else G.hist.stale = true;
      if (G.tab === 'actions') G.runs.stale = true;
    }
  }
  document.addEventListener('visibilitychange', () => { syncWatch(); if (!document.hidden && gitOn() && G.repo) refreshRepo({ quiet: true }); });
  window.addEventListener('focus', () => { if (gitOn() && G.repo && !watchOk) refreshRepo({ quiet: true }); });
  // Polling is only the fallback: every 60 s while the watch works, else every 6 s (less often
  // when status is slow: a 1 s status is polled every 10 s).
  (function poll() {
    setTimeout(async () => {
      if (gitOn() && G.repo && !document.hidden && !busy.has(G.repo)) await refreshRepo({ quiet: true }).catch(() => {});
      poll();
    }, watchOk ? 60000 : Math.min(60000, Math.max(6000, statusMs * 10)));
  })();
  setInterval(() => { if (gitOn() && !document.hidden) loadRepos(); }, 90000);
  setInterval(() => { if (gitOn() && G.tab === 'actions' && !document.hidden && G.runs.list?.some(r => r.state === 'running' || r.state === 'queued')) loadRuns(); }, 15000);

  // Context-menu file rows need the files' own menu, not the session list's.
  // The view the window was closed in comes back.
  { const m = G.mode, also = [...G.also]; G.mode = 'prompt'; G.also = new Set(); syncTogs(); if (m === 'prompt') loadRepos({ fast: true }); else { loadRepos({ fast: true }); setTimeout(() => setMode(m, also), 0); } }

  return { setMode, switchMode, setShown, has, sessionItems, selectRepo, openRepoAt, openCommit, openSessionRepo, repoForCwd, abBadges, renderSide, syncViews: syncTogs, state: G, refresh: refreshRepo };
})();
