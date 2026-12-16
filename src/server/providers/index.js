'use strict';
// Provider registry.
//
// A provider adapts one way of running a coding agent to Prompter's server and UI. Two kinds:
//  - CLI providers (kind 'cli') drive an agent CLI the user installed and signed in to themselves:
//    Claude Code, Codex CLI (ChatGPT plans), Gemini CLI. To add one, create
//    src/server/providers/<id>/index.js exporting a ProviderModule and list it in CLI_MODULES.
//  - API providers (kind 'api') talk to an OpenAI-compatible API with the user's own key through
//    Prompter's built-in agent (./compat, ../agent): OpenAI, DeepSeek, Ollama, OpenRouter... and
//    endpoints the user adds in Settings. To add a service, add a preset in ./compat/index.js.
// Methods a provider can't support may be left out; set the matching `capabilities` flag to false
// and the UI hides that feature. See docs/PROVIDERS.md.
//
// The user turns providers on and sets them up in Settings > Providers (./config.js). At the first
// start every CLI provider whose CLI is installed is on; none of them is the default case.
//
// Provider parity: a feature is built for every provider that can support it, each by its own
// CLI's or API's means. A capability a provider does not have needs a reason, in its `missing`
// map (shown in Settings > Providers and docs/PROVIDERS.md; test/providers.test.js checks it).
// Shared code never asks which provider it has (`id === '...'`): it reads capabilities and the
// data a provider supplies.
//
// Rules every provider must follow:
//  - CLI providers launch only the user's own installed, unmodified CLI, signed in with the
//    user's own account, and never read, copy, store, proxy or transmit its credentials or tokens.
//  - API providers send the user's key only to that provider's own base URL, and never to the window.
//  - Run everything locally for the one user of this machine.

/**
 * @typedef {Object} ProviderContext
 * @property {string} dataDir                     Prompter's writable data dir.
 * @property {{ state: object, save: () => void }} store  Persisted Prompter state.
 * @property {() => object} config                This provider's settings from Settings > Providers
 *                                                (e.g. { bin, defaultModel, models }); {} when unset.
 * @property {() => string[]} knownFolders        Folders the other providers' sessions use.
 */

/**
 * One permission mode a provider offers in the message bar.
 * @typedef {Object} PermissionMode
 * @property {string} id            Sent as `permissionMode` (reuse plan / acceptEdits / bypassPermissions where they fit).
 * @property {string} label
 * @property {string} tiny          Short label for the segmented control.
 * @property {string} description
 * @property {boolean} [danger]     Runs things unasked: the UI confirms before switching to it.
 */

/**
 * One row of a provider's settings in Settings > Providers.
 * @typedef {Object} SettingsField
 * @property {string} key           Key in the provider's settings object.
 * @property {string} label
 * @property {'text'|'secret'|'adminSecret'|'model'|'list'|'select'} type  Secrets are stored apart and never sent back.
 * @property {{id:string,label:string}[]} [options]  For select fields. The first option is the default.
 * @property {string} [placeholder]
 * @property {string} [help]
 */

/**
 * @typedef {Object} Command
 * @property {string} file        Program to execute.
 * @property {string[]} args      Arguments.
 * @property {boolean} [verbatim] Windows: args are already a quoted command line.
 */

/**
 * @typedef {Object} TurnSpec
 * @property {Command} command
 * @property {Object<string,string>} env   Full environment for the child.
 * @property {string} cwd
 * @property {string} input                Written to stdin, then stdin is closed.
 * @property {string[]} displayArgs        Args shown to the user (long values shortened).
 * @property {() => void} [cleanup]       Called once the process has exited (e.g. remove temp files).
 * @property {(sessionId:string) => void} [onSession]  Called when a new session's id is first reported.
 */

