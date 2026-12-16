'use strict';
// Reading and editing the CLI's session transcripts (<config>/projects/<dir>/<id>.jsonl).

const fs = require('fs');
const path = require('path');
const { stripSync } = require('../title');
const { PROJECTS_DIR } = require('./paths');
const { isMainThread, workerData } = require('worker_threads');
const { cachedRecords } = require('../recordCache');
const { subMeta, toolDetail, compactDivider, compactSummary, refusalNote } = require('./stream');

const ID_RE = /^[0-9a-f-]{36}$/;

function readSlice(file, start, len) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    return buf.subarray(0, n).toString('utf8');
  } finally { fs.closeSync(fd); }
}
function parseLines(text, dropFirst, dropLast) {
  const lines = text.split('\n');
  if (dropFirst) lines.shift();
  if (dropLast) lines.pop();
  const out = [];
  for (const l of lines) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch {} }
  return out;
}
// In the thread that opens chats (../../offload.js: the 'chat' lane) the parsed lines are kept
// between reads (../recordCache.js): nothing there changes a record.
const KEEP_RECORDS = !isMainThread && !!workerData && workerData.lane === 'chat';
function readRecords(file) { return KEEP_RECORDS ? cachedRecords(file) : parseLines(fs.readFileSync(file, 'utf8'), false, false); }
/**
 * Every record of a transcript, handed to `fn` one at a time, without stopping the process for
 * the whole file: it is read in pieces and other work gets its turn every few milliseconds.
 * `want`: only lines holding this text are parsed (most of a long transcript is tool output).
 */
async function eachRecord(file, fn, { want = null, sliceMs = 6 } = {}) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20), dec = new (require('string_decoder').StringDecoder)('utf8');
    let rest = '', t = Date.now();
    const take = l => { if (!l || (want && !l.includes(want)) || !l.trim()) return; try { fn(JSON.parse(l)); } catch {} };
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      const lines = (rest + dec.write(buf.subarray(0, bytesRead))).split('\n');
      rest = lines.pop();
      for (const l of lines) {
        take(l);
        if (Date.now() - t > sliceMs) { await new Promise(r => setImmediate(r)); t = Date.now(); }
      }
    }
    take(rest + dec.end());
  } finally { await fh.close(); }
}
function userText(rec) {
  const c = rec.message && rec.message.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) { const t = c.find(b => b.type === 'text'); return t ? t.text : null; }
  return null;
}
function isNoise(text) {
  return !text || /^\s*<(local-command|command-|system-reminder|bash-)/.test(text) || text.startsWith('Caveat:');
}

