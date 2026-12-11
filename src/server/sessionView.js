'use strict';
// A chat opened from its end.
//
// A long chat's whole record is tens of megabytes of JSON. Handed to the window in one piece it
// stops the app twice on every switch into that chat: the main process while it passes it on, the
// window while it takes it in. The window needs the last few exchanges to draw the chat; the
// history above them it builds in idle time anyway. So a record is opened as a view:
//
//   const views = createViews('w');
//   views.open(transcript) -> { ...transcript, messages: <the recent part>, older?: { token, count, scan } }
//   views.older(token, from) -> '{"messages":[...],"next":<index|null>}' (JSON text) or null (view gone)
//
// `older.count` messages come before the ones given; older() hands them out from index `from` in
// pieces of about a megabyte, oldest first. `older.scan` is what the window has to know of them
// at once: the model switches in force (fallbackScan).
//
// Every message without a uuid gets a key `k` (its place among its kind), so the window can tell
// which messages of a later read it has drawn, without the whole record at hand.

const KEEP = 4;            // views kept for their older part (one per chat opened lately)
const PART_BYTES = 1 << 20;
const PART_COUNT = 500;

// The same test as the window's (src/web/app.js: isNoise): text the CLI put in, not the user.
const isNoise = t => !t || /^\s*<(system-reminder|local-command|command-|bash-)/.test(t) || t.startsWith('Caveat:');

/**
 * Where the recent part of a chat starts: at a message of the user's, so no turn is split. It
 * holds `turns` turns, or fewer once it passes `maxBytes` (one turn at least): a few turns of big
 * tool output came to 4 MB and 160k elements to draw on every switch.
 */
function recentStart(msgs, turns = 6, minRecords = 80, maxBytes = 1 << 20) {
  if (msgs.length < 250) return 0;
  const isUserText = m => {
    if (!m || m.type !== 'user') return false;
    const c = m.message && m.message.content;
    return typeof c === 'string' ? !isNoise(c) : Array.isArray(c) && c.some(b => b && b.type === 'text' && !isNoise(b.text));
  };
  let k = 0, n = 0, bytes = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (bytes <= maxBytes) bytes += JSON.stringify(msgs[i]).length;
    if (!isUserText(msgs[i])) continue;
    n++; k = i;
    if ((n >= turns && msgs.length - i >= minRecords) || bytes > maxBytes) break;
  }
  return k;
}

/** A key for each message that has no uuid: its kind, what it belongs to and its number there. */
function addKeys(msgs) {
  const n = {};
  for (const m of msgs) {
    if (!m || m.uuid) continue;
    const p = m.parent || '';
    m.k = `${m.type}:${p}:${n[p] = (n[p] || 0) + 1}`;
  }
  return msgs;
}

/**
 * What decides which model a chat is on after a refusal (the window's trackFallback), from
 * messages the window does not get yet: the refusal notes, and each run of replies by its model.
 */
function fallbackScan(msgs) {
  const out = [];
  let last = null;
  for (const m of msgs) {
    if (!m) continue;
    if (m.type === 'note') { if (m.kind === 'refusal' && m.to) { out.push(m); last = null; } continue; }
    const model = m.type === 'assistant' && m.message && m.message.model;
    if (!model || model === last) continue;
    out.push({ type: 'assistant', message: { model } });
    last = model;
  }
  return out;
}

function createViews(prefix = 'v') {
  const kept = new Map(); // token -> the messages before the recent part
  const mark = `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  let seq = 0;
  function open(tr) {
    const msgs = addKeys(Array.isArray(tr && tr.messages) ? tr.messages : []);
    const k = recentStart(msgs);
    if (!k) return { ...tr, messages: msgs };
    const token = `${mark}-${++seq}`, before = msgs.slice(0, k);
    kept.set(token, before);
    while (kept.size > KEEP) kept.delete(kept.keys().next().value);
    return { ...tr, messages: msgs.slice(k), older: { token, count: k, scan: fallbackScan(before) } };
  }
  function older(token, from) {
    const msgs = kept.get(String(token));
    if (!msgs) return null;
    let i = Math.max(0, Math.floor(Number(from)) || 0), bytes = 0;
    const parts = [];
    while (i < msgs.length && parts.length < PART_COUNT && bytes < PART_BYTES) { const s = JSON.stringify(msgs[i++]); parts.push(s); bytes += s.length; }
    return `{"messages":[${parts.join(',')}],"next":${i < msgs.length ? i : 'null'}}`;
  }
  return { open, older, owns: token => String(token).startsWith(prefix), has: token => kept.has(String(token)) };
}

module.exports = { createViews, recentStart, addKeys, fallbackScan, isNoise };
