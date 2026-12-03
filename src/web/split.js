// Split view: two chats side by side. Drag a chat from the sidebar onto the right half of the
// chat (or use "Open to the side" in its menu) and the two become a pair.
//
// Pairs are groups in the sidebar (app.js splitGroupHtml), "Side by side" until renamed, and
// there can be several: one is on screen at a time. A click on a pair's row shows that pair;
// opening any other chat shows that chat alone and the pair waits in its group. A chat dropped
// on a row, or on a half of the pair on screen, takes that half. A chat is in one pair at most.
//
// The chat UI (app.js) is built around one session per page, so the second chat is this same
// page loaded into a frame with ?split: a full chat (thread, composer, model, queue) without
// the sidebar and panes, which stay the window's. The two pages are same-origin and call each
// other's functions directly: this file is the main page's side, `SPLIT` in the other scripts
// marks the frame's side. The frame has the bridge too (nodeIntegrationInSubFrames, main.js).
// It is made for the first pair shown and then kept (hidden while no pair is on screen).
// Uses globals from app.js: $, $$, store, S, CFG, APP, renderList, openSession, newSession, endDrag, toast.
'use strict';

(() => {
  if (window.SPLIT) return;
  const KEY = 'prompter.split';
  const MIN = 360; // px either chat keeps (resize.js MAIN_MIN)
  const NAME = 'Side by side';
  const body = document.body, root = document.documentElement;
  const pane = $('#splitPane'), sizer = $('#splitSizer'), drops = $$('.splitdrop');
  const saved = store.get(KEY, null) || {};
  let pairs = [];      // [{ key, name, left, right }]: session ids, null for a new-session screen
  let cur = null;      // key of the pair on screen. Its chats are live: left is S.current, right is `shown`
  let frame = null;
  let shown = null;    // session the frame shows; null is its new-session screen
  let ready = false;   // the frame's page has taken its first session (first() below)
  let active = 'main'; // the half last used: 'main' (left, this page) or 'side' (right, the frame)
  let share = Number(saved.share) > 0 ? Number(saved.share) : 0.5; // the second chat's part of the width

  const win = () => { try { return ready && frame && frame.contentWindow.SPLIT ? frame.contentWindow : null; } catch { return null; } };
  const get = key => pairs.find(p => p.key === key) || null;
  const pairOf = id => (id ? pairs.find(p => p.left === id || p.right === id) || null : null);
  /** Write the chats on screen into their pair's record (once this page has opened its first chat). */
  function sync() { const p = get(cur); if (p && APP) { p.left = S.current || null; p.right = shown; } }
  function save() { sync(); store.set(KEY, { pairs, cur, share }); }
  const redraw = () => { if (!S.drag && !S.renaming && !(window.CM && CM.isOpen())) renderList(); };
  const refit = () => { if (S.doFit) requestAnimationFrame(() => S.doFit()); };

  function applyShare(v) {
    const total = $('#center').getBoundingClientRect().width + pane.getBoundingClientRect().width;
    const lo = total > 2 * MIN ? MIN / total : 0.5;
    share = Math.max(lo, Math.min(Number.isFinite(v) ? v : 0.5, 1 - lo));
    root.style.setProperty('--splitMain', String(1 - share));
    root.style.setProperty('--splitSide', String(share));
    sizer.setAttribute('aria-valuenow', Math.round(share * 100));
  }

  /** The frame shows session `id` (nothing: a new session); it is made when there is none yet. */
  function setRight(id) {
    shown = id || null;
    if (!frame) {
      ready = false;
      frame = document.createElement('iframe');
      frame.id = 'splitFrame';
      frame.title = 'Second chat';
      frame.src = '/?split';
      frame.addEventListener('load', () => {
        const w = frame && frame.contentWindow; if (!w) return;
        w.addEventListener('focus', () => setActive('side'));
        w.addEventListener('pointerdown', () => setActive('side'), true);
      });
      pane.appendChild(frame);
      return;
    }
    const w = win();
    if (w) { if (shown) w.openSession(shown); else w.newSession(); }
    // Not ready yet: its page asks first() once it starts, and gets this id.
  }
  function setVisible(on) {
    body.classList.toggle('splitopen', on);
    if (on) applyShare(share);
    refit();
  }
  /** Take a chat out of every pair that is not on screen; a pair left with no chat goes. */
  function detach(id) {
    for (const p of pairs) {
      if (p.key === cur) continue;
      if (p.left === id) p.left = null;
      if (p.right === id) p.right = null;
    }
    pairs = pairs.filter(p => p.key === cur || p.left || p.right);
  }

  /** A new pair: the chat on screen on the left, session `id` on the right. */
  function create(id) {
    id = id || null;
    if (cur || body.classList.contains('gitmode')) return;
    if (id && id === S.current) newSession(); // one chat is never shown twice
    const p = { key: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: '', left: S.current || null, right: id };
    pairs.push(p); cur = p.key;
    if (id) detach(id);
    setRight(id); setVisible(true);
    save(); redraw();
  }

  /** Show a pair (when another one, or a chat alone, is on screen) and go to a half. */
  function show(key, side) {
    const p = get(key); if (!p) return;
    if (cur === key) { focus(side); return; }
    sync();
    cur = key; active = 'main';
    setRight(p.right); setVisible(true);
    // The left chat takes the focus when it has opened: go to the wanted half after that.
    Promise.resolve(p.left ? openSession(p.left) : newSession()).then(() => { save(); redraw(); focus(side); });
  }

  /** Another chat is about to be shown alone: the pair on screen steps aside into its group. */
  function leave() {
    if (!cur) return;
    sync();
    cur = null; active = 'main';
    setVisible(false);
    save();
  }

  /** The two halves of a pair trade chats. */
  function swap(key) {
    const p = get(key || cur); if (!p) return;
    if (p.key !== cur) { [p.left, p.right] = [p.right, p.left]; save(); redraw(); return; }
    const a = S.current, b = shown;
    setRight(a);
    if (b) openSession(b); else newSession();
    save(); redraw();
  }

  /** Put session `id` in a half ('main' or 'side') of a pair, in place of the chat there. */
  function put(key, side, id) {
    const p = get(key); if (!p || !id) return;
    const place = () => {
      detach(id);
      if (side === 'side') { if (id === S.current) swap(); else if (id !== shown) setRight(id); }
      else if (id === shown) swap(); else if (id !== S.current) openSession(id);
      setActive(side);
      save(); redraw();
    };
    if (cur === key) { place(); return; }
    // Its pair comes on screen first; the chat goes in once the pair's left one has opened.
    sync();
    cur = key; active = 'main';
    setRight(p.right); setVisible(true);
    Promise.resolve(p.left && p.left !== id ? openSession(p.left) : newSession()).then(place);
  }

  /** Take the chat of one half out of its pair: it is back in its own group, the half is a new session. */
  function take(key, side) {
    const p = get(key); if (!p) return;
    if (p.key === cur) {
      if (side === 'side') setRight(null); else newSession();
      sync();
    } else p[side === 'side' ? 'right' : 'left'] = null;
    // Nothing left in it: the pair goes too.
    if (!p.left && !p.right) { remove(p.key); return; }
    save(); redraw();
  }

  /** Remove a pair. Its chats go back to their own groups; the left one stays on screen. */
  function remove(key) {
    const p = get(key || cur); if (!p) return;
    if (p.key === cur) { cur = null; active = 'main'; setVisible(false); }
    pairs = pairs.filter(x => x !== p);
    if (!pairs.length && frame) {
      const w = win();
      if (w) { try { w.saveDraft(); w.stashRunOpts(); w.closeStream(); } catch {} }
      frame.remove(); frame = null; ready = false; shown = null;
    }
    save(); redraw();
    $('#input').focus();
  }

  function rename(key, name) {
    const p = get(key); if (!p) return;
    name = String(name || '').trim().slice(0, 60);
    p.name = name === NAME ? '' : name;
    save(); redraw();
  }

  function setActive(side) {
    side = side === 'side' && cur ? 'side' : 'main';
    if (side === active) return;
    active = side; redraw();
  }

  /** Go to a half of the pair on screen: the second chat unless `side` is 'main'. */
  function focus(side) {
    if (!cur) return;
    if (side === 'main') { setActive('main'); $('#input').focus(); return; }
    const w = win(); if (!w) return;
    setActive('side');
    w.focus();
    const inp = w.document.querySelector('#input'); if (inp) inp.focus();
    pane.classList.remove('flash'); void pane.offsetWidth; pane.classList.add('flash');
  }

  // ------------------------------------------------------------- divider
  sizer.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    sizer.setPointerCapture(e.pointerId);
    sizer.classList.add('drag');
    body.classList.add('resizing', 'rv');
    const move = ev => { const r = pane.getBoundingClientRect(), l = $('#center').getBoundingClientRect().left; applyShare((r.right - ev.clientX) / (r.right - l)); };
    const up = () => {
      sizer.removeEventListener('pointermove', move);
      sizer.removeEventListener('pointerup', up);
      sizer.removeEventListener('lostpointercapture', up);
      sizer.classList.remove('drag');
      body.classList.remove('resizing', 'rv');
      save(); refit();
    };
    sizer.addEventListener('pointermove', move);
    sizer.addEventListener('pointerup', up);
    sizer.addEventListener('lostpointercapture', up);
  });
  sizer.addEventListener('dblclick', () => { applyShare(0.5); save(); refit(); });
  sizer.addEventListener('keydown', e => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    applyShare(share + (e.key === 'ArrowLeft' ? 1 : -1) * (e.shiftKey ? 0.08 : 0.02)); save(); refit();
  });
  window.addEventListener('resize', () => { if (cur) applyShare(share); });
  $('#center').addEventListener('pointerdown', () => setActive('main'), true);
  $('#center').addEventListener('focusin', () => setActive('main'));

  // ------------------------------------------------------------- drop zones
  // While a chat is dragged from the sidebar, each half of the pair on screen takes a drop: the
  // chat opens there in place of the one shown (as a drop on a pair's rows in the sidebar does,
  // app.js). With a chat alone on screen, its right half is where the dragged one would open to
  // the side, as a new pair. The zones lie over the frame, which would otherwise swallow the drag.
  function dragStart() {
    if (body.classList.contains('gitmode') || innerWidth <= 760) return;
    // After dragstart has returned: a layout change during it can cancel the drag.
    setTimeout(() => {
      if (!S.drag || S.drag.kind !== 'item') return;
      const m = $('#main').getBoundingClientRect(), p = cur ? pane.getBoundingClientRect() : null;
      for (const d of drops) {
        const main = d.dataset.side === 'main';
        if (main && !cur) continue;
        const left = main ? m.left : p ? p.left : m.left + m.width / 2, r = main ? m : p || m;
        Object.assign(d.style, { left: left + 'px', top: r.top + 'px', width: r.right - left + 'px', height: r.height + 'px' });
        if (!main) d.firstElementChild.textContent = cur ? 'Replace the right chat' : 'Open to the side';
        d.classList.add('on');
      }
    }, 0);
  }
  function dragEnd() { for (const d of drops) d.classList.remove('on', 'over'); }
  for (const drop of drops) {
    drop.addEventListener('dragover', e => {
      if (!S.drag || S.drag.kind !== 'item') return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'move';
      drop.classList.add('over');
    });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', e => {
      const d = S.drag; if (!d || d.kind !== 'item') return;
      e.preventDefault();
      endDrag();
      if (cur) put(cur, drop.dataset.side, d.id); else create(d.id);
    });
  }

  $('#splitClose').onclick = () => remove();
  $('#splitNew').onclick = () => { if (!cur) return; setRight(null); save(); redraw(); focus(); };

  // Settings are changed in the main page; the second chat takes them over when the dialog closes.
  new MutationObserver(() => {
    const w = win();
    if (w && !$('#setModal').classList.contains('on')) { w.loadPrefs(); w.providersChanged(); }
  }).observe($('#setModal'), { attributes: true, attributeFilter: ['class'] });

  window.Split = {
    create, show, leave, put, take, swap, remove, rename, focus, dragStart, dragEnd, NAME,
    /** A pair is on screen. */
    visible: () => !!cur,
    /** The half last used: 'main' or 'side'. */
    active: () => (cur ? active : 'main'),
    /** The session in the second chat of the pair on screen (null: no pair, or its new-session screen). */
    session: () => (cur ? shown : null),
    /** Every pair, for the sidebar: { key, name, left, right, shown }. */
    groups: () => pairs.map(p => (p.key === cur ? { key: p.key, name: p.name || NAME, left: S.current || null, right: shown, shown: true } : { key: p.key, name: p.name || NAME, left: p.left, right: p.right, shown: false })),
    /** Opening a chat that is in a pair goes to the pair instead (true: handled). */
    intercept(id) {
      if (!id) return false;
      if (cur && id === shown) { focus(); return true; }
      const p = pairOf(id);
      if (!p || p.key === cur) return false;
      show(p.key, id === p.right ? 'side' : 'main');
      return true;
    },
    // ---- called by the frame's page
    first() { ready = true; return shown; },
    shows(id) { id = id || null; if (!cur || id === shown) return; shown = id; save(); redraw(); },
    sessions: () => S.sessions,
    git(repo) { window.PrompterAgent.navigate({ to: 'git', repo: repo || undefined }).catch(err => toast(err.message)); },
    // ---- forwarded by the main page
    wake(m) { const w = win(); if (w && typeof w.onWakeEvent === 'function') w.onWakeEvent(m); },
  };

  // Back as it was left. (Before there could be several pairs, one was saved as { open, id, away, left }.)
  if (Array.isArray(saved.pairs)) {
    pairs = saved.pairs.filter(p => p && typeof p.key === 'string').map(p => ({ key: p.key, name: String(p.name || ''), left: p.left || null, right: p.right || null }));
    cur = get(saved.cur) ? saved.cur : null;
  } else if (saved.open) {
    pairs = [{ key: 'p1', name: '', left: (saved.away ? saved.left : CFG.lastSession) || null, right: saved.id || null }];
    cur = saved.away ? null : 'p1';
  }
  const p0 = get(cur);
  if (p0) {
    // The first chat opens this page's last session: that is the pair's left one.
    if (p0.right === CFG.lastSession) p0.right = null;
    p0.left = CFG.lastSession || null;
    setRight(p0.right); setVisible(true);
  }
})();
