// The workspace: what ties a session to its Code and Git views.
//
// - Prompt, Code and Git are views of the open session, switched at the top right (git.js): one
//   alone, or several side by side. What a session shows, and on which repository, is remembered per session here and comes
//   back when the session is opened again.
// - A session's repositories are the one its folder is in, the ones nested under the folder and
//   the ones it committed in (/api/git/session-repos). In the Git view they are the first group
//   of the repository list, named after the session (drawn by git.js); in the Code view the same
//   group sits above the file tree, in place of the project's name: a click makes that
//   repository the project. Repositories the session has nothing to do in yet are behind
//   "Show n more". In the chat the same list is behind the Git button of the message box.
// - The eye button on top of the sidebar switches the whole window instead, whatever session is
//   open: Prompts (the sessions), Git (every repository) or Code. In the last two the sidebar
//   holds the view's own list (the repositories, the files) in place of the sessions, and the
//   view does not follow the session. Opening a session, or one of its two toggles, ends that.
// - Changing the view keeps the repository: see gitTarget() here and switchMode() in git.js.
//
// Uses app.js ($, esc, icon, store, S, CFG, tilde, copyText, postJSON, newSession), GIT, CodeView
// and CM. Not in a split view's frame.
'use strict';

const WS = (() => {
  if (window.SPLIT || typeof GIT === 'undefined' || !GIT) return null;
  const code = () => (typeof CodeView !== 'undefined' && CodeView) || null;
  const G = GIT.state;
  const W = { global: false, cwd: null, repos: [], seq: 0, closed: store.get('prompter.ws.closed', false), all: new Set(), focus: new Map() };

  const norm = p => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const under = (root, p) => { const r = norm(root), s = norm(p); return !!r && (s === r || s.startsWith(r + '/')); };
  /** The folder the lists are about: the open session's, or the one chosen for a new session. */
  const ctxCwd = () => { const c = S.current ? S.cwd : (CFG.newCwd && CFG.newCwd !== NOFOLDER ? CFG.newCwd : null); return c && !isScratch(c) ? c : null; };
  const commitDirs = () => [...new Set(((S.current && S.commits) || []).flatMap(c => c.dirs || []))];
  const editDirs = () => (S.current && S.edited) || [];
  const touchDirs = () => (S.current && S.touched) || [];
  /** True while the list is the open session's (it is kept on screen until the next one loads). */
  const current = () => !!W.cwd && W.cwd === ctxCwd();
  /** Every repository found for the folder: its own, the ones under it, the ones worked in elsewhere. */
  const all = () => (current() ? W.repos : []);
  /** The repositories the lists show: a session's are only the ones it has to do with (inFront). */
  const repos = () => (S.current ? inFront() : all());
  const has = p => repos().some(r => norm(r.path) === norm(p));
  /** The session's repository a path is in (the innermost one). */
  const repoOf = p => all().filter(r => under(r.path, p)).sort((a, b) => b.path.length - a.path.length)[0] || null;
  /** A repository's name in the lists: where it is under the session's folder, else its own name. */
  const label = r => (r.inside && r.rel && r.rel.length <= 28 ? r.rel : r.name);
  /** The tag after a repository's name when it is a linked worktree (git worktree add) of another checkout. */
  const wtTag = r => (r.worktreeOf ? `<span class="gwt" title="A worktree of ${esc(tilde(r.worktreeOf))}: a separate checkout of the same repository, on its own branch">worktree</span>` : '');

  // ================================================================ loading
  /** The lists' order: most commits to push first, the rest as the server gave them (the sort is stable). */
  const byAhead = (a, b) => (b.ahead || 0) - (a.ahead || 0);
  async function load() {
    const cwd = ctxCwd(), seq = ++W.seq;
    let list = [];
    if (cwd) { try { list = (await postJSON('/api/git/session-repos', { cwd, dirs: commitDirs(), edited: editDirs(), touched: S.current ? touchDirs() : null })).repos || []; } catch { if (cwd === W.cwd) return; } }
    if (seq !== W.seq) return;
    W.cwd = cwd; W.repos = list.sort(byAhead);
    render();
    if (typeof syncFolder === 'function') syncFolder();
  }
  /** New counts for one repository, known before the next load (a push or fetch just ended). */
  function patch(p, f) { const r = W.repos.find(x => norm(x.path) === norm(p)); if (r) { Object.assign(r, f); W.repos.sort(byAhead); } }
  let loadT = 0;
  /** Ask again soon (something changed: a commit, a file, the branch). */
  function refresh() { clearTimeout(loadT); loadT = setTimeout(load, 300); }
  // The session, its folder and its commits are plain state of app.js: looked at once a second.
  // Counts are refreshed when the Git view's status changes, and every 30 s while one of the two
  // views with the list is open and the window has the focus.
  let sig = null, statusSig = null, at = 0, lastSid = null;
  setInterval(() => {
    const s = `${S.current || ''}|${ctxCwd() || ''}|${commitDirs().join(',')}|${editDirs().join(',')}|${touchDirs().length}`;
    const st = GIT.has('git') && G.status ? G.status.sig : statusSig;
    const due = !document.hidden && document.hasFocus() && G.mode !== 'prompt' && Date.now() - at > 30000;
    if (s === sig && st === statusSig && !due) return;
    // Only another chat loads at once; a running reply's new folders and commits wait for a pause.
    const now = s !== sig && (S.current || null) !== lastSid;
    sig = s; statusSig = st; at = Date.now(); lastSid = S.current || null;
    if (now) { clearTimeout(loadT); load(); } else refresh();
  }, 1000);
  window.addEventListener('focus', () => { if (W.cwd) refresh(); });

  // ================================================================ going places
  const remember = p => { if (S.current && has(p)) { W.focus.set(S.current, norm(p)); if (W.focus.size > 200) W.focus.delete(W.focus.keys().next().value); } };
  /** A repository in the Git view (tab: 'changes' | 'history' | 'actions'; default: as it was). */
  function openGit(p, tab) { remember(p); return GIT.openRepoAt(p, tab); }
  /** A repository in the Code view; `file`: a file of it to open. */
  async function openCode(p, { file = null } = {}) {
    if (!code()) return;
    remember(p);
    await code().showFolder(p, { file });
    render();
  }
  /**
   * Where the Git view goes when it is switched to: the repository in front in the Code view, else the
   * session's with the most commits to push (the first of the list), else the one last open, else the first.
   */
  function gitTarget() {
    const c = code();
    if (GIT.has('code') && c && c.state.root) {
      const r = repoOf(c.state.active || c.state.root);
      return r ? r.path : (c.state.git && c.state.git.top) || null;
    }
    const rs = repos();
    if (!rs.length) return null;
    const f = S.current && W.focus.get(S.current);
    return (rs[0].ahead ? rs[0] : f && rs.find(r => norm(r.path) === f) || rs[0]).path;
  }
  /** The repository in front in the open view. */
  function activePath() {
    if (G.mode === 'git') return G.repo;
    const c = code();
    if (G.mode === 'code' && c && c.state.root) { const r = repoOf(c.state.active || c.state.root); return r ? r.path : null; }
    return null;
  }

  /**
   * The repositories in front. Of a session: the one its folder is in and the ones it committed,
   * edited or cd'd in, nothing else (a parent folder can hold many sibling checkouts that have
   * nothing to do with the prompt; those stay in the Git view's own groups). Without a session (a
   * folder chosen for a new one): the folder's own, the ones with work in them and the one that
   * is open; lists fold the rest away when that hides at least two.
   */
  function inFront(act = norm(activePath())) {
    const hit = new Set(touchDirs().map(d => repoOf(d)?.path).filter(Boolean).map(norm));
    const mine = r => r.own || r.committed || r.edited || hit.has(norm(r.path));
    return all().filter(r => mine(r) || (!S.current && (r.changes || r.ahead || norm(r.path) === act)));
  }

  // ================================================================ each session's own view
  // sid -> { m: 'prompt'|'code'|'git', repo (Git), root (Code), at }. A session never seen here
  // shows the chat alone; one started from the new-session screen keeps the view that was open.
  const views = store.get('prompter.ws.views', {});
  let viewKey = S.current || '';
  function saveView() {
    const key = S.current || '';
    if (!key || key !== viewKey || W.global) return;
    const c = code(), was = views[key] || {};
    const v = { m: G.mode, also: [...G.also].sort(), repo: GIT.has('git') && G.repo ? G.repo : was.repo || null, root: GIT.has('code') && c && c.state.root ? c.state.root : was.root || null };
    if (v.m === 'prompt' && !views[key]) return;
    if (was.m === v.m && String(was.also || '') === String(v.also) && was.repo === v.repo && was.root === v.root) return;
    views[key] = { ...v, at: Date.now() };
    const keys = Object.keys(views);
    if (keys.length > 300) for (const k of keys.sort((a, b) => (views[a].at || 0) - (views[b].at || 0)).slice(0, keys.length - 300)) delete views[k];
    store.set('prompter.ws.views', views);
  }
  function showView(v) {
    const set = new Set(v ? [v.m, ...(v.also || [])] : []);
    const git = () => { if (v.repo) GIT.openRepoAt(v.repo); else GIT.openSessionRepo(); };
    if (set.has('code') && code()) { code().enter({ project: v.root || null, also: [...set].filter(x => x !== 'code') }); if (set.has('git')) git(); }
    else if (set.has('git')) { GIT.setMode('git', set.has('prompt') ? ['prompt'] : []); git(); }
    else if (G.mode !== 'prompt' || G.also.size) GIT.setMode('prompt');
  }
  window.addEventListener('prompter-session', e => {
    const key = S.current || '', from = viewKey, glob = W.global;
    if (key === from && !glob) return;
    viewKey = key;
    const v = key ? views[key] : null;
    // A session started from the view that is open keeps that view.
    if (key && !from && !v && (!glob || e.detail === 'started')) return saveView();
    W.global = false;
    showView(v);
    place();
    clearTimeout(loadT); load();
  });

  // ================================================================ the window's view (the eye button)
  // In the window's Git and Code views the view's list is the sidebar's: the element itself is
  // moved there, and back into the view when a session's own view takes over.
  function place() {
    if (W.global && G.mode === 'prompt') W.global = false;
    const g = W.global, side = $('#side'), list = $('#list');
    document.body.classList.toggle('gview', g);
    if (typeof syncViewSide === 'function') syncViewSide();
    let moved = false;
    const put = (el, on, home) => { if (!el || !home) return; if (on) { if (el.parentNode !== side) { side.insertBefore(el, list); moved = true; } } else if (el.parentNode === side) { home.prepend(el); moved = true; } };
    put($('#gitSide'), g && G.mode === 'git', $('#gitWrap'));
    put($('#codeSide'), g && G.mode === 'code', $('#codeMain'));
    const b = $('#viewBtn');
    if (b) { b.classList.toggle('on', g); b.title = 'View: ' + (g ? (G.mode === 'git' ? 'Git' : 'Code') : 'Prompts'); }
    GIT.syncViews();
    if (moved) window.dispatchEvent(new Event('resize'));
  }
  /** 'prompt': back to the sessions and the open one's own view; 'git' | 'code': the whole window. */
  async function setGlobal(m) {
    if (m === 'prompt') {
      if (!W.global) return;
      W.global = false;
      showView(S.current ? views[S.current] : null);
    } else {
      W.global = true;
      if (m === 'git') GIT.setMode('git');
      else if (code()) code().enter({ project: code().state.root || null, also: [] });
      else W.global = false;
    }
    place(); gitDrawn = ''; render();
  }
  $('#viewBtn')?.addEventListener('click', e => {
    const b = e.currentTarget, q = b.getBoundingClientRect(), at = W.global ? G.mode : 'prompt';
    if (typeof CM === 'undefined') return setGlobal(W.global ? 'prompt' : 'git');
    CM.open({ target: b, x: q.left, y: q.bottom + 4, anchor: b, invoker: b, source: 'button', items: [
      { id: 'prompt', type: 'radio', label: 'Prompts', icon: 'chat', checked: at === 'prompt', run: () => setGlobal('prompt') },
      { id: 'git', type: 'radio', label: 'Git', icon: 'branch', checked: at === 'git', run: () => setGlobal('git') },
      { id: 'code', type: 'radio', label: 'Code', icon: 'code', checked: at === 'code', visible: !!code(), run: () => setGlobal('code') },
    ] });
  });

  // ================================================================ the list above the Code view's tree
  const bar = document.createElement('div');
  bar.id = 'wsBar'; bar.hidden = true;
  document.querySelector('#codeSide')?.prepend(bar);
  let drawn = '', gitDrawn = '';
  const title = () => (S.current && S.meta && S.meta.title) || (S.current ? 'This session' : 'This folder');
  function render() {
    const rs = repos(), c = code(), codeOn = GIT.has('code');
    // The Code view's own project header is only needed for a folder that is not in the list.
    document.body.classList.toggle('codews', !W.global && codeOn && !!c && !!c.state.root && has(c.state.root));
    if (GIT.has('git')) {
      if (G.repo && !W.global) remember(G.repo);
      const sig = W.global + title() + touchDirs().length + JSON.stringify(rs.map(r => [r.path, r.branch, r.changes, r.ahead, r.behind, r.worktreeOf]));
      if (sig !== gitDrawn) { gitDrawn = sig; GIT.renderSide(); }
    } else gitDrawn = '';
    saveView();
    const show = rs.length > 0 && codeOn && !W.global;
    bar.hidden = !show;
    if (!show) { bar.innerHTML = drawn = ''; return; }
    const act = norm(activePath());
    const other = { k: 'git', t: 'Open in Git', ic: 'branch' };
    const front = inFront(act);
    const fold = rs.length - front.length >= 2, open = W.all.has(W.cwd);
    const list = fold && !open ? front : rs;
    const html = `<div class="group${W.closed ? ' closed' : ''}">
      <div class="ghead" data-ws="toggle" title="${S.current ? 'Repositories of this session' : 'Repositories in this folder'}">${icon('chev', 'i chev')}${icon('spark', 'i')}<span class="name">${esc(title())}</span><span class="count">${rs.length}</span></div>
      <div class="gitems">${list.map(r => `<div class="item wsrepo${norm(r.path) === act ? ' active' : ''}" role="option" aria-selected="${norm(r.path) === act}" data-path="${esc(r.path)}" title="${esc(tilde(r.path))}">
        ${icon('repo', 'i wsic')}<span class="t"><span class="gname">${esc(label(r))}</span>${wtTag(r)}${r.branch ? `<span class="gbranch">${esc(r.branch)}</span>` : ''}</span>
        <span class="gend">${r.changes ? `<span class="wsn" title="${r.changes} changed file${r.changes === 1 ? '' : 's'}">${r.changes}</span>` : ''}${GIT.abBadges(r)}</span>
        <span class="wsacts">${other ? `<button data-ws="${other.k}" title="${other.t}" aria-label="${other.t}">${icon(other.ic)}</button>` : ''}<button data-ws="more" title="More" aria-label="More" aria-haspopup="menu">${icon('more')}</button></span></div>`).join('')}${fold ? `<div class="showmore" data-ws="all" role="button">${open ? 'Show fewer' : `Show ${rs.length - front.length} more`}</div>` : ''}</div></div>`;
    if (html === drawn) return;
    bar.innerHTML = drawn = html;
  }
  function items(r) {
    const p = r.path;
    return [
      { id: 'changes', label: 'Changes', sub: r.changes ? String(r.changes) : undefined, icon: 'branch', run: () => openGit(p, 'changes') },
      { id: 'history', label: 'History', icon: 'clock', run: () => openGit(p, 'history') },
      { id: 'actions', label: 'Actions', icon: 'play', run: () => openGit(p, 'actions') },
      { id: 'code', label: 'Code', icon: 'code', visible: !!code(), run: () => openCode(p) },
      CM.sep(),
      { id: 'term', label: 'Open in terminal', icon: 'terminal', visible: !!window.Panes, run: () => Panes.dock.newShell(p) },
      { id: 'session', label: 'New session here', icon: 'spark', run: () => { GIT.setMode('prompt'); newSession(p); } },
      { id: 'copy', label: 'Copy path', icon: 'copy', run: () => copyText(p, 'path') },
    ];
  }
  bar.addEventListener('click', e => {
    const b = e.target.closest('[data-ws]'), row = e.target.closest('.wsrepo');
    if (b && b.dataset.ws === 'toggle') { W.closed = !W.closed; store.set('prompter.ws.closed', W.closed); return render(); }
    if (b && b.dataset.ws === 'all') { if (!W.all.delete(W.cwd)) W.all.add(W.cwd); return render(); }
    if (!row) return;
    const p = row.dataset.path, k = b ? b.dataset.ws : 'code';
    if (k === 'more') { const r = repos().find(x => x.path === p); if (r && typeof CM !== 'undefined') { const q = b.getBoundingClientRect(); CM.open({ target: row, items: items(r), x: q.left, y: q.bottom + 4, anchor: b, invoker: b, source: 'button' }); } return; }
    if (k === 'code') openCode(p); else openGit(p);
  });
  if (typeof CM !== 'undefined') CM.register('ws-repo', { priority: 60, match: t => t.closest('#wsBar .wsrepo[data-path]'), label: 'Repository', build: ctx => { const r = repos().find(x => x.path === ctx.el.dataset.path); return r ? items(r) : []; } });
  window.addEventListener('prompter-mode', () => { place(); render(); if (W.cwd) refresh(); });

  return { repos, inFront, has, repoOf, label, wtTag, items, openGit, openCode, gitTarget, refresh, patch, setGlobal, sync: render, state: W };
})();
if (!WS) document.querySelector('#viewBtn')?.remove();
