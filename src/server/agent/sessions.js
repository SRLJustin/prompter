'use strict';
// Transcripts of the built-in agent (API providers): one JSONL file per session in
// <dataDir>/sessions/<providerId>/<sessionId>.jsonl. Written by the turn process (./turn.js),
// read by the provider (../providers/compat).
//
// Records:
//   { t: 'meta', id, provider, cwd, createdAt }
//   { t: 'title', title }                         a rename; the last one wins
//   { t: 'aititle', title }                       a name the model gave; shown until a rename
//   { t: 'system', set, custom, append }          the session's instructions from here on (./turn.js)
//   { t: 'msg', uuid, ts, m, model?, usage?, cost?, err? }   cost: USD, for a reply whose price was known
//   { t: 'compact', uuid, ts, summary, auto?, model?, usage?, cost? }   the conversation so far was replaced by
//                                                 this summary (./turn.js): what is sent starts here
// `m` is the message exactly as the chat completions API takes it back: { role: 'user', content },
// { role: 'assistant', content, tool_calls?, reasoning? } or { role: 'tool', tool_call_id, content }.
// `reasoning` (the model's thinking text) is kept for display only and never sent back.

const { dayOf } = require('../stats');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const sessionsDir = (dataDir, providerId) => path.join(dataDir, 'sessions', providerId);
const fileFor = (dir, id) => path.join(dir, `${id}.jsonl`);

function readRecords(file) {
  const out = [];
  for (const l of fs.readFileSync(file, 'utf8').split('\n')) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch {} }
  return out;
}
function append(file, rec) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, JSON.stringify(rec) + '\n', { mode: 0o600 });
}
function create(dir, { provider, cwd }) {
  const id = crypto.randomUUID();
  append(fileFor(dir, id), { t: 'meta', id, provider, cwd, createdAt: Date.now() });
  return id;
}
const msgRecord = (m, extra = {}) => ({ t: 'msg', uuid: crypto.randomUUID(), ts: Date.now(), m, ...extra });

/** How a compaction's summary goes back to the model: as the message the conversation continues from. */
const summaryMessage = summary => ({ role: 'user', content: `This conversation continues from an earlier part that was compacted to save context. Summary of that part:\n\n${summary}` });
const isCompact = r => r.t === 'compact' && typeof r.summary === 'string' && !!r.summary;

/** The messages to send back to the API: as stored, without display-only fields, from the last compaction on. */
function apiMessages(recs) {
  const out = [];
  let from = -1;
  for (let i = recs.length - 1; i >= 0; i--) if (isCompact(recs[i])) { from = i; break; }
  if (from >= 0) { out.push(summaryMessage(recs[from].summary)); recs = recs.slice(from + 1); }
  let open = []; // tool call ids of the last assistant message still without a result
  // A turn that was killed mid-tool leaves calls unanswered, which strict APIs reject for good:
  // answer them here.
  const close = () => { for (const id of open) out.push({ role: 'tool', tool_call_id: id, content: 'Interrupted before this finished.' }); open = []; };
  for (const r of recs) {
    if (r.t !== 'msg' || !r.m) continue;
    const { reasoning, ...m } = r.m;
    if (m.role === 'tool') { if (!open.includes(m.tool_call_id)) continue; open = open.filter(id => id !== m.tool_call_id); }
    else close();
    out.push(m);
    if (m.role === 'assistant') open = (m.tool_calls || []).map(t => t.id);
  }
  close();
  return out;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(p => (p && typeof p.text === 'string' ? p.text : '')).join('');
  return '';
}
function parseArgs(s) { try { const v = JSON.parse(s || '{}'); return v && typeof v === 'object' ? v : { value: v }; } catch { return { arguments: String(s || '') }; } }