/**
 * @typedef {Object} ParsedLine
 * @property {Object[]} events             UI events (init, delta, assistant, user, result).
 * @property {string} [sessionId]          Session id, once the CLI reports it.
 * @property {(string|Object)[]} [commands] Slash commands the CLI runs in a chat turn: names, or { name, description, argumentHint }.
 * @property {RateLimitSnapshot} [rateLimit]  Plan usage, stored and shown in the sidebar.
 */

/**
 * Plan-limit window, always on a 0..100 scale (providers convert fractions on ingest).
 * @typedef {Object} LimitWindow
 * @property {string} key
 * @property {string} label            Sidebar label, e.g. "Weekly - Fable".
 * @property {string} short            In-sentence label, e.g. "weekly Fable" ("...of your weekly Fable limit").
 * @property {number} percent          0..100.
 * @property {number|null} resetsAt    Epoch ms.
 * @property {number|null} startedAt   Epoch ms.
 * @property {string|null} scopeMatch  Lower-case token a model id must contain for this window to apply; null = all models.
 * @property {boolean} active          The binding window right now.
 * @property {number|null} [usdPerPercent]  Calibrated API-equivalent dollars per 1% (plan() only).
 */

/**
 * @typedef {Object} RateLimitSnapshot
 * @property {LimitWindow[]} windows
 * @property {string} source
 */

/**
 * @typedef {Object} PlanInfo
 * @property {'subscription'|'api'|'unknown'} billing
 * @property {string|null} subscriptionType
 * @property {LimitWindow[]} limits
 * @property {number|null} at
 */

