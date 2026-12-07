'use strict';
// Session names kept by Prompter, for providers whose CLI (or session format) has no rename
// record of its own: state.titles[sessionId] = { title, auto?, at }. A provider with
// renameSession keeps its names itself and is never stored here.
//   - a name the user gave (POST /api/session/<id>/rename) always wins;
//   - a generated one (a provider's autoTitle returning the name) is marked `auto` and never
//     replaces a name the user gave.
// Session lists and metadata go through apply(), so every view shows the same name.

const MAX = 5000;

function createTitles(store) {
  const all = () => { const st = store.state; if (!st.titles || typeof st.titles !== 'object' || Array.isArray(st.titles)) st.titles = {}; return st.titles; };
  const clean = t => String(t == null ? '' : t).replace(/\s+/g, ' ').trim().slice(0, 200);
  function put(id, rec) {
    const m = all();
    delete m[id]; m[id] = rec; // newest last: the oldest are the ones dropped
    const keys = Object.keys(m);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX))) delete m[k];
    store.save();
  }
  /** The stored record of a session, or null. */
  const get = id => { const r = all()[id]; return r && typeof r.title === 'string' && r.title ? r : null; };
  /** A name the user gave. */
  function rename(id, title) { const t = clean(title); if (!id || !t) return false; put(id, { title: t, at: Date.now() }); return true; }
  /** A generated name: kept unless the user named the session. */
  function generated(id, title) {
    const t = clean(title), cur = get(id);
    if (!id || !t || (cur && !cur.auto)) return false;
    put(id, { title: t, auto: true, at: Date.now() });
    return true;
  }
  /** A session's metadata with the stored name in place of the provider's. */
  function apply(meta) { const r = meta && meta.id ? get(meta.id) : null; if (r) meta.title = r.title; return meta; }
  return { get, rename, generated, apply };
}

module.exports = { createTitles };
