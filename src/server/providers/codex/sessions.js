'use strict';
// Reading the Codex CLI's session rollouts:
//   $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<YYYY-MM-DDTHH-MM-SS>-<thread uuid>[_<rollout uuid>].jsonl
// Each line is { timestamp, type, payload } with type session_meta | response_item | event_msg |
// turn_context | compacted | ... (codex-rs/history, codex-rs/protocol/src/models.rs).
// The rollout format is not a public contract: unknown records are skipped and nothing throws on
// a malformed line. Recent CLIs may compress old rollouts to .jsonl.zst; those are read when this
// Node has zstd (22.15+), otherwise left out of the list. (Unverified against a real compressed file.)

const { dayOf } = require('../../stats');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { sessionsDir, sessionIndexFile } = require('./paths');
const { execResult } = require('./exec');
const { isExec, toolUseFromCall, webSearchInput, toolResult, shellString, itemText } = require('./tools');
const { costOf } = require('./prices');
const { stripSync } = require('../title');
const IMPLEMENT = 'Implement the plan.'; // bridge.js sends it when a plan is approved (the same constant there)

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const FILE_RE = new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-(${UUID})(?:_${UUID})?\\.jsonl(\\.zst)?$`);
const CAN_ZSTD = typeof zlib.zstdDecompressSync === 'function';
const CHUNK = 512 * 1024;

const idOf = file => { const m = FILE_RE.exec(path.basename(file)); return m ? m[1] : null; };
// A reverted thread's file carries a rollout id of its own after the thread id; otherwise the
// rollout id is the thread id (codex-rs/protocol HistoryPosition).
const rolloutIdOf = file => { const m = new RegExp(`-(${UUID})(?:_(${UUID}))?\\.jsonl(?:\\.zst)?$`).exec(path.basename(file)); return m ? m[2] || m[1] : null; };
const isZst = file => file.endsWith('.zst');

function parseLines(text, dropFirst, dropLast) {
  const lines = text.split('\n');
  if (dropFirst) lines.shift();
  if (dropLast) lines.pop();
  const out = [];
  for (const l of lines) { if (!l.trim()) continue; try { const r = JSON.parse(l); if (r && typeof r === 'object') out.push(r); } catch {} }
  return out;
}
function readText(file) {
  const buf = fs.readFileSync(file);
  return (isZst(file) ? zlib.zstdDecompressSync(buf) : buf).toString('utf8');
}
function readRecords(file) { return parseLines(readText(file), false, false); }
function readSlice(file, start, len) {
  const fd = fs.openSync(file, 'r');
  try { const buf = Buffer.alloc(len); return buf.subarray(0, fs.readSync(fd, buf, 0, len, start)).toString('utf8'); } finally { fs.closeSync(fd); }
}

// Messages Codex injects with the user role (environment, AGENTS.md, aborted-turn notes...).
const NOISE = /^\s*(<(environment_context|user_instructions|turn_aborted|user_shell_command|subagent_notification|system-reminder|permissions instructions|skill|INSTRUCTIONS)\b|# AGENTS\.md instructions)/;
const isNoise = t => !t || !t.trim() || NOISE.test(t) || /^\s*<([a-z_]+)>[\s\S]*<\/\1>\s*$/.test(t);
const textOf = (content, kind) => (Array.isArray(content) ? content.filter(c => c && c.type === kind && typeof c.text === 'string').map(c => c.text).join('\n') : typeof content === 'string' ? content : '');

// An image in a user message is written as three content items (codex-rs/protocol/src/models.rs
// local_image_content_items): input_text `<image name=[Image #1] path="/p/a.png">` (a local file;
// plain `<image>` for one given by URL), the input_image itself (a data: URL), input_text `</image>`.
const IMAGE_OPEN = /^<image(?: name=\[Image #\d+\](?: path="([^"]*)")?)?>$/, IMAGE_CLOSE = '</image>';
const MAX_INLINE_IMAGE = 8 * 1024 * 1024; // base64 characters; larger ones are named, not embedded
/**
 * A user message's content -> { text, paths, images }: what the user wrote (without the image
 * tags), the local image files it carried, and the images that came without a file, as
 * Anthropic-style image blocks.
 */
function userContent(content) {
  if (typeof content === 'string') return { text: content, paths: [], images: [] };
  const texts = [], paths = [], images = [];
  let local = false;
  for (const c of Array.isArray(content) ? content : []) {
    if (!c || typeof c !== 'object') continue;
    if (c.type === 'input_text' && typeof c.text === 'string') {
      const m = IMAGE_OPEN.exec(c.text);
      if (m) { local = !!m[1]; if (m[1]) paths.push(m[1]); continue; }
      if (c.text === IMAGE_CLOSE) { local = false; continue; }
      texts.push(c.text);
    } else if (c.type === 'input_image' && !local && typeof c.image_url === 'string') {
      const d = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(c.image_url);
      if (d && d[2].length <= MAX_INLINE_IMAGE) images.push({ type: 'image', source: { type: 'base64', media_type: d[1], data: d[2] } });
    }
  }
  return { text: texts.join('\n'), paths, images };
}
// Image files of a message that does not name them itself (one sent from the CLI): listed the way
// Prompter lists pasted files (src/server/attachments.js), so the chat shows them the same way.
function withImagePaths(text, paths) {
  if (!paths.length || /<attachments>\n/.test(text)) return text;
  return `${text}\n\n<attachments>\nAttached files:\n${paths.map((p, i) => `[image-${i + 1}]: ${p}`).join('\n')}\n</attachments>`;
}

/** A review the user started (item EnteredReviewMode { target }) as the message that starts one in the chat. */
function reviewCommand(it) {
  const t = it && it.target && typeof it.target === 'object' ? it.target : {};
  const what = t.type === 'custom' && typeof t.instructions === 'string' ? t.instructions : t.type && t.type !== 'uncommittedChanges' && typeof it.user_facing_hint === 'string' ? it.user_facing_hint : '';
  return what.trim() ? `/review ${what.trim()}` : '/review';
}

/** The user's own prompt in a record, or null. */
function userPrompt(r) {
  const p = r.payload;
  if (!p || typeof p !== 'object') return null;
  let t = null;
  if (r.type === 'event_msg' && p.type === 'user_message' && typeof p.message === 'string') t = p.message;
  else if (r.type === 'event_msg' && p.type === 'item_completed' && p.item && p.item.type === 'EnteredReviewMode') return reviewCommand(p.item);
  else if (r.type === 'response_item' && p.type === 'message' && p.role === 'user') t = userContent(p.content).text;
  t = stripSync(t);
  return t && !isNoise(t) ? t : null;
}

// ---- names: the CLI's own (thread/name/set, /rename), read from its session index
let namesCache = null; // { mtimeMs, size, map }
function threadNames() {
  let st; try { st = fs.statSync(sessionIndexFile()); } catch { namesCache = null; return new Map(); }
  if (namesCache && namesCache.mtimeMs === st.mtimeMs && namesCache.size === st.size) return namesCache.map;
  const map = new Map();
  try {
    for (const r of parseLines(fs.readFileSync(sessionIndexFile(), 'utf8'), false, false)) {
      if (typeof r.id !== 'string' || !ID_RE.test(r.id) || typeof r.thread_name !== 'string') continue;
      const name = r.thread_name.replace(/\s+/g, ' ').trim().slice(0, 200);
      if (name) map.set(r.id, name); else map.delete(r.id); // an empty name clears it
    }
  } catch {}
  namesCache = { mtimeMs: st.mtimeMs, size: st.size, map };
  return map;
}

// How long OpenAI keeps a prompt cached after its last use (prompt caching guide, December 2026):
// typically around 30 minutes under the default "24h" retention, and a 30-minute lifetime by
// default from GPT-5.6 on. Unknown for a model of another provider configured in the CLI.
const cacheTtlMs = model => (/^(gpt-|o\d|codex-|chatgpt-)/i.test(String(model || '')) ? 30 * 60e3 : null);

const metaCache = new Map(); // file -> { mtimeMs, size, meta, prompt }
/** The session's metadata; its title is the CLI's own name for it when it has one. */
function sessionMeta(file) {
  const meta = baseMeta(file).meta, name = meta.id ? threadNames().get(meta.id) : null;
  if (!name) return meta;
  const { empty, ...rest } = meta; // a named session is not an empty one
  return { ...rest, title: name, named: true };
}
/** The first message of a session nobody has named yet (for autoTitle), or null. */
function untitledPrompt(file) {
  const c = baseMeta(file);
  return c.meta.id && !threadNames().has(c.meta.id) && c.prompt ? c.prompt : null;
}
function baseMeta(file) {
  const st = fs.statSync(file);
  const cached = metaCache.get(file);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached;
  let head, tail;
  if (isZst(file)) head = tail = readRecords(file);
  else {
    head = parseLines(readSlice(file, 0, Math.min(CHUNK, st.size)), false, st.size > CHUNK);
    const tailStart = Math.max(0, st.size - CHUNK);
    tail = tailStart > 0 ? parseLines(readSlice(file, tailStart, st.size - tailStart), true, false) : head;
  }
  let id = idOf(file), cwd = null, model = null, title = null, subagent = false, parent = null, base = null, agent = null, origin = null;
  for (const r of head) {
    const p = r.payload && typeof r.payload === 'object' ? r.payload : {};
    if (r.type === 'session_meta') {
      if (!id && ID_RE.test(String(p.id || ''))) id = p.id;
      if (!cwd && typeof p.cwd === 'string') cwd = p.cwd;
      if (!origin && typeof p.originator === 'string' && p.originator) origin = p.originator.slice(0, 80); // who started it (./prompts.js PROMPT_SOURCES)
      // Threads spawned by another thread (sub-agents) are not shown as sessions of their own.
      const spawn = p.source && typeof p.source === 'object' && p.source.subagent && typeof p.source.subagent === 'object' ? p.source.subagent.thread_spawn : null;
      if (p.parent_thread_id || (p.source && typeof p.source === 'object' && (p.source.subagent || p.source.sub_agent))) subagent = true;
      // Whose sub-agent it is (SessionMeta.parent_thread_id; SubAgentSource::ThreadSpawn in older files).
      const par = p.parent_thread_id || (spawn && spawn.parent_thread_id);
      if (!parent && typeof par === 'string' && ID_RE.test(par)) parent = par;
      if (!agent) agent = [p.agent_nickname, p.agent_role].find(x => typeof x === 'string' && x) || (spawn && [spawn.agent_nickname, spawn.agent_role].find(x => typeof x === 'string' && x)) || null;
      // A fork that continues another rollout's history instead of copying it (history_base).
      if (!base && p.history_base && typeof p.history_base === 'object' && typeof p.history_base.thread_id === 'string' && ID_RE.test(p.history_base.thread_id)) base = p.history_base;
    }
    if (!title) title = userPrompt(r);
  }
  // The last call to the model (a token_count event follows each one): what it read and wrote is
  // the context a next turn sends again, and its time is when the prompt cache was last used.
  // A compaction after it leaves a context nobody has counted yet.
  let contextTokens = null, contextWindow = null, lastApiAt = null;
  for (const r of head === tail ? head : [...head, ...tail]) {
    const p = r.payload && typeof r.payload === 'object' ? r.payload : null;
    if (!p) continue;
    if (r.type === 'compacted') { contextTokens = null; lastApiAt = Date.parse(r.timestamp) || lastApiAt; continue; }
    if (r.type === 'event_msg' && p.type === 'token_count' && p.info && typeof p.info === 'object') {
      const u = p.info.last_token_usage;
      if (u && typeof u === 'object' && (Number(u.input_tokens) > 0 || Number(u.output_tokens) > 0)) {
        contextTokens = (Number(u.input_tokens) || 0) + (Number(u.output_tokens) || 0); // input includes the cached part
        lastApiAt = Date.parse(r.timestamp) || lastApiAt;
      }
      if (Number(p.info.model_context_window) > 0) contextWindow = Number(p.info.model_context_window);
      continue;
    }
    // A session that only ran a review has no turn context of its own: its settings name the model.
    if (r.type === 'event_msg' && p.type === 'thread_settings_applied' && !model && p.thread_settings && typeof p.thread_settings.model === 'string') { model = p.thread_settings.model; continue; }
    if (r.type !== 'turn_context') continue;
    if (typeof p.model === 'string') model = p.model;
    if (!cwd && typeof p.cwd === 'string') cwd = p.cwd;
  }
  // Such a fork has no first message of its own: it is named after the session it continues.
  if (!title && base) { try { const bf = findRolloutFile(base.thread_id); if (bf && bf !== file) title = baseMeta(bf).prompt; } catch {} }
  const meta = { id, cwd, title: title ? title.replace(/\s+/g, ' ').trim().slice(0, 80) : '(empty session)', mtime: st.mtimeMs, model, size: st.size, contextTokens, contextWindow, lastApiAt, cacheTtlMs: cacheTtlMs(model) };
  if (!title) meta.empty = true;
  if (subagent) meta.subagent = true;
  if (parent) meta.parent = parent;
  if (agent) meta.agent = String(agent).slice(0, 80);
  if (origin) meta.entrypoint = origin;
  const entry = { mtimeMs: st.mtimeMs, size: st.size, meta, prompt: title ? title.slice(0, 2000) : null };
  metaCache.set(file, entry);
  return entry;
}
function forget(file) { metaCache.delete(file); }

const readdir = d => { try { return fs.readdirSync(d); } catch { return []; } };
/** Every rollout file, as { file, id }. */
function listSessionFiles() {
  const out = [], root = sessionsDir();
  for (const y of readdir(root)) for (const m of readdir(path.join(root, y))) for (const d of readdir(path.join(root, y, m))) {
    const dir = path.join(root, y, m, d);
    for (const n of readdir(dir)) { const x = FILE_RE.exec(n); if (x && (!x[2] || CAN_ZSTD)) out.push({ file: path.join(dir, n), id: x[1] }); }
  }
  return out;
}
const mtimeOf = f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };

function findSessionFile(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) return null;
  // A reverted thread has several rollouts for one id: the newest wins.
  let best = null, bestM = -1;
  for (const f of listSessionFiles()) if (f.id === id) { const m = mtimeOf(f.file); if (m > bestM) { best = f.file; bestM = m; } }
  return best;
}
/** The file of a rollout id (a history_base names its prefix that way). */
function findRolloutFile(rolloutId) {
  if (typeof rolloutId !== 'string' || !ID_RE.test(rolloutId)) return null;
  for (const f of listSessionFiles()) if (rolloutIdOf(f.file) === rolloutId) return f.file;
  return null;
}
/** The rollouts of the sub-agents a session started (session_meta.parent_thread_id), oldest first. */
function childFiles(id) {
  const out = [];
  for (const f of listSessionFiles()) {
    if (f.id === id) continue;
    try { const m = baseMeta(f.file).meta; if (m.parent === id) out.push({ file: f.file, id: m.id, agent: m.agent || null, m: mtimeOf(f.file) }); } catch {}
  }
  return out.sort((a, b) => String(a.id).localeCompare(String(b.id))); // ids are UUIDv7: in order of creation
}
/**
 * A session's records with the history it continues: a fork of a paginated thread starts with
 * session_meta.history_base { thread_id (a rollout id), end_ordinal_exclusive, end_byte_offset }
 * instead of a copy of the earlier records (codex-rs/protocol HistoryPosition). The prefix is
 * read from that file, up to that point. Unverified against a real fork: without ordinals in the
 * records the byte offset is used, and a prefix that can't be found is left out.
 */
function historyRecords(file, own, depth = 0) {
  const recs = own || readRecords(file);
  const sm = recs.find(r => r.type === 'session_meta');
  const base = sm && sm.payload && typeof sm.payload === 'object' ? sm.payload.history_base : null;
  if (!base || typeof base !== 'object' || depth > 8) return recs;
  const bf = findRolloutFile(base.thread_id);
  if (!bf || bf === file) return recs;
  let prefix;
  try {
    const end = Number(base.end_ordinal_exclusive), bytes = Number(base.end_byte_offset);
    const all = historyRecords(bf, null, depth + 1);
    if (all.some(r => Number.isFinite(r.ordinal)) && Number.isFinite(end)) prefix = all.filter(r => !Number.isFinite(r.ordinal) || r.ordinal < end);
    else if (bytes > 0 && !isZst(bf)) prefix = parseLines(readSlice(bf, 0, bytes), false, false);
    else prefix = all;
  } catch { return recs; }
  return [...prefix.filter(r => r.type !== 'session_meta'), ...recs];
}
function listSessions(limit) {
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 200;
  const files = listSessionFiles().map(f => ({ ...f, m: mtimeOf(f.file) })).sort((a, b) => b.m - a.m);
  const out = [], seen = new Set();
  for (const f of files) {
    if (out.length >= max) break;
    if (seen.has(f.id)) continue;
    try { const meta = sessionMeta(f.file); if (meta.empty || meta.subagent || !meta.id) continue; seen.add(f.id); out.push(meta); } catch {}
  }
  return out;
}

// ---- message ids
// The chat forks a session at a message by its `uuid`, and resends one from its `parentUuid`
// (src/web/contextmenu/actions.js). A Codex thread can be forked at the end of a turn only
// (thread/fork lastTurnId), so the ids name turns: `u-<turn>` a user message (`u2-<turn>` a
// second one sent into the same turn), `e-<turn>` everything the turn produced. A user message's
// parentUuid is the end of the turn before it. Turn ids are in the rollout (event_msg
// task_started / turn_context.turn_id); a rollout too old to have them gets no ids.
const TURN_RE = /^[\w-]{1,80}$/;
/** A message id -> the turn to fork through (thread/fork lastTurnId), or null. */
function turnOfUuid(uuid) {
  const m = /^(?:e|u\d*)-([\w-]{1,80})$/.exec(typeof uuid === 'string' ? uuid : '');
  return m ? m[1] : null;
}

/**
 * Where a message id cuts a thread, for a fork. A reply (`e-<turn>`) or a later message of a turn
 * (`u2-<turn>`: a turn cannot be cut inside): { through } that turn. A turn's first user message:
 * { through: the turn before it (null for the first), before: its own turn, text: the message },
 * so the fork can end with that message and nothing after it. Null for an id the session has not.
 */
function forkPoint(file, uuid) {
  const m = /^(e|u(\d*))-([\w-]{1,80})$/.exec(typeof uuid === 'string' ? uuid : '');
  if (!m) return null;
  if (m[1] === 'e' || m[2]) return { through: m[3] };
  let msg = null;
  try { msg = loadTranscript(file).find(x => x.type === 'user' && x.uuid === uuid); } catch {}
  if (!msg) return { through: m[3] }; // not in the file as a message of its own: keep its turn
  const c = msg.message.content, text = typeof c === 'string' ? c : (Array.isArray(c) ? c : []).filter(b => b && b.type === 'text').map(b => b.text).join('\n');
  return { through: turnOfUuid(msg.parentUuid), before: m[3], text };
}

/** A persisted file change (protocol.rs FileChange, by path) -> { path, kind, hunks } for the diff view. */
function changeFiles(changes) {
  const { hunksOf } = require('./bridge'); // required late: bridge.js needs this module's helpers too
  const out = [];
  for (const [p, c] of Object.entries(changes && typeof changes === 'object' && !Array.isArray(changes) ? changes : {})) {
    if (!c || typeof c !== 'object') continue;
    const kind = c.type === 'add' ? 'add' : c.type === 'delete' ? 'delete' : 'update';
    const hunks = hunksOf(kind === 'update' ? c.unified_diff : c.content, kind);
    if (hunks.length) out.push({ path: p, kind, hunks, ...(typeof c.move_path === 'string' && c.move_path ? { moveTo: c.move_path } : {}) });
  }
  return out;
}

/**
 * A turn item a paginated thread keeps (event_msg item_completed; protocol/src/items.rs TurnItem,
 * shapes seen with CLI 0.177) -> the step the live turn showed for it (bridge.js toolUseOf):
 * { name, input, content, isError, detail?, files? }, or null for an item that is not a tool step.
 */
function itemStep(it) {
  const failed = it.status === 'failed' || it.status === 'declined' || it.status === 'interrupted';
  switch (it.type) {
    case 'CommandExecution': {
      const code = typeof it.exit_code === 'number' ? it.exit_code : null, out = typeof it.aggregated_output === 'string' ? it.aggregated_output : '';
      return { name: 'Bash', input: { command: shellString(it.command) }, content: it.status === 'declined' ? (out || 'The command was not approved.') : out, isError: failed || (code != null && code !== 0), detail: code != null && code !== 0 ? { exitNote: `Exit code ${code}` } : null };
    }
    case 'FileChange': {
      const { patchText } = require('./bridge'); // required late, as in changeFiles
      const files = changeFiles(it.changes), named = Object.entries(it.changes && typeof it.changes === 'object' ? it.changes : {}).map(([path, c]) => ({ path, kind: c && c.type === 'add' ? 'add' : c && c.type === 'delete' ? 'delete' : 'update' }));
      return { name: 'apply_patch', input: { patch: patchText(files), changes: named }, content: it.status === 'declined' ? 'The change was not approved.' : failed ? 'Patch failed' : 'Patch applied', isError: failed, files: failed ? null : files };
    }
    case 'McpToolCall': {
      const r = it.result && typeof it.result === 'object' ? it.result : null, err = it.error && typeof it.error === 'object' && typeof it.error.message === 'string' ? it.error.message : typeof it.error === 'string' ? it.error : '';
      return { name: `mcp__${it.server || 'server'}__${it.tool || 'tool'}`, input: it.arguments && typeof it.arguments === 'object' ? it.arguments : {}, content: err || (r ? itemText(r.content) || (r.structuredContent != null ? JSON.stringify(r.structuredContent) : '') : ''), isError: failed || !!err };
    }
    case 'Extension':
      if (it.kind !== 'web.search') return null;
      return { name: 'WebSearch', input: webSearchInput(it.action, typeof it.query === 'string' ? it.query : '', it.results), content: Array.isArray(it.results) ? it.results.map(r => (r && typeof r === 'object' ? [r.title, r.url].filter(Boolean).join('\n') : String(r))).join('\n\n') : '', isError: false };
    case 'WebSearch': return { name: 'WebSearch', input: webSearchInput(it.action, typeof it.query === 'string' ? it.query : ''), content: '', isError: false };
    case 'ImageView': return typeof it.path === 'string' ? { name: 'Read', input: { file_path: it.path }, content: '', isError: false } : null;
    default: return null;
  }
}

/**
 * Rollout records -> Anthropic-style messages for the chat view.
 * `o.owners` (a Map) is filled with token_count record -> the id of the reply it paid for, for
 * the cost of each reply (sessionCost). `o.children`: () => the session's sub-agent rollouts.
 */
function loadTranscript(file, recs, o = {}) {
  const out = [];
  let model = null, n = 0, replies = 0;
  const depth = o.depth || 0, pre = o.prefix || '';
  const last = () => out[out.length - 1];
  let cur = null, prevTurn = null, usersInTurn = 0, lastReply = null;
  const waiting = []; // user messages written before their turn's id was
  const results = new Map(); // tool_use id -> its tool_result block, for details that come later
  const spawned = new Map(); // sub-agent thread id -> the tool_use that started it
  const spawnCalls = [];     // Agent tool_use ids, in order
  let reviewing = false; // between a review's EnteredReviewMode and ExitedReviewMode items
  const said = new Set(), asked = new Set(); // call ids of messages to the user, and of questions
  function tagUser(m) {
    if (!cur) { waiting.push(m); return; }
    usersInTurn++;
    m.uuid = `u${usersInTurn > 1 ? usersInTurn : ''}-${cur}`;
    m.parentUuid = prevTurn ? `e-${prevTurn}` : null;
  }
  function turn(id) {
    if (typeof id !== 'string' || !TURN_RE.test(id) || id === cur) return;
    if (cur) prevTurn = cur;
    cur = id; usersInTurn = 0;
    for (const m of waiting.splice(0)) tagUser(m);
  }
  const ended = id => { if (cur && (!id || id === cur)) { prevTurn = cur; cur = null; usersInTurn = 0; } };
  // Consecutive assistant items (reasoning, text, tool calls) share one assistant message, and
  // consecutive tool outputs one user message, like the Messages API.
  function addAssistant(block, ts) {
    const l = last();
    if (l && l.type === 'assistant') { l.message.content.push(block); return; }
    lastReply = `r${pre}${++replies}`;
    out.push({ type: 'assistant', message: { role: 'assistant', id: lastReply, content: [block], ...(model ? { model } : {}) }, ts, ...(cur ? { uuid: `e-${cur}` } : {}) });
  }
  // Code-mode scripts still running: call id -> { block, msg, step, covered }. The tool calls a
  // script makes are items of their own (itemStep); once one is seen, the script's own row goes.
  const execs = new Map(), callIds = new Set();
  const diffs = new Map(); // call id -> the patch its file change made, until its result is written
  const resultMsg = (block, ts, detail) => ({ type: 'user', message: { role: 'user', content: [block] }, ts, toolResults: !detail, ...(cur ? { uuid: `e-${cur}` } : {}), ...(detail ? { detail, solo: true } : {}) });
  function addResult(block, ts, detail) {
    results.set(block.tool_use_id, block);
    // A result with a patch is a message of its own: a message's detail is about its one result.
    const files = diffs.get(block.tool_use_id);
    if (files) { diffs.delete(block.tool_use_id); out.push(resultMsg(block, ts, { files })); return; }
    if (detail) { out.push(resultMsg(block, ts, detail)); return; }
    const l = last();
    if (l && l.type === 'user' && l.toolResults) { l.message.content.push(block); return; }
    out.push(resultMsg(block, ts));
  }
  // The patch a file change made, with its line numbers, for the result of the call that made
  // it (the event is written before or after that result).
  function addDiff(callId, changes) {
    const files = changeFiles(changes); if (!files.length || !callId) return;
    const i = out.findIndex(x => x.type === 'user' && !x.detail && Array.isArray(x.message.content) && x.message.content.some(b => b.type === 'tool_result' && b.tool_use_id === callId));
    if (i < 0) { diffs.set(callId, files); return; }
    const m = out[i], block = m.message.content.find(b => b.tool_use_id === callId);
    if (m.message.content.length === 1) { m.detail = { files }; m.solo = true; delete m.toolResults; return; }
    m.message.content = m.message.content.filter(b => b !== block);
    out.splice(i + 1, 0, { ...resultMsg(block, m.ts, { files }), ...(m.uuid ? { uuid: m.uuid } : {}) });
  }
  /** A step a script's tool call reported (see `execs`); false when the item is some call's own. */
  function scriptStep(it, ts) {
    const id = String(it.id || '');
    if (!id || callIds.has(id) || (!execs.size && !reviewing)) return false; // a reviewer's steps come without a script around them
    const step = itemStep(it); if (!step) return false;
    for (const e of execs.values()) {
      if (e.covered) continue;
      e.covered = true;
      e.msg.message.content = e.msg.message.content.filter(b => b !== e.block);
      if (!e.msg.message.content.length && last() !== e.msg) { const i = out.indexOf(e.msg); if (i >= 0) out.splice(i, 1); }
    }
    callIds.add(id);
    addAssistant({ type: 'tool_use', id, name: step.name, input: step.input }, ts);
    if (step.files && step.files.length) diffs.set(id, step.files);
    addResult({ type: 'tool_result', tool_use_id: id, content: step.content, is_error: step.isError }, ts, step.detail);
    return true;
  }
  // A plan put to the user (plan mode's Plan item): the step the live turn shows for it.
  let planOpen = null, planText = null;
  function proposed(id, text, ts) {
    callIds.add(id); planOpen = id; planText = text;
    addAssistant({ type: 'tool_use', id, name: 'ExitPlanMode', input: { plan: text } }, ts);
  }
  function compacted(p) {
    out.push({ type: 'divider', text: 'Conversation compacted' });
    // The summary the conversation continues from (CompactedItem.message; empty when the service
    // compacted it and kept the summary to itself), shown folded like Claude Code's.
    if (p && typeof p.message === 'string' && p.message.trim()) out.push({ type: 'compact', text: p.message.trim() });
  }
  for (const r of recs || historyRecords(file)) {
    try {
      const p = r.payload && typeof r.payload === 'object' ? r.payload : null, ts = r.timestamp;
      if (r.type === 'turn_context') { if (p && typeof p.model === 'string') model = p.model; if (p) turn(p.turn_id); continue; }
      if (r.type === 'compacted') { compacted(p); continue; }
      if (r.type === 'event_msg' && p) {
        // Most events repeat what the response items already say; these do not.
        if (p.type === 'task_started' || p.type === 'turn_started') turn(p.turn_id);
        else if (p.type === 'task_complete' || p.type === 'turn_complete' || p.type === 'turn_aborted') ended(p.turn_id);
        else if (p.type === 'token_count' && o.owners && lastReply) o.owners.set(r, lastReply);
        else if (p.type === 'patch_apply_end' && p.success !== false) addDiff(String(p.call_id || ''), p.changes);
        else if (p.type === 'item_completed' && p.item && typeof p.item === 'object') {
          // Paginated threads keep the turn's items (protocol/src/items.rs TurnItem, tagged by "type").
          const it = p.item;
          if (it.type === 'EnteredReviewMode') { reviewing = true; const m = { type: 'user', message: { role: 'user', content: reviewCommand(it) }, ts }; tagUser(m); out.push(m); }
          else if (it.type === 'ExitedReviewMode') reviewing = false;
          else if (it.type === 'Plan' && typeof it.text === 'string' && it.text.trim()) proposed(String(it.id || `plan_${++n}`), it.text.trim(), ts);
          else if (scriptStep(it, ts)) { /* shown as a step of its own */ }
          else if (it.type === 'FileChange' && it.status !== 'failed' && it.status !== 'declined') addDiff(String(it.id || ''), it.changes);
          else if (it.type === 'CollabAgentToolCall' && it.tool === 'spawn_agent') for (const t of Array.isArray(it.receiver_thread_ids) ? it.receiver_thread_ids : []) if (typeof t === 'string' && !spawned.has(t)) spawned.set(t, String(it.id || ''));
        }
        continue;
      }
      if (r.type !== 'response_item' || !p) continue;
      switch (p.type) {
        case 'message':
          if (p.role === 'user') {
            const u = userContent(p.content);
            if (isNoise(u.text) && !u.paths.length && !u.images.length) break;
            const text = withImagePaths(isNoise(u.text) ? '' : u.text, u.paths);
            // The message after a plan is its answer (bridge.js proposePlan): approval, or the reason it was turned down.
            if (planOpen) { const ok = text.trim() === IMPLEMENT; addResult({ type: 'tool_result', tool_use_id: planOpen, content: ok ? 'Plan approved' : `Not approved: ${text.trim().slice(0, 500)}`, is_error: !ok }, ts); planOpen = null; }
            const m = { type: 'user', message: { role: 'user', content: u.images.length ? [{ type: 'text', text }, ...u.images] : text }, ts };
            tagUser(m); out.push(m);
          } else if (p.role === 'assistant') {
            const t = textOf(p.content, 'output_text');
            // A plan mode's plan is also written as a message, in <proposed_plan> tags: the item is what is shown.
            const pl = /^\s*<proposed_plan>\s*([\s\S]*?)\s*<\/proposed_plan>\s*$/.exec(t);
            if (pl) { if (pl[1] !== planText) proposed(`plan_${++n}`, pl[1], ts); }
            else if (t) addAssistant({ type: 'text', text: t }, ts);
          }
          break; // developer / system messages are instructions, not conversation
        case 'reasoning': {
          const t = textOf(p.summary, 'summary_text') || textOf(p.content, 'reasoning_text') || textOf(p.content, 'text');
          if (t) addAssistant({ type: 'thinking', thinking: t }, ts);
          break;
        }
        case 'function_call': case 'custom_tool_call': case 'local_shell_call': {
          // A message for the user sent while the work goes on (send_message_to_user_async { message }):
          // the live turn shows it as the agent's message, and so does this.
          if (p.name === 'send_message_to_user_async') {
            let text = ''; try { text = String(JSON.parse(p.arguments).message || ''); } catch {}
            if (text) { said.add(String(p.call_id || '')); addAssistant({ type: 'text', text }, ts); break; }
          }
          const b = toolUseFromCall(p);
          if (!b.id) b.id = `call_${++n}`;
          callIds.add(b.id);
          if (b.name === 'Agent') spawnCalls.push(b.id);
          if (b.name === 'AskUserQuestion') asked.add(b.id);
          addAssistant(b, ts);
          if (isExec(p)) execs.set(b.id, { block: b, msg: last(), step: b, covered: false });
          break;
        }
        case 'function_call_output': case 'custom_tool_call_output': {
          const id = String(p.call_id || ''), result = toolResult(p.output);
          if (said.delete(id)) break;
          const e = execs.get(id);
          if (e) { execs.delete(id); if (e.covered) break; execResult(result, e.step); }
          // The tool only says the question was taken ("accepted"); the answer is the user's next message.
          if (asked.delete(id)) result.content = 'Asked';
          addResult({ type: 'tool_result', tool_use_id: id, ...result }, ts);
          break;
        }
        case 'web_search_call':
          addAssistant({ type: 'tool_use', id: String(p.id || `ws_${++n}`), name: 'WebSearch', input: webSearchInput(p.action) }, ts);
          break;
        case 'compaction': case 'compaction_summary': case 'context_compaction':
          out.push({ type: 'divider', text: 'Conversation compacted' });
          break;
        default:
      }
    } catch { /* skip a record that doesn't have the expected shape */ }
  }
  for (const m of out) { delete m.toolResults; delete m.solo; }
  return depth < 3 && o.children ? withSubagents(out, o.children(), spawned, spawnCalls, results, depth) : out;
}

/**
 * What the session's sub-agents wrote and did, as `sub` records after the message with the Agent
 * step that started each (the events a live turn sends, and the Claude provider's shape). Which
 * step started which sub-agent: the turn's own record of it (a paginated thread's
 * CollabAgentToolCall item), else the result that names the sub-agent's thread id, else their
 * order (the n-th sub-agent to the n-th Agent step). The last two are a best guess: a legacy
 * rollout does not keep the link (collab events are not persisted, codex-rs/rollout/src/policy.rs).
 */
function withSubagents(out, children, spawned, spawnCalls, results, depth) {
  if (!children.length || !spawnCalls.length) return out;
  const byCall = new Map(), free = new Set(spawnCalls);
  const give = (child, call) => { if (call && free.has(call) && !byCall.has(call)) { byCall.set(call, child); free.delete(call); return true; } return false; };
  const rest = [];
  for (const c of children) if (!give(c, spawned.get(c.id))) rest.push(c);
  const rest2 = [];
  for (const c of rest) {
    const call = [...free].find(id => { const b = results.get(id); return b && typeof b.content === 'string' && b.content.includes(c.id); });
    if (!give(c, call)) rest2.push(c);
  }
  for (const c of rest2) give(c, [...free][0]);
  if (!byCall.size) return out;
  const res = [];
  for (const m of out) {
    res.push(m);
    if (m.type !== 'assistant') continue;
    for (const b of m.message.content) {
      const c = b.type === 'tool_use' ? byCall.get(b.id) : null; if (!c) continue;
      let msgs; try { msgs = loadTranscript(c.file, ownRecords(c.file), { depth: depth + 1, prefix: `${String(c.id).slice(-8)}_`, children: () => childFiles(c.id) }); } catch { continue; }
      // The step ends with the sub-agent's answer, as it does live (the call's own result only names the task).
      const answer = [...msgs].reverse().find(s => s.type === 'assistant' && s.message.content.some(x => x.type === 'text'));
      const res0 = results.get(b.id);
      if (answer && res0 && !res0.is_error) res0.content = answer.message.content.filter(x => x.type === 'text').map(x => x.text).join('\n\n');
      for (const s of msgs) {
        if (s.type === 'sub') { res.push(s); continue; } // a sub-agent's own sub-agents: inside their step in its log
        const isResult = s.type === 'user' && Array.isArray(s.message.content) && s.message.content.some(x => x && x.type === 'tool_result');
        if (s.type !== 'assistant' && !isResult) continue; // its prompt is the Agent step's brief
        res.push({ type: 'sub', parent: b.id, message: s.message, ...(s.detail ? { detail: s.detail } : {}) });
      }
    }
  }
  return res;
}

/**
 * A sub-agent's own records: one that inherited its parent's conversation starts with a copy of
 * it (session_meta.subagent_history_start_ordinal: the index of its first own record; seen with
 * CLI 0.177), which is the parent's to show.
 */
function ownRecords(file) {
  const recs = readRecords(file), sm = recs[0] && recs[0].type === 'session_meta' && recs[0].payload && typeof recs[0].payload === 'object' ? recs[0].payload : null;
  const start = sm ? Number(sm.subagent_history_start_ordinal) : NaN;
  return Number.isInteger(start) && start > 0 && start < recs.length ? [recs[0], ...recs.slice(start)] : recs;
}

const inside = (child, parent) => { const r = path.relative(parent, child); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };
function move(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try { fs.renameSync(from, to); }
  catch (e) { if (e.code !== 'EXDEV') throw e; fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL); fs.unlinkSync(from); }
}
// Moves the rollout out of the CLI's sessions folder into Prompter's data dir, keeping its
// YYYY/MM/DD folders so it can be moved back. (The CLI's own session index, if it keeps one,
// isn't touched: unverified whether `codex resume` then still lists the id.)
function trashSession(file, trashRoot) {
  const rel = inside(path.resolve(file), path.resolve(sessionsDir())) ? path.relative(path.resolve(sessionsDir()), path.resolve(file)) : path.basename(file);
  let dest = path.join(trashRoot, 'codex', rel);
  if (fs.existsSync(dest)) dest = path.join(path.dirname(dest), `${Date.now()}`, path.basename(dest));
  move(file, dest);
  forget(file);
  return dest;
}
// Undo for trashSession. Both paths are checked so a tampered state.json can't move arbitrary
// files: the source must be this session's rollout inside Prompter's trash, the destination a
// rollout path for the same id inside the CLI's sessions folder that doesn't exist yet.
function restoreSession(id, from, to, trashRoot) {
  if (typeof id !== 'string' || !ID_RE.test(id) || typeof from !== 'string' || typeof to !== 'string') throw new Error('nothing to restore');
  if (idOf(from) !== id || idOf(to) !== id || path.basename(from) !== path.basename(to)) throw new Error('nothing to restore');
  if (!inside(path.resolve(from), path.resolve(trashRoot, 'codex')) || !inside(path.resolve(to), path.resolve(sessionsDir()))) throw new Error('nothing to restore');
  if (!fs.existsSync(from)) throw new Error('the trashed session is gone');
  if (fs.existsSync(to)) throw new Error('a session with this id already exists');
  move(from, to);
  forget(to);
  return to;
}

