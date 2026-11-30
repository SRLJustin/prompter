#!/usr/bin/env node
// Claude Deck: a local web UI over the real `claude` CLI.
// Chat turns run `claude -p --resume <id>`; the Terminal view runs the interactive
// CLI in a pseudo-terminal, so every slash command (/login, /model, /config...) works.
// Everything uses the CLI's own system prompt, settings, plugins, hooks and login.
// No npm dependencies; the terminal bridge needs python3.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 4747);
const HOST = process.env.HOST || '127.0.0.1';
const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const PROJECTS_DIR = path.join(CONFIG_DIR, 'projects');
const EXTRA_ARGS = (process.env.CLAUDE_ARGS || '').split(' ').filter(Boolean);
const STATE_FILE = path.join(__dirname, 'state.json');

// ---------- environment ----------
// When Deck is started from inside another Claude session (e.g. the desktop app),
// that session's CLAUDE_* variables would leak into every CLI run and change its
// behaviour (entrypoint, effort, host session ids). Strip them so runs are plain CLI.
const KEEP_CLAUDE_VARS = new Set(['CLAUDE_CONFIG_DIR']);
const STRIP_VARS = new Set(['CLAUDECODE', 'MCP_SERVER_CONNECTION_BATCH_SIZE', 'MCP_CONNECTION_NONBLOCKING', 'DISABLE_MICROCOMPACT', 'DISABLE_AUTOUPDATER', 'CLAUDE_BIN', 'CLAUDE_ARGS']);
function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (STRIP_VARS.has(k)) continue;
    if (k.startsWith('CLAUDE') && !KEEP_CLAUDE_VARS.has(k)) continue;
    env[k] = v;
  }
  return Object.assign(env, extra || {});
}
const strippedVars = Object.keys(process.env).filter(k => STRIP_VARS.has(k) || (k.startsWith('CLAUDE') && !KEEP_CLAUDE_VARS.has(k)));

// ---------- persisted state ----------
let state = { rateLimit: null, pins: [], pinnedAt: {}, archived: [], modelStatus: {}, prefs: { unpinAfterHours: 24 } };
try { state = Object.assign(state, JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))); } catch {}
state.pinnedAt = state.pinnedAt || {};
state.prefs = Object.assign({ unpinAfterHours: 24, autoTrust: true }, state.prefs || {});
for (const id of state.pins) if (!state.pinnedAt[id]) state.pinnedAt[id] = Date.now();
function saveState() { try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); } catch {} }

// ---------- transcript reading ----------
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
function userText(rec) {
  const c = rec.message && rec.message.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) { const t = c.find(b => b.type === 'text'); return t ? t.text : null; }
  return null;
}
function isNoise(text) {
  return !text || /^\s*<(local-command|command-|system-reminder|bash-)/.test(text) || text.startsWith('Caveat:');
}

const metaCache = new Map();
function sessionMeta(file) {
  const st = fs.statSync(file);
  const cached = metaCache.get(file);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.meta;
  const CHUNK = 256 * 1024;
  const head = parseLines(readSlice(file, 0, Math.min(CHUNK, st.size)), false, st.size > CHUNK);
  const tailStart = Math.max(0, st.size - CHUNK);
  const tail = tailStart > 0 ? parseLines(readSlice(file, tailStart, st.size - tailStart), true, false) : head;
  let cwd = null, firstPrompt = null, title = null, aiTitle = null, lastPrompt = null, entrypoint = null, model = null, lastUsage = null, lastApiAt = null;
  for (const r of head) {
    if (!cwd && r.cwd) cwd = r.cwd;
    if (!entrypoint && r.entrypoint) entrypoint = r.entrypoint;
    if (!firstPrompt && r.type === 'user' && !r.isMeta && !r.isSidechain) { const t = userText(r); if (!isNoise(t)) firstPrompt = t; }
  }
  for (const r of [...head, ...tail]) {
    if (r.type === 'custom-title' && r.customTitle) title = r.customTitle;
    if (r.type === 'ai-title' && r.aiTitle) aiTitle = r.aiTitle;
    if (r.type === 'summary' && r.summary && !aiTitle) aiTitle = r.summary;
    if (r.type === 'last-prompt' && r.lastPrompt) lastPrompt = r.lastPrompt;
    if (!cwd && r.cwd) cwd = r.cwd;
    if (r.type === 'assistant' && !r.isSidechain && r.message && r.message.usage && r.message.model !== '<synthetic>') { lastUsage = r.message.usage; model = r.message.model || model; lastApiAt = Date.parse(r.timestamp) || lastApiAt; }
  }
  let contextTokens = null;
  if (lastUsage) contextTokens = (lastUsage.input_tokens || 0) + (lastUsage.cache_read_input_tokens || 0) + (lastUsage.cache_creation_input_tokens || 0) + (lastUsage.output_tokens || 0);
  // Which prompt-cache lifetime the session writes with (1h or 5m), from the last reply's usage.
  let cacheTtlMs = null;
  const cc = lastUsage && lastUsage.cache_creation;
  if (cc) cacheTtlMs = cc.ephemeral_1h_input_tokens > 0 ? 3600e3 : cc.ephemeral_5m_input_tokens > 0 ? 300e3 : null;
  if (!cacheTtlMs && lastUsage && (lastUsage.cache_read_input_tokens || lastUsage.cache_creation_input_tokens)) cacheTtlMs = 300e3;
  const meta = {
    id: path.basename(file, '.jsonl'), cwd, entrypoint, model, contextTokens, lastApiAt, cacheTtlMs,
    title: (title || aiTitle || firstPrompt || lastPrompt || '(empty session)').slice(0, 140),
    mtime: st.mtimeMs, size: st.size,
  };
  if (!firstPrompt && !title && !aiTitle && !lastPrompt) meta.empty = true;
  metaCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, meta });
  return meta;
}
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
const ID_RE = /^[0-9a-f-]{36}$/;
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
function loadTranscript(file, recs) {
  const out = [];
  for (const r of recs || parseLines(fs.readFileSync(file, 'utf8'), false, false)) {
    if (r.isSidechain) continue;
    if (r.type === 'user' || r.type === 'assistant') {
      if (r.isMeta) continue;
      if (r.type === 'user' && typeof r.message?.content === 'string' && isNoise(r.message.content)) continue;
      out.push({ type: r.type, message: r.message, ts: r.timestamp });
    } else if (r.type === 'system' && r.subtype === 'compact_boundary') {
      out.push({ type: 'divider', text: 'Conversation compacted' });
    }
  }
  return out;
}

