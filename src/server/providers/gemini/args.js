'use strict';
// Building `gemini` arguments from the run options the UI sends. Every value is validated; options
// the Gemini CLI doesn't have (fast mode, output style, agents, budgets, fallback models) are
// ignored. Extra flags are the ones ./flags.js offers; reasoning effort and extra instructions go
// in through a per-run settings layer (runDefaults); environment variables are added by index.js.
//
// Flags used (packages/cli/src/config/config.ts, v0.71): -m/--model, --approval-mode
// default|auto_edit|yolo|plan, -r/--resume <uuid>, --include-directories, -o/--output-format.
// The prompt is never an argument: with stdin not a terminal the CLI runs headless and reads the
// prompt from stdin (up to 8 MB), so `-p` isn't needed and nothing has to survive shell quoting.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { ID_RE } = require('./sessions');
const { flagArgs } = require('./flags');

// Must start with a letter or digit: a leading "-" would be read by the CLI as another flag.
const MODEL_RE = /^[A-Za-z0-9][\w.:\/-]{0,99}$/;
const SERVER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_STDIN = 8 * 1024 * 1024; // the CLI truncates stdin beyond this (readStdin.ts)

// Prompter's permission mode ids -> --approval-mode values.
const APPROVAL = { plan: 'plan', default: 'default', acceptEdits: 'auto_edit', bypassPermissions: 'yolo' };
const PERMISSION_MODES = [
  { id: 'plan', label: 'Plan', tiny: 'Plan', description: 'Read-only planning.' },
  // Chat turns run over ACP (bridge.js), where Gemini's approvals come to Prompter as
  // session/request_permission and are put to the user. With a CLI older than 0.33 they run
  // headless (stream-json), where nobody can answer, so an approval becomes a denial.
  { id: 'default', label: 'Ask', tiny: 'Ask', description: 'Asks before edits and commands.' },
  { id: 'acceptEdits', label: 'Accept edits', tiny: 'Edits', description: 'Edits freely. Asks before commands.' },
  { id: 'bypassPermissions', label: 'YOLO', tiny: 'YOLO', description: 'Runs everything unasked.', danger: true },
];

// Temp files handed to running CLIs: removed when the CLI exits, and at the latest when Prompter does.
const liveTempFiles = new Set();
process.once('exit', () => { for (const f of liveTempFiles) { try { fs.unlinkSync(f); } catch {} } });
// An entry may be a folder made here (the memory folder of extra instructions): removed once it is empty.
function removeTempFiles(files) { for (const f of files || []) { try { fs.unlinkSync(f); } catch { try { fs.rmdirSync(f); } catch {} } liveTempFiles.delete(f); } }

/** The "system defaults" settings file the CLI would load for this environment (settings.ts). */
function systemDefaultsPath(env) {
  if (env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH) return env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH;
  const sys = env.GEMINI_CLI_SYSTEM_SETTINGS_PATH || (process.platform === 'darwin' ? '/Library/Application Support/GeminiCli/settings.json'
    : process.platform === 'win32' ? 'C:\\ProgramData\\gemini-cli\\settings.json' : '/etc/gemini-cli/settings.json');
  return path.join(path.dirname(sys), 'system-defaults.json');
}

/**
 * Hands MCP servers to one CLI run without touching the user's settings.json.
 *
 * The CLI has no --mcp-config flag. It does load a "system defaults" settings file, the lowest
 * layer under the user's, workspace and system settings, from GEMINI_CLI_SYSTEM_DEFAULTS_PATH,
 * and merges `mcpServers` across layers key by key (SHALLOW_MERGE in settingsSchema.ts). So the
 * servers go into a private 0600 temp file named by that variable: the user's own servers stay,
 * and a server of theirs with the same name wins. If the machine already has a system-defaults
 * file its content is carried over, since the variable replaces it; when that file can't be read
 * as plain JSON nothing is added rather than dropping it.
 *
 * Read from the source, not tried against an installed CLI. Limits that follow from it: stdio
 * servers only start in a trusted folder; the user's `mcp.allowed` / admin allowlists still
 * apply; and the server isn't marked `trust: true`, so its tools go through the approval mode
 * like any other (in chat: allowed in YOLO mode or by a policy, denied otherwise).
 *
 * @returns {Object<string,string>} Environment variables to add ({} when nothing was written).
 */
