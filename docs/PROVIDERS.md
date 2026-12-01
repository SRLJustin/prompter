# Provider interface reference

A **provider** adapts one coding-agent CLI to Prompter's back end and UI. The interface is defined by JSDoc typedefs in [`src/server/providers/index.js`](../src/server/providers/index.js); this page explains each member and how the back end uses it. The Claude Code provider in [`src/server/providers/claude/`](../src/server/providers/claude/) is the reference implementation.

Only the Claude Code provider exists today. Providers for other agents (Codex CLI, Gemini CLI, Aider, OpenCode, ...) are very welcome; see [CONTRIBUTING.md](../CONTRIBUTING.md#adding-a-provider) for a walkthrough and a skeleton.

## Rules every provider must follow

- Launch only the user's own installed, unmodified CLI, signed in with the user's own account.
- Never read, copy, store, proxy or transmit the CLI's credentials or tokens. Sign-in and sign-out go through the CLI's own commands, run in a terminal.
- Run everything locally, for the one user of this machine.
- Don't copy credential-like data into Prompter's data dir. (The Claude provider keeps its `settings.json` backups next to the original for this reason.)

Pull requests that break these rules can't be merged.

## Registration

```js
// src/server/providers/index.js
const MODULES = [
  require('./claude'),
  require('./yourcli'), // add yours here
];
```

`createProviders(ctx)` calls `create(ctx)` on every module once at server start and returns:

| Member | Meaning |
| --- | --- |
| `list` | All provider instances, in `MODULES` order. |
| `get(id)` | Provider by id, or `null`. |
| `default()` | The first provider. **All routes currently use this one**; see [Current limitations](#current-limitations). |

## `ProviderModule`

What `src/server/providers/<id>/index.js` exports.

| Member | Type | Meaning |
| --- | --- | --- |
| `id` | `string` | Stable id, lowercase (`claude`). Used in `/api/app`, session lists and the trash folder layout. |
| `displayName` | `string` | Human name of the CLI (`Claude Code`). |
| `create(ctx)` | `(ProviderContext) => Provider` | Builds the provider instance. Keep caches and other per-server state inside this closure. |

### `ProviderContext`

| Member | Meaning |
| --- | --- |
| `dataDir` | Prompter's writable data dir (the OS app-data folder, or `PROMPTER_DATA_DIR`). Put anything your provider must write here (e.g. `path.join(ctx.dataDir, 'trash')`), never next to the code: the packaged app is read-only. |
| `store` | `{ state, save() }`. Prompter's persisted state (`<dataDir>/state.json`). Mutate `state`, then call `save()`. Prefer your own key (`state.<providerId>...`) for provider data. |

## `Provider`: identity

| Member | Type | Used for |
| --- | --- | --- |
| `id` | `string` | Same as the module id. |
| `displayName` | `string` | Shown in the UI ("New session - runs your own `claude` CLI (Claude Code)"). |
| `assistantName` | `string` | Input placeholder ("Message Claude..."). |
| `cliName` | `string` | The command name, shown in the UI and used in "copy resume command". |
| `capabilities` | `Object<string, boolean>` | Feature flags, sent to the UI in `/api/app`. |
| `paths()` *(optional)* | `() => Object` | Paths shown in the UI, e.g. `{ configDir, settingsFile, settingsBackup }`. Not in the JSDoc typedef yet; `/api/app` calls it when present. |

### Capability flags

The Claude provider sets all of these to `true`:

| Flag | Feature | Provider members behind it |
| --- | --- | --- |
| `terminal` | Terminal view running the interactive CLI | `buildTerminal` |
| `models` | Model picker | `catalog`, `listModels`, `isValidModel`, `markModelUnavailable` |
| `modelProbe` | Per-model access checks | `probeModel` |
| `costs` | API-equivalent cost display | `transcript().cost`, `sessionCost` |
| `contextUsage` | Context usage ring | `sessionUsage` |
| `rateLimits` | Plan usage bars | `rateLimit` from the turn parser, `sessionUsage` |
| `planLimits` | Plan usage from the provider, and the cold-cache warning as "~X% of your limit" | `plan` |
| `instructions` | Instruction sets / system prompt choice | `buildTurn` options |
| `capturedPrompts` | Captured system prompts | `capturedPrompts`, `sessionPrompt` |
| `settingsFile` | Settings editor | `readSettings`, `saveSettings`, `setSettingKeys` |
| `auth` | Account, sign in / out | `authStatus`, `buildTerminal` kinds `login` / `logout` |
| `advancedFlags` | Advanced options modal | `flags` |
| `effort`, `fastMode`, `permissionModes` | Message-bar controls | `buildTurn` / `buildTerminal` options, `catalog` |
| `folderTrust` | Auto-trusting a folder before opening the CLI there | `trustFolder` |
| `rename`, `trash` | Sidebar actions | `renameSession`, `trashSession` |
| `mcp` | Prompter's built-in MCP server ([MCP.md](MCP.md)) is added to every agent process | `buildTurn(opts, extras)` and `buildTerminal({ ..., mcpServers })` receive `mcpServers` and pass it to the CLI |

## `Provider`: required members

### `detect() => Promise<{ installed, path?, version?, error? }>`

Is the CLI installed? Served at `GET /api/provider/detect`. Resolve, don't reject: report problems in `error`. Look the binary up on `PATH`, honour an override variable (the Claude provider uses `CLAUDE_BIN`), and on Windows handle `.exe` and npm `.cmd` shims (see `claude/bin.js`).

### `isValidSessionId(id) => boolean`

Strict validation of a session id. Route handlers call it before using an id from a URL or request body (session reads and actions, chat turns, terminals), so it is a security boundary: reject anything that could be a path or a flag.

### `listSessions(limit) => Object[]`

Session metadata, newest first, at most `limit`. Each item is what `sessionMeta` returns. The back end adds `running`, `pinned`, `archived` and `provider` before sending the list to the UI. This runs on every sidebar refresh, so cache per file (the Claude provider caches by mtime and size).

### `findSession(id) => handle | null`

Locates a session. Routes call `isValidSessionId` first, but validate here too and return `null` for anything invalid (the Claude provider checks its id pattern before touching the file system). The handle is opaque to the back end (the Claude provider uses the transcript's file path) and is passed back to the other session methods.

### `sessionMeta(handle) => Object`

At least `{ id, cwd, title, mtime }`. The Claude provider also returns `model`, `entrypoint`, `contextTokens`, `lastApiAt`, `cacheTtlMs`, `size` and `empty`. `cwd` is used for "open folder", new terminals and resumes.

### `transcript(handle) => { meta, messages, cost }`

The full conversation for the chat view (`GET /api/session/<id>`).

- `meta`: as `sessionMeta`.
- `messages`: an array of `{ type: 'user' | 'assistant', message, ts }` and `{ type: 'divider', text }`. `message` is an Anthropic Messages-style object: `{ role, content }` where `content` is a string or an array of content blocks (`text`, `thinking`, `tool_use`, `tool_result`). Assistant messages may carry `model`, `id` and `usage`. Map your CLI's format to these blocks; the UI renders tool calls, diffs and todo lists from `tool_use` inputs.
- `cost`: `null`, or the cost summary (see `sessionCost`).

### `buildTurn(opts, extras) => Promise<TurnSpec>`

Builds the process for one chat turn (`POST /api/send`). `extras` comes from the back end, never from the request: with the `mcp` capability and the user's "Built-in tools" setting on, `extras.mcpServers` is `{ prompter: { type: 'stdio', command, args, env } }`, Prompter's built-in MCP server as a stdio command (`prompter --mcp`) with a token in `env` valid for this process only. Hand it to your CLI the way it takes MCP servers (the Claude provider writes it to a 0600 temp file for `--mcp-config` and removes it in `cleanup`), and don't disable the user's own servers. Without the capability `extras` is `{}`. `opts` is the request body from the UI:

| Field | Meaning |
| --- | --- |
| `text` | The user's message. |
| `sessionId` | Session to resume, absent for a new session. |
| `cwd` | Working folder. `__nofolder` has already been replaced with a fresh scratch folder, and the back end has checked that the folder exists. |
| `model`, `effort`, `fast`, `permissionMode`, `outputStyle`, `agent`, `fallbackModel`, `maxBudgetUsd` | Message-bar and advanced options. |
| `instructions`, `appendSystemPrompt` | Instruction set and extra instructions. |
| `extraFlags`, `env` | Free-form CLI flags and environment variables from the advanced options. |

**Validate every field**; the request comes from the UI, but treat it as untrusted. Ignore options your CLI doesn't have. Throwing rejects the request with HTTP 400 and the error message.

`TurnSpec`:

| Member | Meaning |
| --- | --- |
| `command` | `{ file, args, verbatim? }`. Spawned without a shell. `verbatim: true` is for Windows when `args` is already a quoted `cmd.exe` command line. |
| `env` | The complete environment for the child. Start from `process.env` and remove variables that would leak Prompter's or a parent agent's context (see `claude/env.js`). Never pass `PROMPTER_*` variables. |
| `cwd` | Working folder (fall back to the home dir). |
| `input` | Written to stdin, then stdin is closed. |
| `displayArgs` | Arguments shown to the user in the command preview (shorten long values). |
| `cleanup()` *(optional)* | Called once after the process exits, e.g. to remove temp files. |

### `createTurnParser() => (line) => ParsedLine`

Returns a parser for one turn. The back end splits stdout into lines and calls it for each non-empty line. It may keep state between lines (a closure per turn). Return `{ events: [] }` for lines it doesn't understand; never throw.

`ParsedLine`:

| Member | Meaning |
| --- | --- |
| `events` | UI events to broadcast, in order (below). |
| `sessionId` | The session id once the CLI reports it. For a new session the back end pins it and marks it busy. |
| `commands` | Slash commands the CLI supports in this mode (`GET /api/commands`). |
| `rateLimit` | Plan usage: `{ windows: LimitWindow[], source }`, every `percent` on a 0..100 scale (convert fractions yourself; never mix scales in one field). Stored in `state.rateLimit` and shown in the sidebar. `LimitWindow` is documented in `src/server/providers/index.js`. |

UI events:

| Event | Fields |
| --- | --- |
| `init` | `sessionId`, `model`, `cwd`, `permissionMode`, `fastMode`, `fastDisabled`, `outputStyle` (all optional except `sessionId`). |
| `delta` | `kind: 'start'` (new assistant message, optional `id`), `kind: 'text'` or `kind: 'thinking'` with `text`. Live streaming before the full message arrives. |
| `assistant` | `message`: the complete assistant message (content blocks as in `transcript`). Replaces streamed deltas. |
| `user` | `message`: a user message, typically carrying `tool_result` blocks. |
| `result` | End of the turn: `isError`, `result`, `cost`, `durationMs`, `subtype`, `usage`, `modelUsage`. |

The back end itself adds `ratelimit`, `error` (spawn failures and stderr on a non-zero exit) and `end` events. Skip sub-agent traffic (the Claude parser drops events with a `parent_tool_use_id`).

## `Provider`: optional members

Leave out what your CLI can't do and set the matching capability to `false`. A route whose member is missing answers HTTP 501 (`not supported by <displayName>`).

| Member | Called by | Meaning |
| --- | --- | --- |
| `sessionCost(h)` | `GET /api/session/<id>/cost` | `{ total, main, subagents, subagentFiles, byModel, unpriced, perReply }`, API-equivalent USD. |
| `sessionPrompt(h)` | `GET /api/session/<id>/prompt` | The system prompt the session used: `{ version, timestamp, blocks, tools }`, or `null`. |
| `sessionUsage(h, id, { refresh })` | `GET /api/session/<id>/usage` | `{ data: { context, usage }, rateLimit? }`. Context window and plan usage. Not called while the session is busy. |
| `renameSession(h, id, title)` | `POST /api/session/<id>/rename` | Title is already trimmed to 200 characters. Prefer the CLI's own rename record so the CLI shows it too. |
| `trashSession(h)` | `POST /api/session/<id>/trash` | Move the transcript to `<dataDir>/trash/<providerId>/...` and return the new path. Don't delete. |
| `buildTerminal({ kind, sessionId, cwd, opts, mcpServers })` | `POST /api/term` | Spec for the interactive CLI in a pseudo-terminal: `{ command, env, displayArgs, authChange?, cleanup? }`. `mcpServers` as in `buildTurn`'s `extras` (only for the agent itself, never for auth kinds). `kind` is `null` for the agent itself (resume `sessionId` if given) or an auth command (`login`, `logout`, `status`); throw on unknown kinds. Set `authChange: true` for login / logout. |
| `trustFolder(dir)` | `POST /api/term` | Mark a folder trusted before opening the interactive CLI there, when the user enabled auto-trust. Receives a real path. |
| `scrubShellEnv(env)` | `POST /api/term` (shell tabs) | Remove variables that would confuse your CLI when the user types it in a plain shell. Called for every provider. |
| `onAuthChanged()` | Terminal exit | A login / logout terminal finished: refresh account-dependent caches. |
| `catalog(force)` | Server start, `GET /api/catalog` | CLI and account info for the UI. The Claude provider returns, among others, `models`, `permissionModes`, `efforts`, `outputStyles`, `agents`, `commands`, `subscriptionType`, `version` and an `accountKey` (a one-way hash used only to notice an account switch; no email is kept). Cache it. |
| `listModels({ recheck, probe })` | `GET /api/models` | Model picker list. |
| `isValidModel(id)` | `POST /api/models/mark`, `/probe` | Strict model id validation. |
| `markModelUnavailable(id, error)` | `POST /api/models/mark` | A reply failed because the model isn't available to this account. |
| `probeModel(id)` | `POST /api/models/probe` | Queue an access check. Must go through the user's own CLI. |
| `flags()` | `GET /api/flags` | CLI flags for the advanced options modal: `[{ flag, aliases, arg, description, takesValue, variadic, managed, blocked }]`. Flags with `blocked` are filtered out. |
| `capturedPrompts()` | `GET /api/prompts` | Captured system prompts, with a `label` each. |
| `plan(force)` | `GET /api/plan` | `{ billing: 'subscription' \| 'api' \| 'unknown', subscriptionType, limits: LimitWindow[], at }`. Each limit may carry `usdPerPercent`, the API-priced dollars that use 1% of it, calibrated from the user's own local history; leave it `null` until there is enough signal. `scopeMatch` names the model-id part a model-scoped window applies to. Must not make a model call. Cache it. |
| `authStatus()` | `GET /api/auth` | `{ text, json }` from the CLI's own status command. Never read credential files to work this out. |
| `readSettings()` | `GET /api/settings` | `{ path, text, json }` for the CLI's user settings file. |
| `saveSettings(obj)` | `POST /api/settings` | Write the whole file (keep a backup next to it), return the new text. |
| `setSettingKeys(set)` | `POST /api/settings` | Set dotted keys (`{ "permissions.defaultMode": "plan" }`), return the new text. Throw `SyntaxError` if the file isn't valid JSON. |

## Current limitations

These are good first contributions for whoever adds the second provider:

- **Routes use `providers.default()` only.** There is no provider picker, and session ids aren't namespaced by provider yet. Sessions already carry `provider` in `/api/sessions`.
- **The UI doesn't read `capabilities` yet.** The flags reach the UI in `/api/app`, but features are still shown unconditionally. Routes answer HTTP 501 when an optional member is missing, but the UI still requests those endpoints and shows the error, so hide the matching features by capability flag when you add a provider that lacks them.
- **Run options are Claude-shaped.** The message bar sends Claude Code's options (effort, fast mode, permission modes). Map what makes sense for your CLI and ignore the rest.
- **The interactive terminal kind is still called `claude`** in the UI's requests (`kind: 'claude'` or no kind means "the agent"; `kind: 'agent'` is also accepted).
