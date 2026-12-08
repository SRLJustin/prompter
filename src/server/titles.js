'use strict';
// Session names kept by Prompter, for providers whose CLI (or session format) has no rename
// record of its own: state.titles[sessionId] = { title, auto?, at }. A provider with
// renameSession keeps its names itself and is never stored here.
//   - a name the user gave (POST /api/session/<id>/rename) always wins;
//   - a generated one (a provider's autoTitle returning the name) is marked `auto` and never
//     replaces a name the user gave;
//   - an early one (`early`) is the on-device model's name for a session that has just started:
//     it shows at once for every provider, and goes when the provider has recorded the name.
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
  /**
   * A name made the moment a new session starts (the on-device model's, see runs.js), shown for
   * every provider until the provider has written it to its own record. Never replaces a name.
   */
  function early(id, title) {
    const t = clean(title);
    if (!id || !t || get(id)) return false;
    put(id, { title: t, auto: true, early: true, at: Date.now() });
    return true;
  }
  /** The provider has the name in its own record now (or the user gave another): forget the early one. */
  function dropEarly(id) { const r = get(id); if (!r || !r.early) return false; delete all()[id]; store.save(); return true; }
  /**
   * A session's metadata with the stored name in place of the provider's. `own`: the provider
   * keeps no names itself; for one that does, only an early name is applied.
   */
  function apply(meta, own = true) { const r = meta && meta.id ? get(meta.id) : null; if (r && (own || r.early)) meta.title = r.title; return meta; }
  return { get, rename, generated, early, dropEarly, apply };
}

module.exports = { createTitles };
