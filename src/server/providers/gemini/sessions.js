'use strict';
// Reading the Gemini CLI's saved sessions: <config>/tmp/<project id>/chats/session-<time>-<id8>.jsonl
//
// Format (packages/core/src/services/chatRecordingService.ts and chatRecordingTypes.ts, v0.71).
// A session file is an append-only log, one JSON record per line:
//   { sessionId, projectHash, startTime, lastUpdated, kind?, summary? }   metadata, first line
//   { id, timestamp, type: 'user' | 'gemini' | 'info' | 'error' | 'warning', content, ... }
//                                    a message; a later record with the same id replaces it
//   { $set: { ...metadata } }        metadata update (may carry a full `messages` checkpoint)
//   { $patch: { id | updates, removeIds, orderIds } }   edits to earlier messages
//   { $rewindTo: <message id> }      drops that message and everything after it
// Older CLI versions wrote one JSON document per session (session-*.json, same fields plus a
// `messages` array); those are still read, and the CLI converts them when they are resumed.
// Sub-agent sessions live one folder deeper (chats/<parent id>/<id>.jsonl) and are not listed.
//
// The file does not store the folder, only `projectHash` = sha256 of the project root. The folder
// is recovered, in this order, from: the `.project_root` marker the CLI's project registry keeps
// in <config>/tmp/<project id>/; <config>/projects.json (folder -> project id); and, for folders
// of older versions that are named by the hash itself, by hashing the folders Prompter knows
// (ctx.knownFolders() and every folder a turn was started in, remembered in state.gemini.folders).
// Not verified against a real install: whether the hashed path is the realpath, and its case on
// Windows (the registry lower-cases there), so each known folder is hashed in those variants.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const paths = require('./paths');
const { mapTool } = require('./tools');
const costs = require('./costs');
const { stripSync } = require('../title');

// Session ids are UUIDs (crypto.randomUUID in the CLI). `--session-id` also accepts other
// [A-Za-z0-9_-] names; those are not supported here, because `--resume` reads a bare number as a
// list index and "latest" as a keyword, and a strict pattern keeps ids out of both.
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FILE_RE = /^session-[A-Za-z0-9_-]{1,120}\.jsonl?$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const MAX_FILE = 256 * 1024 * 1024; // larger files are skipped rather than parsed in memory
// packages/core/src/core/tokenLimits.ts (December 2026): every model 1,048,576 tokens, Gemma 4 256,000.
const contextWindowOf = model => (/^gemma-4/.test(String(model || '')) ? 256000 : 1048576);
// Images the chat view shows inline (app.js mediaFromBlocks).
const IMAGE_TYPE = /^image\/(png|jpeg|gif|webp)$/;
const MAX_INLINE_IMAGE = 28 * 1024 * 1024; // base64 characters

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const time = v => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };

/** Text of a PartListUnion (a string, a part, or an array of both). */
function partsText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(p => (typeof p === 'string' ? p : isObj(p) && typeof p.text === 'string' ? p.text : '')).join('');
  return isObj(c) && typeof c.text === 'string' ? c.text : '';
}

/** The images of a user message: inlineData parts (how an ACP image block is kept, acpSession.ts #resolvePrompt). */
function partsImages(c) {
  const out = [];
  for (const p of Array.isArray(c) ? c : isObj(c) ? [c] : []) {
    const d = isObj(p) && isObj(p.inlineData) ? p.inlineData : null;
    if (d && typeof d.data === 'string' && d.data && d.data.length <= MAX_INLINE_IMAGE && IMAGE_TYPE.test(String(d.mimeType || ''))) out.push({ type: 'image', source: { type: 'base64', media_type: d.mimeType, data: d.data } });
  }
  return out;
}

// ---- reading one file

