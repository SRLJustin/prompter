'use strict';
// What a Codex session's rollout says about its prompt and its context.
//
// The first record of a rollout, session_meta, holds the base instructions the session runs with
// (codex-rs/protocol/src/protocol.rs SessionMeta.base_instructions: "base_instructions for the
// session. This *should* always be present when creating a new session, but may be missing for
// older sessions"; models.rs BaseInstructions { text }), who started it (`originator`: the
// app-server client's name, or the CLI's own) and the CLI's version. That is a captured system
// prompt in Prompter's sense: shown in the prompt viewer, and offered as an instruction choice
// when it was recorded by another of Codex's own apps. Tool definitions are not in the rollout.

const fs = require('fs');
const sessions = require('./sessions');

const HEAD = 1024 * 1024;
/** The records at the start of a rollout (session_meta, the first instructions), without reading a long one whole. */
function headRecords(file) {
  if (file.endsWith('.zst')) return sessions.readRecords(file);
  const size = fs.statSync(file).size, len = Math.min(size, HEAD), fd = fs.openSync(file, 'r');
  try { const buf = Buffer.alloc(len); return sessions.parseLines(buf.subarray(0, fs.readSync(fd, buf, 0, len, 0)).toString('utf8'), false, size > len); } finally { fs.closeSync(fd); }
}
const textsOf = content => (Array.isArray(content) ? content.filter(c => c && typeof c.text === 'string' && (c.type === 'input_text' || c.type === 'output_text')).map(c => c.text).join('\n') : typeof content === 'string' ? content : '');
const metaOf = recs => { const r = recs.find(x => x.type === 'session_meta' && x.payload && typeof x.payload === 'object'); return r ? { ...r.payload, at: r.timestamp || r.payload.timestamp || null } : null; };
const baseOf = m => (m && m.base_instructions && typeof m.base_instructions.text === 'string' ? m.base_instructions.text : m && typeof m.instructions === 'string' ? m.instructions : '');

// Who started a session, by its originator. `pick`: offered as an instruction choice; `own`: the
// CLI's own. Read in the source: "codex_cli_rs" (the default originator), "codex-tui" (the
// terminal UI's client name), "Codex Desktop" (app-server initialize); Prompter's own turns say
// "prompter" (bridge.js clientInfo.name). "codex_vscode" is from memory of the extension, a guess.
const PROMPT_SOURCES = {
  codex_cli_rs: { name: 'Codex CLI', origin: 'CLI', own: true },
  'codex-tui': { name: 'Codex CLI', origin: 'CLI', own: true },
  codex_exec: { name: 'codex exec', origin: 'codex exec' },
  prompter: { name: 'Prompter', origin: 'Prompter' },
  'Codex Desktop': { name: 'Codex desktop app', origin: 'desktop app', note: 'Base prompt recorded from the desktop app', pick: true },
  codex_vscode: { name: 'VS Code extension', origin: 'VS Code', note: 'Base prompt recorded from the VS Code extension', pick: true },
};

/** The prompt a session runs with: its base instructions, then what Codex put before the first message. */
function sessionPrompt(file) {
  let recs; try { recs = headRecords(file); } catch { return { blocks: [], tools: [] }; }
  const m = metaOf(recs);
  if (!m) return { blocks: [], tools: [] };
  const blocks = [baseOf(m)];
  for (const r of recs) {
    const p = r.payload;
    if (r.type !== 'response_item' || !p || p.type !== 'message') continue;
    const t = textsOf(p.content);
    if (p.role === 'developer' || p.role === 'system') blocks.push(t);
    else if (p.role === 'user') { if (sessions.isNoise(t)) blocks.push(t); else break; } // AGENTS.md, the environment: up to the first message
    else break;
  }
  const tools = (Array.isArray(m.dynamic_tools) ? m.dynamic_tools : []).map(t => t && t.name).filter(n => typeof n === 'string');
  return { version: typeof m.cli_version === 'string' ? m.cli_version : null, timestamp: m.at, blocks: blocks.filter(b => b && b.trim()), tools, entrypoint: typeof m.originator === 'string' ? m.originator : null };
}

// The newest base prompt per originator, from the newest rollouts.
let cache = { at: 0, list: [] };
function capturedPrompts() {
  if (Date.now() - cache.at < 60000) return cache.list;
  const want = new Map();
  const files = sessions.listSessionFiles().map(f => { try { return [f.file, fs.statSync(f.file).mtimeMs]; } catch { return null; } }).filter(Boolean).sort((a, b) => b[1] - a[1]);
  for (const [f] of files.slice(0, 150)) {
    let m, meta;
    try { m = metaOf(headRecords(f)); meta = sessions.sessionMeta(f); } catch { continue; }
    const ep = m && typeof m.originator === 'string' && m.originator ? m.originator : null, text = baseOf(m);
    if (!ep || want.has(ep) || !text.trim() || meta.subagent) continue;
    want.set(ep, { entrypoint: ep, label: (PROMPT_SOURCES[ep] || {}).name || ep, sessionId: meta.id, title: meta.title, cwd: meta.cwd, version: typeof m.cli_version === 'string' ? m.cli_version : null, timestamp: m.at, blocks: [text], tools: [], chars: text.length });
  }
  cache = { at: Date.now(), list: [...want.values()] };
  return cache.list;
}
/** The base prompt recorded from `source` (an originator), or null. */
function capturedText(source) { const p = capturedPrompts().find(x => x.entrypoint === source); return p ? p.blocks[0] : null; }
function forget() { cache = { at: 0, list: [] }; }