/** One stored message as the UI's (Anthropic-style) message: { type, message, ts, uuid }. */
function displayMessage(r) {
  const m = r.m, ts = r.ts ? new Date(r.ts).toISOString() : null;
  if (m.role === 'user') return { type: 'user', message: { role: 'user', content: textOf(m.content) }, ts, uuid: r.uuid };
  if (m.role === 'tool') return { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: textOf(m.content), ...(r.err ? { is_error: true } : {}) }] }, ts, uuid: r.uuid };
  const content = [];
  if (m.reasoning) content.push({ type: 'thinking', thinking: m.reasoning });
  const text = textOf(m.content);
  if (text) content.push({ type: 'text', text });
  for (const tc of m.tool_calls || []) content.push({ type: 'tool_use', id: tc.id, name: tc.function && tc.function.name, input: parseArgs(tc.function && tc.function.arguments) });
  return { type: 'assistant', message: { role: 'assistant', id: r.uuid, content, ...(r.model ? { model: r.model } : {}), ...(r.usage ? { usage: r.usage } : {}) }, ts, uuid: r.uuid };
}
/** A compaction as the chat shows it: a divider, then the summary (folded). */
const compactMessages = r => [{ type: 'divider', text: `Conversation compacted${r.auto ? ' (the context was full)' : ''}`, uuid: r.uuid }, { type: 'compact', text: r.summary, uuid: r.uuid }];
const transcript = recs => recs.flatMap(r => (r.t === 'msg' && r.m ? [displayMessage(r)] : isCompact(r) ? compactMessages(r) : []));

/**
 * What a session cost, in the shape the Claude provider's has (providers/claude/costs.js):
 * { total, main, subagents, subagentFiles, byModel, unpriced, perReply }. A reply counts with the
 * cost recorded with it; one from before costs were recorded, at `priceFor(model, ts)` (today's
 * prices, or null). `usd` is the pricing function of agent/chat.js.
 */
function sessionCost(file, priceFor, usd) {
  const out = { total: 0, main: 0, subagents: 0, subagentFiles: 0, byModel: {}, byDay: {}, unpriced: [], perReply: {} };
  const unpriced = new Set();
  for (const r of readRecords(file)) {
    // A compaction is a model call too, and is paid like a reply.
    if (!(r.t === 'msg' && r.m && r.m.role === 'assistant') && !isCompact(r)) continue;
    if (!r.usage) continue;
    const model = r.model || 'unknown', u = r.usage;
    const c = typeof r.cost === 'number' ? r.cost : usd(u, priceFor(model, r.ts));
    const b = out.byModel[model] || (out.byModel[model] = { usd: 0, replies: 0, inp: 0, out: 0, cr: 0, cw: 0, priced: false });
    b.replies++; b.inp += u.input_tokens || 0; b.out += u.output_tokens || 0; b.cr += u.cache_read_input_tokens || 0;
    const t = typeof r.ts === 'number' ? r.ts : Date.parse(r.ts), dk = t ? dayOf(t) : '?', day = out.byDay[dk] || (out.byDay[dk] = {});
    const db = day[model] || (day[model] = { usd: 0, replies: 0, inp: 0, out: 0, cr: 0, cw: 0 });
    db.replies++; db.inp += u.input_tokens || 0; db.out += u.output_tokens || 0; db.cr += u.cache_read_input_tokens || 0;
    if (c != null) db.usd += c;
    if (c == null) { unpriced.add(model); continue; }
    b.priced = true; b.usd += c; out.total += c; out.main += c; out.perReply[r.uuid] = c;
  }
  out.unpriced = [...unpriced].filter(m => !out.byModel[m].priced);
  return out;
}