/** Replays a session file the way the CLI does. @returns {{ meta: object, messages: object[] } | null} */
function parseSession(text) {
  let meta = {};
  const msgs = new Map();
  const addAll = list => { for (const m of list) if (isObj(m) && typeof m.id === 'string') msgs.set(m.id, m); };
  const setMeta = o => { const { messages, ...rest } = o; meta = { ...meta, ...rest }; };
  function patch(p) {
    const m = msgs.get(p.id);
    if (!m) return;
    if (p.content !== undefined) m.content = p.content;
    if (Array.isArray(p.toolCalls) && Array.isArray(m.toolCalls)) {
      for (const tp of p.toolCalls) { const tc = isObj(tp) && m.toolCalls.find(t => isObj(t) && t.id === tp.id); if (tc && 'result' in tp) tc.result = tp.result; }
    }
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (!isObj(r)) continue;
    if (typeof r.$rewindTo === 'string') {
      const ids = [...msgs.keys()], at = ids.indexOf(r.$rewindTo);
      if (at < 0) msgs.clear(); else for (const id of ids.slice(at)) msgs.delete(id);
    } else if (isObj(r.$patch)) {
      const p = r.$patch;
      if (typeof p.id === 'string') patch(p);
      for (const u of Array.isArray(p.updates) ? p.updates : []) if (isObj(u) && typeof u.id === 'string') patch(u);
      for (const id of Array.isArray(p.removeIds) ? p.removeIds : []) msgs.delete(id);
      if (Array.isArray(p.orderIds)) { // the listed messages move to the end, in this order
        const moved = p.orderIds.filter(id => msgs.has(id)).map(id => [id, msgs.get(id)]);
        for (const [id] of moved) msgs.delete(id);
        for (const [id, m] of moved) msgs.set(id, m);
      }
    } else if (typeof r.id === 'string') {
      msgs.set(r.id, r);
    } else if (isObj(r.$set)) {
      if (Array.isArray(r.$set.messages)) { msgs.clear(); addAll(r.$set.messages); }
      setMeta(r.$set);
    } else if (typeof r.sessionId === 'string' && typeof r.projectHash === 'string') {
      setMeta(r);
      if (Array.isArray(r.messages)) addAll(r.messages); // an old one-document file on a single line
    }
  }
  if (typeof meta.sessionId !== 'string') {
    // An old pretty-printed .json document: no single line of it is a record.
    let doc; try { doc = JSON.parse(text); } catch { return null; }
    if (!isObj(doc) || typeof doc.sessionId !== 'string') return null;
    setMeta(doc);
    msgs.clear();
    if (Array.isArray(doc.messages)) addAll(doc.messages);
  }
  return { meta, messages: [...msgs.values()] };
}

function readSession(file) {
  const st = fs.statSync(file);
  if (st.size > MAX_FILE) throw new Error('session file is too large');
  const s = parseSession(fs.readFileSync(file, 'utf8'));
  if (!s) throw new Error('not a Gemini CLI session file');
  return s;
}

// ---- messages for the chat view

/** What a finished tool call returned, as text. */
function toolResultText(tc) {
  const out = [];
  for (const p of Array.isArray(tc.result) ? tc.result : tc.result == null ? [] : [tc.result]) {
    if (typeof p === 'string') out.push(p);
    else if (isObj(p) && isObj(p.functionResponse)) {
      const r = p.functionResponse.response;
      if (isObj(r) && typeof r.output === 'string') out.push(r.output);
      else if (isObj(r) && typeof r.error === 'string') out.push(r.error);
      else if (r != null) { try { out.push(JSON.stringify(r)); } catch {} }
    } else if (isObj(p) && typeof p.text === 'string') out.push(p.text);
  }
  let text = out.filter(Boolean).join('\n');
  const d = tc.resultDisplay;
  if (!text) text = typeof d === 'string' ? d : isObj(d) && typeof d.fileDiff === 'string' ? d.fileDiff : '';
  return text || (tc.status === 'cancelled' ? 'Cancelled' : '');
}

function usageOf(t) {
  if (!isObj(t)) return null;
  const n = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
  // tokens.input is the whole prompt including the cached part; thinking is output the API counts apart.
  return { input_tokens: Math.max(0, n(t.input) - n(t.cached)), output_tokens: n(t.output) + n(t.thoughts), cache_read_input_tokens: n(t.cached) };
}