// ---------- API-equivalent cost ----------
// Prices come from the CLI's own price data (~/.claude.json additionalModelCostsCache, USD per
// million tokens). Each reply is written once per content block with the same usage, so replies
// are counted once by message id. Subagent transcripts (<session>/subagents/*.jsonl) are included.
function priceTable() { return readClaudeJson().additionalModelCostsCache || {}; }
function replyCost(model, u, table) {
  const id = String(model || '').replace(/\[1m\]$/, '');
  let p = table[id];
  if (!p || !u) return null;
  const cr = u.cache_read_input_tokens || 0, cc = u.cache_creation || {};
  const w1h = cc.ephemeral_1h_input_tokens || 0;
  const w5m = cc.ephemeral_5m_input_tokens != null ? cc.ephemeral_5m_input_tokens : Math.max(0, (u.cache_creation_input_tokens || 0) - w1h);
  const inp = u.input_tokens || 0, out = u.output_tokens || 0;
  if (u.speed === 'fast' && p.fast) p = { ...p, ...p.fast };
  if (p.longPrompt && inp + cr + w5m + w1h > p.longPrompt.abovePromptTokens) p = { ...p, ...p.longPrompt };
  const web = (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
  const usd = (inp * p.inputTokens + out * p.outputTokens + w5m * p.promptCacheWriteTokens + w1h * (p.promptCacheWrite1hTokens ?? p.promptCacheWriteTokens * 1.6) + cr * p.promptCacheReadTokens) / 1e6 + web * (p.webSearchRequests || 0);
  return { usd, inp, out, cr, cw: w5m + w1h };
}
function costFromRecords(recs, table, into, bucket) {
  const seen = new Map();
  for (const r of recs) if (r.type === 'assistant' && r.message && r.message.id && r.message.usage && r.message.model !== '<synthetic>') seen.set(r.message.id, r);
  for (const [mid, r] of seen) {
    const c = replyCost(r.message.model, r.message.usage, table);
    const m = r.message.model;
    const b = into.byModel[m] || (into.byModel[m] = { usd: 0, replies: 0, inp: 0, out: 0, cr: 0, cw: 0, priced: !!c });
    b.replies++;
    if (!c) { into.unpriced.add(m); continue; }
    b.usd += c.usd; b.inp += c.inp; b.out += c.out; b.cr += c.cr; b.cw += c.cw;
    into.total += c.usd; into[bucket] += c.usd;
    if (bucket === 'main') into.perReply[mid] = c.usd;
  }
}
function sessionCost(file, recs) {
  const table = priceTable();
  const into = { total: 0, main: 0, subagents: 0, byModel: {}, unpriced: new Set(), perReply: {} };
  costFromRecords(recs || parseLines(fs.readFileSync(file, 'utf8'), false, false), table, into, 'main');
  const subDir = path.join(path.dirname(file), path.basename(file, '.jsonl'), 'subagents');
  let subs = [];
  try { subs = fs.readdirSync(subDir).filter(f => f.endsWith('.jsonl')); } catch {}
  for (const f of subs) { try { costFromRecords(parseLines(fs.readFileSync(path.join(subDir, f), 'utf8'), false, false), table, into, 'subagents'); } catch {} }
  return { total: into.total, main: into.main, subagents: into.subagents, subagentFiles: subs.length, byModel: into.byModel, unpriced: [...into.unpriced], perReply: into.perReply };
}

// ---------- captured system prompts ----------
// Each transcript records the exact system prompt sent (`api-request-shape`).
function firstShape(file) {
  const text = fs.readFileSync(file, 'utf8');
  let i = text.indexOf('"type":"api-request-shape"');
  if (i < 0) return null;
  const start = text.lastIndexOf('\n', i) + 1;
  const end = text.indexOf('\n', i);
  try { return JSON.parse(text.slice(start, end < 0 ? undefined : end)); } catch { return null; }
}
function promptFromShape(shape) {
  const sys = (shape && shape.shape && shape.shape.system) || [];
  return {
    version: shape.version, timestamp: shape.timestamp,
    blocks: sys.map(b => b.text || ''),
    tools: ((shape.shape && shape.shape.tools) || []).map(t => t.name).filter(Boolean),
  };
}
let promptCache = { at: 0, list: [] };
function capturedPrompts() {
  if (Date.now() - promptCache.at < 60000) return promptCache.list;
  const want = new Map();
  const files = listSessionFiles().map(f => { try { return [f, fs.statSync(f).mtimeMs]; } catch { return null; } }).filter(Boolean).sort((a, b) => b[1] - a[1]);
  for (const [f] of files.slice(0, 150)) {
    let meta; try { meta = sessionMeta(f); } catch { continue; }
    const ep = meta.entrypoint || 'unknown';
    if (want.has(ep)) continue;
    const shape = firstShape(f);
    if (!shape) continue;
    const p = promptFromShape(shape);
    want.set(ep, { entrypoint: ep, sessionId: meta.id, title: meta.title, cwd: meta.cwd, ...p, chars: p.blocks.join('\n\n').length });
  }
  promptCache = { at: Date.now(), list: [...want.values()] };
  return promptCache.list;
}
const ENTRY_LABEL = { 'claude-desktop': 'Desktop app', 'sdk-cli': 'CLI (print mode)', cli: 'CLI (interactive)', 'claude-vscode': 'VS Code', 'sdk-ts': 'Agent SDK' };

// ---------- CLI control channel ----------
// Short-lived `claude -p --input-format stream-json` process answering control requests
// (initialize, get_context_usage, get_usage). Nothing is sent to the model.
function claudeControl({ cwd, sessionId, requests, timeoutMs = 30000, extraArgs = [] }) {
  return new Promise((resolve) => {
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
    if (sessionId) args.push('--resume', sessionId);
    args.push(...extraArgs);
    const proc = spawn(CLAUDE_BIN, args, { cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(), env: cleanEnv(), stdio: ['pipe', 'pipe', 'ignore'] });
    const all = [{ subtype: 'initialize' }, ...requests];
    const results = {};
    let buf = '', finished = false;
    const finish = () => { if (finished) return; finished = true; clearTimeout(timer); try { proc.kill('SIGTERM'); } catch {} resolve(results); };
    const timer = setTimeout(finish, timeoutMs);
    proc.stdout.on('data', c => {
      buf += c.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'control_response' && ev.response) {
          const r = ev.response;
          const idx = Number(String(r.request_id).slice(1));
          results[all[idx].subtype] = r.subtype === 'success' ? r.response : { error: r.error || 'error' };
          if (Object.keys(results).length === all.length) finish();
        }
      }
    });
    proc.on('error', finish);
    proc.on('close', finish);
    all.forEach((req, i) => proc.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'r' + i, request: req }) + '\n'));
  });
}

