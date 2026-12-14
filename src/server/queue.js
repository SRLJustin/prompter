'use strict';
// Messages queued while a session's reply is running. Each session's queue is sent in order,
// one message per turn: when a turn ends (runs.onEnd) the next one starts, whether or not any
// window is showing that session. A turn the user stopped leaves the queue waiting.
// Saved to <dataDir>/queue.json (when given), so queued messages survive quitting Prompter; on
// the next start, sessions with nothing running send their next message (resumeIdle).

const fs = require('fs');

function createQueue({ startTurn, file = null }) {
  const queues = new Map(); // sessionId -> [{ id, body, at }]
  let seq = 0;
  if (file) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const [sid, list] of Object.entries(saved.queues || {})) if (Array.isArray(list) && list.length) queues.set(sid, list.filter(q => q && q.body && typeof q.body.text === 'string'));
      seq = Math.max(Number(saved.seq) || 0, ...[...queues.values()].flat().map(q => q.id || 0));
    } catch {}
  }
  function save() {
    if (!file) return;
    try { fs.writeFileSync(file + '.tmp', JSON.stringify({ seq, queues: Object.fromEntries(queues) }), { mode: 0o600 }); fs.renameSync(file + '.tmp', file); } catch {}
  }
  const set = (sid, list) => { if (list.length) queues.set(sid, list); else queues.delete(sid); save(); };
  const get = sid => queues.get(sid) || [];
  const view = q => ({ id: q.id, text: q.body.text, at: q.at });

  // Text is kept trimmed: the CLI trims a message it takes up, and a message sent into a running
  // reply is matched by its text when the CLI repeats it (runs.js push), so both must agree.
  const clean = body => (body && typeof body.text === 'string' ? { ...body, text: body.text.trim() } : body);
  function add(sid, body) {
    const item = { id: ++seq, body: clean(body), at: Date.now() };
    set(sid, [...get(sid), item]);
    return item;
  }
  function take(sid, id) {
    const list = get(sid), i = list.findIndex(q => q.id === id);
    if (i < 0) return null;
    const [item] = list.splice(i, 1);
    set(sid, list);
    return item;
  }
  function front(sid, id) {
    const item = take(sid, id);
    if (!item) return false;
    set(sid, [item, ...get(sid)]);
    return true;
  }
  /** Start the session's next queued message: { runId, text, id } or null. A refused one is dropped. */
  // One at a time per session: starting a turn takes a while (the upstream sync), and two wake-ups
  // firing together would each start one. A refused message is dropped and the next one goes:
  // stopping there left the messages behind it in an idle session, with nothing to send them.
  const draining = new Set();
  async function drain(sid) {
    if (draining.has(sid)) return null;
    draining.add(sid);
    try {
      for (;;) {
        const item = get(sid)[0];
        if (!item) return null;
        take(sid, item.id);
        try {
          const r = await startTurn({ ...item.body, sessionId: sid });
          return { runId: r.runId, text: item.body.text, id: item.id, ...(r.sync ? { sync: r.sync } : {}) };
        } catch (e) {
          // Busy (a terminal took the session meanwhile): keep it for the next turn end, or retry().
          if (e.status === 409) { set(sid, [item, ...get(sid)]); return null; }
        }
      }
    } finally { draining.delete(sid); }
  }
  /** Startup: send the next message of every session that has nothing running. */
  function resumeIdle(isIdle) { for (const sid of [...queues.keys()]) if (isIdle(sid)) drain(sid); }
  /** Sessions with a message waiting and no turn being started for it. */
  const waitingSessions = () => [...queues.keys()].filter(sid => !draining.has(sid));
  /** Replace one queued message's text (edited in place). */
  function edit(sid, id, text) { const q = get(sid).find(x => x.id === id); if (!q) return false; q.body = clean({ ...q.body, text }); save(); return true; }
  return { add, take, front, drain, view, resumeIdle, waitingSessions, edit, list: sid => get(sid).map(view) };
}

module.exports = { createQueue };