/** Session records -> Anthropic-style messages (see docs/PROVIDERS.md, `transcript`). */
function toMessages(records) {
  const out = [];
  for (const m of records) {
    if (!isObj(m)) continue;
    const ts = typeof m.timestamp === 'string' ? m.timestamp : undefined;
    if (m.type === 'user') {
      // displayContent is what was typed; content may have @file contents expanded into it.
      // `uuid` is the record's id: what Fork, Retry and edit-and-resend cut the session at.
      const text = partsText(m.displayContent) || partsText(m.content), images = partsImages(m.content);
      if (text.trim() || images.length) out.push({ type: 'user', message: { role: 'user', content: images.length ? [...(text.trim() ? [{ type: 'text', text }] : []), ...images] : text }, ts, ...(typeof m.id === 'string' ? { uuid: m.id } : {}) });
    } else if (m.type === 'gemini') {
      const content = [], results = [];
      for (const t of Array.isArray(m.thoughts) ? m.thoughts : []) {
        if (!isObj(t)) continue;
        const thinking = [typeof t.subject === 'string' && t.subject ? `**${t.subject}**` : '', typeof t.description === 'string' ? t.description : ''].filter(Boolean).join('\n\n');
        if (thinking) content.push({ type: 'thinking', thinking });
      }
      const text = partsText(m.content);
      if (text.trim()) content.push({ type: 'text', text });
      for (const tc of Array.isArray(m.toolCalls) ? m.toolCalls : []) {
        if (!isObj(tc)) continue;
        const id = String(tc.id || ''), t = mapTool(tc.name, tc.args);
        content.push({ type: 'tool_use', id, name: t.name, input: t.input });
        // A call that never finished (the run was killed) has no result to show.
        if (tc.result == null && !['success', 'error', 'cancelled'].includes(tc.status)) continue;
        results.push({ type: 'tool_result', tool_use_id: id, content: toolResultText(tc), is_error: tc.status === 'error' || tc.status === 'cancelled' });
      }
      if (content.length) {
        const usage = usageOf(m.tokens);
        out.push({ type: 'assistant', message: { role: 'assistant', id: m.id, ...(typeof m.model === 'string' && m.model ? { model: m.model } : {}), content, ...(usage ? { usage } : {}) }, ts, ...(typeof m.id === 'string' ? { uuid: m.id } : {}) });
      }
      if (results.length) out.push({ type: 'user', message: { role: 'user', content: results }, ts });
    }
    // info / warning / error records are the CLI's own notices, not part of the conversation.
  }
  return out;
}

// ---- the provider's session store

/**
 * @param {Object} o
 * @param {{ state: object, save: () => void }} o.store
 * @param {() => string[]} [o.knownFolders]  Folders Prompter knows, for sessions whose folder is only a hash.
 * @param {string} o.trashRoot               <dataDir>/trash
 * @param {string[]} [o.hiddenFolders]       Folders whose sessions are left out of the list.
 */
