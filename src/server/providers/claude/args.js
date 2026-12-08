'use strict';
// Building CLI arguments from the run options the UI sends. Every value is validated, and
// free-form flags are only accepted when `claude --help` lists them and they aren't managed by
// Prompter or blocked (see flags.js).

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { ID_RE } = require('./transcripts');
const { capturedPrompts } = require('./prompts');
const { getFlags, thinkingDisplayChoices } = require('./flags');
const { argsMustBeSingleLine } = require('./bin');
const { EFFORTS } = require('./control');
const instructionSets = require('../../instructions');
const { SETTINGS_FILE } = require('./settings');

// Values must start with a letter or digit: a leading "-" would be parsed by the CLI as another
// flag, and a leading "_" allows "__proto__" as an object key in Prompter's own state.
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._\-\[\]]{0,79}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:\- ]{0,79}$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,100}$/;
// Environment variables the Advanced options modal may NOT set for a CLI run. Each of these
// injects code into, or changes how the OS/runtime loads, the CLI process - Prompter must only
// ever run the user's installed CLI unmodified. Everything else (API settings, proxies, CA
// bundles, CLAUDE_CODE_* switches) is the user's own business and passes through.
// See docs/ARCHITECTURE.md ("Security").
const BLOCKED_ENV = new Set(['NODE_OPTIONS', 'NODE_PATH', 'NODE_REPL_EXTERNAL_MODULE', 'BUN_OPTIONS', 'ELECTRON_RUN_AS_NODE',
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'CLAUDE_BIN', 'CLAUDE_CONFIG_DIR']);
const BLOCKED_ENV_PREFIX = ['DYLD_', 'PROMPTER_'];
function envAllowed(name) {
  const k = name.toUpperCase(); // Windows env names are case-insensitive
  return !BLOCKED_ENV.has(k) && !BLOCKED_ENV_PREFIX.some(p => k.startsWith(p));
}
const MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'auto', 'dontAsk'];
const EXTRA_ARGS = (process.env.CLAUDE_ARGS || '').split(' ').filter(Boolean);

// Temp files handed to running CLIs. Each is removed when its CLI exits (removeTempFiles); the
// ones still here when Prompter itself exits are removed then, and files left behind by a crash
// or kill are swept the next time one is written (they only held a token that died with it).
const liveTempFiles = new Set();
const STALE_MS = 24 * 3600 * 1000;
let swept = false;
function sweepStale() {
  if (swept) return;
  swept = true;
  try {
    const dir = os.tmpdir();
    for (const n of fs.readdirSync(dir)) {
      if (!/^prompter-(mcp-[0-9a-f-]{36}\.json|sysprompt-[0-9a-f-]{36}\.txt)$/.test(n)) continue;
      const f = path.join(dir, n);
      try { const st = fs.lstatSync(f); if (st.isFile() && Date.now() - st.mtimeMs > STALE_MS) fs.unlinkSync(f); } catch {}
    }
  } catch {}
}
function writeTemp(f, data, tempFiles) {
  sweepStale();
  fs.writeFileSync(f, data, { mode: 0o600, flag: 'wx' }); // wx: never through an existing file or link
  liveTempFiles.add(f);
  tempFiles.push(f);
}
process.once('exit', () => { for (const f of liveTempFiles) { try { fs.unlinkSync(f); } catch {} } });

// Long prompts go through a file: command lines have length limits (about 32k on Windows), and
// the cmd.exe fallback launcher can't carry newlines at all.
function promptArg(text, tempFiles) {
  if (Buffer.byteLength(text) > 100000 || (process.platform === 'win32' && Buffer.byteLength(text) > 8000) || (argsMustBeSingleLine() && /[\r\n%]/.test(text))) {
    const f = path.join(os.tmpdir(), `prompter-sysprompt-${crypto.randomUUID()}.txt`);
    writeTemp(f, text, tempFiles); // removed when the CLI process exits (see removeTempFiles)
    return ['--system-prompt-file', f];
  }
  return ['--system-prompt', text];
}