/**
 * @typedef {Object} Provider
 * @property {string} id
 * @property {string} displayName          e.g. "Claude Code".
 * @property {string} assistantName        e.g. "Claude" (used in "Message Claude...").
 * @property {string|null} cliName         e.g. "claude"; null for API providers.
 * @property {'cli'|'api'} [kind]          Default 'cli'.
 * @property {string} [vendor]             Who makes the models, for the provider list.
 * @property {string} [description]        One line for Settings > Providers.
 * @property {PermissionMode[]} [permissionModes]  The modes it offers in the message bar. An entry with id '' and
 *                                         `settings: true` leaves the mode to the CLI's own settings; `modelFlag` names
 *                                         a flag of the model's catalog entry the mode needs; `preferred`: used when
 *                                         nothing is picked and the settings leave it at Ask.
 * @property {string} [defaultPermissionMode]
 * @property {Object<string,string>} [missing]  Why each capability it lacks is not there (see CAPABILITIES).
 * @property {string} [resumeCommand]      Shell command that resumes a session in the CLI, with {id}: "codex resume {id}".
 * @property {{id:string,label:string,url:string}[]} [links]  Its web pages: id 'docs' (Help menu), 'usage', 'site'.
 * @property {Object<string,string[]>} [authCommands]  Its sign-in commands' arguments ({ login, logout, status }), for labels.
 * @property {string[]} [runOptions]       Options of the Advanced window its turns take: 'env', 'extraFlags' (checked by
 *                                         ./runOptions.js before buildTurn), 'fallbackModel', 'agent', 'outputStyle', 'maxBudgetUsd'.
 * @property {boolean} [purePreview]       buildTurn keeps nothing, so the command preview may pass it every option.
 * @property {string} [permissionRuleFile] Where its CLI writes an "Always allow" rule, for the permission card's text.
 * @property {(name:string, line:string) => string} [mcpAddCommand]  The line that registers an MCP server with its CLI.
 * @property {Object} [settingsEditor]     Controls for keys of its settings file: { fileName, backupNote, fields: [{ key, label, kind, options?, aliases? }] }.
 * @property {Object<string,{name:string,origin:string,note?:string,pick?:boolean,own?:boolean}>} [promptSources]  Where sessions and captured prompts come from, by entrypoint.
 * @property {string} [instructionsNote]   What it does with instructions when they are not simply its system prompt.
 * @property {string} [modelIdPattern]     Regular expression (named groups family, major, minor, long) that reads its model IDs.
 * @property {{dir:string, chats:(home:string) => {id:string,file:string}[], own?:(home:string) => {file:string,record:Object|null}}} [statsSource]  Its folder in a user's home, for the lifetime stats of other user folders.
 * @property {() => Object} [priceTable]   USD per million tokens by model ID, for estimates in the lifetime stats.
 * @property {(h:any) => {byModel:Object, byDay?:Object}} [sessionStats]  A chat's tokens per model for the lifetime stats, for a provider without sessionCost.
 * @property {string[]} [efforts]          Reasoning effort levels (capability `effort`).
 * @property {SettingsField[]} [settingsFields]
 * @property {(force?:boolean) => Promise<{ok:boolean, error?:string}>} [status]  Settings > Providers "Test".
 * @property {() => void} [onConfigChanged]  The user changed this provider's settings.
 * @property {Object<string,boolean>} capabilities  Feature flags the UI reads from /api/app.
 * @property {() => Promise<{installed:boolean, path?:string, version?:string, error?:string}>} detect
 * @property {(id:string) => boolean} isValidSessionId
 * @property {() => Promise<void>} [prepareSessionMeta]      Refresh account-dependent metadata before displaying sessions or checking idle expiry.
 * @property {(limit:number) => Object[]} listSessions      Session metadata, newest first.
 * @property {(id:string) => any} findSession               Opaque handle, or null.
 * @property {(h:any) => Object} sessionMeta                { id, cwd, title, model, mtime, ... }
 * @property {(h:any) => Object} transcript                 { meta, messages, cost }
 * @property {(h:any) => Object} [sessionCost]
 * @property {(h:any) => Object} [sessionPrompt]
 * @property {(h:any, id:string, o:{refresh?:boolean}) => Promise<{data:Object, rateLimit?:RateLimitSnapshot}>} [sessionUsage]
 * @property {(h:any, id:string, title:string) => void} [renameSession]  Its own rename record. Without it Prompter keeps the name (../titles.js).
 * @property {(h:any, id:string, o?:{name?:(prompt:string) => Promise<string|null>}) => Promise<string|void>} [autoTitle]  After a turn: give a session nobody named a short generated name. A provider without renameSession returns the name and Prompter keeps it (../titles.js). `o.name` is the on-device model when it is on (../ondevice): it is asked first, and the provider's own model only when it gives nothing.
 * @property {(h:any) => string} [trashSession]             Returns where the transcript went.
 * @property {(id:string, from:string, to:string) => string} [restoreSession]  Undo trashSession (from = trashed path, to = original).
 * @property {(h:any, o:{atUuid?:string, title?:string}) => {sessionId:string}} [forkSession]  Copy a session, optionally only up to one message.
 * @property {(h:any, format:'md'|'jsonl') => {text:string, type:string, ext:string}} [exportSession]
 * @property {(h:any) => string} [sessionFile]               Transcript path, for "show in folder".
 * @property {(opts:Object, extras?:{ mcpServers?:Object, permissionPromptTool?:string }) => Promise<TurnSpec>} buildTurn  extras.mcpServers: Prompter's built-in MCP server (capability `mcp`), see docs/MCP.md. extras.permissionPromptTool: the MCP tool that answers the CLI's permission prompts (capability `permissionPrompts`).
 * @property {() => (line:string) => ParsedLine} createTurnParser
 * @property {(sessionId:string, taskId:string) => string|null} [taskOutputFile] where a running shell command of a turn writes its output, if the CLI does
 * @property {(sessionId:string, sinceMs:number) => Array<{uuid:string, ts:string, text:string}>} [noticesSince] task notices the CLI took up since then without repeating them in its stream (shown at the reply they start)
 * @property {(o:{kind?:string, sessionId?:string, cwd?:string, opts:Object, mcpServers?:Object}) => Promise<{command:Command, env:Object, displayArgs:string[]|null, authChange?:boolean, cleanup?:() => void}>} [buildTerminal]
 * @property {(dir:string) => boolean} [trustFolder]
 * @property {(env:Object<string,string>) => Object<string,string>} [scrubShellEnv]  Drop variables that would confuse this CLI when typed in a plain shell.
 * @property {() => void} [onAuthChanged]
 * @property {(force?:boolean) => Promise<Object>} [catalog]
 * @property {(q:{recheck?:boolean, probe?:boolean}) => Promise<Object>} [listModels]
 * @property {(id:string) => boolean} [isValidModel]
 * @property {(id:string, error:string) => void} [markModelUnavailable]
 * @property {(id:string) => void} [probeModel]
 * @property {() => Promise<Object[]>} [flags]
 * @property {() => Object[]} [capturedPrompts]
 * @property {() => Promise<Object>} [authStatus]
 * @property {(force?:boolean) => Promise<PlanInfo>} [plan]  Plan limits and "$ per 1%" calibration for the cost warning.
 * @property {() => {path:string, text:string, json:Object|null}} [readSettings]
 * @property {(obj:Object) => string} [saveSettings]
 * @property {(set:Object) => string} [setSettingKeys]
 */