const metaCache = new Map(); // file -> { mtimeMs, size, meta }
function sessionMeta(file) {
  const st = fs.statSync(file);
  const c = metaCache.get(file);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.meta;
  let id = path.basename(file, '.jsonl'), cwd = null, provider = null, title = null, aiTitle = null, first = null, reply = null, model = null, usage = null, lastAt = null, n = 0, compacted = null;
  for (const r of readRecords(file)) {
    if (r.t === 'meta') { cwd = r.cwd || cwd; provider = r.provider || provider; id = r.id || id; }
    else if (r.t === 'title' && r.title) title = r.title;
    else if (r.t === 'aititle' && r.title) aiTitle = r.title;
    // A compaction since the last reply: the next request sends the summary, not what that reply read.
    else if (isCompact(r)) { compacted = Math.ceil(r.summary.length / 3.2); lastAt = r.ts || lastAt; model = r.model || model; }
    else if (r.t === 'msg' && r.m) {
      n++;
      // The last request, not the last reply: a message from the user or a tool result is written
      // as its request goes out, and that request warms the cache even when no reply follows it
      // (the turn was stopped, failed, or is one the app lost track of).
      lastAt = r.ts || lastAt;
      if (!first && r.m.role === 'user') first = textOf(r.m.content);
      if (r.m.role === 'assistant') { compacted = null; model = r.model || model; usage = r.usage || usage; if (!reply) reply = textOf(r.m.content); }
    }
  }
  const named = title || aiTitle;
  const clean = String(named || first || 'New session').replace(/\s+/g, ' ').trim();
  const meta = {
    id, cwd, provider, title: clean.length > 80 && !named ? clean.slice(0, 80) + '...' : clean, model, mtime: st.mtimeMs, size: st.size, empty: n === 0,
    contextTokens: compacted != null ? compacted : usage ? (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.output_tokens || 0) : null, lastApiAt: lastAt,
  };
  metaCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, meta, untitled: named || !first ? null : { prompt: first, reply: reply || '', model } });
  return meta;
}
/** { prompt, reply, model } of a session nobody has named yet (first message and first answer), else null. */
function untitled(file) {
  sessionMeta(file);
  const c = metaCache.get(file);
  return (c && c.untitled) || null;
}

function listSessions(dir, limit) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (!n.endsWith('.jsonl') || !ID_RE.test(n.slice(0, -6))) continue;
    try { const m = sessionMeta(path.join(dir, n)); if (!m.empty) out.push(m); } catch {}
  }
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, limit);
}
function findSession(dir, id) {
  if (!ID_RE.test(String(id || ''))) return null;
  const f = fileFor(dir, id);
  try { return fs.statSync(f).isFile() ? f : null; } catch { return null; }
}

/** Copy a session, optionally only up to (and including) the message with `atUuid`. */
function fork(dir, file, { atUuid = null, title = null } = {}) {
  const recs = readRecords(file);
  const id = crypto.randomUUID(), out = [];
  let hit = !atUuid;
  for (const r of recs) {
    if (r.t === 'meta') { out.push({ ...r, id, createdAt: Date.now() }); continue; }
    out.push(r);
    if (atUuid && r.uuid === atUuid) { hit = true; break; }
  }
  if (!hit) throw new Error('that message is not in this session');
  // A cut must not end on an assistant message whose tool calls were never answered.
  while (out.length && out[out.length - 1].t === 'msg' && out[out.length - 1].m.role === 'assistant' && (out[out.length - 1].m.tool_calls || []).length) out.pop();
  if (title) out.push({ t: 'title', title });
  const dest = fileFor(dir, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(dest, out.map(r => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
  return { sessionId: id };
}

function trash(file, trashDir) {
  fs.mkdirSync(trashDir, { recursive: true });
  let dest = path.join(trashDir, path.basename(file));
  if (fs.existsSync(dest)) dest = path.join(trashDir, `${Date.now()}-${path.basename(file)}`);
  fs.renameSync(file, dest);
  metaCache.delete(file);
  return dest;
}
function restore(from, to, trashDir, dir) {
  const inside = (child, parent) => { const rel = path.relative(parent, child); return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel); };
  if (!inside(path.resolve(from), path.resolve(trashDir)) || !inside(path.resolve(to), path.resolve(dir))) throw new Error('not a trashed session of this provider');
  if (!fs.existsSync(from)) throw new Error('the trashed transcript is gone');
  if (fs.existsSync(to)) throw new Error('a session with this id exists already');
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
  return to;
}

module.exports = { summaryMessage, isCompact, compactMessages, ID_RE, sessionsDir, fileFor, readRecords, append, create, msgRecord, apiMessages, displayMessage, transcript, sessionCost, sessionMeta, untitled, listSessions, findSession, fork, trash, restore, textOf, parseArgs };