/** The lifetime a reply wrote its prompt cache with, or null when it wrote nothing. */
function writeTtl(usage) {
  const cc = usage && usage.cache_creation;
  return cc ? (cc.ephemeral_1h_input_tokens > 0 ? 3600e3 : cc.ephemeral_5m_input_tokens > 0 ? 300e3 : null) : null;
}
const metaCache = new Map();
function sessionMeta(file) {
  const st = fs.statSync(file);
  const cached = metaCache.get(file);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.meta;
  const CHUNK = 256 * 1024;
  const head = parseLines(readSlice(file, 0, Math.min(CHUNK, st.size)), false, st.size > CHUNK);
  // The end of the file, far enough back to hold the last reply: the CLI's own bookkeeping after
  // it (request records, attachments) can be larger than one chunk, and without that reply the
  // session would look idle since whatever reply the head holds.
  const isReply = r => r.type === 'assistant' && !r.isSidechain && r.message && r.message.usage && r.message.model !== '<synthetic>';
  let tail = head;
  for (let len = CHUNK; st.size > CHUNK; len *= 4) {
    const tailStart = Math.max(0, st.size - len);
    tail = parseLines(readSlice(file, tailStart, st.size - tailStart), tailStart > 0, false);
    if (tailStart === 0 || len >= 16 * CHUNK || tail.some(isReply)) break;
  }
  let cwd = null, firstPrompt = null, title = null, aiTitle = null, lastPrompt = null, entrypoint = null, model = null, lastUsage = null, lastApiAt = null, lastActive = null, cacheTtlMs = null, compacted = null;
  for (const r of head) {
    if (!cwd && r.cwd) cwd = r.cwd;
    if (!entrypoint && r.entrypoint) entrypoint = r.entrypoint;
    if (!firstPrompt && r.type === 'user' && !r.isMeta && !r.isSidechain && !r.isCompactSummary) { const t = stripSync(userText(r)); if (!isNoise(t)) firstPrompt = t; }
  }
  for (const r of [...head, ...tail]) {
    if (r.type === 'custom-title' && r.customTitle) title = r.customTitle;
    if (r.type === 'ai-title' && r.aiTitle) aiTitle = r.aiTitle;
    if (r.type === 'summary' && r.summary && !aiTitle) aiTitle = r.summary;
    if (r.type === 'last-prompt' && r.lastPrompt) lastPrompt = stripSync(r.lastPrompt);
    if (!cwd && r.cwd) cwd = r.cwd;
    // A compaction since the last reply: the next one sends the summary, not what that reply read.
    if (r.type === 'system' && r.subtype === 'compact_boundary') compacted = { post: Number(r.compactMetadata && r.compactMetadata.postTokens) || null };
    if (isReply(r)) { compacted = null; lastUsage = r.message.usage; model = r.message.model || model; lastApiAt = Date.parse(r.timestamp) || lastApiAt; cacheTtlMs = writeTtl(lastUsage) || cacheTtlMs; }
    // Last activity: the newest message of the conversation itself. The CLI also appends
    // bookkeeping records (session-owner, mode, tools-used...) whenever a session is merely
    // resumed, e.g. for a context-usage check, which would make an untouched chat look new.
    if ((r.type === 'user' || r.type === 'assistant') && !r.isSidechain && !r.isMeta && r.timestamp) { const t = Date.parse(r.timestamp); if (t && (!lastActive || t > lastActive)) lastActive = t; }
  }
  let contextTokens = null;
  if (lastUsage) contextTokens = (lastUsage.input_tokens || 0) + (lastUsage.cache_read_input_tokens || 0) + (lastUsage.cache_creation_input_tokens || 0) + (lastUsage.output_tokens || 0);
  if (compacted) contextTokens = compacted.post;
  // cacheTtlMs: which prompt-cache lifetime the session writes with (1h or 5m), from the newest
  // reply that wrote to the cache. A reply that only read it (nothing new to write) says nothing
  // about the lifetime, and reading keeps the cache alive, so the earlier lifetime still holds.
  if (!cacheTtlMs && lastUsage && (lastUsage.cache_read_input_tokens || lastUsage.cache_creation_input_tokens)) cacheTtlMs = 300e3;
  const meta = {
    id: path.basename(file, '.jsonl'), cwd, entrypoint, model, contextTokens, lastApiAt, cacheTtlMs,
    title: (title || aiTitle || firstPrompt || lastPrompt || '(empty session)').slice(0, 140),
    mtime: lastActive || st.mtimeMs, fileMtime: st.mtimeMs, size: st.size,
  };
  if (!firstPrompt && !title && !aiTitle && !lastPrompt) meta.empty = true;
  metaCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, meta, untitled: title || aiTitle ? null : firstPrompt || lastPrompt });
  return meta;
}
/** The first prompt of a session that has no name yet (neither the user's nor a generated one), else null. */
function untitledPrompt(file) {
  sessionMeta(file);
  const c = metaCache.get(file);
  return (c && c.untitled) || null;
}
/** Record a generated name the way the CLI does; a name the user gave (custom-title) still wins. */
function setAiTitle(file, id, title) {
  if (!ID_RE.test(id)) throw new Error('bad session id');
  fs.appendFileSync(file, JSON.stringify({ type: 'ai-title', aiTitle: title, sessionId: id }) + '\n');
}
function forget(file) { metaCache.delete(file); }

