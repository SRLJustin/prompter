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

const { dayOf } = require('../../stats');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const paths = require('./paths');
const { mapTool } = require('./tools');

// Session ids are UUIDs (crypto.randomUUID in the CLI). `--session-id` also accepts other
// [A-Za-z0-9_-] names; those are not supported here, because `--resume` reads a bare number as a
// list index and "latest" as a keyword, and a strict pattern keeps ids out of both.
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FILE_RE = /^session-[A-Za-z0-9_-]{1,120}\.jsonl?$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const MAX_FILE = 256 * 1024 * 1024; // larger files are skipped rather than parsed in memory

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const time = v => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };

/** Text of a PartListUnion (a string, a part, or an array of both). */
function partsText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(p => (typeof p === 'string' ? p : isObj(p) && typeof p.text === 'string' ? p.text : '')).join('');
  return isObj(c) && typeof c.text === 'string' ? c.text : '';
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
  // tokens.input is the whole prompt including the cached part.
  return { input_tokens: Math.max(0, n(t.input) - n(t.cached)), output_tokens: n(t.output), cache_read_input_tokens: n(t.cached) };
}

/** Session records -> Anthropic-style messages (see docs/PROVIDERS.md, `transcript`). */
function toMessages(records) {
  const out = [];
  for (const m of records) {
    if (!isObj(m)) continue;
    const ts = typeof m.timestamp === 'string' ? m.timestamp : undefined;
    if (m.type === 'user') {
      // displayContent is what was typed; content may have @file contents expanded into it.
      const text = partsText(m.displayContent) || partsText(m.content);
      if (text.trim()) out.push({ type: 'user', message: { role: 'user', content: text }, ts });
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
        out.push({ type: 'assistant', message: { role: 'assistant', id: m.id, ...(typeof m.model === 'string' && m.model ? { model: m.model } : {}), content, ...(usage ? { usage } : {}) }, ts });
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
 */
function createSessions({ store, knownFolders, trashRoot }) {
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
    let firstPrompt = null, model = null, lastActive = null;
    for (const r of messages) {
      if (r.type !== 'user' && r.type !== 'gemini') continue;
      if (r.type === 'user' && !firstPrompt) { const t = (partsText(r.displayContent) || partsText(r.content)).trim(); if (t) firstPrompt = t; }
      if (r.type === 'gemini' && typeof r.model === 'string' && r.model) model = r.model;
      const t = time(r.timestamp);
      if (t && (!lastActive || t > lastActive)) lastActive = t;
    }
    const summary = typeof m.summary === 'string' && m.summary.trim() ? m.summary.trim() : null;
    const meta = {
      id: m.sessionId, title: (summary || firstPrompt || '(empty session)').slice(0, 140), model,
      mtime: lastActive || time(m.lastUpdated) || st.mtimeMs, fileMtime: st.mtimeMs, size: st.size,
      projectHash: typeof m.projectHash === 'string' ? m.projectHash : null,
    };
    if (!firstPrompt) meta.empty = true;
    if (m.kind === 'subagent') meta.subagent = true;
    metaCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, meta });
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
      try { out.push(sessionMeta(file, memo)); } catch {}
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
    return { meta: sessionMeta(file), messages: toMessages(messages), cost: null };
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

  const sessionUsage = file => usageFor(readSession(file).messages);
  return { listSessions, findSession, sessionMeta: f => sessionMeta(f), transcript, sessionUsage, trashSession, restoreSession, rememberFolder, folderOf };
}

/**
 * What a session used, per model, for the lifetime stats: replies and tokens as the CLI wrote them
 * with each of the model's messages. No prices are known for the CLI, so nothing is priced.
 */
function usageFor(messages) {
  const byModel = {}, byDay = {};
  const blank = () => ({ usd: 0, replies: 0, inp: 0, out: 0, cr: 0, cw: 0, priced: false });
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!isObj(m) || m.type !== 'gemini') continue;
    const u = usageOf(m.tokens); if (!u) continue;
    const model = typeof m.model === 'string' && m.model ? m.model : 'gemini';
    const at = Date.parse(m.timestamp), dk = at ? dayOf(at) : '?', day = byDay[dk] || (byDay[dk] = {});
    for (const b of [byModel[model] || (byModel[model] = blank()), day[model] || (day[model] = blank())]) {
      b.replies++; b.inp += u.input_tokens; b.out += u.output_tokens; b.cr += u.cache_read_input_tokens;
    }
  }
  return { byModel, byDay };
}
const usageByModel = messages => usageFor(messages).byModel;

module.exports = { createSessions, parseSession, toMessages, partsText, usageByModel, ID_RE };
