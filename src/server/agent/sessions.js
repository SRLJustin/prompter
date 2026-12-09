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
//   { t: 'msg', uuid, ts, m, model?, usage?, cost?, err?, images? }   cost: USD, for a reply whose price was known
//   { t: 'sub', parent, ...as msg }               a message of a sub-agent (the Agent tool, ./turn.js): `parent` is
//                                                 the Agent call's id. Shown inside that step, counted in the
//                                                 costs, never sent back: the parent only gets the final answer
//   { t: 'aux', kind, uuid, ts, model?, usage?, cost? }   a model call that is no message: the suggested reply ('suggest'), a web
//                                                 search ('search'), a sub-agent's call whose message was not kept ('sub', with `parent`)
//   { t: 'ctx', model, contextWindow, system, tools }   what a turn sent besides the messages: the model's context
//                                                 window (null: unknown) and the sizes, in characters, of the
//                                                 instructions and the tool definitions. Written when it changes
//   { t: 'cap', model, images: false }            the model turned out not to take images: none are sent to it
//   { t: 'allow', rule }                          an "Always allow" answer kept for the session (./turn.js)
//   { t: 'compact', uuid, ts, summary, auto?, model?, usage?, cost? }   the conversation so far was replaced by
//                                                 this summary (./turn.js): what is sent starts here
// `m` is the message exactly as the chat completions API takes it back: { role: 'user', content },
// { role: 'assistant', content, tool_calls?, reasoning? } or { role: 'tool', tool_call_id, content }.
// `reasoning` (the model's thinking text) is kept for display only and never sent back.
//
// Images are kept by path, not by content: `images: [{ path, type, label? }]` on the record of the
// user message whose attachments they are, or of the tool result (Read) that returned one. The
// message itself stays text, as the chat shows it; ./turn.js reads the files when it sends them.

const { dayOf } = require('../stats');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { stripSync } = require('../providers/title');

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
// A message's images ride along under a symbol: JSON leaves it out, so a message can go to the
// API as it is, and the turn finds them when it builds the request.
const IMAGES = Symbol('images');
const validImages = list => (Array.isArray(list) ? list.filter(i => i && typeof i.path === 'string' && typeof i.type === 'string' && /^image\/[a-z0-9.+-]+$/.test(i.type)) : []);
const withImages = (m, images) => { const v = validImages(images); return v.length ? { ...m, [IMAGES]: v } : m; };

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
    const { reasoning, ...plain } = r.m;
    const m = r.images ? withImages(plain, r.images) : plain;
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
const compactMessages = r => [{ type: 'divider', text: `Conversation compacted${r.auto ? ' automatically' : ''}`, uuid: r.uuid }, { type: 'compact', text: r.summary, uuid: r.uuid }];
/** A sub-agent's message as the chat shows it, inside the Agent step `parent`. */
const subMessage = r => ({ type: 'sub', parent: r.parent, message: displayMessage(r).message });
const isSub = r => r.t === 'sub' && !!r.m && typeof r.parent === 'string';
const transcript = recs => recs.flatMap(r => (r.t === 'msg' && r.m ? [displayMessage(r)] : isSub(r) ? [subMessage(r)] : isCompact(r) ? compactMessages(r) : []));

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
    // A sub-agent's calls: its messages, or only their cost when its work was not kept (aux, kind 'sub').
    const sub = (isSub(r) && r.m.role === 'assistant') || (r.t === 'aux' && r.kind === 'sub');
    if (!(r.t === 'msg' && r.m && r.m.role === 'assistant') && !isCompact(r) && !sub && r.t !== 'aux') continue;
    if (!r.usage) continue;
    const model = r.model || 'unknown', u = r.usage;
    const c = typeof r.cost === 'number' ? r.cost : usd(u, priceFor(model, r.ts));
    const b = out.byModel[model] || (out.byModel[model] = { usd: 0, replies: 0, inp: 0, out: 0, cr: 0, cw: 0, priced: false });
    b.replies++; b.inp += u.input_tokens || 0; b.out += u.output_tokens || 0; b.cr += u.cache_read_input_tokens || 0; b.cw += u.cache_creation_input_tokens || 0;
    const t = typeof r.ts === 'number' ? r.ts : Date.parse(r.ts), dk = t ? dayOf(t) : '?', day = out.byDay[dk] || (out.byDay[dk] = {});
    const db = day[model] || (day[model] = { usd: 0, replies: 0, inp: 0, out: 0, cr: 0, cw: 0 });
    db.replies++; db.inp += u.input_tokens || 0; db.out += u.output_tokens || 0; db.cr += u.cache_read_input_tokens || 0; db.cw += u.cache_creation_input_tokens || 0;
    if (c != null) db.usd += c;
    if (c == null) { unpriced.add(model); continue; }
    b.priced = true; b.usd += c; out.total += c;
    // A sub-agent's replies are counted apart, as the Claude provider's are; they are in this same file.
    if (sub) out.subagents += c; else { out.main += c; if (r.t !== 'aux') out.perReply[r.uuid] = c; }
  }
  out.unpriced = [...unpriced].filter(m => !out.byModel[m].priced);
  return out;
}

/** What one reply had in the model's context: all it read, cached or not, and what it wrote. */
const usedTokens = u => (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);