/**
 * @typedef {Object} ProviderModule
 * @property {string} id
 * @property {string} displayName
 * @property {(ctx: ProviderContext) => Provider} create
 */

// Every capability flag, with what it gives the user. A provider sets the ones it has to true and
// says in `missing` why each of the others is not there. docs/PROVIDERS.md lists them per
// provider, Settings > Providers shows the reasons, and test/providers.test.js fails for a
// capability that is neither there nor explained.
const CAPABILITIES = {
  terminal: 'Terminal view running the interactive CLI',
  models: 'Model picker',
  modelProbe: 'Per-model access checks',
  costs: 'Cost of a chat at API prices',
  contextUsage: 'Context breakdown by category',
  rateLimits: 'Plan usage from each reply',
  planLimits: 'Plan windows with cost per percent',
  instructions: 'System prompt choice with captured prompts',
  capturedPrompts: 'Captured system prompts',
  customInstructions: 'Custom system prompt without captured prompts',
  instructionSets: "Prompter's instruction sets",
  settingsFile: "Editor for the CLI's settings file",
  auth: 'Account view, sign in and out',
  apiKey: 'API key in Settings',
  advancedFlags: "The CLI's flag list in Advanced options",
  effort: 'Reasoning effort',
  fastMode: 'Fast mode',
  permissionModes: 'Permission modes',
  permissionPrompts: 'Permission prompts in the chat',
  folderTrust: 'Trusting a folder before the terminal opens',
  rename: "Session names in the provider's own record",
  trash: 'Deleting sessions to the trash',
  restore: 'Restoring deleted sessions',
  fork: 'Forking a session',
  export: 'Exporting a session',
  mcp: "Prompter's built-in tools",
  compact: 'Compacting a conversation',
  thinkingSummaries: 'Thinking text setting',
  subagentText: "Sub-agents' work in the chat",
  promptSuggestions: 'Suggested next message',
  agentMessages: 'Messaging a running sub-agent',
};

const path = require('path');
const { createProviderConfig } = require('./config');
const { createCompat, PRESETS } = require('./compat');

/** @type {ProviderModule[]} */
const CLI_MODULES = [
  require('./claude'),
  require('./codex'),
  require('./gemini'),
];

// How to start the built-in agent's turn process when the host didn't say (tests, plain Node).
const defaultAgentCommand = () => ({ command: process.execPath, args: [path.join(__dirname, '..', 'agent', 'turn.js')] });

/**
 * @param {Object} ctx
 * @param {string} ctx.dataDir
 * @param {{ state: object, save: () => void }} ctx.store
 * @param {Object} [ctx.secrets]        OS-keychain encryption for API keys (./config.js).
 * @param {() => { command:string, args:string[] }} [ctx.agentCommand]  Starts src/server/agent/turn.js.
 */