let catalogCache = { at: 0, data: null, pending: null };
async function getCatalog(force) {
  if (!force && catalogCache.data && Date.now() - catalogCache.at < 2 * 60 * 1000) return catalogCache.data;
  if (catalogCache.pending) return catalogCache.pending;
  catalogCache.pending = (async () => {
    // Second read without user settings: a `model` in settings.json is added to the CLI's list
    // even when the account doesn't offer it, so this tells the account's own models apart.
    const [res, bare] = await Promise.all([claudeControl({ requests: [] }), claudeControl({ requests: [], extraArgs: ['--setting-sources', 'project'] })]);
    const init = res.initialize || {};
    const accountValues = bare.initialize && Array.isArray(bare.initialize.models) ? bare.initialize.models.map(m => m.value) : null;
    const data = {
      models: init.models || [],
      accountValues,
      outputStyles: init.available_output_styles || [],
      outputStyle: init.output_style || null,
      agents: (init.agents || []).map(a => ({ name: a.name, description: a.description, model: a.model })),
      commands: (init.commands || []).map(c => ({ name: c.name, description: c.description, argumentHint: c.argumentHint })),
      subscriptionType: init.account && init.account.subscriptionType,
      accountKey: init.account ? crypto.createHash('sha256').update(`${init.account.email}|${init.account.organization}`).digest('hex').slice(0, 16) : null,
      apiProvider: init.account && init.account.apiProvider,
      version: init.claude_code_version,
      permissionMode: init.current_permission_mode,
      fastModeState: init.fast_mode_state, fastModeDisabledReason: init.fast_mode_disabled_reason,
      permissionModes: ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'],
      efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      strippedVars,
      settingsModel: readSettingsModel(),
    };
    catalogCache = { at: Date.now(), data, pending: null };
    return data;
  })();
  try { return await catalogCache.pending; } finally { catalogCache.pending = null; }
}

// ---------- CLI flags (parsed from `claude --help`) ----------
// Flags Deck sets itself, or that would break a non-interactive turn.
const MANAGED = new Set(['--print', '--output-format', '--input-format', '--verbose', '--include-partial-messages', '--resume', '--continue', '--session-id', '--help', '--version',
  '--model', '--effort', '--fallback-model', '--max-budget-usd', '--permission-mode', '--append-system-prompt', '--system-prompt', '--system-prompt-snapshot', '--settings', '--agent']);
const BLOCKED = new Set(['--bg', '--background', '--cloud', '--desktop', '--teleport', '--tmux', '--remote-control', '--remote-control-session-name-prefix', '--ide', '--from-pr',
  '--environment', '--replay-user-messages', '--no-session-persistence', '--ax-screen-reader', '--permission-prompts']);
let flagCache = null;
function parseHelp(text) {
  const lines = text.split('\n');
  const s = lines.findIndex(l => /^Options:/.test(l));
  let e = lines.findIndex((l, i) => i > s && /^Commands:/.test(l));
  if (e < 0) e = lines.length;
  const opts = [];
  let cur = null;
  for (const line of lines.slice(s + 1, e)) {
    const m = line.match(/^ {2}(-\w, )?(--[\w-]+)((?:, --[\w-]+)*)((?: [<\[][^>\]]+[>\]])*)(?:\s{2,}(.*))?$/);
    if (m) {
      cur = { flag: m[2], aliases: [m[1] ? m[1].slice(0, 2) : null, ...(m[3] ? m[3].split(', ').filter(Boolean) : [])].filter(Boolean), arg: (m[4] || '').trim(), description: (m[5] || '').trim() };
      opts.push(cur);
    } else if (cur && /^\s{6,}\S/.test(line)) {
      cur.description += (cur.description ? ' ' : '') + line.trim();
    }
  }
  return opts.map(o => ({
    ...o,
    takesValue: /^</.test(o.arg) ? 'required' : /^\[/.test(o.arg) ? 'optional' : 'none',
    variadic: /\.\.\.[>\]]/.test(o.arg),
    managed: MANAGED.has(o.flag) || o.aliases.some(a => MANAGED.has(a)),
    blocked: BLOCKED.has(o.flag),
  }));
}
function getFlags() {
  return new Promise(resolve => {
    if (flagCache) return resolve(flagCache);
    execFile(CLAUDE_BIN, ['--help'], { env: cleanEnv(), maxBuffer: 4e6 }, (err, stdout) => {
      flagCache = parseHelp(String(stdout || ''));
      resolve(flagCache);
    });
  });
}

// ---------- running chat turns ----------
let lastCommands = [];
const runs = new Map();
const usageCache = new Map(); // sessionId -> {mtimeMs, data}
const activeBySession = new Map();
function broadcast(run, ev) {
  run.events.push(ev);
  const data = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of run.clients) res.write(data);
}

const MODEL_RE = /^[A-Za-z0-9._\-\[\]]{1,80}$/;
const NAME_RE = /^[A-Za-z0-9._:\- ]{1,80}$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,100}$/;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'auto', 'dontAsk'];

async function runArgs(o) {
  const base = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', ...EXTRA_ARGS];
  const built = await settingArgs(o);
  return { args: [...base, ...built.args], env: built.env };
}

