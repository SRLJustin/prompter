'use strict';
// Building `codex` arguments from the run options the UI sends. Every value is validated; options
// Codex doesn't have (output style, agents, budgets, fallback models) are ignored. Extra flags are
// the ones ./flags.js offers; environment variables are added by index.js.
//
// Checked against the CLI source (codex-rs/exec/src/cli.rs, codex-rs/utils/cli, codex-rs/tui/src/cli.rs):
//  - `codex exec [OPTIONS] [PROMPT]` / `codex exec [OPTIONS] resume <SESSION_ID> [PROMPT]`; a prompt
//    of `-` reads it from stdin.
//  - In `exec`, only some options are "global" (--json, --skip-git-repo-check, -m, -c). --sandbox and
//    --add-dir are not, so every option is placed BEFORE the `resume` subcommand; the CLI inherits
//    them into the resumed run.
//  - `exec` has no --ask-for-approval flag and never prompts; `-c approval_policy="never"` states
//    that explicitly so the model isn't told it may ask (and a resumed thread doesn't inherit
//    another policy).
//  - MCP servers: `-c mcp_servers.<name>.command|args|env=<TOML>`, added to the user's own servers.
//    NOTE: this puts the server's env (Prompter's per-process MCP token) in codex's argv, readable
//    by other processes of the same user while it runs. Codex has no --mcp-config file option; the
//    alternative, env_vars forwarding, would need the token in codex's own environment instead.

const path = require('path');
const { override } = require('./toml');
const { ID_RE } = require('./sessions');
const { applyFlags } = require('./flags');

// Must start with a letter or digit: a leading "-" would be read as another flag.
const MODEL_RE = /^[A-Za-z0-9][\w.:\/-]{0,99}$/;
const SERVER_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,100}$/;
const SECRET_KEY = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|KEY/i;
// codex-rs/protocol/src/openai_models.rs also knows none, minimal and persistent; these are the
// levels the bundled model catalog (codex-rs/models-manager/models.json) lists for current models.
// Not every model takes every level (the smallest ones stop at max, gpt-5.5 at xhigh).
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const SANDBOX = { plan: 'read-only', default: 'workspace-write', acceptEdits: 'workspace-write', bypassPermissions: 'danger-full-access' };
// The approval policy of each mode in the interactive CLI and in chat turns (./bridge.js MODES).
// Chat turns of a CLI older than the app-server (exec) can't ask: there every mode is `never`.
const APPROVAL = { plan: 'on-request', default: 'untrusted', acceptEdits: 'on-request', bypassPermissions: 'never' };
const PERMISSION_MODES = [
  { id: 'plan', label: 'Plan', tiny: 'Plan', description: 'Reads only and shows a plan to approve.' },
  { id: 'default', label: 'Ask', tiny: 'Ask', description: 'Works in the folder. Asks before unknown commands.' },
  { id: 'acceptEdits', label: 'Workspace', tiny: 'Work', description: 'Works in the folder, no network. Asks for more.' },
  { id: 'bypassPermissions', label: 'Full access', tiny: 'Full', description: 'No sandbox. Never asks.', danger: true },
];
const DEFAULT_MODE = 'acceptEdits';
const instructionSets = require('../../instructions');
const MAX_INSTRUCTIONS = 200000;

// Only these fixed preferences may become application context. Keep them separate
// from the user's message, the CLI's developer instructions and reasoning summaries.
function progressNote(mode) {
  if (mode === 'descriptive') return 'For this task, give brief progress updates in commentary at significant milestones. Explain key findings, decisions and next steps in plain language. Avoid narrating routine tool calls. For simple questions, answer directly.';
  if (mode === 'detailed') return 'For this task, give frequent, concise progress updates in commentary as you work. Outline your approach, then explain what you checked, what you found and what comes next at each meaningful step. Include setbacks, changes of plan and verification results. Avoid repetitive updates. For simple questions, answer directly.';
  return null;
}

