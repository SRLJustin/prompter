// Resizable sidebars: the session list on the left and the right sidebar, which hosts the
// browser pane (desktop app) and, when no pane is open there, a session details panel.
// Widths and the right sidebar's open state are saved in Prompter's prefs (server-side), with a
// copy in localStorage so a reload draws the right widths before /api/prefs answers.
//
// The pure helpers (RLogic) are shared with the unit tests; the DOM part runs only in a page.
// Uses globals from app.js: $, $$, esc, store, getJSON, postJSON, toast, S, CFG, tilde.
'use strict';

var RLogic = (() => {
  const LEFT = { def: 216, min: 200, maxFrac: 0.5 };
  const RIGHT = { def: 440, min: 260, maxFrac: 0.7 };
  const MAIN_MIN = 360; // the chat column keeps at least this much when both sidebars are wide
  const STEP = 16, BIG_STEP = 64; // arrow keys; Shift+arrow

  /** Clamp a width to [min, max]; max never drops below min. Non-numbers give `fallback`. */
  function clampWidth(px, min, max, fallback) {
    const n = Number(px);
    if (px == null || px === '' || !Number.isFinite(n)) return fallback;
    return Math.round(Math.max(min, Math.min(n, Math.max(min, max))));
  }
  /** Bounds for one side given the window width and the other sidebar's current width (0 if hidden). */
  function bounds(side, vw, other = 0) {
    const c = side === 'left' ? LEFT : RIGHT;
    return { min: c.min, max: Math.round(Math.min(vw * c.maxFrac, vw - other - MAIN_MIN)), def: c.def };
  }
  function clampSide(side, px, vw, other) {
    const b = bounds(side, vw, other);
    return clampWidth(px, b.min, b.max, clampWidth(b.def, b.min, b.max, b.min));
  }
  /**
   * Width after an arrow key on a sidebar's handle. Right arrow moves the divider right, which
   * widens the left sidebar and narrows the right one. Returns null for other keys.
   */
  function keyWidth(side, width, key, shift) {
    const d = shift ? BIG_STEP : STEP;
    if (key === 'ArrowRight') return width + (side === 'left' ? d : -d);
    if (key === 'ArrowLeft') return width + (side === 'left' ? -d : d);
    return null;
  }
  /** Whether the right sidebar starts open: the "by default" setting wins over the last state. */
  function initialRightOpen(prefs) {
    const p = prefs || {};
    if (p.rightSidebar === 'show') return true;
    if (p.rightSidebar === 'hide') return false;
    return !!p.rightOpen;
  }
  /** Prefs body for a saved width: the default (or nothing) clears it so the default can change later. */
  function widthPatch(side, px) {
    const key = side === 'left' ? 'sideWidth' : 'rightWidth';
    const def = side === 'left' ? LEFT.def : RIGHT.def;
    return { [key]: px == null || Math.round(px) === def ? null : Math.round(px) };
  }

  return { LEFT, RIGHT, MAIN_MIN, clampWidth, bounds, clampSide, keyWidth, initialRightOpen, widthPatch };
})();
if (typeof module !== 'undefined') module.exports = RLogic;