function listSessionFiles() {
  const files = [];
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS_DIR); } catch { return files; }
  for (const d of dirs) {
    const full = path.join(PROJECTS_DIR, d);
    let entries = [];
    try { entries = fs.readdirSync(full); } catch { continue; }
    for (const e of entries) if (e.endsWith('.jsonl')) files.push(path.join(full, e));
  }
  return files;
}
/**
 * The task notices (a background task ended, a Monitor's event) the CLI handed the main agent since
 * `sinceMs`, read from the transcript's end: [{ uuid, ts, text }]. The CLI starts a reply to one
 * without always repeating it in its stream (runs.js shows them from here then).
 */
function recentNotices(file, sinceMs, tailBytes = 512 * 1024) {
  let size = 0; try { size = fs.statSync(file).size; } catch { return []; }
  const start = Math.max(0, size - tailBytes), out = [];
  for (const r of parseLines(readSlice(file, start, size - start), start > 0, false)) {
    if (r.type !== 'user' || r.isSidechain || !r.uuid || !r.message) continue;
    const c = r.message.content, text = typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => (b && b.type === 'text' ? b.text : '')).join('') : '';
    if (!/^\s*<task-notification>/.test(text) || !(Date.parse(r.timestamp || '') >= sinceMs)) continue;
    out.push({ uuid: r.uuid, ts: r.timestamp, text });
  }
  return out;
}
function findSessionFile(id) {
  if (!ID_RE.test(id)) return null;
  for (const f of listSessionFiles()) if (path.basename(f, '.jsonl') === id) return f;
  return null;
}
function listSessions(limit) {
  const out = [];
  for (const f of listSessionFiles()) { try { const m = sessionMeta(f); if (!m.empty) out.push(m); } catch {} }
  out.sort((a, b) => b.mtime - a.mtime);
  return out.slice(0, limit);
}
const toolUseIds = r => (Array.isArray(r.message?.content) ? r.message.content.filter(b => b && b.type === 'tool_use' && b.id).map(b => b.id) : []);
/**
 * The transcripts of a session's subagents (<session>/subagents/agent-<id>.jsonl), by the id of
 * the Agent tool call that started each one (its .meta.json names it).
 */
