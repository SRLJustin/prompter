'use strict';
// Provider registry.
//
// A provider adapts one coding-agent CLI (Claude Code today; Codex CLI, Gemini CLI, Aider,
// OpenCode... are welcome as contributions) to Prompter's server and UI. To add one, create
// src/server/providers/<id>/index.js exporting a ProviderModule and list it in MODULES below.
// Methods a CLI can't support may be left out; set the matching `capabilities` flag to false
// and the UI hides that feature. See CONTRIBUTING.md.
//
// Rules every provider must follow:
//  - Launch only the user's own installed, unmodified CLI, signed in with the user's own account.
//  - Never read, copy, store, proxy or transmit the CLI's credentials or tokens.
//  - Run everything locally for the one user of this machine.

/**
 * @typedef {Object} ProviderContext
 * @property {string} dataDir                     Prompter's writable data dir.
 * @property {{ state: object, save: () => void }} store  Persisted Prompter state.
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
 */

/**
 * @typedef {Object} ParsedLine
 * @property {Object[]} events             UI events (init, delta, assistant, user, result).
 * @property {string} [sessionId]          Session id, once the CLI reports it.
 * @property {Object[]} [commands]         Slash commands available in print mode.
 * @property {Object} [rateLimit]          Plan usage info, stored and shown in the sidebar.
 */

/**
 * @typedef {Object} Provider
 * @property {string} id
 * @property {string} displayName          e.g. "Claude Code".
 * @property {string} assistantName        e.g. "Claude" (used in "Message Claude…").
 * @property {string} cliName              e.g. "claude".
 * @property {Object<string,boolean>} capabilities  Feature flags the UI reads from /api/app.
 * @property {() => Promise<{installed:boolean, path?:string, version?:string, error?:string}>} detect
 * @property {(id:string) => boolean} isValidSessionId
 * @property {(limit:number) => Object[]} listSessions      Session metadata, newest first.
 * @property {(id:string) => any} findSession               Opaque handle, or null.
 * @property {(h:any) => Object} sessionMeta                { id, cwd, title, model, mtime, ... }
 * @property {(h:any) => Object} transcript                 { meta, messages, cost }
 * @property {(h:any) => Object} [sessionCost]
 * @property {(h:any) => Object} [sessionPrompt]
 * @property {(h:any, id:string, o:{refresh?:boolean}) => Promise<{data:Object, rateLimit?:Object}>} [sessionUsage]
 * @property {(h:any, id:string, title:string) => void} [renameSession]
 * @property {(h:any) => string} [trashSession]             Returns where the transcript went.
 * @property {(opts:Object) => Promise<TurnSpec>} buildTurn
 * @property {() => (line:string) => ParsedLine} createTurnParser
 * @property {(o:{kind?:string, sessionId?:string, cwd?:string, opts:Object}) => Promise<{command:Command, env:Object, displayArgs:string[]|null, authChange?:boolean, cleanup?:() => void}>} [buildTerminal]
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

/** @type {ProviderModule[]} */
const MODULES = [
  require('./claude'),
];

function createProviders(ctx) {
  const list = MODULES.map(m => m.create(ctx));
  const byId = new Map(list.map(p => [p.id, p]));
  return {
    list,
    get: id => byId.get(id) || null,
    // Only one provider exists today; routes use the default until the UI can pick one.
    default: () => list[0],
  };
}

module.exports = { createProviders };