// ---- context by category (GET /api/session/<id>/usage), in the shape the other providers give:
// { totalTokens, maxTokens, percentage, categories: [{ id, name, tokens, kind? }], note }.
// The total is the CLI's own count for the last model call (token_count, sessions.js); how it
// divides is an estimate from the sizes of what the rollout holds (characters / 3.2) since the
// last compaction. What the rollout does not hold (tool definitions, encrypted reasoning) is the
// rest of the total, named as such. `id` picks the colour the window has for a category.
const CHARS_PER_TOKEN = 3.2, IMAGE_TOKENS = 1000;
function contextUsage(file) {
  const meta = sessions.sessionMeta(file);
  const recs = sessions.historyRecords(file);
  let from = -1;
  for (let i = recs.length - 1; i >= 0; i--) if (recs[i].type === 'compacted') { from = i; break; }
  const c = { system: baseOf(metaOf(recs)).length, instructions: 0, summary: 0, messages: 0, calls: 0, results: 0 };
  if (from >= 0 && recs[from].payload && typeof recs[from].payload.message === 'string') c.summary = recs[from].payload.message.length;
  let images = 0, talked = false;
  const len = v => (typeof v === 'string' ? v.length : v == null ? 0 : JSON.stringify(v).length);
  recs.forEach((r, i) => {
    const p = r.payload;
    if (r.type !== 'response_item' || !p || typeof p !== 'object') return;
    if (p.type === 'message') {
      const t = textsOf(p.content);
      // What Codex puts before the conversation (developer messages, AGENTS.md, the environment)
      // is sent again after a compaction; the conversation before it is not.
      if (p.role === 'developer' || p.role === 'system' || (p.role === 'user' && sessions.isNoise(t))) { if (!talked || i > from) c.instructions += t.length; return; }
      talked = true;
      if (i <= from) return;
      c.messages += t.length;
      images += (Array.isArray(p.content) ? p.content : []).filter(x => x && x.type === 'input_image').length;
      return;
    }
    if (i <= from) return;
    if (p.type === 'reasoning') c.messages += (Array.isArray(p.summary) ? p.summary : []).reduce((n, x) => n + (x && typeof x.text === 'string' ? x.text.length : 0), 0);
    else if (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call') c.calls += len(p.arguments) + len(p.input) + len(p.action) + len(p.name);
    else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') c.results += len(p.output);
    else if (p.type === 'web_search_call') c.calls += len(p.action);
  });
  const est = Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v / CHARS_PER_TOKEN]));
  est.images = images * IMAGE_TOKENS;
  const sum = Object.values(est).reduce((a, b) => a + b, 0);
  const measured = Number(meta.contextTokens) > 0 ? Number(meta.contextTokens) : 0;
  // More estimated than counted: the estimate is scaled down to the count. Less: the difference
  // is what the rollout does not hold.
  const k = measured && sum > measured ? measured / sum : 1, total = Math.round(measured || sum), rest = measured ? Math.max(0, measured - sum * k) : 0;
  const max = Number(meta.contextWindow) > 0 ? Number(meta.contextWindow) : null;
  const cat = (id, name, key) => ({ id, name, tokens: Math.round(est[key] * k) });
  const categories = [cat('system_prompt', 'System prompt', 'system'), cat('memory_files', 'Instructions (AGENTS.md, developer)', 'instructions'), cat('autocompact_buffer', 'Summary of the compacted part', 'summary'),
    cat('messages', 'Messages', 'messages'), cat('skills', 'Tool calls', 'calls'), cat('mcp_tools', 'Tool results', 'results'), cat('custom_agents', 'Images', 'images'),
    { id: 'system_tools', name: 'Tool definitions and the rest', tokens: Math.round(rest) }, ...(max ? [{ id: 'free', kind: 'free', name: 'Free space', tokens: Math.max(0, max - total) }] : [])];
  return { totalTokens: total, maxTokens: max, percentage: max ? Math.min(100, Math.round(total / max * 100)) : null, categories, model: meta.model || null,
    note: measured ? 'total from the last reply, split estimated' : 'estimated from the session file' };
}

module.exports = { sessionPrompt, capturedPrompts, capturedText, contextUsage, forget, PROMPT_SOURCES };