// Prompter's built-in MCP server (docs/MCP.md), handed to the CLI as an --mcp-config file next to
// the user's own MCP servers (no --strict-mcp-config). It is a stdio server: the CLI starts the
// bridge (`prompter --mcp`), which talks to the app over its local socket. A file rather than
// inline JSON keeps the per-run token out of the process list; it is mode 0600 and removed when
// the CLI exits.
const MCP_NAME_RE = /^[a-z][a-z0-9_-]{0,30}$/;
const MCP_ENV_KEYS = new Set(['PROMPTER_MCP_SOCKET', 'PROMPTER_MCP_TOKEN']);
const PROMPT_TOOL_RE = /^mcp__[a-z][a-z0-9_-]{0,30}__[a-z][a-z0-9_]{0,40}$/;
function mcpConfigArgs(servers, tempFiles) {
  if (!servers || typeof servers !== 'object') return [];
  const out = {};
  const plain = v => typeof v === 'string' && v.length > 0 && v.length <= 4096 && !/[\0\r\n]/.test(v);
  for (const [name, s] of Object.entries(servers)) {
    const ok = MCP_NAME_RE.test(name) && s && s.type === 'stdio' && plain(s.command) && path.isAbsolute(s.command)
      && Array.isArray(s.args) && s.args.length <= 8 && s.args.every(plain)
      && s.env && typeof s.env === 'object' && Object.entries(s.env).every(([k, v]) => MCP_ENV_KEYS.has(k) && plain(v));
    if (!ok) throw new Error('bad built-in MCP server config');
    out[name] = { type: 'stdio', command: s.command, args: s.args.slice(), env: { ...s.env } };
  }
  if (!Object.keys(out).length) return [];
  const f = path.join(os.tmpdir(), `prompter-mcp-${crypto.randomUUID()}.json`);
  writeTemp(f, JSON.stringify({ mcpServers: out }), tempFiles);
  // "=" form: --mcp-config is variadic and must not swallow the next argument.
  return [`--mcp-config=${f}`];
}

// The whole context window. Left alone, the CLI compacts a conversation at a window "tuned for
// the model", which its served configuration puts at 400k for the models with 1M: a chat shown
// with a 1M window was compacted at 368k. A window given to it is used up to the model's own
// (a 200k model still compacts at 200k), so every run gets the largest one, unless the user chose
// a window: the Auto-compact window option (also "auto", the CLI's choice), the
// CLAUDE_CODE_AUTO_COMPACT_WINDOW variable, or autoCompactWindow in a Claude Code settings file.
// extras.compactAtTokens: the size the user set in Prompter instead (the CLI takes 100k and up).
const FULL_WINDOW = 1000000, MIN_WINDOW = 100000;
const settingsHaveWindow = file => { try { return Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).some(k => /^autoCompactWindow/.test(k)); } catch { return false; } };
function ownAutoCompactWindow(o, args, env) {
  if (args.some(a => a === '--autocompact' || a.startsWith('--autocompact=')) || env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) return true;
  const dirs = [path.dirname(SETTINGS_FILE), ...(o.cwd ? [path.join(String(o.cwd), '.claude')] : [])];
  return dirs.some(d => ['settings.json', 'settings.local.json'].some(f => settingsHaveWindow(path.join(d, f))));
}

// Settings shared by chat turns (print mode) and the interactive terminal.
// extras.mcpServers: the built-in MCP server from routes.js (never from the request body).
// extras.noAiCredit: Prompter's commit checks are on.
async function settingArgs(o, extras = {}) {
  const args = [], tempFiles = [];
  const isNew = !o.sessionId;
  if (o.sessionId) { if (!ID_RE.test(o.sessionId)) throw new Error('bad session id'); args.push('--resume', o.sessionId); }
  if (o.model) { if (!MODEL_RE.test(o.model)) throw new Error('bad model name'); args.push('--model', o.model); }
  if (o.permissionMode) { if (!MODES.includes(o.permissionMode)) throw new Error('bad permission mode'); args.push('--permission-mode', o.permissionMode); }
  if (o.effort) { if (!EFFORTS.includes(o.effort)) throw new Error('bad effort'); args.push('--effort', o.effort); }
  if (o.agent) { if (!NAME_RE.test(o.agent)) throw new Error('bad agent name'); args.push('--agent', o.agent); }
  const settings = {};
  if (typeof o.fast === 'boolean') settings.fastMode = o.fast;
  if (o.outputStyle) { if (!NAME_RE.test(o.outputStyle)) throw new Error('bad output style'); settings.outputStyle = o.outputStyle; }
  // Commit checks are on (src/server/commitGuard): Claude Code is not told to sign commits and
  // pull requests with its own credit lines, which the hook would only reject.
  if (extras.noAiCredit) { settings.attribution = { commit: '', pr: '', sessionUrl: false }; settings.includeCoAuthoredBy = false; }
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
  //   set      -> one of Prompter's own instruction sets (src/server/instructions), by id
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
    } else if (ins.mode === 'set') {
      text = instructionSets.render(ins.id, { cwd: o.cwd, provider: 'Claude Code', model: o.model });
      if (text == null) throw new Error('unknown instruction set');
    } else if (ins.mode !== 'fresh') throw new Error('bad instructions mode');
    if (!isNew) snapshotOff = true;
    if (text != null) args.push(...promptArg(text, tempFiles));
  }
  if (o.appendSystemPrompt) {
    const extra = String(o.appendSystemPrompt);
    // The cmd.exe fallback can't pass newlines; flatten rather than silently truncate.
    // (A "%" still can't pass there; commandFor refuses it with an explanation.)
    args.push('--append-system-prompt', argsMustBeSingleLine() ? extra.replace(/\s*[\r\n]+\s*/g, ' ') : extra);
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
      if (def.variadic) {
        const parts = v.split('\n').map(s => s.trim()).filter(Boolean);
        // Each part is a separate argv entry; one starting with "-" would smuggle in another
        // (possibly blocked or managed) flag.
        const bad = parts.find(x => x.startsWith('-'));
        if (bad) throw new Error(`${def.flag} values can't start with "-": ${bad}`);
        args.push(def.flag, ...parts);
      }
      else if (v.includes('\n') && def.flag !== '--agents' && def.flag !== '--json-schema' && def.flag !== '--mcp-config') { for (const part of v.split('\n').map(x => x.trim()).filter(Boolean)) args.push(`${def.flag}=${part}`); }
      else args.push(`${def.flag}=${v}`);
    }
  }
  const env = {};
  if (o.env && typeof o.env === 'object') {
    for (const [k, v] of Object.entries(o.env)) {
      if (!ENV_RE.test(k)) throw new Error('bad env var name: ' + k);
      if (!envAllowed(k)) throw new Error(`${k} can't be set from Prompter (it changes how the CLI itself is loaded)`);
      env[k] = String(v);
    }
  }
  if (!ownAutoCompactWindow(o, args, env)) { try { if ((await getFlags()).some(f => f.flag === '--autocompact')) args.push(`--autocompact=${extras.compactAtTokens > 0 ? Math.max(MIN_WINDOW, Math.round(extras.compactAtTokens)) : FULL_WINDOW}`); } catch {} }
  // Server-chosen folders only (pasted attachments, src/server/attachments.js), never the UI's.
  for (const d of Array.isArray(extras.addDirs) ? extras.addDirs : []) if (typeof d === 'string' && path.isAbsolute(d)) args.push('--add-dir', d);
  args.push(...mcpConfigArgs(extras.mcpServers, tempFiles)); // last: nothing after it can throw
  return { args, env, tempFiles };
}

