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
// The user turns providers on and sets them up in Settings > Providers (./config.js). Only Claude
// Code is on by default.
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
 * @property {'text'|'secret'|'model'|'list'} type  secret = an API key (stored apart, never sent back).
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
 * @property {Object[]} [commands]         Slash commands available in print mode.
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
 * @property {PermissionMode[]} [permissionModes]  Absent = Claude Code's modes.
 * @property {string} [defaultPermissionMode]
 * @property {string[]} [efforts]          Reasoning effort levels (capability `effort`).
 * @property {SettingsField[]} [settingsFields]
 * @property {(force?:boolean) => Promise<{ok:boolean, error?:string}>} [status]  Settings > Providers "Test".
 * @property {() => void} [onConfigChanged]  The user changed this provider's settings.
 * @property {Object<string,boolean>} capabilities  Feature flags the UI reads from /api/app.
 * @property {() => Promise<{installed:boolean, path?:string, version?:string, error?:string}>} detect
 * @property {(id:string) => boolean} isValidSessionId
 * @property {(limit:number) => Object[]} listSessions      Session metadata, newest first.
 * @property {(id:string) => any} findSession               Opaque handle, or null.
 * @property {(h:any) => Object} sessionMeta                { id, cwd, title, model, mtime, ... }
 * @property {(h:any) => Object} transcript                 { meta, messages, cost }
 * @property {(h:any) => Object} [sessionCost]
 * @property {(h:any) => Object} [sessionPrompt]
 * @property {(h:any, id:string, o:{refresh?:boolean}) => Promise<{data:Object, rateLimit?:RateLimitSnapshot}>} [sessionUsage]
 * @property {(h:any, id:string, title:string) => void} [renameSession]
 * @property {(h:any, id:string) => Promise<void>} [autoTitle]  After a turn: give a session nobody named a short generated name.
 * @property {(h:any) => string} [trashSession]             Returns where the transcript went.
 * @property {(id:string, from:string, to:string) => string} [restoreSession]  Undo trashSession (from = trashed path, to = original).
 * @property {(h:any, o:{atUuid?:string, title?:string}) => {sessionId:string}} [forkSession]  Copy a session, optionally only up to one message.
 * @property {(h:any, format:'md'|'jsonl') => {text:string, type:string, ext:string}} [exportSession]
 * @property {(h:any) => string} [sessionFile]               Transcript path, for "show in folder".
 * @property {(opts:Object, extras?:{ mcpServers?:Object, permissionPromptTool?:string }) => Promise<TurnSpec>} buildTurn  extras.mcpServers: Prompter's built-in MCP server (capability `mcp`), see docs/MCP.md. extras.permissionPromptTool: the MCP tool that answers the CLI's permission prompts (capability `permissionPrompts`).
 * @property {() => (line:string) => ParsedLine} createTurnParser
 * @property {(sessionId:string, taskId:string) => string|null} [taskOutputFile] where a running shell command of a turn writes its output, if the CLI does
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
  const config = createProviderConfig({ store, dataDir, secrets: ctx.secrets || null });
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

  return {
    get list() { return all; },
    get, enabled, forSession, config,
    isEnabled: id => config.enabled(id),
    default: def,
    noteSession: (id, providerId) => { sessionOwner.set(id, providerId); },
    /** After a custom endpoint was added or removed. */
    rebuild: build,
  };
}

module.exports = { createProviders, CLI_MODULES };