function createSessions({ store, knownFolders, trashRoot, hiddenFolders = [] }) {
  const realOf = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  /** A folder of Prompter's own (hiddenFolders), whose sessions are not the user's. */
  const isHidden = cwd => typeof cwd === 'string' && !!cwd && hiddenFolders.some(h => realOf(h) === realOf(cwd));
  const metaCache = new Map();   // file -> { mtimeMs, size, meta }
  const hashCache = new Map();   // folder -> [hashes]
  let registry = { key: null, bySlug: {} };

  function hashesOf(folder) {
    let h = hashCache.get(folder);
    if (h) return h;
    const variants = new Set([folder, path.resolve(folder)]);
    try { variants.add(fs.realpathSync(folder)); } catch {}
    if (process.platform === 'win32') for (const v of [...variants]) variants.add(v.toLowerCase());
    h = [...variants].map(sha256);
    if (hashCache.size > 5000) hashCache.clear();
    hashCache.set(folder, h);
    return h;
  }
  const remembered = () => { const g = store.state.gemini; return isObj(g) && isObj(g.folders) ? g.folders : {}; };
  /** Called for every turn and terminal Prompter starts, so its sessions can be found by hash later. */
  function rememberFolder(cwd) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return;
    try {
      if (!isObj(store.state.gemini)) store.state.gemini = {};
      if (!isObj(store.state.gemini.folders)) store.state.gemini.folders = {};
      const folders = store.state.gemini.folders;
      let changed = false;
      for (const h of hashesOf(cwd)) if (folders[h] !== cwd) { folders[h] = cwd; changed = true; }
      if (changed) store.save();
    } catch {}
  }
  function slugFolders() {
    const file = paths.projectsFile();
    let key = null; try { const st = fs.statSync(file); key = `${file}:${st.mtimeMs}:${st.size}`; } catch {}
    if (key === registry.key) return registry.bySlug;
    const bySlug = {};
    try {
      const j = key && JSON.parse(fs.readFileSync(file, 'utf8'));
      if (isObj(j) && isObj(j.projects)) for (const [folder, slug] of Object.entries(j.projects)) if (typeof slug === 'string' && path.isAbsolute(folder)) bySlug[slug] = folder;
    } catch {}
    registry = { key, bySlug };
    return bySlug;
  }
  /** The folder a session file belongs to, or null. `memo` saves repeated work within one listing. */
  function folderOf(file, projectHash, memo) {
    const dir = path.dirname(path.dirname(file)), ident = path.basename(dir), mk = dir + '\n' + (projectHash || '');
    if (memo && memo.has(mk)) return memo.get(mk);
    let cwd = null;
    try { const marker = fs.readFileSync(path.join(dir, '.project_root'), 'utf8').trim(); if (marker && marker.length < 4096 && path.isAbsolute(marker)) cwd = marker; } catch {}
    if (!cwd) { const bySlug = slugFolders(); if (Object.hasOwn(bySlug, ident)) cwd = bySlug[ident]; }
    if (!cwd) {
      const wanted = [projectHash, ident].filter(h => typeof h === 'string' && HASH_RE.test(h));
      const saved = remembered();
      for (const h of wanted) if (!cwd && Object.hasOwn(saved, h) && typeof saved[h] === 'string') cwd = saved[h];
      if (!cwd && wanted.length) {
        let known = []; try { known = (knownFolders && knownFolders()) || []; } catch {}
        for (const f of Array.isArray(known) ? known : []) {
          if (typeof f === 'string' && path.isAbsolute(f) && hashesOf(f).some(h => wanted.includes(h))) { cwd = f; break; }
        }
      }
    }
    if (memo) memo.set(mk, cwd);
    return cwd;
  }

  /** Everything about a file except its folder (cached by mtime and size). */
  function baseMeta(file) {
    const st = fs.statSync(file);
    const cached = metaCache.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.meta;
    if (metaCache.size > 20000) metaCache.clear(); // deleted sessions would otherwise stay forever
    const { meta: m, messages } = readSession(file);
    let firstPrompt = null, firstReply = null, model = null, lastActive = null, contextTokens = null, lastApiAt = null;
    for (const r of messages) {
      if (r.type !== 'user' && r.type !== 'gemini') continue;
      if (r.type === 'user' && !firstPrompt) { const t = stripSync(partsText(r.displayContent) || partsText(r.content)).trim(); if (t) firstPrompt = t; }
      if (r.type === 'gemini' && typeof r.model === 'string' && r.model) model = r.model;
      if (r.type === 'gemini' && firstPrompt && !firstReply) { const t = partsText(r.content).trim(); if (t) firstReply = t; }
      // The last call to the model: what it read and wrote is what the next one sends again (the
      // CLI's own usage_update counts the same: prompt + candidates, acpSession.ts).
      if (r.type === 'gemini' && isObj(r.tokens) && Number(r.tokens.input) > 0) {
        contextTokens = Number(r.tokens.input) + (Number(r.tokens.output) || 0) + (Number(r.tokens.thoughts) || 0);
        lastApiAt = time(r.timestamp) || lastApiAt;
      }
      const t = time(r.timestamp);
      if (t && (!lastActive || t > lastActive)) lastActive = t;
    }
    const summary = typeof m.summary === 'string' && m.summary.trim() ? m.summary.trim() : null;
    const meta = {
      id: m.sessionId, title: (summary || firstPrompt || '(empty session)').slice(0, 140), model,
      mtime: lastActive || time(m.lastUpdated) || st.mtimeMs, fileMtime: st.mtimeMs, size: st.size,
      projectHash: typeof m.projectHash === 'string' ? m.projectHash : null,
      // No cacheTtlMs: Google gives implicit caches no guaranteed lifetime, so there is no honest number.
      contextTokens, contextWindow: contextTokens ? contextWindowOf(model) : null, lastApiAt,
    };
    if (!firstPrompt) meta.empty = true;
    if (m.kind === 'subagent') meta.subagent = true;
    metaCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, meta, untitled: summary || !firstPrompt ? null : { prompt: firstPrompt, reply: firstReply || '', model } });
    return meta;
  }
  function sessionMeta(file, memo) {
    const { projectHash, ...meta } = baseMeta(file);
    return { ...meta, cwd: folderOf(file, projectHash, memo) };
  }

  function listSessionFiles(suffixes) {
    const files = [], root = paths.tmpDir();
    let dirs = []; try { dirs = fs.readdirSync(root); } catch { return files; }
    for (const d of dirs) {
      const chats = path.join(root, d, 'chats');
      let entries = []; try { entries = fs.readdirSync(chats); } catch { continue; }
      for (const e of entries) if (FILE_RE.test(e) && (!suffixes || suffixes.some(s => e.endsWith(s)))) files.push(path.join(chats, e));
    }
    return files;
  }
  /** Newest file per session id: a resumed old .json session leaves its .jsonl successor next to it. */
  function newestPerId(files) {
    const byId = new Map();
    for (const f of files) {
      let m; try { m = baseMeta(f); } catch { continue; }
      if (m.subagent || !ID_RE.test(String(m.id))) continue;
      const cur = byId.get(m.id);
      if (!cur || m.fileMtime > cur.meta.fileMtime) byId.set(m.id, { file: f, meta: m });
    }
    return byId;
  }
  function listSessions(limit) {
    const memo = new Map(), out = [];
    for (const { file, meta } of newestPerId(listSessionFiles()).values()) {
      if (meta.empty) continue;
      try { const m = sessionMeta(file, memo); if (!isHidden(m.cwd)) out.push(m); } catch {}
    }
    out.sort((a, b) => b.mtime - a.mtime);
    return out.slice(0, Math.max(0, Number(limit) || 0) || out.length);
  }
  function findSession(id) {
    id = String(id || '');
    if (!ID_RE.test(id)) return null;
    // File names end in the id's first 8 characters; the full id is checked inside the file.
    const short = id.slice(0, 8);
    const hit = newestPerId(listSessionFiles([`-${short}.jsonl`, `-${short}.json`])).get(id);
    return hit ? hit.file : null;
  }
  function transcript(file) {
    const { messages } = readSession(file);
    return { meta: sessionMeta(file), messages: toMessages(messages), cost: costs.sessionCost(messages, subagentRecords(file)) };
  }
  const sessionCost = file => costs.sessionCost(readSession(file).messages, subagentRecords(file));
  /** { prompt, reply, model } of a session without a name of its own (the CLI's `summary`), else null. */
  function untitled(file) { baseMeta(file); const c = metaCache.get(file); return (c && c.untitled) || null; }

  /**
   * Names a session with the CLI's own record: `{ $set: { summary } }`, what its
   * chatRecordingService.saveSummary appends, so `gemini --resume` lists the same name. Only the
   * JSON Lines format can be appended to; an old one-document .json session is left alone.
   */
  function renameSession(file, title) {
    const t = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!t) throw new Error('empty name');
    if (!/\.jsonl$/i.test(file)) throw new Error('This session is in the old Gemini CLI format. Resume it once in the CLI, then rename it.');
    const text = fs.readFileSync(file, 'utf8');
    fs.appendFileSync(file, (text && !text.endsWith('\n') ? '\n' : '') + JSON.stringify({ $set: { summary: t } }) + '\n');
    metaCache.delete(file);
  }

  /**
   * A copy of the session under a new id, optionally only up to one message (`atUuid`, a record id).
   * Written as a fresh log: the metadata line and the messages as they are after every patch and
   * rewind, in a file named the way the CLI names a new session (session-<minute>-<id8>.jsonl in
   * the same chats folder), which is how its --resume and session/load find a session
   * (cli/src/utils/sessionUtils.ts: by that suffix, then the sessionId inside).
   */
  function forkSession(file, { atUuid = null, title = null } = {}) {
    const { meta, messages } = readSession(file);
    let kept = messages;
    if (atUuid) {
      if (typeof atUuid !== 'string' || atUuid.length > 200) throw new Error('bad message id');
      const at = messages.findIndex(m => m.id === atUuid);
      if (at < 0) throw new Error('message not found in this session');
      kept = messages.slice(0, at + 1);
    }
    if (!kept.some(m => m.type === 'user' || m.type === 'gemini')) throw new Error('nothing to fork before this message');
    const id = crypto.randomUUID(), now = new Date().toISOString(), dir = path.dirname(file);
    const stamp = now.slice(0, 16).replace(/:/g, '-');
    let dest = path.join(dir, `session-${stamp}-${id.slice(0, 8)}.jsonl`);
    for (let i = 1; fs.existsSync(dest); i++) dest = path.join(dir, `session-${stamp}-${i}-${id.slice(0, 8)}.jsonl`);
    const name = title ? String(title).replace(/\s+/g, ' ').trim().slice(0, 200) : typeof meta.summary === 'string' ? meta.summary : '';
    const head = { sessionId: id, projectHash: meta.projectHash, startTime: now, lastUpdated: now, ...(meta.kind ? { kind: meta.kind } : {}), ...(Array.isArray(meta.directories) ? { directories: meta.directories } : {}), ...(name ? { summary: name } : {}) };
    fs.writeFileSync(dest, [head, ...kept].map(r => JSON.stringify(r)).join('\n') + '\n', { flag: 'wx', mode: 0o600 });
    return { sessionId: id, file: dest, records: kept.length };
  }

  function move(from, to) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try { fs.renameSync(from, to); }
    catch (e) { if (e.code !== 'EXDEV') throw e; fs.copyFileSync(from, to); fs.unlinkSync(from); }
    metaCache.delete(from); metaCache.delete(to);
  }
  // Moves the session file into Prompter's data dir, so it can be restored by moving it back.
  function trashSession(file) {
    const dest = path.join(trashRoot, 'gemini', path.basename(path.dirname(path.dirname(file))), path.basename(file));
    move(file, dest);
    return dest;
  }
  // Undo for trashSession. Both paths come from state.json, so both are checked: the source must
  // be in Prompter's gemini trash and the destination a <config>/tmp/<project>/chats/session-*
  // path for this id that doesn't exist yet.
  function restoreSession(id, from, to) {
    const inside = (child, parent) => { const r = path.relative(parent, child); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };
    if (!ID_RE.test(String(id || '')) || typeof from !== 'string' || typeof to !== 'string') throw new Error('nothing to restore');
    const name = path.basename(to), short = id.slice(0, 8), src = path.resolve(from), dst = path.resolve(to);
    if (!FILE_RE.test(name) || path.basename(from) !== name || !(name.endsWith(`-${short}.jsonl`) || name.endsWith(`-${short}.json`))) throw new Error('nothing to restore');
    const chats = path.dirname(dst);
    if (!inside(src, path.join(path.resolve(trashRoot), 'gemini')) || path.basename(chats) !== 'chats' || path.dirname(path.dirname(chats)) !== path.resolve(paths.tmpDir())) throw new Error('nothing to restore');
    if (!fs.existsSync(src)) throw new Error('the trashed session is gone');
    if (fs.existsSync(dst)) throw new Error('a session with this id already exists');
    move(src, dst);
    return dst;
  }

  return { listSessions, findSession, sessionMeta: f => sessionMeta(f), transcript, sessionCost, untitled, renameSession, forkSession, trashSession, restoreSession, rememberFolder, folderOf, isHidden };
}