if (typeof document !== 'undefined') (() => {
  const R = RLogic;
  const root = document.documentElement, body = document.body;
  const CACHE = 'prompter.sidebars';
  const narrow = () => innerWidth <= 760;
  let prefs = store.get(CACHE, null) || {};
  // Before the right sidebar existed the browser pane kept its own width in localStorage.
  if (prefs.rightWidth == null) { const old = store.get('prompter.browserW', null); if (old) prefs.rightWidth = old; }

  const W = { left: R.LEFT.def, right: R.RIGHT.def };
  const leftShown = () => !narrow() && !body.classList.contains('collapsed');
  const rightShown = () => !narrow() && (body.classList.contains('rightopen') || body.classList.contains('browseropen'));
  const otherOf = side => (side === 'left' ? (rightShown() ? W.right : 0) : (leftShown() ? W.left : 0));

  function apply(side, px) {
    W[side] = R.clampSide(side, px, innerWidth, otherOf(side));
    root.style.setProperty(side === 'left' ? '--sideW' : '--rightW', W[side] + 'px');
    const h = $(side === 'left' ? '#sideSizer' : '#rightSizer');
    if (h) { const b = R.bounds(side, innerWidth, otherOf(side)); h.setAttribute('aria-valuenow', W[side]); h.setAttribute('aria-valuemin', b.min); h.setAttribute('aria-valuemax', Math.max(b.min, b.max)); }
    return W[side];
  }
  function applyAll() {
    apply('left', prefs.sideWidth ?? R.LEFT.def);
    apply('right', prefs.rightWidth ?? R.RIGHT.def);
  }

  // ------------------------------------------------------------- saving
  function cache() { store.set(CACHE, { sideWidth: prefs.sideWidth ?? null, rightWidth: prefs.rightWidth ?? null, rightOpen: !!prefs.rightOpen, rightSidebar: prefs.rightSidebar || 'last' }); }
  let pending = {}, saveTimer = null;
  function save(patch, now) {
    Object.assign(prefs, patch); Object.assign(pending, patch); cache();
    clearTimeout(saveTimer);
    const send = () => {
      const body = pending; pending = {};
      postJSON('/api/prefs', body).then(p => { if (typeof S !== 'undefined') S.prefs = p; }).catch(err => toast(err.message));
    };
    if (now) send(); else saveTimer = setTimeout(send, 400);
  }
  const saveWidth = side => save(R.widthPatch(side, W[side]));
  const afterResize = () => { if (typeof S !== 'undefined' && S.doFit) requestAnimationFrame(() => S.doFit()); };

  // ------------------------------------------------------------- handles
  // Pointer drag (the handle keeps the pointer while dragging), arrow keys when focused, and
  // double-click to go back to the default width.
  function sizer(handle, side) {
    handle.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      const x0 = e.clientX, w0 = W[side];
      handle.classList.add('drag');
      body.classList.add('resizing', 'rv');
      const move = ev => { apply(side, w0 + (side === 'left' ? ev.clientX - x0 : x0 - ev.clientX)); };
      const up = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        handle.removeEventListener('lostpointercapture', up);
        handle.classList.remove('drag');
        body.classList.remove('resizing', 'rv');
        if (W[side] !== w0) { saveWidth(side); afterResize(); }
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
      handle.addEventListener('lostpointercapture', up);
    });
    handle.addEventListener('dblclick', () => { apply(side, side === 'left' ? R.LEFT.def : R.RIGHT.def); saveWidth(side); afterResize(); });
    handle.addEventListener('keydown', e => {
      const w = R.keyWidth(side, W[side], e.key, e.shiftKey);
      if (w == null) return;
      e.preventDefault();
      apply(side, w); saveWidth(side); afterResize();
    });
  }
  sizer($('#sideSizer'), 'left');
  sizer($('#rightSizer'), 'right');

  // ------------------------------------------------------------- right sidebar
  function setRightOpen(open, persist = true) {
    body.classList.toggle('rightopen', open);
    $('#rightToggle').classList.toggle('on', rightShown());
    $('#rightToggle').setAttribute('aria-pressed', rightShown() ? 'true' : 'false');
    apply('right', W.right); apply('left', W.left);
    if (persist) save({ rightOpen: open }, true);
    renderDetails();
    afterResize();
  }
  // The toggle hides everything in the right sidebar (the browser pane too); showing it again
  // brings back the details panel.
  function toggleRight() {
    if (narrow() || window.SPLIT) return;
    if (rightShown()) {
      if (body.classList.contains('browseropen') && window.Panes) Panes.browser.hide();
      setRightOpen(false);
    } else setRightOpen(true);
  }
  // The browser pane opening or closing changes what the toggle shows and the space left over.
  new MutationObserver(() => {
    $('#rightToggle').classList.toggle('on', rightShown());
    apply('right', W.right); apply('left', W.left);
    renderDetails();
  }).observe(body, { attributes: true, attributeFilter: ['class'] });

  // ------------------------------------------------------------- session details
  // Mirrors the composer's pills (folder, model, instructions, cost, context), so it needs no
  // hooks in app.js: it redraws when those change.
  const text = sel => { const el = $(sel); return el && el.style.display !== 'none' ? el.textContent.trim() : ''; };
  const tip = sel => { const el = $(sel); return el && el.style.display !== 'none' ? (el.title || '').trim() : ''; };
  let detailsQueued = false;
  function renderDetails() {
    if (detailsQueued) return;
    detailsQueued = true;
    requestAnimationFrame(() => {
      detailsQueued = false;
      if (!body.classList.contains('rightopen') || body.classList.contains('browseropen')) return;
      const cur = typeof S !== 'undefined' ? S : {};
      const sess = cur.current ? (cur.sessions || []).find(s => s.id === cur.current) : null;
      const cwd = cur.current ? cur.cwd : (typeof CFG !== 'undefined' ? CFG.newCwd : '');
      const folder = cwd && cwd !== '__nofolder' ? cwd : '';
      const instr = text('#instrLabel').replace(/^Instructions:\s*/, '');
      const rows = [
        ['Session', sess ? (sess.title || sess.summary || sess.id) : 'New session'],
        ['Folder', folder ? (typeof tilde === 'function' ? tilde(folder) : folder) : 'No folder'],
        ['Model', text('#modelLabel') || 'CLI default'],
        ['Instructions', instr || 'Default'],
        ['Cost', tip('#costBtn') || text('#costBtn') || '-'],
        ['Context', tip('#ctxBtn') || '-'],
      ];
      $('#infoBody').innerHTML = `<dl class="dlist">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd title="${esc(v)}">${esc(v)}</dd>`).join('')}</dl>`;
    });
  }
  const watch = new MutationObserver(renderDetails);
  for (const sel of ['#folderLabel', '#modelLabel', '#instrLabel', '#costBtn', '#ctxBtn', '#heroSub']) {
    const el = $(sel); if (el) watch.observe(el, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['title', 'style'] });
  }
  window.addEventListener('hashchange', renderDetails);

  // ------------------------------------------------------------- settings row
  // Settings > Prompter shows this row (app.js renderSettings calls settingsRow).
  function settingsRow() {
    const v = prefs.rightSidebar || 'last';
    return `<div class="sgrid" style="margin-bottom:10px"><label>Right sidebar</label><div style="display:flex;gap:8px;align-items:center"><select class="fi" id="rightDefault" style="max-width:240px">${[['last', 'Remember last state'], ['show', 'Show by default'], ['hide', 'Hide by default']].map(([k, t]) => `<option value="${k}" ${v === k ? 'selected' : ''}>${t}</option>`).join('')}</select><span class="note">Ctrl+Alt+B shows or hides it</span></div></div>`;
  }
  document.addEventListener('change', e => {
    if (e.target.id !== 'rightDefault') return;
    save({ rightSidebar: e.target.value }, true);
    toast(e.target.value === 'last' ? 'The right sidebar opens as you left it' : `The right sidebar is ${e.target.value === 'show' ? 'shown' : 'hidden'} when Prompter opens`);
  });

  // ------------------------------------------------------------- startup
  $('#rightToggle').onclick = toggleRight;
  $('#infoClose').onclick = () => setRightOpen(false);
  document.addEventListener('keydown', e => {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod || !e.altKey || e.shiftKey || e.code !== 'KeyB') return;
    if (e.target && e.target.closest && e.target.closest('.xterm')) return;
    e.preventDefault(); toggleRight();
  });
  if (window.prompter && window.prompter.onCommand) window.prompter.onCommand(name => { if (name === 'toggle-right-sidebar') toggleRight(); });
  window.addEventListener('resize', () => { apply('left', W.left); apply('right', W.right); });

  applyAll();
  setRightOpen(R.initialRightOpen(prefs), false);
  getJSON('/api/prefs').then(p => {
    prefs = { ...prefs, sideWidth: p.sideWidth ?? null, rightWidth: p.rightWidth ?? prefs.rightWidth ?? null, rightOpen: !!p.rightOpen, rightSidebar: p.rightSidebar || 'last' };
    cache(); applyAll();
    setRightOpen(R.initialRightOpen(prefs), false);
  }).catch(() => {});

  window.Resize = { settingsRow, toggleRight, setRightOpen, widths: () => ({ ...W }) };
})();

// Measure the floating pane toggles so layouts can keep clear of them (--pane-toggles-w).
(() => {
  if (typeof document === 'undefined') return;
  const el = document.getElementById('paneToggles');
  if (!el || !window.ResizeObserver) return;
  new ResizeObserver(() => document.documentElement.style.setProperty('--pane-toggles-w', el.offsetWidth + 'px')).observe(el);
})();
