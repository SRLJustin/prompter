# Provider interface reference

A **provider** adapts one way of running a coding agent to Prompter's back end and UI. The interface is defined by JSDoc typedefs in [`src/server/providers/index.js`](../src/server/providers/index.js); this page explains each member and how the back end uses it.

There are two kinds:

- **CLI providers** (`kind: 'cli'`) drive an agent CLI the user installed and signed in to. The Claude Code provider in [`src/server/providers/claude/`](../src/server/providers/claude/) is the reference implementation; [`codex/`](../src/server/providers/codex/) and [`gemini/`](../src/server/providers/gemini/) are smaller and closer to what a new CLI needs. A CLI that speaks a JSON-RPC protocol on stdio (an app-server, the Agent Client Protocol) is best run through a bridge, as those two are: see [Bridge turns](#bridge-turns).
- **API providers** (`kind: 'api'`) talk to an OpenAI-compatible API with the user's own key, through Prompter's built-in agent. They are all one implementation, [`compat/`](../src/server/providers/compat/index.js), instantiated per preset; see [API providers](#api-providers).

Users turn providers on in **Settings, Providers**. Only Claude Code is on by default.

## Rules every provider must follow

- CLI providers launch only the user's own installed, unmodified CLI, signed in with the user's own account.
- Never read, copy, store, proxy or transmit a CLI's credentials or tokens. Sign-in and sign-out go through the CLI's own commands, run in a terminal.
- API providers use only the key the user gave Prompter for that service ([`config.js`](../src/server/providers/config.js)): send it only to that provider's base URL, and never return it to the window, log it or put it on a command line.
- Run everything locally, for the one user of this machine.
- Don't copy credential-like data into Prompter's data dir. (The Claude provider keeps its `settings.json` backups next to the original for this reason. API keys in `secrets.json` are the one exception: the user typed them into Prompter.)

Pull requests that break these rules can't be merged.

## Registration

```js
// src/server/providers/index.js
const CLI_MODULES = [
  require('./claude'),
  require('./codex'),
  require('./gemini'),
  require('./yourcli'), // add yours here
];
```

`createProviders(ctx)` calls `create(ctx)` on every module once at server start, builds the API providers from `PRESETS` in `compat/index.js` and from the endpoints the user added, and returns:

| Member | Meaning |
| --- | --- |
| `list` | All provider instances, on or off: CLI modules in order, then API presets, then user-added endpoints. |
| `get(id)` | Provider by id, or `null`. |
| `enabled()` | The providers the user turned on. Only these are used for sessions and listed to the window. |
| `forSession(id)` | The enabled provider that has this session, or `null`. Session routes use it, so session ids need no provider prefix (every provider so far uses UUIDs). |
| `default()` | The provider for requests that name none: the user's default (`prefs.defaultProvider`) if it is on, else the first enabled one. |
| `config` | Provider settings and API keys ([`config.js`](../src/server/providers/config.js)). |

How a request finds its provider: a session route uses `forSession`; other routes take `?provider=<id>` (or `provider` in the body of `/api/send` and `/api/term` for a new session) and fall back to `default()`. A provider that is off answers 404.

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
| `config()` | This provider's settings from Settings, Providers (`state.providers[<id>]` without `enabled`), e.g. `{ bin, defaultModel, models }`; `{}` when nothing is set. Read it on every call, it changes while the app runs. |
| `knownFolders()` | Folders the other providers' sessions use (for CLIs whose session files don't store the folder). |

## `Provider`: identity

| Member | Type | Used for |
| --- | --- | --- |
| `id` | `string` | Same as the module id. |
| `displayName` | `string` | Shown in the UI ("New session - runs your own `claude` CLI (Claude Code)"). |
| `assistantName` | `string` | Input placeholder ("Message Claude..."). |
| `cliName` | `string \| null` | The command name, shown in the UI and used in "copy resume command". `null` for API providers. |
| `kind` | `'cli' \| 'api'` | Default `'cli'`. |
| `vendor`, `description` | `string` | Shown on the provider's card in Settings. |
| `permissionModes` | `PermissionMode[]` | The modes this provider offers in the message bar: `{ id, label, tiny, description, danger? }`. Reuse the ids `plan`, `acceptEdits` and `bypassPermissions` where they fit (delegated agents are started with `plan` or `defaultPermissionMode`, and with `extras.noShell` set, which the built-in agent honours); `danger` makes the UI confirm before switching. Absent means Claude Code's modes. |
| `defaultPermissionMode` | `string` | The mode used, and sent, when the user picked none. |
| `efforts` | `string[]` | Reasoning effort levels for the Effort control (capability `effort`). |
| `settingsFields` | `SettingsField[]` | Rows on the provider's card: `{ key, label, type: 'text' \| 'model' \| 'list' \| 'secret', placeholder?, help? }`. Values are validated by the back end (`model` and `list` entries with `isValidModel`) and arrive in `ctx.config()`. `secret` is the API key field: it is stored by `config.js`, never in the settings. |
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
| `rateLimits` | Plan usage bars | `rateLimit` from the turn parser (a bridge emits `{ type: 'ratelimits', windows }`), `sessionUsage`, or `usage`. Kept per provider (`state.rateLimits[id]`, see `limitsStore.js`), so one provider's figures never replace another's |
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
| `permissionPrompts` | Chat turns ask the user before a tool call the CLI would prompt for, with a card in the reply ([MCP.md](MCP.md#permission-prompts-approve)). Needs `mcp`. Claude Code has it (the CLI calls the tool), Codex CLI and Gemini CLI (their bridges call it for each approval request of the CLI), and the API providers (the built-in agent calls it for what its mode refuses) | `buildTurn`'s `extras.permissionPromptTool`: the MCP tool name (`mcp__prompter__approve`) to hand to the CLI as its permission prompt tool. The tool gets `{ tool_name, input }` and answers with Claude Code's `{ behavior: 'allow', updatedInput }` / `{ behavior: 'deny', message }` JSON |
| `compact` | A session is compacted by sending it the message `/compact`; how is the provider's business. Claude Code: the CLI's own command. Codex CLI: the bridge calls `thread/compact/start`. API providers: the built-in agent asks the model for a summary and continues from it (a `compact` record). Gemini CLI does not have it: its ACP mode has no compress command (it has `terminalCommands: { compact: '/compress' }` instead, which the window types into the Terminal view). Idle sessions are then compacted before their prompt cache expires ([`autocompact.js`](../src/server/autocompact.js)), which needs `lastApiAt`, `cacheTtlMs` and `contextTokens` in `sessionMeta`: a provider gives `cacheTtlMs` only where the lifetime is known (Claude Code from the transcript, Codex CLI 30 minutes for OpenAI models, API providers from the preset's `cacheMinutes` or the user's Cache lifetime setting) | `buildTurn` / the bridge, `sessionMeta` |
| `instructionSets` | Prompter's own instruction sets ([`src/server/instructions`](../src/server/instructions/index.js)) and Custom text in the Instructions picker | `buildTurn` / `buildTerminal` option `instructions`: `{ mode: 'set', id }` or `{ mode: 'custom', text }`; `instructions.resolve(opts.instructions, { cwd, provider, model })` returns the text to pass on (or `null` for the provider's own prompt). A CLI that takes a system prompt per run and does not keep it with the session remembers the choice itself (see `gemini/index.js` and `TurnSpec.onSession`). |
| `customInstructions` | A custom system prompt and extra instructions, without captured prompts (the built-in agent) | `buildTurn` options `instructions`, `appendSystemPrompt` |
| `apiKey` | The provider takes an API key in Settings | a `secret` entry in `settingsFields` |

The UI shows a control only when its flag is set, so a provider without a flag simply doesn't have that feature: no Effort row, no Instructions section, no Terminal view, no cost chip, no plan bars, no Advanced options.

## `Provider`: required members

### `detect() => Promise<{ installed, path?, version?, error? }>`

Is the CLI installed? Served at `GET /api/provider/detect`. Resolve, don't reject: report problems in `error`. Look the binary up on `PATH`, honour an override variable (the Claude provider uses `CLAUDE_BIN`), and on Windows handle `.exe` and npm `.cmd` shims (see `claude/bin.js`).

When the CLI is missing, the provider's card offers to install it if `TOOLS` in [`src/server/install.js`](../src/server/install.js) has an entry under the provider's id: the command name and, per platform, the install commands (the vendor's own installer, or a package manager). Add one for a new CLI. Commands there must be fixed strings from the vendor's documentation; nothing from the window or from settings goes into them.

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
- `messages`: an array of `{ type: 'user' | 'assistant', message, ts }` `{ type: 'divider', text }` and `{ type: 'compact', text }` (the summary a compacted conversation continues from, shown folded). `message` is an Anthropic Messages-style object: `{ role, content }` where `content` is a string or an array of content blocks (`text`, `thinking`, `tool_use`, `tool_result`). Assistant messages may carry `model`, `id` and `usage`. Map your CLI's format to these blocks; the UI renders tool calls, diffs and todo lists from `tool_use` inputs.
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
| `liveInput` *(optional)* | `{ line(text, priority?) }`: the CLI reads messages while the turn runs. `line` gives one message as the CLI wants it on stdin (`priority` is `'now'` for Send now). The turn's `input` then goes in as the first such line and stdin stays open, so **Send faster** and **Send now** can send a queued message into the running reply, and a queued message goes in by itself once the reply has ended and only background tasks run. Prompter closes stdin once the reply has ended, nothing sent in is still to be taken up and no background task runs (the parser's `bgtasks` events); a user event with `pushed: true` says the CLI took a message up. |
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
| `delta` | `kind: 'start'` (new assistant message, optional `id`), `kind: 'text'` or `kind: 'thinking'` with `text`. Live streaming before the full message arrives. For the live token counter, optionally also `kind: 'usage'` with `output` (the exact output tokens of the current message so far) and `kind: 'tick'` with `chars` (output that isn't shown, such as tool input being written); without them the counter estimates from the streamed text. |
| `assistant` | `message`: the complete assistant message (content blocks as in `transcript`). Replaces streamed deltas. |
| `user` | `message`: a user message, typically carrying `tool_result` blocks. |
| `result` | End of the turn: `isError`, `result`, `cost`, `durationMs`, `subtype`, `usage`, `modelUsage`. |
| `tooloutput` | A shell command's output while it runs, before its `tool_result`: `tool` (the step's `tool_use` id) and `append` (what was printed since the last one) or `text` (all of it so far). The back end keeps the tail, passes it to the window and does not store it with the run's events. Emit it if your CLI reports output as it comes. If your CLI writes it to a file instead, implement `taskOutputFile` (below). |

The back end itself adds `ratelimit`, `error` (spawn failures and stderr on a non-zero exit) and `end` events, and for providers with `permissionPrompts` the pair `permission` (`id`, `tool`, `input`, `rule`, `scope?`: a tool call waits for the user's answer; `scope: 'session'` when "Always allow" lasts for the session instead of becoming a rule in the folder's settings) and `permission_result` (`id`, `behavior`, `always?`, `message?`). Skip sub-agent traffic (the Claude parser drops events with a `parent_tool_use_id`).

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
| `taskOutputFile(sessionId, taskId)` | `runs.js`, while a turn runs | The file the CLI writes a running shell command's output to, or `null` while there is none. Followed after a `task` event with `status: 'started'`, `kind: 'local_bash'` and `tool` (the step's `tool_use` id), and stopped at the task's end. See [`taskOutput.js`](../src/server/taskOutput.js). |
| `probeModel(id)` | `POST /api/models/probe` | Queue an access check. Must go through the user's own CLI. |
| `flags()` | `GET /api/flags` | CLI flags for the advanced options modal: `[{ flag, aliases, arg, description, takesValue, variadic, managed, blocked }]`. Flags with `blocked` are filtered out. |
| `capturedPrompts()` | `GET /api/prompts` | Captured system prompts, with a `label` each. |
| `plan(force)` | `GET /api/plan` | `{ billing: 'subscription' \| 'api' \| 'unknown', subscriptionType, limits: LimitWindow[], at }`. Each limit may carry `usdPerPercent`, the API-priced dollars that use 1% of it, calibrated from the user's own local history; leave it `null` until there is enough signal. `scopeMatch` names the model-id part a model-scoped window applies to. Must not make a model call. Cache it. |
| `authStatus()` | `GET /api/auth` | `{ text, json }` from the CLI's own status command. Never read credential files to work this out. |
| `readSettings()` | `GET /api/settings` | `{ path, text, json }` for the CLI's user settings file. |
| `saveSettings(obj)` | `POST /api/settings` | Write the whole file (keep a backup next to it), return the new text. |
| `setSettingKeys(set)` | `POST /api/settings` | Set dotted keys (`{ "permissions.defaultMode": "plan" }`), return the new text. Throw `SyntaxError` if the file isn't valid JSON. |

### Members for Settings, Providers

| Member | Called by | Meaning |
| --- | --- | --- |
| `status(force)` | `GET /api/providers/<id>/status` | API providers: `{ ok, error?, models, baseUrl, key }`, whether the endpoint answers with this key. CLI providers are checked with `detect()` and `authStatus()` instead. |
| `usage(force)` | `GET /api/usage` | What is left on the account: `{ limits: [...], at }`, or `null`. API presets with `admin` also read an optional admin / management key (a settings field of type `adminSecret`, stored by `config.js` in the `admin` slot; `ADMIN` in `compat/index.js`) for what an ordinary key can't see: spend (`{ spent: true, period: 'month', account: true }`), spending limits as windows, balances. A limit is a plan window (`{ label, percent, resetsAt, ... }`, the shape of `makeWindow` in `claude/limits.js`) or a balance (`{ label, amount, currency }`). API presets name a reader with `balance`, and an endpoint the user added is matched by host (see `BALANCES` and `balanceFor` in `compat/index.js`); Codex CLI asks its app-server (`codex/limits.js`). Windows from the provider's last reply replace older ones from here. A provider with no windows also gets a "Last 7 days" line from the stats (`spent: true`: cost at API prices, tokens, replies). Shown in the sidebar and kept in `state.usage`. |
| `onConfigChanged()` | `POST /api/providers/<id>` | The user changed this provider's settings: drop caches that depend on them. |

## API providers

[`compat/index.js`](../src/server/providers/compat/index.js) implements the interface once for every OpenAI-compatible endpoint. A preset is one entry in `PRESETS`:

```js
{ id: 'deepseek', name: 'DeepSeek', vendor: 'DeepSeek', baseUrl: 'https://api.deepseek.com',
  keyEnv: 'DEEPSEEK_API_KEY', keyUrl: 'https://platform.deepseek.com/api_keys',
  models: ['deepseek-chat', 'deepseek-reasoner'], echoReasoning: true, description: '...' }
```

- `keyEnv`: the environment variable used when no key is stored. `keyless: true` for local servers.
- `models`: shown only when the endpoint's own `GET /models` can't be read.
- `effort: true` when its models take `reasoning_effort`; `echoReasoning: true` when it wants the thinking text sent back during a tool loop.

Endpoints the user adds in Settings get the id `custom-<name>` and the same implementation.

A turn is one process of the built-in agent ([`src/server/agent/turn.js`](../src/server/agent/turn.js)), started the way a CLI would be: `buildTurn` returns the command (`prompter --agent-turn`, or `node turn.js` outside the desktop app), and the turn as JSON for stdin, API key included (so it is in neither the arguments nor the environment). The process writes UI events as JSON lines, so `createTurnParser` only parses them. What the agent does:

- Streams `POST <baseUrl>/chat/completions` and assembles text, thinking (`reasoning_content` or `reasoning`) and tool calls. Optional request fields a server rejects with HTTP 400 (`stream_options`, `reasoning_effort`, `tools`) are dropped and the request retried, each at most once.
- Runs its tools ([`agent/tools.js`](../src/server/agent/tools.js)): `Read`, `LS`, `Glob`, `Grep`, `Write`, `Edit`, `Bash`, named and shaped like Claude Code's so the chat view renders them the same way. The permission mode decides what is refused: `plan` reads only, `acceptEdits` also writes inside the session folder and runs shell commands (started in that folder; the folder rule binds the file tools, not the shell), `bypassPermissions` also writes anywhere. A turn built with `extras.noShell` (one `agent_run` started) has no `Bash` in any mode. Each reply is recorded with what it cost (`cost`, USD): the service's own figure when its `usage` has one, else the token counts at the model's prices, which come from the service's model list (Venice, OpenRouter) or a preset's table (`prices`: DeepSeek, by the time of day); `sessionCost` adds them up in the Claude provider's shape. A call the mode refuses is put to the user through the `approve` tool when the turn has it (`spec.approveTool`), and runs once if they allow it; "Always allow" becomes a `{ t: 'allow', rule }` record of the session. Otherwise it is answered with the reason.
- Connects to the MCP servers it was handed (Prompter's own) and offers their tools as `mcp__<server>__<tool>`.
- Appends every message to `<dataDir>/sessions/<providerId>/<sessionId>.jsonl` ([`agent/sessions.js`](../src/server/agent/sessions.js)) as it goes, in the shape the API takes back, so resuming is replaying the file. Old tool output is replaced by a stub when the request would outgrow the model's context window.
- Uses `AGENTS.md` (else `CLAUDE.md`) from the session folder as project instructions.

- Compacts the conversation: on the message `/compact` (optionally followed by what to keep in mind), and by itself at the start of a turn when the last reply used 80% of the model's context window. The model writes a summary; a `compact` record holds it, and what is sent from then on starts with it. The request is the conversation as it was sent before plus the instruction, so it reads the prompt cache.

Not there yet: images and a terminal view.

## Bridge turns

Some CLIs are driven over a JSON-RPC protocol on stdio instead of printing a stream: the Codex CLI's app-server (`codex app-server`) and the Gemini CLI's Agent Client Protocol mode (`gemini --acp`). Such a protocol asks things back while the turn runs (approvals, and for ACP possibly file reads or terminals), so the CLI is not the turn's process itself. A turn is a process of Prompter's own turn runner (`agentCommand`, as for the API providers) that runs a bridge ([`agent/bridge.js`](../src/server/agent/bridge.js)) between `runs.js` and the CLI:

- `buildTurn` returns `bridgeTurn(ctx.agentCommand, turn, ...)` from [`providers/cli.js`](../src/server/providers/cli.js). `turn` is `{ bridge: '<id>', label, command, cwd, text, ...}`: `command` is the CLI's own (`cli.commandFor(args)`); the rest is whatever the provider's bridge needs (session id, model, permission mode, instructions, MCP servers, `approveTool`). It goes to the turn process as its first stdin line (`liveInput.first`).
- The provider's bridge module (`providers/<id>/bridge.js`) exports `createSession({ spec, rpc, emit, ask, signal })` returning `{ run(), onNotification(method, params), onRequest(method, params), push(text, now), setMode?(mode), inputEnded(), id() }`, and `jsonrpcVersion: false` when the CLI leaves out the `"jsonrpc"` member (Codex). Register it in `BRIDGES` in `agent/bridge.js`.
- `ask(toolName, input)` asks the user through Prompter's approve tool (`{ allow, always, message }`, or `null` when there is nobody to ask); `emit` writes a UI event (the list above, `tooloutput` included); `signal` aborts on Stop.
- Later stdin lines are live input (`bridgeInputLine`, `bridgeModeLine`): set `liveInputLine` and `liveModeLine` on the provider so a turn picked up after a restart takes them too.
- `createTurnParser` returns `createBridgeParser(ownParser)`: a bridge turn's output starts with `{ type: 'bridge' }` and is passed through; anything else goes to the CLI's own parser, for CLIs too old for the protocol.

The bridges are tested against stand-ins that speak the protocols as the CLIs' sources describe them ([`test/fixtures`](../test/fixtures), [`test/bridges.test.js`](../test/bridges.test.js)).