/** The message records of a session's sub-agent sessions: chats/<session id>/<agent id>.jsonl (chatRecordingService.ts). */
function subagentRecords(file) {
  const out = [];
  let id; try { id = parseHead(file); } catch { return out; }
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) return out;
  const dir = path.join(path.dirname(file), id);
  let names = []; try { names = fs.readdirSync(dir); } catch { return out; }
  for (const n of names.filter(x => x.endsWith('.jsonl')).slice(0, 500)) {
    try { const st = fs.statSync(path.join(dir, n)); if (!st.isFile() || st.size > MAX_FILE) continue; const s = parseSession(fs.readFileSync(path.join(dir, n), 'utf8')); if (s) out.push(s.messages); } catch {}
  }
  return out;
}
/** The sessionId in a session file's first line (all of an old one-document file is read for it). */
function parseHead(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(4096), len = fs.readSync(fd, buf, 0, 4096, 0), line = buf.toString('utf8', 0, len).split('\n')[0];
    try { const r = JSON.parse(line); if (isObj(r) && typeof r.sessionId === 'string') return r.sessionId; } catch {}
  } finally { fs.closeSync(fd); }
  const s = parseSession(fs.readFileSync(file, 'utf8'));
  return s && typeof s.meta.sessionId === 'string' ? s.meta.sessionId : null;
}