function mcpDefaults(mcpServers, tempFiles, env = process.env) { return runDefaults({ mcpServers }, tempFiles, env); }

// Reasoning effort. The CLI has no flag, ACP option or command for it; what it has is its model
// configuration (settings `modelConfigs`, core/services/modelConfigService.ts): every chat model
// is an alias that extends "chat-base-3" (thinkingConfig.thinkingLevel: HIGH) or "chat-base-2.5"
// (thinkingConfig.thinkingBudget: 8192) (core/config/defaultModelConfigs.ts), and
// `modelConfigs.customOverrides` ("Custom model config overrides. These are merged with (and
// added to) the built-in overrides") are matched against a model's whole alias chain and merged
// deeply. So one override per family sets the level for whatever model the turn runs, routing
// by `auto` included. The levels are the API's ThinkingLevel values (googleapis/js-genai
// src/types.ts: MINIMAL, LOW, MEDIUM, HIGH); the budgets for the 2.5 models are Prompter's own
// steps around the CLI's default of 8192. Read from the source, not tried against a CLI. A
// `customOverrides` in the user's own settings replaces this lower layer (arrays are not merged).
const EFFORTS = ['minimal', 'low', 'medium', 'high'];
const BUDGET = { minimal: 512, low: 2048, medium: 8192, high: 24576 };
const thinkingOverrides = effort => [
  { match: { model: 'chat-base-3' }, modelConfig: { generateContentConfig: { thinkingConfig: { thinkingLevel: effort.toUpperCase() } } } },
  { match: { model: 'chat-base-2.5' }, modelConfig: { generateContentConfig: { thinkingConfig: { thinkingBudget: BUDGET[effort] } } } },
];

// When the CLI compresses a conversation by itself: settings `model.compressionThreshold`, a
// fraction of the model's token limit (core/context/chatCompressionService.ts: compressed once
// the history reaches threshold * tokenLimit(model); DEFAULT_COMPRESSION_TOKEN_THRESHOLD = 0.5,
// so by itself the CLI uses half of the window). There is no flag, variable or token count for
// it. Read from the source, not tried against a CLI. Prompter's "Compact at" (`tokens`, 0 = the
// model's limit) becomes that fraction, at most FULL of the window: the request that writes the
// summary has to fit. In this lowest layer, so the user's own settings.json wins.
const FULL = 0.9;
const compressAt = (tokens, window) => (tokens > 0 && window > 0 ? Math.max(0.01, Math.min(FULL, Math.round(tokens / window * 1000) / 1000)) : FULL);

/**
 * The settings layer of one run, as the "system defaults" file described above mcpDefaults:
 * `o.mcpServers` (for a run that cannot be handed them over its protocol), `o.effort` (see
 * EFFORTS), `o.memoryFromDirs` (extra instructions: memoryDir below) and `o.compressAt` (see
 * compressAt). Nothing to say: no file.
 * @returns {Object<string,string>} Environment variables to add ({} when nothing was written).
 */