/**
 * What a session used, per model, for the lifetime stats and the cost display. The CLI writes a
 * token_count event after each call to the model, with the session's running total; the growth
 * from one to the next goes to the model in use then (turn_context). Its input figure includes
 * the cached part. Priced at the API's rates where the model has one (./prices.js).
 * `onCall(record, usd, model)` is called for every call counted.
 */
function usageOf(recs, onCall) {
  const byModel = {}, byDay = {}, n = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const blank = () => ({ usd: 0, replies: 0, inp: 0, out: 0, cr: 0, cw: 0, priced: false });
  let model = 'codex', prev = { input: 0, cached: 0, output: 0 };
  for (const r of Array.isArray(recs) ? recs : []) {
    const p = r && r.payload && typeof r.payload === 'object' ? r.payload : null; if (!p) continue;
    if (r.type === 'turn_context') { if (typeof p.model === 'string' && p.model) model = p.model; continue; }
    if (r.type !== 'event_msg' || p.type !== 'token_count') continue;
    const t = p.info && typeof p.info === 'object' ? p.info.total_token_usage : null; if (!t || typeof t !== 'object') continue;
    const cur = { input: n(t.input_tokens), cached: n(t.cached_input_tokens), output: n(t.output_tokens) };
    // A total that went down is a new count (the CLI started over): all of it is new.
    const base = cur.input < prev.input || cur.output < prev.output ? { input: 0, cached: 0, output: 0 } : prev;
    const d = { input: cur.input - base.input, cached: Math.max(0, cur.cached - base.cached), output: cur.output - base.output };
    prev = cur;
    if (!d.input && !d.output) continue; // the same total again (the CLI repeats it with rate limits)
    const usd = costOf(model, d);
    const at = Date.parse(r.timestamp), dk = at ? dayOf(at) : '?', day = byDay[dk] || (byDay[dk] = {});
    for (const b of [byModel[model] || (byModel[model] = blank()), day[model] || (day[model] = blank())]) {
      b.replies++; b.inp += Math.max(0, d.input - d.cached); b.cr += Math.min(d.cached, d.input); b.out += d.output;
      if (usd != null) { b.usd += usd; b.priced = true; }
    }
    if (onCall) onCall(r, usd, model);
  }
  return { byModel, byDay };
}
const usageByModel = recs => usageOf(recs).byModel;
const sessionUsage = file => usageOf(readRecords(file));