// Settings shared by chat turns (print mode) and the interactive terminal.
async function settingArgs(o) {
  const args = [];
  const isNew = !o.sessionId;
  if (o.sessionId) { if (!ID_RE.test(o.sessionId)) throw new Error('bad session id'); args.push('--resume', o.sessionId); }
  if (o.model) { if (!MODEL_RE.test(o.model)) throw new Error('bad model name'); args.push('--model', o.model); }
  if (o.permissionMode) { if (!MODES.includes(o.permissionMode)) throw new Error('bad permission mode'); args.push('--permission-mode', o.permissionMode); }
  if (o.effort) { if (!EFFORTS.includes(o.effort)) throw new Error('bad effort'); args.push('--effort', o.effort); }
  if (o.agent) { if (!NAME_RE.test(o.agent)) throw new Error('bad agent name'); args.push('--agent', o.agent); }
  const settings = {};
  if (typeof o.fast === 'boolean') settings.fastMode = o.fast;
  if (o.outputStyle) { if (!NAME_RE.test(o.outputStyle)) throw new Error('bad output style'); settings.outputStyle = o.outputStyle; }
  if (Object.keys(settings).length) args.push('--settings', JSON.stringify(settings));
  if (o.fallbackModel) {
    const list = String(o.fallbackModel).split(',').map(s => s.trim()).filter(Boolean);
    if (!list.every(m => MODEL_RE.test(m))) throw new Error('bad fallback model');
    if (list.length) args.push('--fallback-model', list.join(','));
  }
  if (o.maxBudgetUsd != null && o.maxBudgetUsd !== '') {
    const n = Number(o.maxBudgetUsd);
    if (!(n > 0)) throw new Error('budget must be a positive number');
    args.push('--max-budget-usd', String(n));
  }
  // Instructions (system prompt). The CLI records a session's prompt on its first request and
  // reuses it on resume, ignoring --system-prompt. Overriding an existing session therefore
  // also passes --system-prompt-snapshot off, which renders the prompt fresh every request.
  //   fresh    -> the CLI's own default prompt, rendered fresh (no recorded copy)
  //   captured -> a system prompt recorded in another session (e.g. the desktop app's)
  //   custom   -> text supplied by the user
  const ins = o.instructions && o.instructions.mode ? o.instructions : null;
  let snapshotOff = false;
  if (ins) {
    let text = null;
    if (ins.mode === 'captured') {
      const p = capturedPrompts().find(x => x.entrypoint === ins.source);
      if (!p) throw new Error('no captured instructions for ' + ins.source);
      text = p.blocks.join('\n\n');
    } else if (ins.mode === 'custom') {
      text = String(ins.text || '');
      if (!text.trim()) throw new Error('custom instructions are empty');
    } else if (ins.mode !== 'fresh') throw new Error('bad instructions mode');
    if (!isNew) snapshotOff = true;
    if (text != null) {
      if (Buffer.byteLength(text) > 100000) {
        const f = path.join(os.tmpdir(), `deck-sysprompt-${crypto.randomUUID()}.txt`);
        fs.writeFileSync(f, text, { mode: 0o600 });
        args.push('--system-prompt-file', f);
      } else args.push('--system-prompt', text);
    }
  }
  if (o.appendSystemPrompt) {
    args.push('--append-system-prompt', String(o.appendSystemPrompt));
    if (!isNew) snapshotOff = true;
  }
  if (snapshotOff) args.push('--system-prompt-snapshot', 'off');
  if (Array.isArray(o.extraFlags) && o.extraFlags.length) {
    const table = await getFlags();
    for (const ef of o.extraFlags) {
      const def = table.find(f => f.flag === ef.flag);
      if (!def || def.managed || def.blocked) throw new Error(`flag not allowed: ${ef.flag}`);
      if (def.takesValue === 'none') { args.push(def.flag); continue; }
      const v = ef.value == null ? '' : String(ef.value);
      if (!v.trim()) { if (def.takesValue === 'required') throw new Error(`${def.flag} needs a value`); args.push(def.flag); continue; }
      if (def.variadic) { const parts = v.split('\n').map(s => s.trim()).filter(Boolean); args.push(def.flag, ...parts); }
      else if (v.includes('\n') && def.flag !== '--agents' && def.flag !== '--json-schema' && def.flag !== '--mcp-config') { for (const part of v.split('\n').map(x => x.trim()).filter(Boolean)) args.push(`${def.flag}=${part}`); }
      else args.push(`${def.flag}=${v}`);
    }
  }
  const env = {};
  if (o.env && typeof o.env === 'object') {
    for (const [k, v] of Object.entries(o.env)) { if (!ENV_RE.test(k)) throw new Error('bad env var name: ' + k); env[k] = String(v); }
  }
  return { args, env };
}

function startRun(opts, built) {
  const { sessionId, cwd, text } = opts;
  const runId = crypto.randomUUID();
  const proc = spawn(CLAUDE_BIN, built.args, { cwd: cwd || os.homedir(), env: cleanEnv(built.env), stdio: ['pipe', 'pipe', 'pipe'] });
  const run = { proc, events: [], clients: new Set(), done: false, sessionId, cwd };
  runs.set(runId, run);
  if (sessionId) activeBySession.set(sessionId, runId);
  let buf = '';
  proc.stdout.on('data', chunk => {
    buf += chunk.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (ev.session_id && !run.sessionId) {
        run.sessionId = ev.session_id; activeBySession.set(ev.session_id, runId);
        if (!sessionId && !state.pins.includes(ev.session_id)) setListFlag('pins', ev.session_id, true);
      }
      if (ev.type === 'system' && ev.subtype === 'init') {
        if (Array.isArray(ev.slash_commands)) lastCommands = ev.slash_commands;
        broadcast(run, { type: 'init', sessionId: ev.session_id, model: ev.model, cwd: ev.cwd, permissionMode: ev.permissionMode, fastMode: ev.fast_mode_state, fastDisabled: ev.fast_mode_disabled_reason || null, outputStyle: ev.output_style });
      } else if (ev.type === 'stream_event') {
        if (ev.parent_tool_use_id) continue;
        const se = ev.event || {};
        if (se.type === 'message_start') broadcast(run, { type: 'delta', kind: 'start', id: se.message && se.message.id });
        else if (se.type === 'content_block_delta' && se.delta) {
          if (se.delta.type === 'text_delta') broadcast(run, { type: 'delta', kind: 'text', text: se.delta.text });
          else if (se.delta.type === 'thinking_delta') broadcast(run, { type: 'delta', kind: 'thinking', text: se.delta.thinking });
        }
      } else if (ev.type === 'rate_limit_event' && ev.rate_limit_info) {
        state.rateLimit = { ...ev.rate_limit_info, at: Date.now() }; saveState();
        broadcast(run, { type: 'ratelimit', info: state.rateLimit });
      } else if (ev.type === 'assistant' || ev.type === 'user') {
        if (ev.parent_tool_use_id) continue;
        broadcast(run, { type: ev.type, message: ev.message });
      } else if (ev.type === 'result') {
        broadcast(run, { type: 'result', isError: ev.is_error, result: ev.result, cost: ev.total_cost_usd, durationMs: ev.duration_ms, subtype: ev.subtype, usage: ev.usage, modelUsage: ev.modelUsage });
      }
    }
  });
  let stderr = '';
  proc.stderr.on('data', c => { stderr += c.toString('utf8'); if (stderr.length > 20000) stderr = stderr.slice(-20000); });
  proc.on('error', err => broadcast(run, { type: 'error', text: String(err) }));
  proc.on('close', code => {
    if (code !== 0 && stderr.trim()) broadcast(run, { type: 'error', text: stderr.trim().slice(-4000) });
    broadcast(run, { type: 'end', code, sessionId: run.sessionId });
    run.done = true;
    for (const res of run.clients) res.end();
    run.clients.clear();
    if (run.sessionId && activeBySession.get(run.sessionId) === runId) activeBySession.delete(run.sessionId);
    setTimeout(() => runs.delete(runId), 10 * 60 * 1000);
  });
  proc.stdin.write(text);
  proc.stdin.end();
  return runId;
}