const bad = what => { throw new Error('invalid ' + what); };
const given = v => v !== undefined && v !== null && v !== '';

/**
 * The instructions of a request as { developer, base }. One of Prompter's sets or the user's own
 * text, then any extra instructions, are developer instructions: "inserted as a `developer` role
 * message" (config_toml.rs), on top of the CLI's own base prompt, which stays (the CLI's source
 * on replacing it: "Users are STRONGLY DISCOURAGED from using this field, as deviating from the
 * instructions sanctioned by Codex will likely degrade model performance"). A captured prompt is
 * one of Codex's own base prompts, recorded in another session (./prompts.js), and is put back
 * where it came from: `base` (thread/start baseInstructions; model_instructions_file elsewhere).
 */
function instructionsOf(opts, model, extras) {
  if (given(opts.appendSystemPrompt) && (typeof opts.appendSystemPrompt !== 'string' || opts.appendSystemPrompt.length > MAX_INSTRUCTIONS)) bad('appendSystemPrompt');
  const ins = opts.instructions && typeof opts.instructions === 'object' ? opts.instructions : null;
  let chosen = null, base = null;
  if (ins && ins.mode === 'captured') {
    const p = typeof ins.source === 'string' && extras && typeof extras.capturedPrompt === 'function' ? extras.capturedPrompt(ins.source) : null;
    if (!p) bad('instructions (no captured instructions for ' + String(ins.source).slice(0, 60) + ')');
    base = p;
  } else {
    try { chosen = instructionSets.resolve(opts.instructions, { cwd: typeof opts.cwd === 'string' ? opts.cwd : null, provider: 'Codex CLI', model: typeof model === 'string' ? model : null }); } catch (e) { bad('instructions (' + e.message + ')'); }
  }
  const developer = [chosen, given(opts.appendSystemPrompt) ? opts.appendSystemPrompt : ''].filter(t => t && t.trim()).join('\n\n');
  return { developer: developer || null, base };
}

/** `-c mcp_servers...` overrides; `secrets` collects env values that must not be displayed. */
function mcpArgs(mcpServers, secrets) {
  const args = [];
  if (!mcpServers || typeof mcpServers !== 'object') return args;
  for (const [name, s] of Object.entries(mcpServers)) {
    if (!SERVER_RE.test(name) || !s || typeof s !== 'object' || typeof s.command !== 'string' || !s.command) continue; // stdio servers only
    const key = `mcp_servers.${name}`;
    args.push('-c', override(`${key}.command`, s.command));
    args.push('-c', override(`${key}.args`, (Array.isArray(s.args) ? s.args : []).map(String)));
    const env = {};
    for (const [k, v] of Object.entries(s.env && typeof s.env === 'object' ? s.env : {})) {
      if (!ENV_RE.test(k) || v === null || v === undefined) continue;
      env[k] = String(v);
      if (SECRET_KEY.test(k) && env[k]) secrets.push(env[k]);
    }
    if (Object.keys(env).length) args.push('-c', override(`${key}.env`, env));
  }
  return args;
}

// The size the user lets a conversation reach before it is compacted (Prompter's "Compact at",
// extras.compactAtTokens): config.toml's model_auto_compact_token_limit. Left unset, the CLI
// compacts at 90% of the model's context window, and it caps a larger limit there too
// (codex-rs protocol/src/openai_models.rs, ModelInfo::auto_compact_token_limit: read from the
// source, not tried against a CLI). So nothing is passed for "the model's limit". A limit among
// the run's own config overrides stays.
const compactArgs = (extras, flags) => (extras && extras.compactAtTokens > 0 && !flags.root.some(a => /^model_auto_compact_token_limit\s*=/.test(a))
  ? ['-c', override('model_auto_compact_token_limit', Math.round(extras.compactAtTokens))] : []);

/**
 * Options shared by `codex exec` and the interactive `codex`: model, effort, Fast mode,
 * instructions, extra flags, MCP. `flags`: what ./flags.js made of the request's extra flags.
 */