/**
 * The cost summary of a session, in the shape of the Claude provider's (../claude/costs.js):
 * { total, main, subagents, subagentFiles, byModel, byDay, unpriced, perReply }, API-equivalent
 * USD. Sub-agents' rollouts are counted with the session that started them. `owners`: the Map
 * loadTranscript filled (token_count record -> reply id), for the cost of each reply.
 */
function sessionCost(file, recs, owners) {
  const own = recs || readRecords(file);
  const out = { total: 0, main: 0, subagents: 0, subagentFiles: 0, byModel: {}, byDay: {}, unpriced: [], perReply: {} };
  if (!owners) { owners = new Map(); try { loadTranscript(file, own, { owners }); } catch {} }
  const merge = (into, src) => {
    for (const [m, b] of Object.entries(src)) {
      const t = into[m] || (into[m] = { usd: 0, replies: 0, inp: 0, out: 0, cr: 0, cw: 0, priced: false });
      for (const key of ['usd', 'replies', 'inp', 'out', 'cr', 'cw']) t[key] += b[key];
      t.priced = t.priced || b.priced;
    }
  };
  const add = (u, bucket) => {
    merge(out.byModel, u.byModel);
    for (const [day, v] of Object.entries(u.byDay)) merge(out.byDay[day] || (out.byDay[day] = {}), v);
    for (const b of Object.values(u.byModel)) { out.total += b.usd; out[bucket] += b.usd; }
  };
  add(usageOf(own, (r, usd) => { const id = owners.get(r); if (id && usd != null) out.perReply[id] = (out.perReply[id] || 0) + usd; }), 'main');
  const id = idOf(file), seen = new Set([file]);
  (function subs(parent, depth) {
    if (!parent || depth > 3) return;
    for (const c of childFiles(parent)) {
      if (seen.has(c.file)) continue; seen.add(c.file);
      try { add(usageOf(readRecords(c.file)), 'subagents'); out.subagentFiles++; } catch {}
      subs(c.id, depth + 1);
    }
  })(id, 0);
  out.unpriced = Object.entries(out.byModel).filter(([, b]) => !b.priced).map(([m]) => m);
  return out;
}

/** The summary of the session's last compaction (the rollout's newest `compacted` record), or null. */
function lastCompactSummary(file) {
  let recs;
  try {
    const st = fs.statSync(file);
    recs = isZst(file) ? readRecords(file) : parseLines(readSlice(file, Math.max(0, st.size - 4 * CHUNK), Math.min(st.size, 4 * CHUNK)), st.size > 4 * CHUNK, false);
  } catch { return null; }
  for (let i = recs.length - 1; i >= 0; i--) {
    const r = recs[i];
    if (r.type === 'compacted' && r.payload && typeof r.payload.message === 'string') return { text: r.payload.message.trim(), at: Date.parse(r.timestamp) || 0 };
  }
  return null;
}

module.exports = { cacheTtlMs, usageOf, usageByModel, sessionUsage, sessionCost, ID_RE, FILE_RE, idOf, parseLines, readText, readRecords, historyRecords, sessionMeta, untitledPrompt, threadNames, forget, listSessionFiles, findSessionFile, findRolloutFile, childFiles, listSessions, loadTranscript, lastCompactSummary, turnOfUuid, forkPoint, userContent, trashSession, restoreSession, isNoise };
