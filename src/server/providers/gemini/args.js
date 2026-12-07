'use strict';
// Building `gemini` arguments from the run options the UI sends. Every value is validated; options
// the Gemini CLI doesn't have (effort, fast mode, output style, instructions, free-form flags and
// environment variables, ...) are ignored.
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

// Must start with a letter or digit: a leading "-" would be read by the CLI as another flag.
const MODEL_RE = /^[A-Za-z0-9][\w.:\/-]{0,99}$/;
const SERVER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_STDIN = 8 * 1024 * 1024; // the CLI truncates stdin beyond this (readStdin.ts)

// Prompter's permission mode ids -> --approval-mode values.
const APPROVAL = { plan: 'plan', default: 'default', acceptEdits: 'auto_edit', bypassPermissions: 'yolo' };
const PERMISSION_MODES = [
  { id: 'plan', label: 'Plan', tiny: 'Plan', description: 'Read-only: Gemini explores and writes a plan, and changes nothing. Falls back to Ask when plan mode is turned off in the CLI\'s settings.' },
  // Chat turns run over ACP (bridge.js), where Gemini's approvals come to Prompter as
  // session/request_permission and are put to the user. With a CLI older than 0.33 they run
  // headless (stream-json), where nobody can answer, so an approval becomes a denial.
  { id: 'default', label: 'Ask', tiny: 'Ask', description: 'Read-only tools run on their own; Gemini asks you before edits and shell commands.' },
  { id: 'acceptEdits', label: 'Accept edits', tiny: 'Edits', description: 'File edits are applied without asking; Gemini asks you before shell commands.' },
  { id: 'bypassPermissions', label: 'YOLO', tiny: 'YOLO', description: 'Every tool call, shell commands included, runs without asking. Refused by the CLI when YOLO mode is disabled in its settings.', danger: true },
];

// Temp files handed to running CLIs: removed when the CLI exits, and at the latest when Prompter does.
const liveTempFiles = new Set();
process.once('exit', () => { for (const f of liveTempFiles) { try { fs.unlinkSync(f); } catch {} } });
function removeTempFiles(files) { for (const f of files || []) { try { fs.unlinkSync(f); } catch {} liveTempFiles.delete(f); } }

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
function mcpDefaults(mcpServers, tempFiles, env = process.env) {
  const servers = {};
  for (const [name, s] of Object.entries(mcpServers && typeof mcpServers === 'object' ? mcpServers : {})) {
    if (!SERVER_RE.test(name) || !s || typeof s.command !== 'string' || !s.command) continue;
    const e = {};
    for (const [k, v] of Object.entries(s.env && typeof s.env === 'object' ? s.env : {})) if (typeof v === 'string') e[k] = v;
    // Gemini's `type` is only for remote servers ('sse' | 'http'); a stdio server is command + args.
    servers[name] = { command: s.command, args: (Array.isArray(s.args) ? s.args : []).filter(a => typeof a === 'string'), env: e };
  }
  if (!Object.keys(servers).length) return {};
  let base = {};
  const existing = systemDefaultsPath(env);
  if (fs.existsSync(existing)) {
    try { base = JSON.parse(fs.readFileSync(existing, 'utf8')); } catch { return {}; }
    if (!base || typeof base !== 'object' || Array.isArray(base)) return {};
  }
  const merged = { ...base, mcpServers: { ...(base.mcpServers && typeof base.mcpServers === 'object' ? base.mcpServers : {}), ...servers } };
  const file = path.join(os.tmpdir(), `prompter-gemini-defaults-${crypto.randomUUID()}.json`);
  fs.writeFileSync(file, JSON.stringify(merged), { mode: 0o600, flag: 'wx' }); // wx: never through an existing file or link
  liveTempFiles.add(file);
  tempFiles.push(file);
  return { GEMINI_CLI_SYSTEM_DEFAULTS_PATH: file };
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
 */
function settingArgs(opts, cfg) {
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
  return args;
}

/**
 * @param {object} opts    The request body of POST /api/send (untrusted).
 * @param {{ addDirs?: string[], mcpServers?: object }} extras  From the back end.
 * @returns {{ args: string[], env: Object<string,string>, input: string, tempFiles: string[] }}
 */
function turnArgs(opts, extras, cfg) {
  const o = opts && typeof opts === 'object' ? opts : {};
  if (typeof o.text !== 'string' || !o.text.trim()) throw new Error('empty message');
  if (Buffer.byteLength(o.text) > MAX_STDIN) throw new Error('message too long (the Gemini CLI reads at most 8 MB)');
  const args = ['--output-format', 'stream-json', ...settingArgs(o, cfg)];
  for (const d of (extras && Array.isArray(extras.addDirs) ? extras.addDirs : [])) {
    // The CLI splits this option's value on commas, so such a folder can't be passed.
    if (typeof d !== 'string' || !path.isAbsolute(d) || /[,\0\r\n]/.test(d)) continue;
    args.push('--include-directories', d);
  }
  const tempFiles = [];
  const env = extras && extras.mcpServers ? mcpDefaults(extras.mcpServers, tempFiles) : {};
  return { args, env, input: o.text, tempFiles };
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
  for (const d of (extras && Array.isArray(extras.addDirs) ? extras.addDirs : [])) {
    if (typeof d !== 'string' || !path.isAbsolute(d) || /[,\0\r\n]/.test(d)) continue;
    args.push('--include-directories', d);
  }
  return { args, model: model || null, permissionMode: o.permissionMode || null, sessionId: o.sessionId || null };
}

module.exports = { acpArgs, settingArgs, turnArgs, mcpDefaults, systemPromptEnv, removeTempFiles, systemDefaultsPath, MODEL_RE, APPROVAL, PERMISSION_MODES };
