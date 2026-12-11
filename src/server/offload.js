'use strict';
// Reading a whole session off the main thread.
//
// A provider's transcript(h) and sessionCost(h) read and parse the session's whole record, tens of
// megabytes for a long chat, and turn it into JSON: seconds of work. Done in the app's main
// process it stops everything else for that long: every window, every running reply's stream,
// the terminals. So these two run in a worker thread, which builds the providers a second time
// from a copy of the stored state (sent with each job, so settings changed since are in it) and
// answers with the JSON text, which the main thread passes on without parsing it.
//
//   createOffload({ dataDir, store }).read(providerId, method, handle, opts) -> Promise<string | null>
//
// read(id, 'transcript', h, { tail: true }) answers with the chat's recent part only (a view,
// ./sessionView.js); the worker keeps the rest and older(token, from) hands it out in pieces.
//
// null: the worker could not do it (it did not start, it failed, the handle cannot be sent to
// it); the caller then does the work itself, as before. A provider's own error (a session that
// cannot be read) rejects.

const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const METHODS = new Set(['transcript', 'sessionCost']);

// Two threads: one for opening chats (transcript, older), one for figures (sessionCost). The
// statistics read the cost of many chats in a row, a second or so each for a long one, and a chat
// being opened must not wait behind them. The chat thread keeps the session files it parsed
// (providers/recordCache.js): a switch back into a long chat reads only what was added.
function createLane({ dataDir, lane }) {
  let worker = null, seq = 0, broken = 0;
  const waiting = new Map(); // job id -> { resolve, reject }
  function drop(w) {
    if (worker !== w) return;
    worker = null; broken++;
    for (const j of waiting.values()) j.resolve(null);
    waiting.clear();
  }
  function get() {
    if (worker || broken >= 3) return worker;
    try {
      const w = new Worker(__filename, { workerData: { dataDir, lane } });
      w.unref(); // never keeps the app alive
      w.on('message', m => {
        const j = waiting.get(m.id); if (!j) return;
        waiting.delete(m.id);
        if (m.error != null) j.reject(new Error(m.error)); else j.resolve(m.text);
      });
      w.on('error', () => drop(w));
      w.on('exit', () => drop(w));
      worker = w;
    } catch { broken = 3; }
    return worker;
  }
  function post(job) {
    const w = get();
    if (!w) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const id = ++seq;
      waiting.set(id, { resolve, reject });
      try { w.postMessage({ id, ...job }); }
      catch { waiting.delete(id); resolve(null); }
    });
  }
  function close() {
    const w = worker; worker = null; broken = 3;
    for (const j of waiting.values()) j.resolve(null);
    waiting.clear();
    if (w) { try { w.terminate(); } catch {} }
  }
  return { post, close };
}

function createOffload({ dataDir, store }) {
  const chat = createLane({ dataDir, lane: 'chat' }), figures = createLane({ dataDir, lane: 'figures' });
  /** The JSON text of provider.<method>(handle), or null when the caller has to do it itself. */
  function read(providerId, method, handle, opts) {
    if (!METHODS.has(method) || typeof handle !== 'string') return Promise.resolve(null);
    return (method === 'sessionCost' ? figures : chat).post({ provider: providerId, method, handle, tail: !!(opts && opts.tail), state: store.state });
  }
  /** A piece of the messages before a view's recent part, as JSON text; null when the view is gone. */
  function older(token, from) { return chat.post({ older: String(token), from: Number(from) || 0 }); }
  function close() { chat.close(); figures.close(); }
  return { read, older, close, owns: token => String(token).startsWith('w') };
}

if (!isMainThread && workerData && workerData.dataDir) {
  const { createProviders } = require('./providers');
  const views = require('./sessionView').createViews('w');
  const opened = new Map(); // provider|file -> { size, mtimeMs, token, text }: the last answers of ?tail=1
  // The providers read their settings from this store: its state is replaced by the copy each job
  // brings, and nothing the worker does is saved.
  const store = { state: {}, save() {} };
  let providers = null;
  parentPort.on('message', m => {
    try {
      if (m.older != null) return parentPort.postMessage({ id: m.id, text: views.older(m.older, m.from) });
      store.state = m.state || {};
      // Built once: providers keep caches worth keeping (a session's metadata by file and size).
      providers = providers || createProviders({ dataDir: workerData.dataDir, store });
      const p = providers.get(m.provider);
      if (!p || typeof p[m.method] !== 'function') return parentPort.postMessage({ id: m.id, text: null });
      // A chat opened again unchanged (same size and time) gets the answer built last time: a long
      // one costs seconds to read and price (59k messages: 2.3 s). Its older part must still be kept.
      const tail = m.tail && m.method === 'transcript';
      let st = null;
      if (tail && typeof m.handle === 'string') { try { st = require('fs').statSync(m.handle); } catch {} }
      const key = st ? `${m.provider}|${m.handle}` : null, hit = key && opened.get(key);
      if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs && (!hit.token || views.has(hit.token))) return parentPort.postMessage({ id: m.id, text: hit.text });
      let out = p[m.method](m.handle);
      if (tail && out) out = views.open(out);
      const text = JSON.stringify(out === undefined ? null : out);
      if (key && out) {
        opened.delete(key); opened.set(key, { size: st.size, mtimeMs: st.mtimeMs, token: out.older ? out.older.token : null, text });
        while (opened.size > 4) opened.delete(opened.keys().next().value);
      }
      parentPort.postMessage({ id: m.id, text });
    } catch (e) {
      parentPort.postMessage({ id: m.id, error: String((e && e.message) || e) });
    }
  });
}

module.exports = { createOffload };