function runDefaults(o, tempFiles, env = process.env) {
  const servers = {};
  for (const [name, s] of Object.entries(o.mcpServers && typeof o.mcpServers === 'object' ? o.mcpServers : {})) {
    if (!SERVER_RE.test(name) || !s || typeof s.command !== 'string' || !s.command) continue;
    const e = {};
    for (const [k, v] of Object.entries(s.env && typeof s.env === 'object' ? s.env : {})) if (typeof v === 'string') e[k] = v;
    // Gemini's `type` is only for remote servers ('sse' | 'http'); a stdio server is command + args.
    servers[name] = { command: s.command, args: (Array.isArray(s.args) ? s.args : []).filter(a => typeof a === 'string'), env: e };
  }
  const effort = typeof o.effort === 'string' && EFFORTS.includes(o.effort) ? o.effort : null;
  const compress = o.compressAt > 0 && o.compressAt <= 1 ? o.compressAt : null;
  if (!Object.keys(servers).length && !effort && !o.memoryFromDirs && !compress) return {};
  let base = {};
  const existing = systemDefaultsPath(env);
  if (fs.existsSync(existing)) {
    try { base = JSON.parse(fs.readFileSync(existing, 'utf8')); } catch { return {}; }
    if (!base || typeof base !== 'object' || Array.isArray(base)) return {};
  }
  const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const merged = { ...base };
  if (Object.keys(servers).length) merged.mcpServers = { ...obj(base.mcpServers), ...servers };
  if (effort) merged.modelConfigs = { ...obj(base.modelConfigs), customOverrides: [...(Array.isArray(obj(base.modelConfigs).customOverrides) ? base.modelConfigs.customOverrides : []), ...thinkingOverrides(effort)] };
  if (compress && obj(base.model).compressionThreshold == null) merged.model = { ...obj(base.model), compressionThreshold: compress };
  if (o.memoryFromDirs) merged.context = { ...obj(base.context), loadMemoryFromIncludeDirectories: true };
  const file = path.join(os.tmpdir(), `prompter-gemini-defaults-${crypto.randomUUID()}.json`);
  fs.writeFileSync(file, JSON.stringify(merged), { mode: 0o600, flag: 'wx' }); // wx: never through an existing file or link
  liveTempFiles.add(file);
  tempFiles.push(file);
  return { GEMINI_CLI_SYSTEM_DEFAULTS_PATH: file };
}

/**
 * Extra instructions on top of the CLI's own system prompt, which can be replaced
 * (GEMINI_SYSTEM_MD) but not added to. What the CLI does add to its prompt is the user's memory:
 * the context files (GEMINI.md) of the workspace's folders. So the text goes into a context file
 * in a private temp folder, the folder is added to the workspace (--include-directories) and the
 * run's settings layer turns on `context.loadMemoryFromIncludeDirectories` (cli/config/config.ts:
 * `settings.context?.loadMemoryFromIncludeDirectories || false`). `fileName`: the name the user's
 * settings give context files (`context.fileName`), else GEMINI.md. Read from the source, not
 * tried against a CLI; a user setting that turns that key off wins, and the text is then not read.
 * @returns {string} The folder to include.
 */
function memoryDir(text, tempFiles, fileName) {
  const name = typeof fileName === 'string' && /^[\w.-]{1,80}$/.test(fileName) ? fileName : 'GEMINI.md';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-gemini-memory-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
  liveTempFiles.add(file);
  tempFiles.push(file, dir); // the file first: the folder is removed once empty
  return dir;
}

/**
 * A system prompt for this run, as the file GEMINI_SYSTEM_MD names: the CLI then uses its text in
 * place of its own built-in system prompt (the user's GEMINI.md memory is still added after it).
 * Read from the CLI's docs and source, not tried against an installed CLI.
 * @returns {Object<string,string>} Environment variables to add.
 */
function systemPromptEnv(text, tempFiles) {
  if (typeof text !== 'string' || !text.trim()) return {};
  const file = path.join(os.tmpdir(), `prompter-gemini-system-${crypto.randomUUID()}.md`);
  fs.writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
  liveTempFiles.add(file);
  tempFiles.push(file);
  return { GEMINI_SYSTEM_MD: file };
}

/**
 * Arguments shared by chat turns and the interactive terminal: model, approval mode, resume.
 * @param {object} opts  Untrusted request fields.
 * @param {{ defaultModel?: string }} cfg  The provider's settings.
 * @param {string[]} [own]  Names of the MCP servers Prompter adds itself (flags.js).
 */