function commonArgs(opts, extras, config, secrets, flags) {
  const args = [...flags.root, ...flags.own, ...flags.terminal];
  const model = given(opts.model) ? opts.model : config.defaultModel;
  if (given(opts.model) && (typeof opts.model !== 'string' || !MODEL_RE.test(opts.model))) bad('model');
  if (given(model) && typeof model === 'string' && MODEL_RE.test(model)) args.push('-m', model); // a bad saved default is skipped, not fatal
  if (given(opts.effort)) {
    if (typeof opts.effort !== 'string' || !EFFORTS.includes(opts.effort)) bad('effort');
    args.push('-c', override('model_reasoning_effort', opts.effort));
  }
  // Fast mode: config.toml's service_tier ("Optional explicit service tier request id for new
  // turns (for example `default`, `priority`, or `flex`; legacy `fast` also works)"), for a model
  // that has the tier (index.js decides, and passes the tier's id: extras.fastTier).
  if (extras && typeof extras.fastTier === 'string' && /^[a-z_]{1,30}$/.test(extras.fastTier)) args.push('-c', override('service_tier', extras.fastTier));
  // Instructions (instructionsOf): developer_instructions replaces one the user set in their own
  // config.toml for this run; the message is part of the session's history, so a resumed session
  // keeps it without it being sent again. A captured base prompt goes in as the file index.js wrote.
  const ins = instructionsOf(opts, model, extras);
  if (ins.developer) args.push('-c', override('developer_instructions', ins.developer));
  if (ins.base) { if (!extras || typeof extras.baseFile !== 'function') bad('instructions'); args.push('-c', override('model_instructions_file', extras.baseFile(ins.base))); }
  args.push(...compactArgs(extras, flags), ...mcpArgs(extras && extras.mcpServers, secrets));
  return args;
}

/**
 * A chat turn over the app-server (./bridge.js): what goes in the turn's spec, and the CLI's own
 * arguments (`[-c mcp_servers...] app-server`). Model, effort, instructions and sandbox go in the
 * protocol's requests rather than in flags.
 */
function bridgeArgs(opts, extras, config) {
  if (!opts || typeof opts !== 'object') bad('request');
  if (typeof opts.text !== 'string' || !opts.text.trim()) bad('text');
  if (given(opts.cwd) && typeof opts.cwd !== 'string') bad('cwd');
  const secrets = [], mode = modeOf(opts, DEFAULT_MODE), sessionId = sessionOf(opts);
  if (given(opts.model) && (typeof opts.model !== 'string' || !MODEL_RE.test(opts.model))) bad('model');
  const model = given(opts.model) ? opts.model : typeof config.defaultModel === 'string' && MODEL_RE.test(config.defaultModel) ? config.defaultModel : null;
  if (given(opts.effort) && (typeof opts.effort !== 'string' || !EFFORTS.includes(opts.effort))) bad('effort');
  const ins = instructionsOf(opts, model, extras), flags = applyFlags(opts.extraFlags);
  // Root flags and overrides before the subcommand (they are global), the app-server's own after it.
  const args = [...flags.root, ...flags.overrides.flatMap(o => ['-c', o]), ...compactArgs(extras, flags), ...mcpArgs(extras && extras.mcpServers, secrets), 'app-server', ...flags.own];
  const addDirs = mode === 'plan' ? [] : [...(extras && Array.isArray(extras.addDirs) ? extras.addDirs : []), ...flags.dirs].filter(d => typeof d === 'string' && path.isAbsolute(d));
  return {
    args, displayArgs: redact(args, secrets),
    turn: {
      sessionId, model, effort: given(opts.effort) ? opts.effort : null, permissionMode: mode, developerInstructions: ins.developer, baseInstructions: ins.base, addDirs,
      progressNote: extras?.noShell ? null : progressNote(config.progressUpdates),
      // Prompter's own settings (docs/PROVIDERS.md): Thinking text, Subagents, Suggested reply.
      // source: turn/start `summary` is a ReasoningSummary (config_types.rs: auto | concise |
      // detailed | none, "Option to disable reasoning summaries").
      summary: opts.thinkingSummaries === false ? 'none' : 'auto', subagentText: opts.subagentText !== false,
      suggest: opts.promptSuggestions !== false && !!sessionId, // not before a chat's second reply, as with the other providers
      // Plan mode is the CLI's own plan mode, except for an agent another agent started
      // (extras.noShell marks those: docs/PROVIDERS.md), which only has to stay read-only.
      planMode: !(extras && extras.noShell),
    },
  };
}
function addDirArgs(extras, mode, more = []) {
  const args = [];
  if (mode === 'plan') return args; // nothing is writable in read-only
  for (const d of [...(extras && Array.isArray(extras.addDirs) ? extras.addDirs : []), ...more]) if (typeof d === 'string' && path.isAbsolute(d) && !/[\r\n\0]/.test(d)) args.push('--add-dir', d);
  return args;
}
function modeOf(opts, fallback) {
  if (!given(opts.permissionMode)) return fallback;
  if (typeof opts.permissionMode !== 'string' || !Object.hasOwn(SANDBOX, opts.permissionMode)) bad('permissionMode');
  return opts.permissionMode;
}
function sessionOf(opts) {
  if (!given(opts.sessionId)) return null;
  if (typeof opts.sessionId !== 'string' || !ID_RE.test(opts.sessionId)) bad('sessionId');
  return opts.sessionId;
}

