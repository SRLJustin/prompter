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
const { sessionsDir } = require('./paths');
const { toolUseFromCall, webSearchInput, toolResult } = require('./tools');

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const FILE_RE = new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-(${UUID})(?:_${UUID})?\\.jsonl(\\.zst)?$`);
const CAN_ZSTD = typeof zlib.zstdDecompressSync === 'function';
const CHUNK = 512 * 1024;

const idOf = file => { const m = FILE_RE.exec(path.basename(file)); return m ? m[1] : null; };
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

/** The user's own prompt in a record, or null. */
function userPrompt(r) {
  const p = r.payload;
  if (!p || typeof p !== 'object') return null;
  let t = null;
  if (r.type === 'event_msg' && p.type === 'user_message' && typeof p.message === 'string') t = p.message;
  else if (r.type === 'response_item' && p.type === 'message' && p.role === 'user') t = textOf(p.content, 'input_text');
  return t && !isNoise(t) ? t : null;
}

// How long OpenAI keeps a prompt cached after its last use (prompt caching guide, December 2026):
// typically around 30 minutes under the default "24h" retention, and a 30-minute lifetime by
// default from GPT-5.6 on. Unknown for a model of another provider configured in the CLI.
const cacheTtlMs = model => (/^(gpt-|o\d|codex-|chatgpt-)/i.test(String(model || '')) ? 30 * 60e3 : null);

const metaCache = new Map(); // file -> { mtimeMs, size, meta }
function sessionMeta(file) {
  const st = fs.statSync(file);
  const cached = metaCache.get(file);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.meta;
  let head, tail;
  if (isZst(file)) head = tail = readRecords(file);
  else {
    head = parseLines(readSlice(file, 0, Math.min(CHUNK, st.size)), false, st.size > CHUNK);
    const tailStart = Math.max(0, st.size - CHUNK);
    tail = tailStart > 0 ? parseLines(readSlice(file, tailStart, st.size - tailStart), true, false) : head;
  }
  let id = idOf(file), cwd = null, model = null, title = null, subagent = false;
  for (const r of head) {
    const p = r.payload && typeof r.payload === 'object' ? r.payload : {};
    if (r.type === 'session_meta') {
      if (!id && ID_RE.test(String(p.id || ''))) id = p.id;
      if (!cwd && typeof p.cwd === 'string') cwd = p.cwd;
      // Threads spawned by another thread (sub-agents) are not shown as sessions of their own.
      if (p.parent_thread_id || (p.source && typeof p.source === 'object' && (p.source.subagent || p.source.sub_agent))) subagent = true;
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
    if (r.type !== 'turn_context') continue;
    if (typeof p.model === 'string') model = p.model;
    if (!cwd && typeof p.cwd === 'string') cwd = p.cwd;
  }
  const meta = { id, cwd, title: title ? title.replace(/\s+/g, ' ').trim().slice(0, 80) : '(empty session)', mtime: st.mtimeMs, model, size: st.size, contextTokens, contextWindow, lastApiAt, cacheTtlMs: cacheTtlMs(model) };
  if (!title) meta.empty = true;
  if (subagent) meta.subagent = true;
  metaCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, meta });
  return meta;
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

/** Rollout records -> Anthropic-style messages for the chat view. */
function loadTranscript(file, recs) {
  const out = [];
  let model = null, n = 0;
  const last = () => out[out.length - 1];
  // Consecutive assistant items (reasoning, text, tool calls) share one assistant message, and
  // consecutive tool outputs one user message, like the Messages API.
  function addAssistant(block, ts) {
    const l = last();
    if (l && l.type === 'assistant') { l.message.content.push(block); return; }
    out.push({ type: 'assistant', message: { role: 'assistant', content: [block], ...(model ? { model } : {}) }, ts });
  }
  function addResult(block, ts) {
    const l = last();
    if (l && l.type === 'user' && l.toolResults) { l.message.content.push(block); return; }
    out.push({ type: 'user', message: { role: 'user', content: [block] }, ts, toolResults: true });
  }
  for (const r of recs || readRecords(file)) {
    try {
      const p = r.payload && typeof r.payload === 'object' ? r.payload : null, ts = r.timestamp;
      if (r.type === 'turn_context') { if (p && typeof p.model === 'string') model = p.model; continue; }
      if (r.type === 'compacted') { out.push({ type: 'divider', text: 'Conversation compacted' }); continue; }
      if (r.type !== 'response_item' || !p) continue; // event_msg repeats what the response items already say
      switch (p.type) {
        case 'message':
          if (p.role === 'user') { const t = textOf(p.content, 'input_text'); if (!isNoise(t)) out.push({ type: 'user', message: { role: 'user', content: t }, ts }); }
          else if (p.role === 'assistant') { const t = textOf(p.content, 'output_text'); if (t) addAssistant({ type: 'text', text: t }, ts); }
          break; // developer / system messages are instructions, not conversation
        case 'reasoning': {
          const t = textOf(p.summary, 'summary_text') || textOf(p.content, 'reasoning_text') || textOf(p.content, 'text');
          if (t) addAssistant({ type: 'thinking', thinking: t }, ts);
          break;
        }
        case 'function_call': case 'custom_tool_call': case 'local_shell_call': {
          const b = toolUseFromCall(p);
          if (!b.id) b.id = `call_${++n}`;
          addAssistant(b, ts);
          break;
        }
        case 'function_call_output': case 'custom_tool_call_output':
          addResult({ type: 'tool_result', tool_use_id: String(p.call_id || ''), ...toolResult(p.output) }, ts);
          break;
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
  for (const m of out) delete m.toolResults;
  return out;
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
 * What a session used, per model, for the lifetime stats. The CLI writes a token_count event after
 * each call to the model, with the session's running total; the growth from one to the next goes
 * to the model in use then (turn_context). Its input figure includes the cached part. No prices
 * are known for the CLI, so nothing is priced.
 */
function usageOf(recs) {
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
    const at = Date.parse(r.timestamp), dk = at ? dayOf(at) : '?', day = byDay[dk] || (byDay[dk] = {});
    for (const b of [byModel[model] || (byModel[model] = blank()), day[model] || (day[model] = blank())]) {
      b.replies++; b.inp += Math.max(0, d.input - d.cached); b.cr += Math.min(d.cached, d.input); b.out += d.output;
    }
  }
  return { byModel, byDay };
}
const usageByModel = recs => usageOf(recs).byModel;
const sessionUsage = file => usageOf(readRecords(file));

module.exports = { cacheTtlMs, usageByModel, sessionUsage, ID_RE, FILE_RE, idOf, parseLines, readText, readRecords, sessionMeta, forget, listSessionFiles, findSessionFile, listSessions, loadTranscript, trashSession, restoreSession, isNoise };
