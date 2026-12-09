// Context menus: one item model, a registry of per-surface providers, and one DOM renderer
// (reusing #cmenu and the .mi/.msep styles). Electron native menus take over only where the DOM
// can't reach: editable fields (spellcheck, see fieldExtras below), and menus that would sit
// under the browser pane's native view. Spec: docs/CONTEXT-MENUS.md.
//
// Item: { id?, type?: 'normal'|'checkbox'|'radio'|'separator'|'header', label, sub?, icon?,
//   accel?, enabled?, hint?, visible?, checked?, danger?, electronOnly?, confirm?, submenu?, run?(ctx) }
// submenu may be an array or a function returning one (or a promise of one): built lazily.
// Uses helpers from app.js ($, $$, esc, icon, toast, confirmDialog, S, APP).
'use strict';

const CM = (() => {
  const providers = [];
  const desktop = !!window.prompter;
  const isMac = () => (APP ? APP.platform === 'darwin' : /Mac/.test(navigator.platform));
  const LONG_PRESS_MS = 550;
  let st = null; // open menu: { levels: [{ el, items, active }], ctx, invoker, subject, native }

  /**
   * @param {string} name
   * @param {{ match: (target: Element, ev?: object) => Element|null, build: (ctx) => object[],
   *   kind?: 'surface'|'overlay', priority?: number, label?: string|((el) => string) }} p
   * Overlays (link, path, selection) add leading sections; the innermost surface gives the main
   * section and the next enclosing surface becomes a trailing "<label> >" submenu.
   */
  function register(name, p) { providers.push({ name, kind: 'surface', priority: 50, ...p }); }

  // ------------------------------------------------------------------ item model
  function normalize(items) {
    const out = [];
    for (const it of items || []) {
      if (!it || it.visible === false || (it.electronOnly && !desktop)) continue;
      if (Array.isArray(it.submenu)) {
        const sub = normalize(it.submenu);
        if (!sub.some(x => x.type !== 'separator' && x.type !== 'header')) continue;
        out.push({ ...it, submenu: sub });
      } else out.push(it);
    }
    return out.filter((it, i, a) => it.type !== 'separator' || (i > 0 && i < a.length - 1 && a[i - 1].type !== 'separator' && a[i + 1].type !== 'separator'))
      .filter((it, i, a) => it.type !== 'separator' || (a[i - 1] && a[i - 1].type !== 'header'));
  }
  const sep = () => ({ type: 'separator' });
  const actionable = it => it && it.type !== 'separator' && it.type !== 'header';

  /** 'Mod+Shift+C' -> 'Ctrl+Shift+C', or Shift+Cmd+C as symbols on macOS. Display only. */
  function fmtAccel(a) {
    if (!a) return '';
    const parts = String(a).split('+');
    if (!isMac()) return parts.map(p => (p === 'Mod' ? 'Ctrl' : p)).join('+');
    const sym = { Mod: GL.cmd, Shift: GL.shift, Alt: GL.opt, Ctrl: GL.ctrl, Enter: GL.enter, Delete: GL.backspace, Left: GL.left, Right: GL.right, Up: GL.up, Down: GL.down };
    const order = ['Ctrl', 'Alt', 'Shift', 'Mod'];
    const mods = parts.slice(0, -1).sort((x, y) => order.indexOf(x) - order.indexOf(y));
    return mods.map(m => sym[m] || m).join('') + (sym[parts[parts.length - 1]] || parts[parts.length - 1]);
  }

  // ------------------------------------------------------------------ context
  function selectionAt(x, y, source, target) {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const text = sel.toString();
    if (!text.trim()) return null;
    const range = sel.getRangeAt(0);
    let inside = false;
    if (source === 'keyboard') inside = !!(target && (target.contains(range.commonAncestorContainer) || range.intersectsNode(target)));
    else for (const r of range.getClientRects()) if (x >= r.left - 2 && x <= r.right + 2 && y >= r.top - 2 && y <= r.bottom + 2) { inside = true; break; }
    return inside ? { text, inside, range } : null;
  }

  function makeCtx(target, x, y, source) {
    const a = target.closest && target.closest('a[href]');
    const s = S.current ? S.sessions.find(z => z.id === S.current) : null;
    return {
      target, x, y, source,
      selection: selectionAt(x, y, source, target),
      link: a ? { href: a.getAttribute('href'), abs: a.href, text: a.innerText.trim() } : null,
      session: { id: S.current, cwd: S.cwd, running: !!(S.runId || (s && s.running)) },
    };
  }

  /** Build the item list for a target: overlays, the innermost surface, one ancestor submenu. */
  function resolve(target, ctx) {
    const hits = [];
    for (const p of providers) {
      let el = null;
      try { el = p.match(target, ctx); } catch {}
      if (el) hits.push({ p, el });
    }
    if (!hits.length) return null;
    const depth = el => { let d = 0; for (let n = el; n; n = n.parentElement) d++; return d; };
    const overlays = hits.filter(h => h.p.kind === 'overlay').sort((a, b) => (b.p.priority || 0) - (a.p.priority || 0));
    const surfaces = hits.filter(h => h.p.kind === 'surface').sort((a, b) => depth(b.el) - depth(a.el) || (b.p.priority || 0) - (a.p.priority || 0));
    const sections = [];
    for (const o of overlays) sections.push(o.p.build({ ...ctx, el: o.el }) || []);
    const main = surfaces[0];
    let label = '', subject = null;
    if (main) {
      subject = main.el;
      label = typeof main.p.label === 'function' ? main.p.label(main.el) : main.p.label || '';
      const own = main.p.build({ ...ctx, el: main.el }) || [];
      const anc = surfaces.find(h => h.el !== main.el && h.el.contains(main.el) && h.p.ancestor !== false);
      if (anc) {
        const aLabel = (typeof anc.p.label === 'function' ? anc.p.label(anc.el) : anc.p.label) || 'More';
        own.push(sep(), { id: 'ancestor', label: aLabel, submenu: () => anc.p.build({ ...ctx, el: anc.el, asAncestor: true }) || [] });
      }
      // With a link/path/selection on top, the surface's own items move into a trailing
      // "<label> >" submenu so the menu stays short (spec: max ~14 rows).
      if (sections.some(x => x.length)) sections.push([{ id: 'surface', label: label || 'More', submenu: normalize(own) }]);
      else sections.push(own);
    }
    const items = normalize(sections.filter(s => s.length).flatMap((s, i) => (i ? [sep(), ...s] : s)));
    return items.some(actionable) ? { items, label, subject } : null;
  }

  // ------------------------------------------------------------------ DOM renderer
  function root() { return $('#cmenu'); }

  function rowHtml(it, i) {
    if (it.type === 'separator') return '<div class="msep" role="separator"></div>';
    if (it.type === 'header') return `<div class="mh" role="presentation"><span class="mhl">${esc(it.label)}</span>${it.sub ? `<span>${esc(it.sub)}</span>` : ''}</div>`;
    const check = it.type === 'checkbox' || it.type === 'radio';
    const role = it.type === 'checkbox' ? 'menuitemcheckbox' : it.type === 'radio' ? 'menuitemradio' : 'menuitem';
    const dis = it.enabled === false;
    const hasSub = !!it.submenu;
    const lead = check ? icon('check', 'i check') : it.icon ? icon(it.icon) : '<span class="i"></span>';
    return `<div class="mi${it.danger ? ' danger' : ''}${check && it.checked ? ' cur' : ''}${hasSub ? ' sub' : ''}" role="${role}" tabindex="-1" data-i="${i}"`
      + `${dis ? ' aria-disabled="true"' : ''}${check ? ` aria-checked="${it.checked ? 'true' : 'false'}"` : ''}${hasSub ? ' aria-haspopup="menu" aria-expanded="false"' : ''}`
      + `${it.accel ? ` aria-keyshortcuts="${esc(it.accel.replace(/Mod/g, isMac() ? 'Meta' : 'Control'))}"` : ''}${dis && it.hint ? ` title="${esc(it.hint)}"` : it.title ? ` title="${esc(it.title)}"` : ''}>`
      + `${lead}<span class="mt"><b>${esc(it.label)}</b>${it.sub ? `<small>${esc(it.sub)}</small>` : ''}</span>`
      + `${it.accel ? `<kbd class="acc">${esc(fmtAccel(it.accel))}</kbd>` : ''}${hasSub ? icon('chev', 'i subchev') : ''}</div>`;
  }

  function place(el, x, y, o = {}) {
    el.style.maxHeight = ''; el.style.left = '0px'; el.style.top = '0px';
    el.style.visibility = 'hidden';
    const w = el.offsetWidth, h = el.offsetHeight, pad = 8;
    let left, top;
    if (o.anchor) {
      const r = o.anchor;
      if (o.side) { left = r.right - 4; if (left + w > innerWidth - pad) left = r.left - w + 4; top = r.top - 6; }
      else { left = r.left; top = r.bottom + 4; if (top + h > innerHeight - pad && r.top - h - 4 >= pad) top = r.top - h - 4; if (left + w > innerWidth - pad) left = r.right - w; }
    } else {
      left = x + w > innerWidth - pad ? x - w : x;
      top = o.touch && y - h - 12 >= pad ? y - h - 12 : y; // above the finger when there's room
      if (top + h > innerHeight - pad) top = y - h;
    }
    left = Math.max(pad, Math.min(left, innerWidth - w - pad));
    if (top < pad || top + h > innerHeight - pad) {
      if (h > innerHeight - 2 * pad) { top = pad; el.style.maxHeight = (innerHeight - 2 * pad) + 'px'; }
      else top = Math.max(pad, Math.min(top, innerHeight - h - pad));
    }
    el.style.left = Math.round(left) + 'px'; el.style.top = Math.round(top) + 'px';
    el.style.visibility = '';
    return { left, top, right: left + w, bottom: top + h };
  }

  function renderLevel(el, items, label) {
    el.innerHTML = items.map(rowHtml).join('');
    el.setAttribute('role', 'menu');
    el.setAttribute('aria-orientation', 'vertical');
    el.tabIndex = -1;
    if (label) el.setAttribute('aria-label', label); else el.removeAttribute('aria-label');
    el.classList.toggle('touch', !!(st && st.ctx.source === 'touch'));
  }

  const rows = lv => [...lv.el.querySelectorAll('.mi')];
  function setActive(lv, idx, focus = true) {
    lv.active = idx;
    for (const r of rows(lv)) r.classList.toggle('sel', +r.dataset.i === idx);
    const r = lv.el.querySelector(`.mi[data-i="${idx}"]`);
    if (r && focus) r.focus({ preventScroll: false });
  }
  function move(lv, dir, from) {
    const idxs = rows(lv).map(r => +r.dataset.i);
    if (!idxs.length) return;
    let pos = idxs.indexOf(from == null ? lv.active : from);
    if (dir === 'home') pos = 0; else if (dir === 'end') pos = idxs.length - 1;
    else pos = pos < 0 ? (dir > 0 ? 0 : idxs.length - 1) : (pos + dir + idxs.length) % idxs.length;
    setActive(lv, idxs[pos]);
  }

  function closeFrom(level) {
    if (!st) return;
    while (st.levels.length > level) {
      const lv = st.levels.pop();
      if (lv.el !== root()) lv.el.remove(); else lv.el.classList.remove('on');
      if (lv.parentRow) lv.parentRow.setAttribute('aria-expanded', 'false');
    }
  }

  function close(opts = {}) {
    clearTimeout(hoverTimer);
    if (!st) return;
    const { invoker, subject } = st;
    closeFrom(0);
    root().innerHTML = '';
    subject && subject.classList && subject.classList.remove('ctx-target', 'menuopen');
    if (invoker && invoker.getAttribute && invoker.hasAttribute('aria-expanded')) invoker.setAttribute('aria-expanded', 'false');
    st = null;
    if (opts.refocus !== false && invoker && invoker.isConnected && invoker.focus) invoker.focus({ preventScroll: true });
  }
  const isOpen = () => !!st;

  async function openSub(levelIdx, idx, focusFirst) {
    const lv = st && st.levels[levelIdx]; if (!lv) return;
    const it = lv.items[idx]; if (!it || !it.submenu || it.enabled === false) return;
    closeFrom(levelIdx + 1);
    const row = lv.el.querySelector(`.mi[data-i="${idx}"]`);
    let items = it.submenu;
    if (typeof items === 'function') { try { items = await items(st.ctx); } catch (e) { toast(e.message); return; } }
    if (!st || st.levels[levelIdx] !== lv) return;
    items = normalize(items);
    if (!items.some(actionable)) return;
    const el = document.createElement('div');
    el.className = 'menu on ctxmenu sub';
    el.id = 'cmenu-sub-' + (levelIdx + 1);
    document.body.appendChild(el);
    renderLevel(el, items);
    if (row) { row.setAttribute('aria-expanded', 'true'); if (!row.id) row.id = 'cmi-' + levelIdx + '-' + idx; el.setAttribute('aria-labelledby', row.id); }
    place(el, 0, 0, { anchor: row.getBoundingClientRect(), side: true });
    const sub = { el, items, active: null, parentRow: row, parentIdx: idx };
    st.levels.push(sub);
    wireLevel(el);
    if (focusFirst) move(sub, 1, null); else el.focus?.();
  }

  async function activate(levelIdx, idx) {
    const lv = st && st.levels[levelIdx]; if (!lv) return;
    const it = lv.items[idx]; if (!actionable(it)) return;
    if (it.enabled === false) { if (it.hint) toast(it.hint); return; }
    if (it.submenu) { openSub(levelIdx, idx, true); return; }
    const ctx = st.ctx;
    // Checkboxes inside a submenu stay open so several can be toggled.
    if (it.type === 'checkbox' && levelIdx > 0) {
      it.checked = !it.checked;
      const r = lv.el.querySelector(`.mi[data-i="${idx}"]`);
      r.classList.toggle('cur', it.checked); r.setAttribute('aria-checked', String(it.checked));
      runItem(it, ctx, !it.checked);
      return;
    }
    close({ refocus: true });
    runItem(it, ctx);
  }

  async function runItem(it, ctx, prevChecked) {
    try {
      if (it.confirm) {
        const c = typeof it.confirm === 'function' ? await it.confirm(ctx) : it.confirm;
        if (c && !(await confirmDialog(c))) return;
      }
      if (it.run) await it.run(ctx, prevChecked);
    } catch (e) { toast((e && e.message) || String(e)); }
  }

  let hoverTimer = null;
  // Listeners look the level up by element, so the reused root (#cmenu) is wired only once.
  function wireLevel(el) {
    const levelIdx = () => (st ? st.levels.findIndex(l => l.el === el) : -1);
    el.addEventListener('pointermove', e => {
      const r = e.target.closest('.mi'); if (!r || !st) return;
      const li = levelIdx(), lv = st.levels[li]; if (!lv) return;
      const i = +r.dataset.i;
      if (lv.active !== i) setActive(lv, i);
      clearTimeout(hoverTimer);
      const it = lv.items[i];
      // Hover intent: open after 150ms; close a sibling's submenu after 300ms, so a diagonal
      // move towards an open submenu doesn't collapse it on the way.
      if (it && it.submenu && it.enabled !== false) { if (!(st.levels[li + 1] && st.levels[li + 1].parentIdx === i)) hoverTimer = setTimeout(() => openSub(li, i, false), 150); }
      else if (st.levels.length > li + 1) hoverTimer = setTimeout(() => closeFrom(li + 1), 300);
    });
    el.addEventListener('click', e => {
      const r = e.target.closest('.mi'); if (!r) return;
      e.stopPropagation();
      activate(levelIdx(), +r.dataset.i);
    });
    el.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); });
  }

  // Keyboard inside the menu (WAI-ARIA menu pattern).
  let typeBuf = '', typeAt = 0;
  function onKey(e) {
    if (!st || st.native) return;
    const li = st.levels.length - 1, lv = st.levels[li];
    const k = e.key;
    const stop = () => { e.preventDefault(); e.stopPropagation(); };
    if (k === 'ArrowDown') { stop(); move(lv, 1); }
    else if (k === 'ArrowUp') { stop(); move(lv, -1); }
    else if (k === 'Home') { stop(); move(lv, 'home'); }
    else if (k === 'End') { stop(); move(lv, 'end'); }
    else if (k === 'ArrowRight') { stop(); if (lv.active != null && lv.items[lv.active]?.submenu) openSub(li, lv.active, true); }
    else if (k === 'ArrowLeft') { stop(); if (li > 0) { const p = st.levels[li - 1], idx = lv.parentIdx; closeFrom(li); setActive(p, idx); } }
    else if (k === 'Enter' || k === ' ') { stop(); if (lv.active != null) activate(li, lv.active); }
    else if (k === 'Escape') { stop(); if (li > 0) { const p = st.levels[li - 1], idx = lv.parentIdx; closeFrom(li); setActive(p, idx); } else close(); }
    else if (k === 'Tab') { close({ refocus: false }); }
    else if (k.length === 1 && /\S/.test(k) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      stop();
      typeBuf = Date.now() - typeAt < 600 ? typeBuf + k.toLowerCase() : k.toLowerCase(); typeAt = Date.now();
      const rs = rows(lv), start = rs.findIndex(r => +r.dataset.i === lv.active);
      const off = typeBuf.length > 1 ? 0 : 1; // a repeated letter moves on; a longer prefix stays put
      for (let n = 0; n < rs.length; n++) {
        const cand = rs[(start + off + n + rs.length) % rs.length];
        if (cand.querySelector('b').textContent.toLowerCase().startsWith(typeBuf)) { setActive(lv, +cand.dataset.i); break; }
      }
    }
  }

  // ------------------------------------------------------------------ native routing
  function browserRect() {
    if (!desktop || !document.body.classList.contains('browseropen') || $$('.modal.on').length) return null;
    const r = $('#browserHost')?.getBoundingClientRect();
    return r && r.width > 0 && r.height > 0 ? r : null;
  }
  const overlaps = (a, b) => !!b && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

  // Plain data for prompter.menu.popup; lazy submenus are built first. Ids are paths ("3.1").
  async function serialize(items, ctx, prefix = '') {
    const out = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.type === 'header') continue;
      if (it.type === 'separator') { out.push({ type: 'separator' }); continue; }
      let sub = it.submenu;
      if (typeof sub === 'function') { try { sub = normalize(await sub(ctx)); } catch { sub = null; } it.submenu = sub; }
      out.push({ id: prefix + i, type: sub ? 'submenu' : (it.type || 'normal'), label: it.label, enabled: it.enabled !== false, checked: !!it.checked, accel: it.accel, submenu: sub ? await serialize(sub, ctx, prefix + i + '.') : undefined });
    }
    return out;
  }
  function byPath(items, id) {
    let cur = items, it = null;
    for (const p of String(id).split('.')) { it = cur && cur[+p]; cur = it && it.submenu; }
    return it;
  }
  async function popupNative(items, ctx, x, y) {
    // The native menu is placed in the window: add where this page sits when it is the frame of a split view.
    const fr = window.frameElement ? window.frameElement.getBoundingClientRect() : { left: 0, top: 0 };
    const chosen = await window.prompter.menu.popup(await serialize(items, ctx), { x: x + fr.left, y: y + fr.top });
    if (chosen == null) return;
    const it = byPath(items, chosen);
    if (it && it.enabled !== false && !it.submenu) runItem(it, ctx);
  }

  // ------------------------------------------------------------------ open
  /**
   * Open a menu. o: { target, x, y, source, anchor?: Element (for ... buttons / keyboard),
   * items?, label? } - with items given, providers are skipped (used by ... / + buttons).
   */
  async function open(o) {
    const target = o.target;
    const ctx = o.ctx || makeCtx(target, o.x, o.y, o.source || 'mouse');
    let r = o.items ? { items: normalize(o.items), label: o.label || '', subject: o.subject || null } : resolve(target, ctx);
    if (!r || !r.items.some(actionable)) return false;
    closeMenus(); // dropups, slash list and any open context menu
    const invoker = o.invoker || (document.activeElement !== document.body ? document.activeElement : null) || target;
    st = { levels: [], ctx, invoker, subject: r.subject, native: false, ownInvoker: !!o.invoker };
    if (r.subject && r.subject.classList) r.subject.classList.add('ctx-target');
    if (invoker && invoker.hasAttribute && invoker.hasAttribute('aria-haspopup')) invoker.setAttribute('aria-expanded', 'true');
    const el = root();
    el.classList.add('on', 'ctxmenu');
    renderLevel(el, r.items, r.label);
    const anchorRect = o.anchor ? o.anchor.getBoundingClientRect() : null;
    const rect = place(el, o.x, o.y, { anchor: anchorRect, touch: ctx.source === 'touch' });
    const lv = { el, items: r.items, active: null };
    st.levels.push(lv);
    // A DOM menu would be drawn under the browser pane's native view; use a native one instead.
    if (overlaps(rect, browserRect())) {
      st.native = true;
      el.classList.remove('on');
      const x = anchorRect ? anchorRect.left : o.x, y = anchorRect ? anchorRect.bottom : o.y;
      const items = r.items;
      close({ refocus: false });
      await popupNative(items, ctx, x, y);
      return true;
    }
    if (ctx.source === 'keyboard' || ctx.source === 'button') move(lv, 1, null);
    else el.focus({ preventScroll: true });
    return true;
  }

  /** Where a keyboard-opened menu goes: below the selection, else below the focused element. */
  function keyboardPoint(target) {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount) {
      const rs = sel.getRangeAt(0).getClientRects();
      const last = rs[rs.length - 1];
      if (last && target.contains(sel.anchorNode)) return { x: last.left, y: last.bottom + 4 };
    }
    const r = target.getBoundingClientRect();
    return { x: r.left + 8, y: Math.min(r.bottom, innerHeight - 40) + 4 };
  }

  const EDITABLE = 'textarea, input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]), [contenteditable=""], [contenteditable=true]';
  const isEditable = t => !!(t && t.closest && t.closest(EDITABLE) && !t.closest('.xterm'));

  function onContextMenu(e) {
    if (e.target.closest && e.target.closest('.ctxmenu')) return;
    // Escape hatch: Shift+right-click gets the browser's own menu (Electron: Inspect element in
    // developer builds, shown by the main process).
    if (e.shiftKey && e.button === 2) return;
    // The browser fired its own long-press contextmenu: drop our fallback timer so the menu
    // doesn't open twice (and arm a click swallow nobody needs).
    clearTimeout(touchState.timer); touchState.timer = null;
    const keyboard = e.button !== 2 && (e.pointerType === '' || (e.clientX === 0 && e.clientY === 0));
    const touch = e.pointerType === 'touch' || !!(e.sourceCapabilities && e.sourceCapabilities.firesTouchEvents);
    const target = keyboard && document.activeElement && document.activeElement !== document.body ? document.activeElement : e.target;
    // Editable fields: the browser's menu (web) or the native edit menu with spellcheck (desktop).
    if (isEditable(target)) { if (desktop) pushExtras(target.closest('[data-ctx-field]')); return; }
    const pt = keyboard ? keyboardPoint(target) : { x: e.clientX, y: e.clientY };
    const ctx = makeCtx(target, pt.x, pt.y, keyboard ? 'keyboard' : touch ? 'touch' : 'mouse');
    const r = resolve(target, ctx);
    if (!r) { if (desktop) e.preventDefault(); return; }
    e.preventDefault();
    if (touchState.fired) { touchState.fired = false; return; } // our long-press already opened it
    open({ target, ctx, items: r.items, label: r.label, subject: r.subject, x: pt.x, y: pt.y, invoker: keyboard ? target : null });
  }

  // Long-press fallback for touch screens whose browser doesn't fire contextmenu.
  const touchState = { timer: null, x: 0, y: 0, fired: false, target: null };
  function onPointerDown(e) {
    if (st && !e.target.closest('.ctxmenu')) {
      // Pressing the button that opened this menu closes it, and that press's click is
      // swallowed so the button doesn't open the menu again: dropdown buttons toggle.
      const inv = st.ownInvoker ? st.invoker : null;
      close({ refocus: false });
      if (inv && inv.contains && inv.contains(e.target) && e.button === 0) {
        const swallow = ev => { if (inv.contains(ev.target)) { ev.stopPropagation(); ev.preventDefault(); } };
        document.addEventListener('click', swallow, { capture: true, once: true });
        setTimeout(() => document.removeEventListener('click', swallow, true), 1000);
      }
    }
    if (e.pointerType !== 'touch' || isEditable(e.target)) return;
    clearTimeout(touchState.timer);
    Object.assign(touchState, { x: e.clientX, y: e.clientY, target: e.target, fired: false });
    touchState.timer = setTimeout(() => {
      const ctx = makeCtx(touchState.target, touchState.x, touchState.y, 'touch');
      const r = resolve(touchState.target, ctx);
      if (!r) return;
      touchState.fired = true;
      open({ target: touchState.target, ctx, items: r.items, label: r.label, subject: r.subject, x: touchState.x, y: touchState.y });
      // Swallow the click that ends the long press. Browsers often send no click after a long
      // press, so the swallow ends at the next pointerdown; otherwise it would eat the next tap
      // (on a menu item, say).
      const swallow = ev => { ev.stopPropagation(); ev.preventDefault(); };
      document.addEventListener('click', swallow, { capture: true, once: true });
      document.addEventListener('pointerdown', () => document.removeEventListener('click', swallow, true), { capture: true, once: true });
      setTimeout(() => { touchState.fired = false; }, 800);
    }, LONG_PRESS_MS);
  }
  function cancelTouch(e) {
    if (!touchState.timer) return;
    if (e.type === 'pointermove' && Math.hypot(e.clientX - touchState.x, e.clientY - touchState.y) < 10) return;
    clearTimeout(touchState.timer); touchState.timer = null;
  }

  // ------------------------------------------------------------------ editable-field extras
  // Desktop: a field's extras are pushed to the main process when it gains focus (and as its
  // state changes), so the native edit menu can append them without a round trip.
  const fieldBuilders = new Map(); // fieldId -> (el) => items
  let pushed = { fieldId: null, items: [], el: null };
  function field(fieldId, build) { fieldBuilders.set(fieldId, build); }
  function buildExtras(el) {
    const id = el && el.dataset.ctxField, b = id && fieldBuilders.get(id);
    if (!b) return null;
    const ctx = { ...makeCtx(el, 0, 0, 'keyboard'), el, field: id };
    return { id, ctx, items: normalize(b(ctx) || []) };
  }
  let pushTimer = null;
  async function pushExtras(el) {
    if (!desktop || !window.prompter.menu) return;
    const x = el ? buildExtras(el) : null;
    pushed = x ? { fieldId: x.id, items: x.items, el, ctx: x.ctx } : { fieldId: null, items: [], el: null };
    try { await window.prompter.menu.setEditableExtras(pushed.fieldId, x ? await serialize(x.items, x.ctx) : []); } catch {}
  }
  if (desktop && window.prompter.menu) {
    document.addEventListener('focusin', e => { const f = e.target.closest && e.target.closest('[data-ctx-field]'); if (f || pushed.fieldId) pushExtras(f); });
    document.addEventListener('input', e => {
      const f = e.target.closest && e.target.closest('[data-ctx-field]');
      if (f) { clearTimeout(pushTimer); pushTimer = setTimeout(() => pushExtras(f), 150); }
    });
    window.prompter.menu.onInvoke(({ fieldId, itemId }) => {
      if (fieldId !== pushed.fieldId) return;
      const it = byPath(pushed.items, itemId);
      if (it && it.enabled !== false) runItem(it, { ...pushed.ctx, el: pushed.el });
    });
  }

  // ------------------------------------------------------------------ global wiring
  wireLevel(root());
  document.addEventListener('contextmenu', onContextMenu);
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('pointermove', cancelTouch, true);
  document.addEventListener('pointerup', cancelTouch, true);
  document.addEventListener('pointercancel', cancelTouch, true);
  window.addEventListener('blur', () => close({ refocus: false }));
  window.addEventListener('resize', () => close({ refocus: false }));
  // A scroll moves the menu's element away only when it happens around that element: the chat
  // scrolling as an agent writes leaves a menu of the sidebar or the message box open.
  document.addEventListener('scroll', e => {
    if (!st || (e.target.closest && e.target.closest('.ctxmenu'))) return;
    const at = st.ctx && st.ctx.target && st.ctx.target.isConnected ? st.ctx.target : st.invoker, box = e.target === document ? document.documentElement : e.target;
    if (at && at.isConnected && box && box.contains && !box.contains(at)) return;
    close({ refocus: false });
  }, true);

  /** Open the menu for an element from its ... button (or any anchor). */
  function openFor(el, anchor) {
    const r = anchor.getBoundingClientRect();
    const ctx = makeCtx(el, r.left, r.bottom, 'button');
    ctx.selection = null;
    const res = resolve(el, ctx);
    if (!res) return false;
    return open({ target: el, ctx, items: res.items, label: res.label, subject: res.subject, x: r.left, y: r.bottom, anchor, invoker: anchor });
  }

  return { register, field, open, openFor, close, isOpen, normalize, fmtAccel, sep, desktop, pushExtras, resolve, makeCtx };
})();