// ---------- interactive terminals (real CLI in a pty) ----------
const terms = new Map(); // id -> {proc, buf, clients, done, sessionId, label}
const PTY_BRIDGE = path.join(__dirname, 'ptybridge.py');
function startTerm({ cwd, sessionId, kind, cols, rows }, built) {
  let args, extraEnv = {};
  if (kind === 'login') args = ['auth', 'login'];
  else if (kind === 'logout') args = ['auth', 'logout'];
  else if (kind === 'status') args = ['auth', 'status'];
  else { args = built ? built.args : (sessionId ? ['--resume', sessionId] : []); extraEnv = built ? built.env : {}; }
  if (sessionId && !ID_RE.test(sessionId)) throw new Error('bad session id');
  const c = Math.max(20, Math.min(400, Number(cols) || 100)), r = Math.max(5, Math.min(200, Number(rows) || 30));
  const proc = spawn('python3', ['-I', PTY_BRIDGE, String(c), String(r), CLAUDE_BIN, ...args], {
    cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(),
    env: cleanEnv({ ...extraEnv, TERM: 'xterm-256color', COLORTERM: 'truecolor' }),
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  const id = crypto.randomUUID();
  const t = { proc, chunks: [], size: 0, clients: new Set(), done: false, sessionId: sessionId || null, kind, cwd };
  terms.set(id, t);
  if (sessionId) activeBySession.set(sessionId, 'term:' + id);
  const send = obj => { const d = `data: ${JSON.stringify(obj)}\n\n`; for (const res of t.clients) res.write(d); };
  proc.stdout.on('data', chunk => {
    t.chunks.push(chunk); t.size += chunk.length;
    while (t.size > 512 * 1024 && t.chunks.length > 1) t.size -= t.chunks.shift().length;
    send({ d: chunk.toString('base64') });
  });
  proc.stderr.on('data', c => send({ d: Buffer.from('\r\n[bridge] ' + c.toString()).toString('base64') }));
  proc.on('close', code => {
    t.done = true; send({ exit: code });
    for (const res of t.clients) res.end();
    t.clients.clear();
    if (t.sessionId && activeBySession.get(t.sessionId) === 'term:' + id) activeBySession.delete(t.sessionId);
    if (kind === 'login' || kind === 'logout') getCatalog(true).catch(() => {});
    setTimeout(() => terms.delete(id), 5 * 60 * 1000);
  });
  return id;
}

function authStatus() {
  return new Promise(resolve => {
    execFile(CLAUDE_BIN, ['auth', 'status'], { env: cleanEnv(), timeout: 20000 }, (err, stdout, stderr) => {
      const text = String(stdout || stderr || (err && err.message) || '').trim();
      let parsed = null; try { parsed = JSON.parse(text); } catch {}
      resolve({ text, json: parsed });
    });
  });
}

// ---------- model availability ----------
// The catalog lists every model the CLI knows. A tiny request per model (no tools, a one-line
// system prompt, nothing saved) shows which ones this account can actually use. Cached 24h.
const probing = new Map();
function probeModel(value) {
  if (probing.has(value)) return probing.get(value);
  const pr = new Promise(resolve => {
    const args = ['-p', '--model', value, '--output-format', 'json', '--no-session-persistence', '--tools', '', '--system-prompt', 'Reply with OK.', '--setting-sources', ''];
    const proc = spawn(CLAUDE_BIN, args, { cwd: os.tmpdir(), env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const t = setTimeout(() => proc.kill('SIGTERM'), 90000);
    proc.stdout.on('data', c => { out += c; });
    proc.stderr.on('data', c => { err += c; });
    proc.on('close', () => {
      clearTimeout(t);
      let r; try { r = JSON.parse(out); } catch { r = null; }
      const ok = !!r && !r.is_error;
      const status = { ok, at: Date.now(), resolved: r && r.modelUsage ? Object.keys(r.modelUsage)[0] : null, error: ok ? null : String((r && r.result) || err || out || 'no response').slice(0, 300) };
      state.modelStatus[value] = status; saveState(); probing.delete(value);
      resolve(status);
    });
    proc.stdin.end('Reply with exactly: OK');
  });
  probing.set(value, pr);
  return pr;
}
// All models the CLI knows about: its /model catalog, its pricing cache in ~/.claude.json
// (every model it has prices for), and models used in your sessions. Availability checks run in
// the background, a few at a time, and never block the list.
const probeQueue = [];
let probeActive = 0;
function queueProbe(value) {
  if (probing.has(value) || probeQueue.includes(value)) return;
  probeQueue.push(value); pumpProbes();
}
function pumpProbes() {
  while (probeActive < 3 && probeQueue.length) {
    const v = probeQueue.shift(); probeActive++;
    probeModel(v).finally(() => { probeActive--; pumpProbes(); });
  }
}
function readClaudeJson() {
  try { return JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')); } catch { return {}; }
}
const FAMILY_ORDER = ['fable', 'mythos', 'opus', 'sonnet', 'haiku'];
function modelKey(id) {
  const m = String(id).match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-(\d{8}))?/);
  if (!m) return [99, 0, 0];
  const fam = FAMILY_ORDER.indexOf(m[1]);
  const minor = m[3] && m[3].length <= 2 ? Number(m[3]) : 0;
  return [fam < 0 ? 98 : fam, -Number(m[2]), -minor];
}
function prettyId(id) {
  const m = String(id).match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-(\d{8}))?/);
  if (!m) return id;
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? '.' + m[3] : ''}`;
}
// The models this account has unlocked, as the CLI reports them for the signed-in account
// (its /model catalog, refreshed when the account changes), priced from the CLI's own
// price data in ~/.claude.json. Access checks only run when asked.
async function modelList({ recheck, probe }) {
  const cat = await getCatalog().catch(() => ({ models: [] }));
  if (cat.accountKey && state.modelStatusAccount !== cat.accountKey) {
    state.modelStatus = {}; state.modelStatusAccount = cat.accountKey; saveState();
  }
  const costs = readClaudeJson().additionalModelCostsCache || {};
  const rows = new Map();
  const offered = cat.accountValues ? new Set(cat.accountValues) : null;
  for (const m of cat.models || []) {
    if (m.value === 'default') continue;
    if (offered && !offered.has(m.value)) continue; // added from settings.json, not offered by the account
    const id = String(m.resolvedModel || m.value).replace(/\[1m\]$/, '');
    if (!rows.has(id)) rows.set(id, { id, label: prettyId(id), blurb: '', aliases: [], catalog: null, has1m: false, sessions: 0, usedAt: null });
    const r = rows.get(id);
    if (/\[1m\]$/.test(m.value)) r.has1m = true;
    if (!/^claude-/.test(m.value)) r.aliases.push(m.value);
    if (!r.catalog || /\[1m\]$/.test(r.catalog.value)) r.catalog = m;
    const d = m.description || '';
    if (m.displayName && !/default|custom/i.test(m.displayName)) r.label = m.displayName;
    else if (d.includes(' · ')) r.label = d.split(' · ')[0];
    const blurb = d.includes(' · ') ? d.split(' · ').slice(1).join(' · ') : (/custom model/i.test(d) ? '' : d);
    if (blurb && !r.blurb) r.blurb = blurb;
  }
  for (const r of rows.values()) {
    r.pricing = costs[r.id] || null;
    const fm = r.id.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/);
    r.family = fm ? fm[1] : 'other';
    r.version = fm ? Number(fm[2]) * 100 + Number(fm[3] || 0) : 0;
  }
  for (const f of listSessionFiles()) {
    let meta; try { meta = sessionMeta(f); } catch { continue; }
    const r = meta.model && rows.get(meta.model);
    if (!r) continue;
    r.sessions++;
    if (!r.usedAt || meta.mtime > r.usedAt) r.usedAt = meta.mtime;
  }
  const list = [...rows.values()].sort((a, b) => { const x = modelKey(a.id), y = modelKey(b.id); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || a.id.localeCompare(b.id); });
  // newest version of each family
  const latest = {};
  for (const r of list) if (r.family !== 'other' && (!latest[r.family] || r.version > latest[r.family].version)) latest[r.family] = r;
  for (const r of list) {
    r.latest = latest[r.family] === r;
    r.status = state.modelStatus[r.id] || r.aliases.map(x => state.modelStatus[x]).find(Boolean) || null;
    r.checking = probing.has(r.id) || probeQueue.includes(r.id);
    const fresh = r.status && Date.now() - r.status.at < 24 * 3600e3;
    if ((recheck || (probe && !fresh)) && !r.checking) { queueProbe(r.id); r.checking = true; }
  }
  const sm = readSettingsModel();
  const smId = sm ? String(sm).replace(/\[1m\]$/, '') : null;
  const settingsModelOffered = !sm || list.some(r => r.id === smId || r.aliases.includes(smId));
  return { models: list, settingsModel: sm, settingsModelOffered, defaultModel: (cat.models || []).find(m => m.value === 'default') || null, account: cat.subscriptionType || null };
}

// ---------- folder trust for the interactive terminal ----------
// The interactive CLI asks "Do you trust this folder?" once per folder and records the answer in
// ~/.claude.json (projects[<path>].hasTrustDialogAccepted). Chat turns run in print mode, which
// never asks, so a folder you already work in from Deck would otherwise prompt again in the
// terminal. With prefs.autoTrust on, Deck records the same "yes" before opening the terminal.
const CLAUDE_JSON = path.join(os.homedir(), '.claude.json');
let claudeJsonBackedUp = false;
function ensureTrusted(dir) {
  if (!state.prefs.autoTrust || !dir) return false;
  let text, cfg;
  try { text = fs.readFileSync(CLAUDE_JSON, 'utf8'); cfg = JSON.parse(text); } catch { return false; }
  cfg.projects = cfg.projects || {};
  const entry = cfg.projects[dir] || {};
  if (entry.hasTrustDialogAccepted === true) return false;
  if (!claudeJsonBackedUp) { try { fs.writeFileSync(CLAUDE_JSON + '.deck-backup', text); claudeJsonBackedUp = true; } catch {} }
  cfg.projects[dir] = { ...entry, hasTrustDialogAccepted: true };
  const tmp = CLAUDE_JSON + `.deck-${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CLAUDE_JSON); // atomic swap so the CLI never reads a half-written file
  return true;
}