function subagentFiles(file) {
  const dir = path.join(file.replace(/\.jsonl$/, ''), 'subagents'), out = new Map();
  let names; try { names = fs.readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (!n.endsWith('.meta.json')) continue;
    try { const id = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')).toolUseId; if (typeof id === 'string') out.set(id, path.join(dir, n.replace(/\.meta\.json$/, '.jsonl'))); } catch {}
  }
  return out;
}
function loadTranscript(file, recs) {
  const out = [];
  let subs = null;
  // What a subagent wrote and did, as `sub` records right after the message that started it
  // (the same events a live turn sends). Its prompt is left out: the Agent step shows it.
  function addSubagents(r, depth) {
    const ids = toolUseIds(r); if (!ids.length || depth > 4) return;
    subs = subs || subagentFiles(file);
    for (const id of ids) {
      const f = subs.get(id); if (!f) continue;
      subs.delete(id);
      let rs; try { rs = readRecords(f); } catch { continue; }
      for (const s of rs) {
        if (s.isMeta || !s.message) continue;
        const results = s.type === 'user' && Array.isArray(s.message.content) && s.message.content.some(b => b && b.type === 'tool_result');
        if (s.type !== 'assistant' && !results) continue;
        const detail = results ? toolDetail(s.toolUseResult) : null;
        out.push({ type: 'sub', parent: id, message: s.message, ...subMeta(s.timestamp, s.apiError), ...(detail ? { detail } : {}) });
        if (s.type === 'assistant') addSubagents(s, depth + 1);
      }
    }
  }
  for (const r of recs || readRecords(file)) {
    if (r.isSidechain) continue;
    if (r.type === 'user' || r.type === 'assistant') {
      // Injected by the CLI, not typed by the user: a skill's instructions are kept (shown inside
      // the Skill step that loaded them); other meta records (reminders, caveats) are dropped.
      if (r.isMeta) { if (r.sourceToolUseID && r.type === 'user') out.push({ type: 'user', meta: true, source: r.sourceToolUseID, message: r.message, uuid: r.uuid || null }); continue; }
      if (r.type === 'user' && typeof r.message?.content === 'string' && isNoise(r.message.content)) continue;
      const summary = r.type === 'user' ? compactSummary(r) : null;
      if (summary != null) { out.push({ type: 'compact', text: summary, uuid: r.uuid || null }); continue; }
      const detail = r.type === 'user' ? toolDetail(r.toolUseResult) : null;
      // uuid / parentUuid let the UI fork, retry and copy message ids; requestId is shown in reply details.
      out.push({ type: r.type, message: r.message, ts: r.timestamp, uuid: r.uuid || null, parentUuid: r.parentUuid || null, requestId: r.requestId || null, ...(detail ? { detail } : {}) });
      if (r.type === 'assistant') addSubagents(r, 0);
    } else if (r.type === 'attachment' && r.attachment && r.attachment.type === 'queued_command' && r.attachment.commandMode === 'prompt' && r.attachment.prompt) {
      // A message that was sent into a running turn and taken up in the middle of it: the CLI
      // records it this way, not as a user message. Its id is the one the turn's stream gave it.
      const text = Array.isArray(r.attachment.prompt) ? r.attachment.prompt.map(b => (b && b.type === 'text' ? b.text : '')).join('') : String(r.attachment.prompt);
      if (text.trim() && !isNoise(text)) out.push({ type: 'user', message: { role: 'user', content: text }, ts: r.timestamp, uuid: r.attachment.source_uuid || r.uuid || null, parentUuid: r.parentUuid || null, pushed: true });
    } else if (r.type === 'system' && r.subtype === 'compact_boundary') {
      out.push({ ...compactDivider(r.compactMetadata), uuid: r.uuid || null });
    } else if (r.type === 'system' && r.subtype === 'model_refusal_fallback') {
      out.push(refusalNote(r));
    }
  }
  return out;
}

function renameSession(file, id, title) {
  // Same record the CLI writes for /rename, so the CLI and desktop app show the new name too.
  fs.appendFileSync(file, JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: id }) + '\n');
  forget(file);
}
// Moves the transcript out of the CLI's projects folder (into Prompter's data dir), so it can be
// restored by moving it back.
function trashSession(file, trashRoot) {
  const dir = path.join(trashRoot, 'claude', path.basename(path.dirname(file)));
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, path.basename(file));
  try { fs.renameSync(file, dest); }
  catch (e) { if (e.code !== 'EXDEV') throw e; fs.copyFileSync(file, dest); fs.unlinkSync(file); }
  forget(file);
  return dest;
}

// Undo for trashSession: move the transcript back where it was. Both paths are checked so a
// tampered state.json can't move arbitrary files: the source must be in Prompter's trash and
// the destination a <projects>/<dir>/<id>.jsonl path that doesn't exist yet.
function restoreSession(id, from, to, trashRoot) {
  const inside = (child, parent) => { const r = path.relative(parent, child); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };
  if (!ID_RE.test(id) || typeof from !== 'string' || typeof to !== 'string') throw new Error('nothing to restore');
  if (path.basename(from) !== id + '.jsonl' || path.basename(to) !== id + '.jsonl') throw new Error('nothing to restore');
  if (!inside(path.resolve(from), path.resolve(trashRoot)) || path.dirname(path.dirname(path.resolve(to))) !== path.resolve(PROJECTS_DIR)) throw new Error('nothing to restore');
  if (!fs.existsSync(from)) throw new Error('the trashed transcript is gone');
  if (fs.existsSync(to)) throw new Error('a session with this id already exists');
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try { fs.renameSync(from, to); }
  catch (e) { if (e.code !== 'EXDEV') throw e; fs.copyFileSync(from, to); fs.unlinkSync(from); }
  forget(to);
  return to;
}

module.exports = { recentNotices, restoreSession, ID_RE, parseLines, readRecords, eachRecord, sessionMeta, forget, listSessionFiles, findSessionFile, listSessions, loadTranscript, renameSession, untitledPrompt, setAiTitle, trashSession };