function settingArgs(opts, cfg, own = []) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const args = [];
  const model = o.model || (cfg && cfg.defaultModel) || '';
  if (model) {
    if (typeof model !== 'string' || !MODEL_RE.test(model)) throw new Error('bad model');
    args.push('-m', model);
  }
  if (o.permissionMode != null && o.permissionMode !== '') {
    // An untrusted folder makes the CLI fall back to `default` whatever is passed here; trusting
    // a folder stays the user's decision (`--skip-trust` is deliberately not used).
    if (typeof o.permissionMode !== 'string' || !Object.hasOwn(APPROVAL, o.permissionMode)) throw new Error('bad permission mode');
    args.push('--approval-mode', APPROVAL[o.permissionMode]);
  }
  if (o.sessionId != null && o.sessionId !== '') {
    if (typeof o.sessionId !== 'string' || !ID_RE.test(o.sessionId)) throw new Error('bad session id');
    args.push('--resume', o.sessionId); // sessions belong to a folder: the cwd must be the session's
  }
  if (o.effort != null && o.effort !== '' && (typeof o.effort !== 'string' || !EFFORTS.includes(o.effort))) throw new Error('bad effort');
  args.push(...flagArgs(o.extraFlags, { own }));
  return args;
}

/**
 * @param {object} opts    The request body of POST /api/send (untrusted).
 * @param {{ addDirs?: string[], mcpServers?: object }} extras  From the back end.
 * @returns {{ args: string[], input: string, tempFiles: string[] }}  The run's settings layer (MCP servers, effort) is index.js's: runDefaults.
 */
function turnArgs(opts, extras, cfg) {
  const o = opts && typeof opts === 'object' ? opts : {};
  if (typeof o.text !== 'string' || !o.text.trim()) throw new Error('empty message');
  if (Buffer.byteLength(o.text) > MAX_STDIN) throw new Error('message too long (the Gemini CLI reads at most 8 MB)');
  const args = ['--output-format', 'stream-json', ...settingArgs(o, cfg, Object.keys(extras && extras.mcpServers && typeof extras.mcpServers === 'object' ? extras.mcpServers : {}))];
  for (const d of (extras && Array.isArray(extras.addDirs) ? extras.addDirs : [])) {
    // The CLI splits this option's value on commas, so such a folder can't be passed.
    if (typeof d !== 'string' || !path.isAbsolute(d) || /[,\0\r\n]/.test(d)) continue;
    args.push('--include-directories', d);
  }
  return { args, input: o.text, tempFiles: [] };
}

/**
 * A chat turn over ACP (./bridge.js): `gemini --acp` with the model and folders. The approval mode
 * is set over the protocol (session/set_mode), the session opened with session/load, MCP servers
 * handed to the session: none of them are flags here. Before 0.33 the flag was --experimental-acp.
 */
function acpArgs(opts, extras, cfg, { legacyFlag = false } = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  if (typeof o.text !== 'string' || !o.text.trim()) throw new Error('empty message');
  const args = [legacyFlag ? '--experimental-acp' : '--acp'];
  const model = o.model || (cfg && cfg.defaultModel) || '';
  if (model) {
    if (typeof model !== 'string' || !MODEL_RE.test(model)) throw new Error('bad model');
    args.push('-m', model);
  }
  if (o.permissionMode != null && o.permissionMode !== '' && (typeof o.permissionMode !== 'string' || !Object.hasOwn(APPROVAL, o.permissionMode))) throw new Error('bad permission mode');
  if (o.sessionId != null && o.sessionId !== '' && (typeof o.sessionId !== 'string' || !ID_RE.test(o.sessionId))) throw new Error('bad session id');
  if (o.effort != null && o.effort !== '' && (typeof o.effort !== 'string' || !EFFORTS.includes(o.effort))) throw new Error('bad effort');
  args.push(...flagArgs(o.extraFlags, { own: Object.keys(extras && extras.mcpServers && typeof extras.mcpServers === 'object' ? extras.mcpServers : {}) }));
  for (const d of (extras && Array.isArray(extras.addDirs) ? extras.addDirs : [])) {
    if (typeof d !== 'string' || !path.isAbsolute(d) || /[,\0\r\n]/.test(d)) continue;
    args.push('--include-directories', d);
  }
  return { args, model: model || null, permissionMode: o.permissionMode || null, sessionId: o.sessionId || null, effort: o.effort || null };
}

module.exports = { acpArgs, settingArgs, turnArgs, mcpDefaults, runDefaults, compressAt, memoryDir, systemPromptEnv, removeTempFiles, systemDefaultsPath, MODEL_RE, APPROVAL, PERMISSION_MODES, EFFORTS };