function createProviders(ctx) {
  const { dataDir, store } = ctx;
  const config = createProviderConfig({ store, dataDir, secrets: ctx.secrets || null, defaultOn: () => [CLI_MODULES[0].id] });
  const agentCommand = ctx.agentCommand || defaultAgentCommand;
  const sessionOwner = new Map(); // session id -> provider id, learned from session lists
  let all = [];

  const knownFolders = self => () => {
    const out = new Set();
    for (const p of all) { if (p.id === self || !config.enabled(p.id)) continue; try { for (const s of p.listSessions(200)) if (s.cwd) out.add(s.cwd); } catch {} }
    return [...out];
  };
  const cli = CLI_MODULES.map(m => m.create({ dataDir, store, config: () => config.get(m.id), knownFolders: knownFolders(m.id), agentCommand }));
  const api = new Map(); // id -> provider; made once per preset or user-added endpoint
  function apiProvider(def) {
    let p = api.get(def.id);
    if (!p || p.baseUrlDefault !== def.baseUrl || p.displayName !== def.name) {
      p = createCompat(def, { dataDir, config: () => config.get(def.id), key: { get: () => config.getKey(def.id), storage: () => config.keyStorage(def.id), admin: () => config.getKey(def.id, 'admin') }, agentCommand });
      p.baseUrlDefault = def.baseUrl;
      api.set(def.id, p);
    }
    return p;
  }
  function build() {
    all = [...cli, ...PRESETS.map(apiProvider), ...config.customs().map(c => apiProvider({ id: c.id, name: c.name, baseUrl: c.baseUrl, custom: true, keyless: true }))];
    return all;
  }
  build();

  const get = id => all.find(p => p.id === id) || null;
  const enabled = () => all.filter(p => config.enabled(p.id));
  /** The provider new sessions use unless the user picks another: their choice, else the first one that is on. */
  function def() {
    const want = store.state.prefs && store.state.prefs.defaultProvider;
    const on = enabled();
    return on.find(p => p.id === want) || on[0] || all[0]; // routes keep at least one provider on
  }
  /** The enabled provider that has this session, or null. */
  function forSession(id) {
    const known = get(sessionOwner.get(id));
    if (known && config.enabled(known.id) && known.isValidSessionId(id) && known.findSession(id)) return known;
    for (const p of enabled()) { try { if (p.isValidSessionId(id) && p.findSession(id)) { sessionOwner.set(id, p.id); return p; } } catch {} }
    return null;
  }

  /**
   * First start with this data folder: turn on every CLI provider whose CLI is installed (asked
   * of each provider's own detect()). Resolves once decided; does nothing on any later start.
   */
  let seeding = null;
  function seedEnabled(timeoutMs = 5000) {
    if (!config.unseeded()) return Promise.resolve(false);
    if (seeding) return seeding;
    const found = cli.map(p => Promise.resolve().then(() => p.detect()).then(d => !!(d && d.installed), () => false));
    const late = new Promise(res => { const t = setTimeout(() => res(null), timeoutMs); if (t.unref) t.unref(); });
    seeding = Promise.race([Promise.all(found), late]).then(r => {
      if (!r) return false; // a CLI that does not answer: decided at the next start instead
      return config.seed(cli.filter((p, i) => r[i]).map(p => p.id), cli.filter((p, i) => !r[i]).map(p => p.id));
    });
    return seeding;
  }

  return {
    get list() { return all; },
    get, enabled, forSession, config, seedEnabled,
    isEnabled: id => config.enabled(id),
    default: def,
    noteSession: (id, providerId) => { sessionOwner.set(id, providerId); },
    /** After a custom endpoint was added or removed. */
    rebuild: build,
  };
}

module.exports = { createProviders, CLI_MODULES, CAPABILITIES };