/** A session file's cost and tokens per model and day, for the stats of another user folder (statsImport.js). */
function sessionCostOf(file) {
  if (fs.statSync(file).size > MAX_FILE) return null;
  const s = parseSession(fs.readFileSync(file, 'utf8'));
  return s ? costs.sessionCost(s.messages, subagentRecords(file)) : null;
}
/** The Gemini CLI chats in `home` (another user's folder): [{ id, file }], sub-agent sessions left out. */
function chatsIn(home) {
  const out = [], root = path.join(home, '.gemini', 'tmp');
  let dirs = []; try { dirs = fs.readdirSync(root); } catch { return out; }
  for (const d of dirs) {
    let names = []; try { names = fs.readdirSync(path.join(root, d, 'chats')); } catch { continue; }
    for (const n of names) {
      if (!FILE_RE.test(n)) continue;
      const file = path.join(root, d, 'chats', n);
      try { const id = parseHead(file); if (id && ID_RE.test(id)) out.push({ id, file }); } catch {}
    }
  }
  return out;
}

/**
 * A tool call as the CLI recorded it, for the bridge: the session file has the call's name,
 * arguments and result, where ACP gives a title and what the terminal UI would display. The record
 * was appended a moment ago (the whole message again, chatRecordingService.recordToolCalls), so
 * the file is read from its end, a larger piece each time, never all of a long session at once.
 * @returns {{ name:string, args:object, result:string, status:string } | null}
 */
