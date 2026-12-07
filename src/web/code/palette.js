// The Code view's search popup, after JetBrains' Search Everywhere: one box that finds files by
// name (Go to File, "name:line" jumps to a line), lists the recent files, searches the text of
// the whole project (Find in Files, results arrive as they are found) and switches projects.
// Uses helpers from app.js ($, esc, icon, getJSON, openStream, tilde) and CodeLogic.
'use strict';

/**
 * @param {Object} o.on  { roots(): string[] (the project's folders), rel(path), open(path, { line, col, endCol, preview }), reveal(path), recent(): string[],
 *                         projects(): [{ path, name, note }], pickProject(path), openFolder(), selection(): string }
 */
function CodePalette({ on }) {
  const L = CodeLogic, enc = encodeURIComponent;
  const MODES = { files: 'Files', text: 'Find in Files', recent: 'Recent Files', projects: 'Projects' };
  const P = { mode: 'files', items: [], sel: 0, open: false, stream: null, timer: 0, seq: 0, opts: store.get('prompter.code.find', { matchCase: false, wholeWord: false, regex: false, include: '', exclude: '' }), note: '', prevFocus: null };

  const el = document.createElement('div');
  el.id = 'codePal'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', 'Search');
  el.innerHTML = `<div class="cpal-box">
    <div class="cpal-tabs" role="tablist">${Object.entries(MODES).map(([k, v]) => `<button type="button" role="tab" data-mode="${k}">${v}</button>`).join('')}<span class="sp"></span><span class="cpal-note" id="cpalNote"></span></div>
    <div class="cpal-in"><svg class="i" viewBox="0 0 24 24">${IC.search}</svg><input id="cpalInput" spellcheck="false" autocomplete="off">
      <span class="cpal-opts"><button type="button" data-opt="matchCase" title="Match case">Cc</button><button type="button" data-opt="wholeWord" title="Whole words">W</button><button type="button" data-opt="regex" title="Regular expression">.*</button></span></div>
    <div class="cpal-masks"><label>Files <input id="cpalInclude" placeholder="*.js, src/" spellcheck="false" autocomplete="off"></label><label>Not in <input id="cpalExclude" placeholder="*.min.js, dist/" spellcheck="false" autocomplete="off"></label></div>
    <div class="cpal-list" id="cpalList" role="listbox"></div>
    <div class="cpal-foot" id="cpalFoot"></div>
  </div>`;
  document.body.appendChild(el);
  const $in = el.querySelector('#cpalInput'), $list = el.querySelector('#cpalList'), $foot = el.querySelector('#cpalFoot'), $note = el.querySelector('#cpalNote');
  const $inc = el.querySelector('#cpalInclude'), $exc = el.querySelector('#cpalExclude');

  const rel = p => on.rel(p);
  const fileIcon = name => { const b = L.badge(name); return b.text ? `<span class="fic fic-${b.tone}">${esc(b.text)}</span>` : `<svg class="i tfile" viewBox="0 0 24 24">${IC.file}</svg>`; };
  const fileItem = (path, extra = {}) => { const r = rel(path), dir = L.dirName(r); return { kind: 'file', path, icon: fileIcon(L.baseName(path)), title: L.baseName(path), sub: dir && dir !== '/' ? dir : '', ...extra }; };

  // ---------------------------------------------------------------- drawing
  const MAX_ROWS = 600;
  function draw() {
    el.querySelectorAll('.cpal-tabs [data-mode]').forEach(b => { b.classList.toggle('on', b.dataset.mode === P.mode); b.setAttribute('aria-selected', b.dataset.mode === P.mode); });
    el.classList.toggle('text', P.mode === 'text');
    el.querySelectorAll('[data-opt]').forEach(b => b.classList.toggle('on', !!P.opts[b.dataset.opt]));
    const rows = P.items.slice(0, MAX_ROWS);
    $list.innerHTML = rows.length ? rows.map((it, i) => (it.kind === 'head'
      ? `<div class="cpal-head">${it.icon || ''}<b>${esc(it.title)}</b><small>${esc(it.sub || '')}</small><span class="sp"></span><span class="cnt">${it.count}</span></div>`
      : `<div class="cpal-row${i === P.sel ? ' sel' : ''}${it.kind === 'match' ? ' match' : ''}" role="option" data-i="${i}" aria-selected="${i === P.sel}">${it.icon || ''}${it.kind === 'match' ? `<span class="ln">${it.line}</span><code>${it.html}</code>` : `<b>${esc(it.title)}</b><small>${esc(it.sub || '')}</small>`}${it.right ? `<span class="sp"></span><span class="right">${esc(it.right)}</span>` : ''}</div>`)).join('')
      + (P.items.length > MAX_ROWS ? `<div class="cpal-more">${P.items.length - MAX_ROWS} more: narrow the search</div>` : '')
      : `<div class="cpal-empty">${esc(P.empty || '')}</div>`;
    $note.textContent = P.note || '';
    $foot.innerHTML = P.mode === 'text' ? '<span><kbd>Enter</kbd> open</span><span><kbd>Tab</kbd> file masks</span><span><kbd>Esc</kbd> close</span>'
      : P.mode === 'files' ? '<span><kbd>Enter</kbd> open</span><span>name<b>:42</b> opens at a line</span><span><kbd>Tab</kbd> next list</span>' : '<span><kbd>Enter</kbd> open</span><span><kbd>Tab</kbd> next list</span>';
    const s = $list.querySelector('.sel'); if (s) s.scrollIntoView({ block: 'nearest' });
  }
  const selectable = i => P.items[i] && P.items[i].kind !== 'head';
  function move(d) {
    const n = Math.min(P.items.length, MAX_ROWS); if (!n) return;
    let i = P.sel;
    for (let k = 0; k < n; k++) { i = (i + d + n) % n; if (selectable(i)) break; }
    const rows = $list.querySelectorAll('.cpal-row');
    P.sel = i;
    for (const r of rows) { const on2 = +r.dataset.i === i; r.classList.toggle('sel', on2); r.setAttribute('aria-selected', on2); if (on2) r.scrollIntoView({ block: 'nearest' }); }
  }
  function firstSel() { P.sel = 0; while (P.sel < P.items.length && !selectable(P.sel)) P.sel++; }

  // ---------------------------------------------------------------- the lists
  function stopSearch() { clearTimeout(P.timer); for (const s of P.streams || []) { try { s.close(); } catch {} } P.streams = []; }
  async function update() {
    stopSearch();
    const seq = ++P.seq, raw = $in.value, roots = on.roots();
    P.note = '';
    if (P.mode === 'recent') {
      const q = raw.trim().toLowerCase();
      P.items = on.recent().filter(p => !q || rel(p).toLowerCase().includes(q)).map(p => fileItem(p));
      P.empty = q ? 'No recent file matches.' : 'No files opened yet.';
      // Like the IDE's switcher: the file before this one is preselected.
      P.sel = !q && P.items.length > 1 && P.fresh ? 1 : 0; P.fresh = false;
      return draw();
    }
    if (P.mode === 'projects') {
      const q = raw.trim().toLowerCase();
      P.items = on.projects().filter(p => !q || p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q))
        .map(p => ({ kind: 'project', path: p.path, icon: `<svg class="i" viewBox="0 0 24 24">${IC.folder}</svg>`, title: p.name, sub: tilde(p.path), right: p.note || '' }));
      P.items.push({ kind: 'folder', icon: `<svg class="i" viewBox="0 0 24 24">${IC.plus}</svg>`, title: 'Open a folder...', sub: '' });
      P.empty = ''; firstSel(); return draw();
    }
    if (!roots.length) { P.items = []; P.empty = 'Open a project folder first.'; return draw(); }
    if (P.mode === 'files') {
      const m = /^(.*?)(?::(\d+))?(?::(\d+))?$/.exec(raw.trim()), q = m ? m[1] : raw.trim(), line = m && m[2] ? +m[2] : null, col = m && m[3] ? +m[3] : null;
      if (!q) { P.items = on.recent().slice(0, 30).map(p => fileItem(p, { line, col })); P.empty = 'Type a file name.'; P.note = P.items.length ? 'Recent files' : ''; firstSel(); return draw(); }
      const ask = async again => {
        // Every folder of the project is asked; the answers are dealt out in turn, best first.
        const per = await Promise.all(roots.map(root => getJSON(`/api/files/search?cwd=${enc(root)}&q=${enc(q)}`).then(x => ({ root, items: x.items || [], more: x.more }), () => ({ root, items: [], more: false }))));
        if (seq !== P.seq) return;
        const r = { items: [], more: per.some(x => x.more) };
        for (let i = 0; per.some(x => i < x.items.length) && r.items.length < 60; i++) for (const x of per) if (i < x.items.length) r.items.push({ ...x.items[i], root: x.root });
        // A file named exactly as typed comes first, whichever folder it is in.
        const exact = it => (L.baseName(it.path.replace(/\/$/, '')).toLowerCase() === q.toLowerCase() ? 0 : 1);
        r.items = r.items.map((it, i) => [it, i]).sort((a, b) => exact(a[0]) - exact(b[0]) || a[1] - b[1]).map(x => x[0]);
        P.items = r.items.map(({ root, ...it }) => (it.dir
          ? { kind: 'dir', path: L.joinPath(root, it.path.replace(/\/$/, '')), icon: `<svg class="i tfolder" viewBox="0 0 24 24">${IC.folder}</svg>`, title: L.baseName(it.path) + '/', sub: L.dirName(it.path.replace(/\/$/, '')) }
          : fileItem(L.joinPath(root, it.path), { line, col })));
        P.empty = r.more ? 'Indexing the project...' : 'No file matches.';
        firstSel(); draw();
        if (r.more && again < 6) P.timer = setTimeout(() => { if (seq === P.seq) ask(again + 1); }, 200 << again);
      };
      return ask(0);
    }
    // Find in Files.
    const q = raw;
    if (q.length < 2) { P.items = []; P.empty = q ? 'Type at least two characters.' : 'Search the text of every file in the project.'; return draw(); }
    P.timer = setTimeout(() => {
      if (seq !== P.seq) return;
      P.items = []; P.empty = 'Searching...'; P.sel = 0; draw();
      const o = P.opts, groups = new Map();
      let total = 0, drawT = 0, left = roots.length;
      const sum = { count: 0, truncated: false, error: '' };
      for (const root of roots) {
      const s = openStream(`/api/code/search?root=${enc(root)}&q=${enc(q)}&case=${o.matchCase ? 1 : 0}&word=${o.wholeWord ? 1 : 0}&regex=${o.regex ? 1 : 0}&include=${enc(o.include || '')}&exclude=${enc(o.exclude || '')}&max=3000`);
      P.streams.push(s);
      const later = () => { if (!drawT) drawT = setTimeout(() => { drawT = 0; if (seq === P.seq) { const keep = P.items[P.sel]; rebuild(); const i = keep ? P.items.indexOf(keep) : -1; if (i >= 0) P.sel = i; else firstSel(); draw(); } }, 60); };
      const rebuild = () => { const out = []; for (const g of groups.values()) { g.head.count = g.rows.length; out.push(g.head, ...g.rows); } P.items = out; };
      s.onmessage = e => {
        if (seq !== P.seq) return;
        let ev; try { ev = JSON.parse(e.data); } catch { return; }
        if (ev.matches) {
          for (const m of ev.matches) {
            let g = groups.get(m.file);
            if (!g) { const r = rel(m.file), dir = L.dirName(r); g = { head: { kind: 'head', icon: fileIcon(L.baseName(m.file)), title: L.baseName(m.file), sub: dir && dir !== '/' ? dir : '', count: 0 }, rows: [] }; groups.set(m.file, g); }
            // The line with its matches marked, leading space dropped.
            const lead = m.text.length - m.text.trimStart().length;
            let html = '', at = lead;
            for (const [a, b] of m.ranges) { if (a < at) continue; html += esc(m.text.slice(at, a)) + '<mark>' + esc(m.text.slice(a, b)) + '</mark>'; at = b; }
            html += esc(m.text.slice(at));
            g.rows.push({ kind: 'match', path: m.file, line: m.line, col: m.col, endCol: m.ranges[0] ? m.ranges[0][1] + 1 : null, html });
            total++;
          }
          P.note = `${total} match${total === 1 ? '' : 'es'} in ${groups.size} file${groups.size === 1 ? '' : 's'}...`;
          later();
        } else if (ev.done) {
          sum.count += ev.count || 0; sum.truncated = sum.truncated || !!ev.truncated; sum.error = sum.error || ev.error || '';
          if (--left > 0) return later();
          P.note = sum.error && !sum.count ? sum.error : `${sum.count}${sum.truncated ? '+' : ''} match${sum.count === 1 ? '' : 'es'} in ${groups.size} file${groups.size === 1 ? '' : 's'}`;
          P.empty = sum.error || 'Nothing found.';
          later();
        }
      };
      }
    }, 140);
  }

  // ---------------------------------------------------------------- opening and closing
  function open(mode = 'files', { query = null } = {}) {
    if (!P.open) P.prevFocus = document.activeElement;
    P.open = true; P.mode = MODES[mode] ? mode : 'files'; P.fresh = true;
    el.classList.add('on');
    $inc.value = P.opts.include || ''; $exc.value = P.opts.exclude || '';
    $in.placeholder = P.mode === 'files' ? 'File name (name:line)' : P.mode === 'text' ? 'Text to find in the project' : P.mode === 'recent' ? 'Recent files' : 'Project';
    if (query != null) $in.value = query;
    else if (P.mode === 'text') { const s = on.selection ? on.selection() : ''; if (s && !/\n/.test(s) && s.length < 200) $in.value = s; else $in.value = P.lastText || ''; }
    else $in.value = '';
    $in.focus(); $in.select();
    update();
  }
  function close({ refocus = true } = {}) {
    if (!P.open) return;
    P.open = false; stopSearch(); P.seq++;
    if (P.mode === 'text') P.lastText = $in.value;
    el.classList.remove('on');
    const f = P.prevFocus; P.prevFocus = null;
    if (refocus && f && f.isConnected && f.focus) f.focus({ preventScroll: true });
  }
  function choose(i = P.sel, ev = {}) {
    const it = P.items[i]; if (!it || it.kind === 'head') return;
    const mode = P.mode;
    if (it.kind === 'project') { close({ refocus: false }); on.pickProject(it.path); return; }
    if (it.kind === 'folder') { close({ refocus: false }); on.openFolder(); return; }
    if (it.kind === 'dir') { close({ refocus: false }); on.reveal(it.path); return; }
    // Find in Files stays open with Ctrl/Cmd+Enter, to walk through several results.
    const stay = mode === 'text' && (ev.metaKey || ev.ctrlKey);
    if (!stay) close({ refocus: false });
    on.open(it.path, { line: it.line || null, col: it.col || null, endCol: it.endCol || null, preview: stay, keepFocus: stay });
  }
  const setMode = m => { P.mode = m; P.fresh = false; open(m, { query: m === 'text' || P.mode === 'text' ? null : $in.value }); };

  el.addEventListener('mousedown', e => { if (e.target === el) { e.preventDefault(); close(); } });
  el.querySelector('.cpal-tabs').addEventListener('click', e => { const b = e.target.closest('[data-mode]'); if (b) { const keep = P.mode !== 'text' && b.dataset.mode !== 'text' ? $in.value : null; open(b.dataset.mode, { query: keep }); } });
  el.querySelector('.cpal-opts').addEventListener('click', e => { const b = e.target.closest('[data-opt]'); if (!b) return; P.opts[b.dataset.opt] = !P.opts[b.dataset.opt]; store.set('prompter.code.find', P.opts); draw(); update(); $in.focus(); });
  for (const [inp, key] of [[$inc, 'include'], [$exc, 'exclude']]) inp.addEventListener('input', () => { P.opts[key] = inp.value; store.set('prompter.code.find', P.opts); update(); });
  $in.addEventListener('input', update);
  $list.addEventListener('click', e => { const r = e.target.closest('.cpal-row'); if (r) choose(+r.dataset.i, e); });
  $list.addEventListener('mousemove', e => { const r = e.target.closest('.cpal-row'); if (r && +r.dataset.i !== P.sel) { const d = +r.dataset.i - P.sel; P.sel = +r.dataset.i - d; move(d); } });
  el.addEventListener('keydown', e => {
    e.stopPropagation();
    const order = Object.keys(MODES);
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'PageDown') { e.preventDefault(); for (let k = 0; k < 10; k++) move(1); }
    else if (e.key === 'PageUp') { e.preventDefault(); for (let k = 0; k < 10; k++) move(-1); }
    else if (e.key === 'Enter') { e.preventDefault(); choose(P.sel, e); }
    else if (e.key === 'Tab' && P.mode === 'text' && !e.shiftKey && e.target === $in) { e.preventDefault(); $inc.focus(); }
    else if (e.key === 'Tab' && P.mode === 'text' && e.target === $exc && !e.shiftKey) { e.preventDefault(); $in.focus(); }
    else if (e.key === 'Tab' && P.mode !== 'text') { e.preventDefault(); const i = order.indexOf(P.mode); const next = order[(i + (e.shiftKey ? order.length - 1 : 1)) % order.length]; open(next, { query: next === 'text' ? null : $in.value }); }
    else if ((e.metaKey || e.ctrlKey) && e.altKey && /^Key[CWX]$/.test(e.code) && P.mode === 'text') { e.preventDefault(); const k = { KeyC: 'matchCase', KeyW: 'wholeWord', KeyX: 'regex' }[e.code]; P.opts[k] = !P.opts[k]; store.set('prompter.code.find', P.opts); draw(); update(); }
  });

  return { open, close, isOpen: () => P.open, mode: () => P.mode, setMode };
}