// ---------- "No folder" sessions ----------
// Like the desktop app: a fresh scratch folder per session under ~/.claude-deck/scratch.
const SCRATCH_ROOT = path.join(os.homedir(), '.claude-deck', 'scratch');
function makeScratch() {
  const d = new Date().toISOString().slice(0, 10);
  const dir = path.join(SCRATCH_ROOT, `scratch-${d}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ---------- Claude Code user settings (~/.claude/settings.json) ----------
const SETTINGS_FILE = path.join(CONFIG_DIR, 'settings.json');
function readSettingsText() { try { return fs.readFileSync(SETTINGS_FILE, 'utf8'); } catch { return '{}'; } }
function writeSettings(obj) {
  const text = JSON.stringify(obj, null, 2) + '\n';
  try { fs.copyFileSync(SETTINGS_FILE, SETTINGS_FILE + '.deck-backup'); } catch {}
  fs.writeFileSync(SETTINGS_FILE, text);
  catalogCache.at = 0; // catalog reflects settings (default model, mode, style)
  return text;
}
function setPath(obj, keyPath, value) {
  const keys = keyPath.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) { if (typeof o[k] !== 'object' || o[k] === null) o[k] = {}; o = o[k]; }
  const last = keys[keys.length - 1];
  if (value === null || value === undefined || value === '') delete o[last]; else o[last] = value;
}

// ---------- session actions (pin, archive, rename, trash, open folder) ----------
function setListFlag(key, id, on) {
  const list = state[key].filter(x => x !== id);
  if (on) list.unshift(id);
  state[key] = list;
  if (key === 'pins') { if (on) state.pinnedAt[id] = Date.now(); else delete state.pinnedAt[id]; }
  saveState();
}
// Pins drop off after a stretch with no activity (no new messages since the later of the last
// activity and the pin). 0 hours = never.
function expirePins(list) {
  const hrs = Number(state.prefs.unpinAfterHours) || 0;
  if (!hrs) return;
  const cutoff = Date.now() - hrs * 3600e3;
  const mtime = new Map(list.map(s => [s.id, s.mtime]));
  const keep = state.pins.filter(id => Math.max(mtime.get(id) || 0, state.pinnedAt[id] || 0) >= cutoff || !mtime.has(id) && (state.pinnedAt[id] || 0) >= cutoff);
  if (keep.length !== state.pins.length) {
    for (const id of state.pins) if (!keep.includes(id)) delete state.pinnedAt[id];
    state.pins = keep; saveState();
  }
}
function renameSession(file, id, title) {
  // Same record the CLI writes for /rename, so the CLI and desktop app show the new name too.
  fs.appendFileSync(file, JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: id }) + '\n');
  metaCache.delete(file);
}
function trashSession(file) {
  const dir = path.join(CONFIG_DIR, 'deck-trash', path.basename(path.dirname(file)));
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, path.basename(file));
  fs.renameSync(file, dest);
  metaCache.delete(file);
  return dest;
}
function openFolder(dir) {
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  const p = spawn(opener, [dir], { detached: true, stdio: 'ignore' });
  p.on('error', () => {});
  p.unref();
}

// ---------- http ----------
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 5e6) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
const INDEX = path.join(__dirname, 'index.html');
const STATIC = {
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/favicon.ico': ['icon.svg', 'image/svg+xml'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
};

const server = http.createServer(async (req, res) => {
  // Block cross-site requests: only pages served from this local server may call it.
  const origin = req.headers.origin;
  if (origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return json(res, 403, { error: 'forbidden origin' });
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const seg = p.split('/');
  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(INDEX).pipe(res);
    }
    if (req.method === 'GET' && STATIC[p]) {
      res.writeHead(200, { 'Content-Type': STATIC[p][1], 'Cache-Control': 'no-cache' });
      return fs.createReadStream(path.join(__dirname, STATIC[p][0])).pipe(res);
    }
    if (req.method === 'GET' && p === '/api/commands') return json(res, 200, lastCommands);
    if (req.method === 'GET' && p === '/api/catalog') return json(res, 200, await getCatalog(url.searchParams.has('refresh')));
    if (req.method === 'GET' && p === '/api/flags') return json(res, 200, (await getFlags()).filter(f => !f.blocked));
    if (req.method === 'GET' && p === '/api/models') return json(res, 200, await modelList({ recheck: url.searchParams.has('recheck'), probe: url.searchParams.has('probe') || url.searchParams.has('recheck') }));
    if (req.method === 'POST' && p === '/api/models/mark') {
      // A reply failed because the model isn't available: remember it so Deck falls back next time.
      const b = await readBody(req);
      const id = String(b.id || '').replace(/\[1m\]$/, '');
      if (!MODEL_RE.test(id)) return json(res, 400, { error: 'bad model' });
      state.modelStatus[id] = { ok: false, at: Date.now(), resolved: null, error: String(b.error || 'Reply failed: model not available').slice(0, 300) };
      saveState();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/models/probe') { const b = await readBody(req); if (!MODEL_RE.test(String(b.id || ''))) return json(res, 400, { error: 'bad model' }); queueProbe(b.id); return json(res, 200, { ok: true }); }
    if (req.method === 'GET' && p === '/api/settings') {
      const text = readSettingsText(); let parsed = null; try { parsed = JSON.parse(text); } catch {}
      return json(res, 200, { path: SETTINGS_FILE, text, json: parsed });
    }
    if (req.method === 'POST' && p === '/api/settings') {
      const b = await readBody(req);
      if (typeof b.text === 'string') {
        let obj; try { obj = JSON.parse(b.text); } catch (e) { return json(res, 400, { error: 'Invalid JSON: ' + e.message }); }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return json(res, 400, { error: 'settings must be a JSON object' });
        return json(res, 200, { text: writeSettings(obj) });
      }
      if (b.set && typeof b.set === 'object') {
        let obj; try { obj = JSON.parse(readSettingsText()); } catch (e) { return json(res, 400, { error: 'settings.json is not valid JSON; fix it in the editor first' }); }
        for (const [k, v] of Object.entries(b.set)) { if (!/^[A-Za-z0-9_.]+$/.test(k)) return json(res, 400, { error: 'bad key ' + k }); setPath(obj, k, v); }
        return json(res, 200, { text: writeSettings(obj) });
      }
      return json(res, 400, { error: 'nothing to save' });
    }
    if (req.method === 'POST' && seg[2] === 'session' && seg[3] && seg[4]) {
      const id = seg[3];
      if (!ID_RE.test(id)) return json(res, 400, { error: 'bad id' });
      const body = await readBody(req);
      if (seg[4] === 'pin') { setListFlag('pins', id, body.on !== false); return json(res, 200, { ok: true }); }
      if (seg[4] === 'archive') { setListFlag('archived', id, body.on !== false); if (body.on !== false) setListFlag('pins', id, false); return json(res, 200, { ok: true }); }
      const file = findSessionFile(id);
      if (!file) return json(res, 404, { error: 'not found' });
      if (activeBySession.has(id)) return json(res, 409, { error: 'session is busy' });
      if (seg[4] === 'rename') {
        const title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        if (!title) return json(res, 400, { error: 'title required' });
        renameSession(file, id, title); return json(res, 200, { ok: true });
      }
      if (seg[4] === 'trash') { const dest = trashSession(file); setListFlag('pins', id, false); return json(res, 200, { ok: true, movedTo: dest }); }
      if (seg[4] === 'open-folder') {
        const cwd = sessionMeta(file).cwd;
        if (!cwd || !fs.existsSync(cwd)) return json(res, 404, { error: 'folder not found' });
        openFolder(cwd); return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'unknown action' });
    }
    if (req.method === 'GET' && p === '/api/prefs') return json(res, 200, state.prefs);
    if (req.method === 'POST' && p === '/api/prefs') {
      const b = await readBody(req);
      if (b.autoTrust != null) state.prefs.autoTrust = !!b.autoTrust;
      if (b.unpinAfterHours != null) {
        const h = Number(b.unpinAfterHours);
        if (!(h >= 0 && h <= 24 * 365)) return json(res, 400, { error: 'hours must be 0 or more' });
        state.prefs.unpinAfterHours = h;
      }
      saveState();
      return json(res, 200, state.prefs);
    }
    if (req.method === 'GET' && p === '/api/limits') return json(res, 200, { rateLimit: state.rateLimit });
    if (req.method === 'GET' && p === '/api/auth') return json(res, 200, await authStatus());
    if (req.method === 'GET' && p === '/api/prompts') {
      return json(res, 200, capturedPrompts().map(x => ({ ...x, label: ENTRY_LABEL[x.entrypoint] || x.entrypoint })));
    }
    if (req.method === 'GET' && p === '/api/sessions') {
      const list = listSessions(Number(url.searchParams.get('limit') || 400));
      expirePins(list);
      const pins = new Set(state.pins), arch = new Set(state.archived);
      for (const s of list) { s.running = activeBySession.get(s.id) || null; s.pinned = pins.has(s.id); s.archived = arch.has(s.id); }
      return json(res, 200, list);
    }
    if (req.method === 'GET' && seg[1] === 'api' && seg[2] === 'session' && seg[3]) {
      const id = seg[3];
      const file = findSessionFile(id);
      if (!file) return json(res, 404, { error: 'not found' });
      if (seg[4] === 'prompt') {
        const shape = firstShape(file);
        return json(res, 200, shape ? { ...promptFromShape(shape), entrypoint: sessionMeta(file).entrypoint } : { blocks: [], tools: [] });
      }
      if (seg[4] === 'usage') {
        if (activeBySession.has(id)) return json(res, 409, { error: 'session busy' });
        const meta = sessionMeta(file);
        const before = fs.statSync(file);
        const ck = usageCache.get(id);
        if (ck && ck.mtimeMs === before.mtimeMs && !url.searchParams.has('refresh')) return json(res, 200, ck.data);
        const r = await claudeControl({ cwd: meta.cwd, sessionId: id, requests: [{ subtype: 'get_context_usage' }, { subtype: 'get_usage' }] });
        // The probe touches the transcript; put its modified time back so the sidebar order doesn't change.
        try { fs.utimesSync(file, before.atime, before.mtime); metaCache.delete(file); } catch {}
        const ctx = r.get_context_usage || null;
        if (ctx) delete ctx.gridRows;
        const usage = r.get_usage || null;
        if (usage && usage.rate_limits) { state.rateLimit = { ...usage.rate_limits, at: Date.now() }; saveState(); }
        const data = { context: ctx, usage: usage && { session: usage.session, subscription_type: usage.subscription_type, rate_limits: usage.rate_limits, behaviors: usage.behaviors } };
        if (ctx) usageCache.set(id, { mtimeMs: before.mtimeMs, data });
        return json(res, 200, data);
      }
      if (seg[4] === 'cost') return json(res, 200, sessionCost(file));
      const recs = parseLines(fs.readFileSync(file, 'utf8'), false, false);
      return json(res, 200, { meta: sessionMeta(file), messages: loadTranscript(file, recs), cost: sessionCost(file, recs), running: activeBySession.get(id) || null });
    }
    if (req.method === 'POST' && p === '/api/send') {
      const body = await readBody(req);
      if (!body.text || typeof body.text !== 'string') return json(res, 400, { error: 'text required' });
      if (body.sessionId && activeBySession.has(body.sessionId)) return json(res, 409, { error: 'session busy (running or open in terminal)' });
      if (body.cwd === '__nofolder' && !body.sessionId) body.cwd = makeScratch();
      if (body.cwd && !fs.existsSync(body.cwd)) return json(res, 400, { error: `folder not found: ${body.cwd}` });
      let built; try { built = await runArgs(body); } catch (e) { return json(res, 400, { error: e.message }); }
      return json(res, 200, { runId: startRun(body, built), args: built.args.map(a => a.length < 200 ? a : `<${a.length} chars>`) });
    }
    if (req.method === 'GET' && seg[2] === 'run' && seg[3]) {
      const run = runs.get(seg[3]);
      if (!run) return json(res, 404, { error: 'no such run' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      for (const ev of run.events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
      if (run.done) return res.end();
      res.write(`data: ${JSON.stringify({ type: 'replayed' })}\n\n`);
      run.clients.add(res);
      req.on('close', () => run.clients.delete(res));
      return;
    }
    if (req.method === 'POST' && seg[2] === 'stop' && seg[3]) {
      const run = runs.get(seg[3]);
      if (run && !run.done) run.proc.kill('SIGINT');
      return json(res, 200, { ok: true });
    }
    // terminals
    if (req.method === 'POST' && p === '/api/term') {
      const body = await readBody(req);
      if (body.sessionId && activeBySession.has(body.sessionId)) {
        const cur = activeBySession.get(body.sessionId);
        if (String(cur).startsWith('term:')) return json(res, 200, { termId: cur.slice(5), reused: true });
        return json(res, 409, { error: 'session is running a chat turn' });
      }
      if (body.cwd === '__nofolder' && !body.sessionId) body.cwd = makeScratch();
      if ((!body.kind || body.kind === 'claude') && body.cwd && fs.existsSync(body.cwd)) { try { ensureTrusted(fs.realpathSync(body.cwd)); } catch {} }
      let built = null;
      if (!body.kind || body.kind === 'claude') { try { built = await settingArgs(body); } catch (e) { return json(res, 400, { error: e.message }); } }
      return json(res, 200, { cwd: body.cwd, termId: startTerm(body, built), args: built ? built.args.map(a => a.length < 200 ? a : `<${a.length} chars>`) : null });
    }
    if (seg[2] === 'term' && seg[3]) {
      const t = terms.get(seg[3]);
      if (!t) return json(res, 404, { error: 'no such terminal' });
      if (req.method === 'GET' && seg[4] === 'stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        if (t.chunks.length) res.write(`data: ${JSON.stringify({ d: Buffer.concat(t.chunks).toString('base64') })}\n\n`);
        if (t.done) { res.write(`data: ${JSON.stringify({ exit: 0 })}\n\n`); return res.end(); }
        t.clients.add(res);
        req.on('close', () => t.clients.delete(res));
        return;
      }
      if (req.method === 'POST' && seg[4] === 'input') {
        const body = await readBody(req);
        if (!t.done && typeof body.data === 'string') t.proc.stdin.write(body.data);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && seg[4] === 'resize') {
        const body = await readBody(req);
        const c = Math.max(20, Math.min(400, Number(body.cols) || 100)), r = Math.max(5, Math.min(200, Number(body.rows) || 30));
        if (!t.done) t.proc.stdio[3].write(`${c} ${r}\n`);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && seg[4] === 'kill') {
        if (!t.done) t.proc.kill('SIGTERM');
        return json(res, 200, { ok: true });
      }
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 500, { error: String(e && e.message || e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Claude Deck on http://${HOST}:${PORT}  (claude bin: ${CLAUDE_BIN})`);
  if (strippedVars.length) console.log(`Stripped ${strippedVars.length} inherited Claude session variables from CLI runs.`);
  getCatalog().catch(() => {});
});

function readSettingsModel() {
  try { return JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'settings.json'), 'utf8')).model || null; } catch { return null; }
}