// Context use (GET /api/session/<id>/usage), in the shape the Claude provider passes on from its
// CLI: { totalTokens, maxTokens, percentage, categories: [{ id, name, tokens, kind? }] }.
// The total is the service's own count for the last reply when there is one (and nothing was
// compacted since); how it divides is an estimate from the sizes of what is sent (characters /
// 3.2), scaled to that total. Without a count the estimate is the total. `id` picks the colour the
// window has for a category; `note` says where the figures are from.
const CHARS_PER_TOKEN = 3.2, IMAGE_TOKENS = 1000, ASSUMED_WINDOW = 120000;
function contextUsage(file) {
  const all = readRecords(file);
  let from = -1, ctx = null;
  for (let i = all.length - 1; i >= 0; i--) if (isCompact(all[i])) { from = i; break; }
  for (const r of all) if (r.t === 'ctx') ctx = r;
  const c = { system: (ctx && ctx.system) || 0, tools: (ctx && ctx.tools) || 0, summary: from >= 0 ? summaryMessage(all[from].summary).content.length : 0, messages: 0, calls: 0, results: 0 };
  let images = 0, usage = null;
  for (const r of all.slice(from + 1)) {
    if (r.t !== 'msg' || !r.m) continue;
    const len = textOf(r.m.content).length;
    if (r.m.role === 'tool') c.results += len; else c.messages += len;
    if (r.m.role === 'assistant') { c.calls += (r.m.tool_calls || []).reduce((n, t) => n + JSON.stringify(t).length, 0); usage = r.usage || usage; }
    images += validImages(r.images).length;
  }
  const est = Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v / CHARS_PER_TOKEN]));
  est.images = images * IMAGE_TOKENS;
  const sum = Object.values(est).reduce((a, b) => a + b, 0);
  const measured = usage ? usedTokens(usage) : 0;
  const k = measured && sum ? measured / sum : 1, total = Math.round(measured || sum);
  const known = ctx && ctx.contextWindow > 0, max = known ? ctx.contextWindow : ASSUMED_WINDOW;
  const cat = (id, name, key) => ({ id, name, tokens: Math.round(est[key] * k) });
  const categories = [cat('system_prompt', 'System prompt', 'system'), cat('system_tools', 'Tool definitions', 'tools'), cat('memory_files', 'Summary of the compacted part', 'summary'), cat('messages', 'Messages', 'messages'),
    cat('skills', 'Tool calls', 'calls'), cat('mcp_tools', 'Tool results', 'results'), cat('custom_agents', 'Images', 'images'), { id: 'free', kind: 'free', name: 'Free space', tokens: Math.max(0, max - total) }];
  return { totalTokens: total, maxTokens: max, percentage: Math.round(total / max * 100), categories, model: (ctx && ctx.model) || null,
    note: `${measured ? 'total from the last reply, split estimated' : 'estimated from the text'}${known ? '' : '; window assumed'}` };
}

const metaCache = new Map(); // file -> { mtimeMs, size, meta }
function sessionMeta(file) {
  const st = fs.statSync(file);
  const c = metaCache.get(file);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.meta;
  let id = path.basename(file, '.jsonl'), cwd = null, provider = null, title = null, aiTitle = null, first = null, reply = null, model = null, usage = null, lastAt = null, n = 0, compacted = null, win = null;
  for (const r of readRecords(file)) {
    if (r.t === 'meta') { cwd = r.cwd || cwd; provider = r.provider || provider; id = r.id || id; }
    else if (r.t === 'title' && r.title) title = r.title;
    else if (r.t === 'aititle' && r.title) aiTitle = r.title;
    else if (r.t === 'ctx') win = r.contextWindow > 0 ? r.contextWindow : null;
    else if (r.t === 'sub' || r.t === 'aux') lastAt = r.ts || lastAt; // a request, but not the conversation's own context
    // A compaction since the last reply: the next request sends the summary, not what that reply read.
    else if (isCompact(r)) { compacted = Math.ceil(r.summary.length / 3.2); lastAt = r.ts || lastAt; model = r.model || model; }
    else if (r.t === 'msg' && r.m) {
      n++;
      // The last request, not the last reply: a message from the user or a tool result is written
      // as its request goes out, and that request warms the cache even when no reply follows it
      // (the turn was stopped, failed, or is one the app lost track of).
      lastAt = r.ts || lastAt;
      if (!first && r.m.role === 'user') first = stripSync(textOf(r.m.content)) || null;
      if (r.m.role === 'assistant') { compacted = null; model = r.model || model; usage = r.usage || usage; if (!reply) reply = textOf(r.m.content); }
    }
  }
  const named = title || aiTitle;
  const clean = String(named || first || 'New session').replace(/\s+/g, ' ').trim();
  const meta = {
    id, cwd, provider, title: clean.length > 80 && !named ? clean.slice(0, 80) + '...' : clean, model, mtime: st.mtimeMs, size: st.size, empty: n === 0,
    contextTokens: compacted != null ? compacted : usage ? usedTokens(usage) : null, lastApiAt: lastAt,
    // The model's context window as the last turn knew it (null: the service's model list does not say).
    ...(win ? { contextWindow: win } : {}),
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

module.exports = { IMAGES, withImages, validImages, subMessage, isSub, usedTokens, contextUsage, summaryMessage, isCompact, compactMessages, ID_RE, sessionsDir, fileFor, readRecords, append, create, msgRecord, apiMessages, displayMessage, transcript, sessionCost, sessionMeta, untitled, listSessions, findSession, fork, trash, restore, textOf, parseArgs };