function findToolCall(file, callId) {
  if (typeof callId !== 'string' || !callId) return null;
  let fd; try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const size = fs.fstatSync(fd).size;
    for (let want = 256 * 1024; ; want *= 8) {
      const len = Math.min(size, want, 64 * 1024 * 1024), buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString('utf8').split('\n');
      if (len < size) lines.shift(); // cut in the middle of a line
      let patched;
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes(callId)) continue;
        let r; try { r = JSON.parse(lines[i]); } catch { continue; }
        if (!isObj(r)) continue;
        const p = isObj(r.$patch) ? [r.$patch, ...(Array.isArray(r.$patch.updates) ? r.$patch.updates : [])] : null;
        if (p) { for (const u of p) for (const t of isObj(u) && Array.isArray(u.toolCalls) ? u.toolCalls : []) if (isObj(t) && t.id === callId && 'result' in t && patched === undefined) patched = t.result; continue; }
        const tc = (Array.isArray(r.toolCalls) ? r.toolCalls : []).find(t => isObj(t) && t.id === callId);
        if (tc) return { name: String(tc.name || ''), args: isObj(tc.args) ? tc.args : {}, result: toolResultText(patched !== undefined && tc.result == null ? { ...tc, result: patched } : tc), status: String(tc.status || '') };
      }
      if (len >= size || len >= 64 * 1024 * 1024) return null;
    }
  } catch { return null; } finally { fs.closeSync(fd); }
}
/** The file of session `id` under the CLI's folder, or null (the bridge has no provider instance). */
function fileOf(id) {
  if (!ID_RE.test(String(id || ''))) return null;
  const short = id.slice(0, 8);
  let dirs = []; try { dirs = fs.readdirSync(paths.tmpDir()); } catch { return null; }
  let best = null;
  for (const d of dirs) {
    let names = []; try { names = fs.readdirSync(path.join(paths.tmpDir(), d, 'chats')); } catch { continue; }
    for (const n of names) {
      if (!FILE_RE.test(n) || !n.endsWith(`-${short}.jsonl`)) continue;
      const file = path.join(paths.tmpDir(), d, 'chats', n);
      try { if (parseHead(file) !== id) continue; const m = fs.statSync(file).mtimeMs; if (!best || m > best.m) best = { file, m }; } catch {}
    }
  }
  return best && best.file;
}

