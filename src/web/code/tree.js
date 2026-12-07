// The Code view's project tree: the folders and files of the project, loaded a folder at a time
// and drawn only where visible, so a huge folder costs nothing until it is opened. Names take
// git's colours (changed, new, untracked, ignored), a click previews a file, a double click
// keeps it open, and typing selects by name. Uses helpers from app.js ($, esc, icon, getJSON,
// postJSON, toast) and CodeLogic.
'use strict';

/**
 * @param {Object} o
 * @param {HTMLElement} o.host   the scrolling element the tree is drawn into
 * @param {Object} o.on          { open(path, { preview }), menu(ev, row, paths), changed(), focusEditor() }
 */
function CodeTree({ host, on }) {
  const L = CodeLogic, ROW = 24, enc = encodeURIComponent;
  // roots: the project folder first, then any folders added next to it. With more than one,
  // each is a row of its own at the top level.
  const T = { root: null, roots: [], kids: new Map(), open: new Set(), rows: [], sel: new Set(), cursor: null, anchor: null, git: new Map(), dirGit: new Map(), edit: null, loading: new Set(), active: null };
  host.classList.add('ctree'); host.tabIndex = 0; host.setAttribute('role', 'tree'); host.setAttribute('aria-label', 'Project files');
  const pad = document.createElement('div'); pad.className = 'ctree-pad';
  const body = document.createElement('div'); body.className = 'ctree-body';
  pad.appendChild(body); host.appendChild(pad);

  // ---------------------------------------------------------------- data
  async function load(dir, force) {
    if (!force && T.kids.has(dir)) return T.kids.get(dir);
    if (T.loading.has(dir)) return null;
    T.loading.add(dir);
    try {
      const r = await getJSON(`/api/code/list?dir=${enc(dir)}`);
      T.kids.set(dir, r.entries.map(e => ({ ...e, path: L.joinPath(dir, e.name) })));
    } catch (e) {
      // A folder that is gone closes; the root says what is wrong.
      T.kids.delete(dir); T.open.delete(dir);
      if (T.roots.includes(dir)) { if (dir === T.root) T.error = e.message; else T.kids.set(dir, []); }
    } finally { T.loading.delete(dir); }
    return T.kids.get(dir) || null;
  }
  function build() {
    const rows = [];
    const walk = (dir, depth) => {
      for (const e of T.kids.get(dir) || []) {
        rows.push({ path: e.path, name: e.name, dir: e.dir, depth, ignored: !!e.ignored, link: !!e.link });
        if (e.dir && T.open.has(e.path)) {
          if (T.kids.has(e.path)) walk(e.path, depth + 1);
          if (T.edit && T.edit.parent === e.path && T.edit.mode !== 'rename' && !rows.some(r => r.editNew)) { /* placed below */ }
        }
      }
    };
    const multi = T.roots.length > 1;
    if (multi) for (const r of T.roots) { rows.push({ path: r, name: L.baseName(r), dir: true, depth: 0, isRoot: true }); if (T.open.has(r) && T.kids.has(r)) walk(r, 1); }
    else if (T.root) walk(T.root, 0);
    // The row being named (a new file or folder) sits first in its folder.
    if (T.edit && T.edit.mode !== 'rename') {
      const top = !multi && T.edit.parent === T.root;
      const at = top ? 0 : rows.findIndex(r => r.path === T.edit.parent) + 1;
      const depth = top ? 0 : (rows[at - 1] ? rows[at - 1].depth + 1 : 0);
      rows.splice(at, 0, { path: T.edit.parent + '/\0new', name: '', dir: T.edit.mode === 'dir', depth, editNew: true });
    }
    T.rows = rows;
  }

  // ---------------------------------------------------------------- git colours
  function setGit(files) {
    T.git = new Map(); T.dirGit = new Map(); T.untrackedDirs = [];
    for (const [p, kind] of files || []) {
      const path = p.replace(/[\\/]$/, '');
      if (/[\\/]$/.test(p)) T.untrackedDirs.push(path);
      T.git.set(path, kind);
      if (kind === 'deleted') continue; // nothing to colour
      // A folder takes the colour of what changed inside it.
      const top = rootOf(path);
      for (let d = L.dirName(path); d && top && L.isUnder(top, d) && d !== top; d = L.dirName(d)) {
        const cur = T.dirGit.get(d);
        if (cur === 'modified' || cur === kind) { if (cur === 'modified') break; continue; }
        T.dirGit.set(d, cur ? 'modified' : (kind === 'untracked' || kind === 'added' ? kind : 'modified'));
      }
    }
    draw();
  }
  /** The project folder a path is in (the innermost, should one contain another). */
  function rootOf(p) { let best = null; for (const r of T.roots) if (L.isUnder(r, p) && (!best || r.length > best.length)) best = r; return best; }
  function statusOf(r) {
    if (r.isRoot) return null;
    const s = T.git.get(r.path) || (r.dir ? T.dirGit.get(r.path) : null);
    if (s) return s;
    if (T.untrackedDirs && T.untrackedDirs.some(d => L.isUnder(d, r.path))) return 'untracked';
    return r.ignored ? 'ignored' : null;
  }
  const LETTER = { modified: 'M', added: 'A', untracked: 'U', deleted: 'D', renamed: 'R', conflicted: '!', copied: 'C' };

  // ---------------------------------------------------------------- drawing
  let raf = 0;
  function draw() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; paint(); }); }
  function rowHtml(r, i) {
    const st = statusOf(r);
    const cls = ['trow', r.dir ? 'dir' : 'file', r.isRoot ? 'root' : '', T.sel.has(r.path) ? 'sel' : '', T.cursor === r.path ? 'cur' : '', T.active === r.path ? 'active' : '', st ? 'st-' + st : '', r.link ? 'link' : ''].filter(Boolean).join(' ');
    const open = r.dir && T.open.has(r.path);
    const editing = T.edit && (r.editNew || (T.edit.mode === 'rename' && T.edit.path === r.path));
    const b = r.dir ? null : L.badge(r.name || (T.edit && T.edit.value) || '');
    const ic = r.dir ? `<svg class="i tfolder" viewBox="0 0 24 24">${open ? '<path d="M3 8a2 2 0 012-2h4l2 2h7a2 2 0 012 2v1H6.5a2 2 0 00-1.9 1.4L3 17z"/><path d="M3 17l1.6-4.6A2 2 0 016.5 11H21l-1.7 6.6A2 2 0 0117.4 19H5a2 2 0 01-2-2z"/>' : IC.folder}</svg>`
      : b.text ? `<span class="fic fic-${b.tone}">${esc(b.text)}</span>` : `<svg class="i tfile" viewBox="0 0 24 24">${IC.file}</svg>`;
    const name = editing ? `<input class="tedit" spellcheck="false" autocomplete="off" value="${esc(T.edit.value)}">` : `<span class="tname">${esc(r.name)}</span>`;
    return `<div class="${cls}" role="treeitem" data-i="${i}" aria-level="${r.depth + 1}"${r.dir ? ` aria-expanded="${open}"` : ''} aria-selected="${T.sel.has(r.path)}" style="padding-left:${6 + r.depth * 14}px"${editing ? '' : ' draggable="true"'} title="${esc(r.path)}">`
      + `<span class="tchev">${r.dir ? `<svg class="i${open ? ' open' : ''}" viewBox="0 0 24 24">${IC.chev}</svg>` : ''}</span>${ic}${name}${st && LETTER[st] && !r.dir ? `<span class="tstat">${LETTER[st]}</span>` : ''}${T.loading.has(r.path) ? '<span class="gspin sm"></span>' : ''}</div>`;
  }
  function paint() {
    build();
    if (!T.root) { body.innerHTML = ''; pad.style.height = '0'; return; }
    if (T.error && !T.rows.length) { pad.style.height = 'auto'; body.style.transform = ''; body.innerHTML = `<div class="tempty">${esc(T.error)}</div>`; return; }
    if (!T.rows.length) { pad.style.height = 'auto'; body.style.transform = ''; body.innerHTML = `<div class="tempty">${T.kids.has(T.root) ? 'This folder is empty.' : 'Loading...'}</div>`; return; }
    const h = host.clientHeight || 600, top = host.scrollTop;
    const first = Math.max(0, Math.floor(top / ROW) - 8), last = Math.min(T.rows.length, Math.ceil((top + h) / ROW) + 8);
    // The field being typed in survives a repaint.
    const old = body.querySelector('.tedit'), keep = old && document.activeElement === old ? { v: old.value, a: old.selectionStart, b: old.selectionEnd } : null;
    if (keep && T.edit) T.edit.value = keep.v;
    pad.style.height = T.rows.length * ROW + 'px';
    body.style.transform = `translateY(${first * ROW}px)`;
    let html = '';
    for (let i = first; i < last; i++) html += rowHtml(T.rows[i], i);
    body.innerHTML = html;
    const inp = body.querySelector('.tedit');
    if (inp) { inp.focus(); if (keep) inp.setSelectionRange(keep.a, keep.b); else if (T.edit && T.edit.fresh) { T.edit.fresh = false; const dot = T.edit.mode === 'rename' && !T.edit.dir ? T.edit.value.lastIndexOf('.') : -1; inp.setSelectionRange(0, dot > 0 ? dot : T.edit.value.length); } }
  }
  host.addEventListener('scroll', draw, { passive: true });
  new ResizeObserver(draw).observe(host);

  const indexOf = p => T.rows.findIndex(r => r.path === p);
  function scrollTo(i) {
    if (i < 0) return;
    const top = i * ROW, h = host.clientHeight;
    if (top < host.scrollTop) host.scrollTop = top; else if (top + ROW > host.scrollTop + h) host.scrollTop = top + ROW - h;
  }

  // ---------------------------------------------------------------- actions
  async function toggle(dir, want) {
    const open = want == null ? !T.open.has(dir) : want;
    if (open) { T.open.add(dir); draw(); await load(dir); } else T.open.delete(dir);
    draw(); on.changed && on.changed();
  }
  function select(path, { add = false, range = false } = {}) {
    if (range && T.anchor) {
      const a = indexOf(T.anchor), b = indexOf(path);
      if (a >= 0 && b >= 0) { T.sel = new Set(T.rows.slice(Math.min(a, b), Math.max(a, b) + 1).map(r => r.path)); T.cursor = path; draw(); return; }
    }
    if (add) { if (T.sel.has(path)) T.sel.delete(path); else T.sel.add(path); } else T.sel = new Set([path]);
    T.cursor = path; T.anchor = path; draw();
  }
  /** Show a file in the tree: open the folders above it, select it and scroll to it. */
  async function reveal(path, { select: sel = true, quiet = false } = {}) {
    T.active = path;
    const top = rootOf(path);
    if (!top || path === top) { draw(); return false; }
    const parts = L.relPath(top, path).split('/'); parts.pop();
    let dir = top;
    T.open.add(dir);
    await load(dir);
    for (const p of parts) { dir = L.joinPath(dir, p); T.open.add(dir); await load(dir); }
    if (sel) { T.sel = new Set([path]); T.cursor = path; T.anchor = path; }
    build();
    if (!quiet || sel) scrollTo(indexOf(path));
    draw(); on.changed && on.changed();
    return true;
  }
  /** Reload folders: those holding the given paths, or (null) every folder that is loaded. */
  async function refresh(paths) {
    if (!T.root) return;
    let dirs;
    if (!paths) dirs = [...T.kids.keys()];
    else { const set = new Set(); for (const p of paths) { const d = L.dirName(p); if (T.kids.has(d)) set.add(d); if (T.kids.has(p)) set.add(p); } dirs = [...set]; }
    await Promise.all(dirs.filter(d => T.roots.includes(d) || T.open.has(d)).map(d => load(d, true)));
    // Folders that are closed are forgotten, so they are read again when opened.
    for (const d of dirs) if (!T.roots.includes(d) && !T.open.has(d)) T.kids.delete(d);
    draw();
  }
  async function setRoot(root, expanded, extra = []) {
    T.root = root; T.roots = root ? [root, ...extra.filter(x => x && x !== root)] : []; T.kids = new Map(); T.open = new Set(expanded || []);
    if (T.roots.length > 1) for (const r of T.roots) T.open.add(r); T.sel = new Set(); T.cursor = null; T.git = new Map(); T.dirGit = new Map(); T.untrackedDirs = []; T.edit = null; T.error = null;
    host.scrollTop = 0; draw();
    if (!root) return;
    await Promise.all(T.roots.map(r => load(r)));
    await Promise.all([...T.open].map(d => load(d)));
    draw();
  }
  /** Add or remove a folder next to the project's own. */
  async function setExtra(extra) {
    const was = T.roots;
    T.roots = T.root ? [T.root, ...extra.filter(x => x && x !== T.root)] : [];
    for (const r of T.roots) if (!was.includes(r) || was.length === 1) T.open.add(r);
    await Promise.all(T.roots.map(r => load(r)));
    draw(); on.changed && on.changed();
  }

  // ---------------------------------------------------------------- naming (new, rename)
  function startNew(parent, dir) {
    parent = parent || T.root; if (!parent) return;
    T.open.add(parent);
    T.edit = { mode: dir ? 'dir' : 'file', parent, value: '', fresh: true, dir };
    load(parent).then(() => { build(); scrollTo(T.rows.findIndex(r => r.editNew)); draw(); });
    draw();
  }
  function startRename(path) {
    const r = T.rows.find(x => x.path === path); if (!r || r.isRoot) return;
    T.edit = { mode: 'rename', path, parent: L.dirName(path), value: r.name, fresh: true, dir: r.dir };
    draw();
  }
  async function commitEdit() {
    const e = T.edit; if (!e) return;
    const inp = body.querySelector('.tedit'), name = (inp ? inp.value : e.value).trim();
    T.edit = null;
    if (!name || (e.mode === 'rename' && name === L.baseName(e.path))) { draw(); host.focus(); return; }
    try {
      if (e.mode === 'rename') {
        const to = L.joinPath(e.parent, name);
        // The view renames it, with the references to it (imports) updated where a language server knows them.
        const done = await on.rename(e.path, to);
        await load(e.parent, true); if (done && done[0]) select(done[0].to);
      } else {
        // "a/b/c.js" makes the folders on the way.
        const target = L.joinPath(e.parent, name.replace(/^[\\/]+/, ''));
        const r = await postJSON('/api/code/create', { path: target, dir: e.mode === 'dir' });
        await load(e.parent, true);
        await reveal(r.path);
        if (e.mode === 'file') on.open(r.path, { preview: false });
      }
    } catch (err) { toast(err.message, { ms: 5000 }); }
    draw(); if (e.mode !== 'file') host.focus();
  }
  function cancelEdit() { if (!T.edit) return; T.edit = null; draw(); host.focus(); }

  // ---------------------------------------------------------------- pointer
  const rowAt = el => { const d = el.closest && el.closest('.trow'); return d ? T.rows[+d.dataset.i] : null; };
  body.addEventListener('click', e => {
    if (e.target.closest('.tedit')) return;
    const r = rowAt(e.target); if (!r || r.editNew) return;
    if (T.edit) commitEdit();
    const multi = e.metaKey || e.ctrlKey;
    select(r.path, { add: multi, range: e.shiftKey });
    if (multi || e.shiftKey) return;
    if (r.dir) toggle(r.path); else on.open(r.path, { preview: true });
  });
  body.addEventListener('dblclick', e => { const r = rowAt(e.target); if (r && !r.dir && !r.editNew && !e.target.closest('.tedit')) on.open(r.path, { preview: false }); });
  body.addEventListener('auxclick', e => { const r = rowAt(e.target); if (r && !r.dir && e.button === 1) { e.preventDefault(); on.open(r.path, { preview: false, background: true }); } });
  host.addEventListener('contextmenu', e => {
    if (e.target.closest('.tedit')) return;
    e.preventDefault(); e.stopPropagation();
    const r = rowAt(e.target);
    if (r && !T.sel.has(r.path)) select(r.path);
    if (!r) { T.sel = new Set(); draw(); }
    on.menu(e, r || null, r ? [...T.sel] : []);
  });
  // Dragging a file into the message box drops a reference to it.
  body.addEventListener('dragstart', e => {
    const r = rowAt(e.target); if (!r) return;
    const paths = T.sel.has(r.path) ? [...T.sel] : [r.path];
    e.dataTransfer.setData('text/plain', paths.map(p => on.mention ? on.mention(p) : p).join(' '));
    e.dataTransfer.setData('application/x-prompter-paths', JSON.stringify(paths));
    e.dataTransfer.effectAllowed = 'copyMove';
  });
  // Dropping tree rows on a folder moves them there.
  let dropRow = null;
  const dropDir = e => { if (![...e.dataTransfer.types].includes('application/x-prompter-paths')) return null; const r = rowAt(e.target); return r ? (r.dir ? r.path : L.dirName(r.path)) : T.root; };
  const markDrop = dir => { if (dropRow === dir) return; dropRow = dir; for (const el of body.querySelectorAll('.trow.drop')) el.classList.remove('drop'); if (dir) { const i = indexOf(dir); const el = i >= 0 && body.querySelector(`.trow[data-i="${i}"]`); if (el) el.classList.add('drop'); } };
  host.addEventListener('dragover', e => { const d = dropDir(e); if (!d) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; markDrop(d); });
  host.addEventListener('dragleave', e => { if (!host.contains(e.relatedTarget)) markDrop(null); });
  host.addEventListener('drop', e => {
    const d = dropDir(e); markDrop(null); if (!d) return;
    e.preventDefault();
    let paths = []; try { paths = JSON.parse(e.dataTransfer.getData('application/x-prompter-paths')); } catch {}
    if (paths.length && on.move) on.move(paths, d);
  });
  body.addEventListener('keydown', e => {
    if (!e.target.classList.contains('tedit')) return;
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); commitEdit(); } else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
  });
  body.addEventListener('focusout', e => { if (e.target.classList.contains('tedit') && T.edit) setTimeout(() => { if (T.edit && !body.querySelector('.tedit:focus')) commitEdit(); }, 120); });

  // ---------------------------------------------------------------- keyboard
  let typed = '', typedAt = 0, peekT = 0;
  // Moving through the tree with the arrow keys shows each file as it is reached (a setting).
  function peek() {
    clearTimeout(peekT);
    if (!on.browse || !on.browse()) return;
    peekT = setTimeout(() => { const r = T.rows.find(x => x.path === T.cursor); if (r && !r.dir && T.sel.size === 1) on.open(r.path, { preview: true, keepFocus: true }); }, 140);
  }
  host.addEventListener('keydown', e => {
    if (e.target.classList.contains('tedit')) return;
    const i = Math.max(0, indexOf(T.cursor)), r = T.rows[i];
    const go = j => { j = Math.max(0, Math.min(T.rows.length - 1, j)); const x = T.rows[j]; if (x) { select(x.path, { range: e.shiftKey }); scrollTo(j); } };
    const mod = e.metaKey || e.ctrlKey;
    let used = true;
    if (e.key === 'ArrowDown') { go(T.cursor == null ? 0 : i + 1); peek(); }
    else if (e.key === 'ArrowUp') { go(i - 1); peek(); }
    else if (e.key === 'PageDown') go(i + Math.floor(host.clientHeight / ROW));
    else if (e.key === 'PageUp') go(i - Math.floor(host.clientHeight / ROW));
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(T.rows.length - 1);
    else if (e.key === 'ArrowRight' && r) { if (r.dir && !T.open.has(r.path)) toggle(r.path, true); else if (r.dir) go(i + 1); }
    else if (e.key === 'ArrowLeft' && r) {
      if (r.dir && T.open.has(r.path)) toggle(r.path, false);
      else { const p = L.dirName(r.path), j = indexOf(p); if (j >= 0) go(j); }
    }
    else if (e.key === 'Enter' && r && !mod) { if (r.dir) toggle(r.path); else { on.open(r.path, { preview: false }); } }
    else if (e.key === ' ' && r && !r.dir) on.open(r.path, { preview: true, keepFocus: true });
    else if ((e.key === 'F2' || (e.key === 'F6' && e.shiftKey)) && r) startRename(r.path);
    else if ((e.key === 'Delete' || (e.key === 'Backspace' && mod)) && T.sel.size) on.remove && on.remove([...T.sel].filter(p => !T.roots.includes(p)));
    else if (e.key === 'Escape') { if (T.sel.size > 1) { T.sel = new Set(T.cursor ? [T.cursor] : []); draw(); } else on.focusEditor && on.focusEditor(); }
    else if (mod && e.key.toLowerCase() === 'a') { T.sel = new Set(T.rows.map(x => x.path)); draw(); }
    else if (e.key.length === 1 && !mod && !e.altKey && e.key !== ' ') {
      // Typing selects the next name that starts with (else contains) what was typed.
      const now = Date.now(); typed = now - typedAt > 900 ? e.key : typed + e.key; typedAt = now;
      const q = typed.toLowerCase(), n = T.rows.length;
      const from = typed.length === 1 ? i + 1 : i;
      let hit = -1;
      for (let k = 0; k < n && hit < 0; k++) { const j = (from + k) % n; if (T.rows[j].name.toLowerCase().startsWith(q)) hit = j; }
      for (let k = 0; k < n && hit < 0; k++) { const j = (from + k) % n; if (T.rows[j].name.toLowerCase().includes(q)) hit = j; }
      if (hit >= 0) { select(T.rows[hit].path); scrollTo(hit); }
    } else used = false;
    if (used) { e.preventDefault(); e.stopPropagation(); }
  });

  return {
    setRoot, setExtra, rootOf, roots: () => T.roots.slice(), refresh, setGit, reveal, toggle, select, startNew, startRename, draw,
    get root() { return T.root; }, expanded: () => [...T.open], selection: () => [...T.sel], cursor: () => T.cursor,
    row: p => T.rows.find(r => r.path === p) || null, statusOf: p => T.git.get(p) || null,
    collapseAll() { T.open = new Set(); draw(); on.changed && on.changed(); },
    setActive(p) { if (T.active !== p) { T.active = p; draw(); } },
    focus() { host.focus({ preventScroll: true }); if (!T.cursor && T.rows[0]) select(T.active && indexOf(T.active) >= 0 ? T.active : T.rows[0].path); },
  };
}