/** Shown to the user: secret values replaced, wherever they appear. */
function redact(args, secrets) {
  if (!secrets.length) return args;
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp([...new Set(secrets)].sort((a, b) => b.length - a.length).map(esc).join('|'), 'g');
  return args.map(a => a.replace(re, '<token>'));
}

/** One chat turn: `codex exec --json ... [resume <id>] -`, prompt on stdin. */
function turnArgs(opts, extras, config) {
  if (!opts || typeof opts !== 'object') bad('request');
  if (typeof opts.text !== 'string' || !opts.text.trim()) bad('text');
  if (given(opts.cwd) && typeof opts.cwd !== 'string') bad('cwd');
  const secrets = [], mode = modeOf(opts, DEFAULT_MODE), sessionId = sessionOf(opts), flags = applyFlags(opts.extraFlags);
  const args = ['exec', '--json', '--skip-git-repo-check', '--sandbox', SANDBOX[mode], '-c', override('approval_policy', 'never'),
    // Thinking text off: no reasoning summaries are asked for (config.toml model_reasoning_summary).
    ...(opts.thinkingSummaries === false ? ['-c', override('model_reasoning_summary', 'none')] : []),
    ...commonArgs(opts, extras, config || {}, secrets, flags), ...addDirArgs(extras, mode, flags.dirs)];
  if (sessionId) args.push('resume', sessionId);
  args.push('-');
  return { args, displayArgs: redact(args, secrets) };
}

/** The interactive CLI: `codex [resume <id>] ...`. Sandbox flags only when a mode was chosen. */
function terminalArgs(opts, extras, config) {
  opts = opts && typeof opts === 'object' ? opts : {};
  const secrets = [], mode = modeOf(opts, null), sessionId = sessionOf(opts), flags = applyFlags(opts.extraFlags);
  const args = sessionId ? ['resume', sessionId] : [];
  // Interactive runs can ask: keep the CLI's on-request approvals, except in full access.
  if (mode) args.push('--sandbox', SANDBOX[mode], '--ask-for-approval', APPROVAL[mode]);
  args.push(...commonArgs(opts, extras, config || {}, secrets, flags), ...addDirArgs(extras, mode, flags.dirs));
  return { args, displayArgs: redact(args, secrets) };
}

module.exports = { turnArgs, terminalArgs, bridgeArgs, redact, MODEL_RE, EFFORTS, SANDBOX, APPROVAL, PERMISSION_MODES, DEFAULT_MODE };