const usageByModel = messages => costs.sessionCost(messages).byModel;

// ---- context by category (GET /api/session/<id>/usage), in the shape the other providers give:
// { totalTokens, maxTokens, percentage, categories: [{ id, name, tokens, kind? }], note }.
// The total is the CLI's own count for the last model call (a reply's `tokens`: prompt, output
// and thoughts). How it divides is an estimate from the sizes of what the session file holds
// (characters / 3.2); the file has neither the system prompt nor the tool definitions nor the
// memory files, so those are the rest of the total, named as such. When the CLI has compressed
// the conversation the file still holds all of it: the estimate is then scaled down to the count.
const CHARS_PER_TOKEN = 3.2, IMAGE_TOKENS = 1000;
function contextUsage(file) {
  const { messages } = readSession(file);
  const c = { messages: 0, calls: 0, results: 0 };
  let images = 0, measured = 0, model = null;
  for (const r of messages) {
    if (r.type === 'user') { c.messages += partsText(r.content).length; images += partsImages(r.content).length; continue; }
    if (r.type !== 'gemini') continue;
    c.messages += partsText(r.content).length;
    if (typeof r.model === 'string' && r.model) model = r.model;
    for (const tc of Array.isArray(r.toolCalls) ? r.toolCalls : []) {
      if (!isObj(tc)) continue;
      try { c.calls += String(tc.name || '').length + JSON.stringify(tc.args == null ? {} : tc.args).length; } catch {}
      c.results += toolResultText(tc).length;
    }
    if (isObj(r.tokens) && Number(r.tokens.input) > 0) measured = Number(r.tokens.input) + (Number(r.tokens.output) || 0) + (Number(r.tokens.thoughts) || 0);
  }
  const est = Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v / CHARS_PER_TOKEN]));
  est.images = images * IMAGE_TOKENS;
  const sum = Object.values(est).reduce((a, b) => a + b, 0);
  const k = measured && sum > measured ? measured / sum : 1, total = Math.round(measured || sum), rest = measured ? Math.max(0, measured - sum * k) : 0;
  const max = contextWindowOf(model);
  const cat = (id, name, key) => ({ id, name, tokens: Math.round(est[key] * k) });
  const categories = [{ id: 'system_prompt', name: 'System prompt, tools and memory', tokens: Math.round(rest) }, cat('messages', 'Messages', 'messages'), cat('skills', 'Tool calls', 'calls'), cat('mcp_tools', 'Tool results', 'results'), cat('custom_agents', 'Images', 'images'),
    { id: 'free', kind: 'free', name: 'Free space', tokens: Math.max(0, max - total) }];
  return { totalTokens: total, maxTokens: max, percentage: Math.min(100, Math.round(total / max * 100)), categories, model, note: measured ? 'total from the last reply, split estimated' : 'estimated from the session file' };
}

module.exports = { createSessions, contextUsage, parseSession, toMessages, partsText, usageByModel, sessionCostOf, chatsIn, findToolCall, fileOf, subagentRecords, contextWindowOf, ID_RE };