async function turnArgs(o, extras) {
  const base = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', ...EXTRA_ARGS];
  // Live input (index.js liveInput): messages go in as JSON lines, also while the turn runs, and
  // the CLI says on its output when it takes each one up.
  if (extras && extras.liveInput) base.push('--input-format', 'stream-json', '--replay-user-messages');
  // A turn's permission mode can change while it runs (runs.setMode sends set_permission_mode on
  // the live input). Bypass is refused then unless the CLI was started able to switch to it; this
  // flag does only that (the mode stays the one given above), and only Prompter writes the input.
  if (extras && extras.liveInput && o.permissionMode !== 'bypassPermissions') { try { if ((await getFlags()).some(f => f.flag === '--allow-dangerously-skip-permissions')) base.push('--allow-dangerously-skip-permissions'); } catch {} }
  // Thinking text: by default the CLI streams thinking blocks with no text (signature only);
  // --thinking-display summarized asks for summaries (the showThinkingSummaries setting is
  // ignored in print mode). Only when this CLI has the option.
  if (o.thinkingSummaries !== false) { try { if ((await thinkingDisplayChoices()).includes('summarized')) base.push('--thinking-display', 'summarized'); } catch {} }
  // What subagents write and think, shown inside their Agent step (CLIs that have the flag).
  if (o.subagentText !== false) { try { if ((await getFlags()).some(f => f.flag === '--forward-subagent-text')) base.push('--forward-subagent-text'); } catch {} }
  // Suggested next message (Tab in the chat input takes it): after a reply the CLI asks the model,
  // in one small request on the cached conversation, what the user would most likely type next,
  // and writes it out as a prompt_suggestion line. It only does that while its input is still
  // open, so only with live input (runs.js keeps the pipe open a moment for it).
  let suggest = false;
  if (extras && extras.liveInput && o.promptSuggestions !== false) { try { if ((await getFlags()).some(f => f.flag === '--prompt-suggestions')) { base.push('--prompt-suggestions'); suggest = true; } } catch {} }
  // Permission prompts: print mode has nobody to ask, so the CLI hands each prompt to this tool
  // of the built-in MCP server and the chat asks the user (mcp/permissionTools.js). The name is
  // routes.js's, never the request body's. The CLI's --help does not list the option.
  if (extras && extras.permissionPromptTool && extras.mcpServers) {
    if (!PROMPT_TOOL_RE.test(extras.permissionPromptTool)) throw new Error('bad permission prompt tool');
    base.push('--permission-prompt-tool', extras.permissionPromptTool);
  }
  const built = await settingArgs(o, extras);
  return { args: [...base, ...built.args], env: built.env, tempFiles: built.tempFiles, suggest };
}

function removeTempFiles(files) { for (const f of files || []) { liveTempFiles.delete(f); fs.unlink(f, () => {}); } }

module.exports = { settingArgs, turnArgs, removeTempFiles, envAllowed, mcpConfigArgs, MODEL_RE, NAME_RE };
