# Provider interface reference

A **provider** adapts one way of running a coding agent to Prompter's back end and UI. The interface is defined by JSDoc typedefs in [`src/server/providers/index.js`](../src/server/providers/index.js); this page explains each member and how the back end uses it.

There are two kinds:

- **CLI providers** (`kind: 'cli'`) drive an agent CLI the user installed and signed in to: [`claude/`](../src/server/providers/claude/) (Claude Code, a CLI that prints a stream), [`codex/`](../src/server/providers/codex/) and [`gemini/`](../src/server/providers/gemini/) (CLIs driven over JSON-RPC). None of them is the model for the others: each implements the interface by its own CLI's means. A CLI that speaks a JSON-RPC protocol on stdio (an app-server, the Agent Client Protocol) is best run through a bridge, as those two are: see [Bridge turns](#bridge-turns).
- **API providers** (`kind: 'api'`) talk to an OpenAI-compatible API with the user's own key, through Prompter's built-in agent. They are all one implementation, [`compat/`](../src/server/providers/compat/index.js), instantiated per preset; see [API providers](#api-providers).

Users turn providers on in **Settings, Providers**. At Prompter's first start every CLI provider whose CLI is installed is on (asked of each provider's `detect()`); with none installed, the first one in the registry is, so there is something to set up. No provider is on by name.

## Provider parity

Prompter is provider agnostic. Two rules follow from that:

- **A feature is built for every provider that can support it**, each by its own CLI's or API's means. A provider that cannot have a capability says why, in its `missing` map (`missing: { compact: 'Its ACP mode has no compress command.' }`), next to its `capabilities`. `/api/app` passes the reasons on, and `test/providers.test.js` fails for a capability that is neither there nor explained.
- **Shared code never asks which provider it has.** The server outside `src/server/providers/<id>/`, the window (`src/web`) and the desktop shell (`electron`) read `capabilities` and the data a provider supplies (its modes, commands, links, resume command, labels); they do not compare a provider id to a literal and do not require a file from inside a provider's folder. The same test fails when they do; its short allowlist names the few places that may (the bridge registry, the install catalog, one migration).

Where a control cannot apply to the current provider, the window hides it from a capability or from provider data, and a Prompter-wide setting that only some providers can apply says which, from their capabilities.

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
| `displayName` | `string` | Shown in the UI ("New session - runs your own `codex` CLI (Codex CLI)"). |
| `assistantName` | `string` | Input placeholder ("Message Codex..."), the browser pane's "Ask Codex about...". |
| `cliName` | `string \| null` | The command name, shown in the UI and used in "copy resume command". `null` for API providers. |
| `kind` | `'cli' \| 'api'` | Default `'cli'`. |
| `vendor`, `description` | `string` | Shown on the provider's card in Settings. |
| `permissionModes` | `PermissionMode[]` | The modes this provider offers in the message bar: `{ id, label, tiny, description, danger? }`. Every provider lists its own. Reuse the ids `plan`, `acceptEdits` and `bypassPermissions` where they fit (delegated agents are started with `plan` or `defaultPermissionMode`, and with `extras.noShell` set, which the built-in agent honours); `danger` makes the UI confirm before switching. A mode with id `''` and `settings: true` leaves the mode to the CLI's own settings (the catalog's `permissionMode` says what that is); `modelFlag` names a flag of the model's catalog entry the mode needs; `preferred` makes it the mode when nothing is picked and the settings leave it at Ask. |
| `defaultPermissionMode` | `string` | The mode used, and sent, when the user picked none. |
| `efforts` | `string[]` | Reasoning effort levels for the Effort control (capability `effort`). |
| `settingsFields` | `SettingsField[]` | Rows on the provider's card: `{ key, label, type: 'text' \| 'model' \| 'list' \| 'select' \| 'secret' \| 'adminSecret', placeholder?, help?, options? }`. A `select` lists `options` as `{ id, label }` pairs. The first is the default. Only listed IDs are accepted. Values are validated by the back end (`model` and `list` entries with `isValidModel`) and arrive in `ctx.config()`. `secret` is the API key field: it is stored by `config.js`, never in the settings. |
| `capabilities` | `Object<string, boolean>` | Feature flags, sent to the UI in `/api/app`. |
| `missing` | `Object<string, string>` | Why each capability it lacks is not there (see [Provider parity](#provider-parity)). |
| `resumeCommand` | `string` | The shell command that resumes a session in the CLI, with `{id}`: `codex resume {id}`. Absent: no "Copy resume command". |
| `links` | `{ id, label, url }[]` | Its web pages (https only): `docs` (Help menu), `usage` (plan usage menu), `site` (account menu). |
| `authCommands` | `Object<string, string[]>` | The arguments of its sign-in commands (`{ login: ['login'], logout: ['logout'] }`), for labels. `buildTerminal` runs them. |
| `runOptions` | `string[]` | Options of the Advanced options window its turns take; the window shows a section for each one listed. `env` and `extraFlags` (checked by [`runOptions.js`](../src/server/providers/runOptions.js) before `buildTurn`, dropped for a provider that does not list them), `fallbackModel`, `agent`, `outputStyle`, `maxBudgetUsd`, `maxSteps` (model calls per reply), `requestFields` (JSON added to every API request). The provider validates the ones that are not checked there. |
| `blockedEnv` | `string[]` | Environment variable names the user's Advanced options may not set for this provider, because Prompter sets them itself or they would point the CLI at other files (Codex CLI: `CODEX_HOME`; Gemini CLI: `GEMINI_SYSTEM_MD`, ...). |
| `permissionRules(cwd)`, `removePermissionRule(cwd, rule)` | | For a provider whose agent keeps "Always allow" rules per folder itself: the folder's rules (`[{ toolName, ruleContent? }]`) and taking one back (`GET` / `POST /api/rules`). The window lists them under the permission mode. |
| `purePreview` | `boolean` | Its `buildTurn` keeps nothing (no remembered choices), so the command preview (`POST /api/preview`, `extras.preview`) may pass it every option; without it the preview leaves the instructions out. |
| `permissionRuleFile` | `string` | Where its CLI writes an "Always allow" rule (`.claude/settings.local.json`), for the permission card's text. |
| `mcpAddCommand(name, line)` | `=> string` | The line that registers an MCP server with its CLI, shown in Settings for MCP clients outside Prompter. |
| `settingsEditor` | `Object` | With `settingsFile`: controls for keys of the file, `{ fileName, backupNote, fields: [{ key, label, kind: 'model' \| 'permissionMode' \| 'outputStyle' \| 'boolean' \| 'options', options?, aliases? }] }`. |
| `promptSources`, `ownPromptNote`, `instructionsNote` | | Names for the Instructions picker: where captured prompts and sessions come from (`{ <entrypoint>: { name, origin, note?, pick?, own? } }`), what its own prompt is, and what it does with instructions when they are not simply its system prompt. |
| `modelIdPattern` | `string` | A regular expression with the named groups `family`, `major`, `minor`, `long` that reads its model IDs, for naming a reply's exact model. |
| `terminalCommands` | `Object<string, string>` | A command it has only in its terminal UI, under its own name: `{ compact: '/compress' }`. |
| `statsSource`, `priceTable()` | | For the lifetime stats: its folder in a user's home and the chats there (`{ dir, chats(home), own?(home) }`; `file` of a chat is passed to `sessionCost` / `sessionStats` as the handle), and its price list (USD per million tokens by model). |
| `paths()` *(optional)* | `() => Object` | Paths shown in the UI, e.g. `{ configDir, settingsFile, settingsBackup }`. Not in the JSDoc typedef yet; `/api/app` calls it when present. |

### Capability flags

What each provider has (from the providers' `capabilities`; `CAPABILITIES` in [`providers/index.js`](../src/server/providers/index.js) is the list of flags). A "no" comes with the reason from that provider's `missing` map; for the API providers a flag can differ per service. The table is generated from the code: regenerate it when a capability changes.

| Flag | Feature | Claude Code | Codex CLI | Gemini CLI | API providers |
| --- | --- | --- | --- | --- | --- |
| `terminal` | Terminal view running the interactive CLI | yes | yes | yes | no: No CLI to open: the agent is Prompter's own and works in the chat. |
| `models` | Model picker | yes | yes | yes | yes |
| `modelProbe` | Per-model access checks | yes | no: The CLI lists the models the account can use itself (model/list); there is nothing to try out one by one. | no: Each turn's session lists the models the account can pick (ACP session/new), so there is nothing to try out one by one. | no: Nothing to probe: the service's model list is what the key can use, and a model that fails is marked. |
| `costs` | Cost of a chat at API prices | yes | yes | yes | yes: OpenAI, DeepSeek, OpenRouter, Venice, Google AI Studio, xAI, Mistral, Groq. No: Ollama, LM Studio, added endpoints: The endpoint states no prices. Type them in its Prices setting. |
| `contextUsage` | Context breakdown by category | yes | yes | yes | yes |
| `rateLimits` | Plan usage from each reply | yes | yes | no: ACP reports token counts only; the quota its terminal /stats shows is not given to other programs. | yes: OpenAI, Venice, Groq. No: DeepSeek, Ollama, OpenRouter, Google AI Studio, xAI, Mistral, LM Studio, added endpoints: The service sends no rate-limit headers with its replies. |
| `planLimits` | Plan windows with cost per percent | yes | yes | no: The CLI gives no plan windows to other programs (see rateLimits), so there is nothing to measure a reply against. | no: Billed per token: there is no plan with windows. Balance and spend are in the usage menu. |
| `instructions` | System prompt choice with captured prompts | yes | yes | no: The CLI records no system prompt in its session files, so there are none to capture; it has `customInstructions` instead. | no: Has `customInstructions` and `instructionSets` instead: this is the picker with a CLI's captured prompts. |
| `capturedPrompts` | Captured system prompts | yes | yes | no: The CLI records no system prompt in its session files. | no: There is no CLI whose own prompt could be captured. |
| `customInstructions` | Custom system prompt without captured prompts | no: Has the fuller `instructions`: the CLI takes a system prompt, and its own prompts are captured. | no: Has the fuller `instructions`: custom text and extra instructions go in as developer instructions, and its base prompts are captured. | yes | yes |
| `instructionSets` | Prompter's instruction sets | yes | yes | yes | yes |
| `settingsFile` | Editor for the CLI's settings file | yes | yes | yes | no: No settings file: its settings are all in Settings, Providers. |
| `auth` | Account view, sign in and out | yes | yes | yes | no: Works with an API key: there is no account to sign in to. |
| `apiKey` | API key in Settings | no: Signs in through the claude CLI; Prompter never holds its credentials. | no: Signs in through the codex CLI (`codex login`, with a ChatGPT account or an API key); Prompter never holds its credentials. | no: Signs in inside the gemini CLI (or with GEMINI_API_KEY in its environment); Prompter never holds its credentials. | yes |
| `advancedFlags` | The CLI's flag list in Advanced options | yes | yes | yes | no: No CLI, so no flags. Advanced options has its run options instead (`runOptions`). |
| `effort` | Reasoning effort | yes | yes | yes | yes: OpenAI, DeepSeek, Ollama, OpenRouter, Venice, Google AI Studio, xAI, Mistral, Groq, added endpoints. No: LM Studio: LM Studio's chat completions list no reasoning effort field. |
| `fastMode` | Fast mode | yes | yes | no: The CLI has no speed tier for a Google account or a Gemini API key (only a Vertex AI request-type setting). | yes: OpenAI, Google AI Studio. No: DeepSeek, Ollama, OpenRouter, Venice, xAI, Mistral, Groq, LM Studio, added endpoints: The service documents no faster tier anybody can turn on for chat completions. |
| `permissionModes` | Permission modes | yes | yes | yes | yes |
| `permissionPrompts` | Permission prompts in the chat | yes | yes | yes | yes |
| `folderTrust` | Trusting a folder before the terminal opens | yes | yes | yes | no: Nothing to trust up front: the agent is bounded by the session folder and its permission mode. |
| `rename` | Session names in the provider's own record | yes | yes | yes | yes |
| `trash` | Deleting sessions to the trash | yes | yes | yes | yes |
| `restore` | Restoring deleted sessions | yes | yes | yes | yes |
| `fork` | Forking a session | yes | yes | yes | yes |
| `export` | Exporting a session | yes | yes | yes | yes |
| `mcp` | Prompter's built-in tools | yes | yes | yes | yes |
| `compact` | Compacting a conversation | yes | yes | no: Its ACP mode has no compress command: /compress exists only in its terminal UI, and the CLI compresses by itself when the context fills. | yes |
| `thinkingSummaries` | Thinking text setting | yes | yes | yes | yes |
| `subagentText` | Sub-agents' work in the chat | yes | yes | yes | yes |
| `promptSuggestions` | Suggested next message | yes | yes | no: ACP cannot ask the model anything outside the conversation: a prompt becomes part of the session, and a session cannot be forked there. | yes |
| `agentMessages` | Messaging a running sub-agent | yes | yes | no: A sub-agent runs inside one tool call of the turn; the CLI has no way to send it a message while it runs. | yes |

The members behind each flag:

| Flag | Feature | Provider members behind it |
| --- | --- | --- |
| `terminal` | Terminal view running the interactive CLI | `buildTerminal` |
| `models` | Model picker | `catalog`, `listModels`, `isValidModel`; `markModelUnavailable` where the provider keeps that record itself (Prompter keeps it otherwise, [`modelMarks.js`](../src/server/modelMarks.js)) |
| `modelProbe` | Per-model access checks | `probeModel` |
| `costs` | API-equivalent cost display | `transcript().cost`, `sessionCost` |
| `contextUsage` | The context breakdown by category in the context menu | `sessionUsage`. The ring itself and "X of Y tokens" need only `contextTokens` and `contextWindow` in `sessionMeta`, for every provider |
| `rateLimits` | Plan usage bars | `rateLimit` from the turn parser (a bridge emits `{ type: 'ratelimits', windows }`), `sessionUsage`, or `usage`. Kept per provider (`state.rateLimits[id]`, see `limitsStore.js`), so one provider's figures never replace another's |
| `planLimits` | Plan usage from the provider, and the cold-cache warning as "~X% of your limit" | `plan` |
| `instructions` | Instruction sets / system prompt choice | `buildTurn` options |
| `capturedPrompts` | Captured system prompts | `capturedPrompts`, `sessionPrompt` |
| `settingsFile` | Editor for the CLI's settings file in the provider's card | `readSettings`, `saveSettings`, `setSettingKeys`, `settingsEditor` |
| `auth` | Account, sign in / out | `authStatus`, `buildTerminal` kinds `login` / `logout` |
| `advancedFlags` | A control per CLI flag in Advanced options (every provider has the window, with the sections its `runOptions` name) | `flags` |
| `effort`, `fastMode`, `permissionModes` | Message-bar controls. Fast mode is offered per model: one whose catalog entry has `supportsFastMode`, or whose `pricing` in the model list has `fast` | `buildTurn` / `buildTerminal` options, `catalog`, `listModels` |
| `folderTrust` | Auto-trusting a folder before opening the CLI there | `trustFolder` |
| `rename`, `trash` | Sidebar actions | `renameSession` (its own rename record; without it Prompter keeps the name, so Rename works for every provider), `trashSession` |
| `thinkingSummaries`, `subagentText`, `promptSuggestions` | The Settings choices Thinking text, Subagents and Suggested reply | `buildTurn` options of the same names (sent to every provider) |
| `agentMessages` | Messaging a running sub-agent from its row | The window sends the message through the session, wrapped in a note that names the agent (its `task` id). Claude Code's main agent passes it on with its SendMessage tool; the built-in agent's turn hands it to the running sub-agent itself |
| `mcp` | Prompter's built-in MCP server ([MCP.md](MCP.md)) is added to every agent process | `buildTurn(opts, extras)` and `buildTerminal({ ..., mcpServers })` receive `mcpServers` and pass it to the CLI |
| `permissionPrompts` | Chat turns ask the user before a tool call the CLI would prompt for, with a card in the reply ([MCP.md](MCP.md#permission-prompts-approve)). Needs `mcp`. Claude Code has it (the CLI calls the tool), Codex CLI and Gemini CLI (their bridges call it for each approval request of the CLI), and the API providers (the built-in agent calls it for what its mode refuses) | `buildTurn`'s `extras.permissionPromptTool`: the MCP tool name (`mcp__prompter__approve`) to hand to the CLI as its permission prompt tool. The tool gets `{ tool_name, input, scope? }` and answers with `{ behavior: 'allow', updatedInput }` / `{ behavior: 'deny', message }` JSON |
| `compact` | A session is compacted by sending it the message `/compact`; how is the provider's business. Claude Code: the CLI's own command. Codex CLI: the bridge calls `thread/compact/start`. API providers: the built-in agent asks the model for a summary and continues from it (a `compact` record). Gemini CLI does not have it: its ACP mode has no compress command (it has `terminalCommands: { compact: '/compress' }` instead, which the window types into the Terminal view). Idle sessions are then compacted before their prompt cache expires ([`autocompact.js`](../src/server/autocompact.js)), which needs `lastApiAt`, `cacheTtlMs` and `contextTokens` in `sessionMeta`: a provider gives `cacheTtlMs` only where the lifetime is known (Claude Code from the transcript, Codex CLI an estimated 30 minutes for OpenAI models only with a confirmed API key, API providers from the preset's `cacheMinutes` or the user's Cache lifetime setting) | `buildTurn` / the bridge, `sessionMeta` |
| `extras.compactAtTokens` | The size the user lets a conversation reach before the provider compacts it by itself (Settings > Compact at; absent = the model's limit). Claude Code: `--autocompact=<tokens>` (1M when absent, which the CLI caps at the model's window; left alone it picks 400k for the 1M models). Codex CLI: `-c model_auto_compact_token_limit=<tokens>` (nothing when absent: the CLI's own 90% of the window, which also caps a larger value). Gemini CLI: `model.compressionThreshold` in the run's settings layer, the size as a fraction of the model's window, 0.9 at most and when absent (the CLI's own default is 0.5). API providers: the built-in agent compacts at the size, and at 80% of the window at the latest. A value the user set in the CLI's own settings or in the run's options stays. |
| `instructionSets` | Prompter's own instruction sets ([`src/server/instructions`](../src/server/instructions/index.js)) and Custom text in the Instructions picker | `buildTurn` / `buildTerminal` option `instructions`: `{ mode: 'set', id }` or `{ mode: 'custom', text }`; `instructions.resolve(opts.instructions, { cwd, provider, model })` returns the text to pass on (or `null` for the provider's own prompt). A CLI that takes a system prompt per run and does not keep it with the session remembers the choice itself (see `gemini/index.js` and `TurnSpec.onSession`). |
| `customInstructions` | A custom system prompt and extra instructions, without captured prompts (the built-in agent) | `buildTurn` options `instructions`, `appendSystemPrompt` |
| `apiKey` | The provider takes an API key in Settings | a `secret` entry in `settingsFields` |

The UI shows a control only when its flag is set, so a provider without a flag simply doesn't have that feature: no Effort row, no Instructions section, no Terminal view, no plan bars.

## `Provider`: required members

### `detect() => Promise<{ installed, path?, version?, error? }>`

Is the CLI installed? Served at `GET /api/provider/detect`. Resolve, don't reject: report problems in `error`. Look the binary up on `PATH`, honour an override variable (`CODEX_BIN`, `CLAUDE_BIN`), and on Windows handle `.exe` and npm `.cmd` shims ([`providers/cli.js`](../src/server/providers/cli.js) `createCli` does all of it; the lookup itself is [`providers/bin.js`](../src/server/providers/bin.js)).

When the CLI is missing, the provider's card offers to install it if `TOOLS` in [`src/server/install.js`](../src/server/install.js) has an entry under the provider's id: the command name and, per platform, the install commands (the vendor's own installer, or a package manager). Add one for a new CLI. Commands there must be fixed strings from the vendor's documentation; nothing from the window or from settings goes into them.

### `isValidSessionId(id) => boolean`

Strict validation of a session id. Route handlers call it before using an id from a URL or request body (session reads and actions, chat turns, terminals), so it is a security boundary: reject anything that could be a path or a flag.

### `listSessions(limit) => Object[]`

For providers with account-dependent expiry, await `prepareSessionMeta()` before showing session metadata or checking for idle compaction. Codex checks `codex login status` once per minute on demand and clears the result on login or logout.

Session metadata, newest first, at most `limit`. Each item is what `sessionMeta` returns. The back end adds `running`, `pinned`, `archived` and `provider` before sending the list to the UI. This runs on every sidebar refresh, so cache per file (the Claude provider caches by mtime and size).

### `findSession(id) => handle | null`

Locates a session. Routes call `isValidSessionId` first, but validate here too and return `null` for anything invalid (the Claude provider checks its id pattern before touching the file system). The handle is opaque to the back end (the Claude provider uses the transcript's file path) and is passed back to the other session methods.

### `sessionMeta(handle) => Object`

At least `{ id, cwd, title, mtime }`. Also, where the provider knows them: `model`, `contextTokens` and `contextWindow` (the context ring), `lastApiAt` and `cacheTtlMs` (the cache countdown and warning: only where the lifetime is known), `entrypoint`, `size`, `empty`. `cwd` is used for "open folder", new terminals and resumes.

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
| `model`, `effort`, `fast`, `permissionMode` | Message-bar options. |
| `outputStyle`, `agent`, `fallbackModel`, `maxBudgetUsd`, `maxSteps`, `requestFields` | Advanced options, sent to a provider that lists them in `runOptions`. `fallbackModel` is a comma-separated list; `requestFields` is JSON text. |
| `thinkingSummaries`, `subagentText`, `promptSuggestions` | Prompter's own settings (booleans), sent to every provider: apply the ones your CLI can and set the capability of the same name. |
| `instructions`, `appendSystemPrompt` | Instruction set and extra instructions. |
| `extraFlags`, `env` | Free-form CLI flags (`[{ flag, value }]`) and environment variables from the advanced options, for a provider that lists them in `runOptions`. They arrive checked (flag names only; no variable that changes how the process is loaded: `runOptions.js`); decide yourself which flags you pass on. |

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
| `commands` | Slash commands the CLI runs in a chat turn: names, or `{ name, description, argumentHint }`. Kept per provider (`GET /api/commands?provider=`); a bridge emits `{ type: 'commands', commands }`. Once known, the provider's other catalog commands count as terminal-only. |
| `rateLimit` | Plan usage: `{ windows: LimitWindow[], source }`, every `percent` on a 0..100 scale (convert fractions yourself; never mix scales in one field). Stored per provider (`state.rateLimits[id]`) and shown in the sidebar. `LimitWindow` is documented in `src/server/providers/index.js`. A window with `rate: true` is a request-rate limit (an API's per-minute headers): it is shown beside the provider's balance, spend and other windows instead of replacing them, and dropped once its `resetsAt` has passed. |

UI events:

| Event | Fields |
| --- | --- |
| `init` | `sessionId`, `model`, `cwd`, `permissionMode`, `fastMode`, `fastDisabled`, `outputStyle` (all optional except `sessionId`). |
| `delta` | `kind: 'start'` (new assistant message, optional `id`), `kind: 'text'` or `kind: 'thinking'` with `text`. Live streaming before the full message arrives. For the live token counter, optionally also `kind: 'usage'` with `output` (the exact output tokens of the current message so far) and `kind: 'tick'` with `chars` (output that isn't shown, such as tool input being written); without them the counter estimates from the streamed text. |
| `assistant` | `message`: the complete assistant message (content blocks as in `transcript`). Replaces streamed deltas. |
| `user` | `message`: a user message, typically carrying `tool_result` blocks. |
| `result` | End of the turn: `isError`, `result`, `cost`, `durationMs`, `subtype`, `usage`, `modelUsage`. |
| `tooloutput` | A shell command's output while it runs, before its `tool_result`: `tool` (the step's `tool_use` id) and `append` (what was printed since the last one) or `text` (all of it so far). The back end keeps the tail, passes it to the window and does not store it with the run's events. Emit it if your CLI reports output as it comes. If your CLI writes it to a file instead, implement `taskOutputFile` (below). |

The back end itself adds `ratelimit`, `error` (spawn failures and stderr on a non-zero exit) and `end` events, and for providers with `permissionPrompts` the pair `permission` (`id`, `tool`, `input`, `rule`, `scope?`: a tool call waits for the user's answer; `scope: 'session'` when "Always allow" lasts for the session instead of becoming a rule in the folder's settings) and `permission_result` (`id`, `behavior`, `always?`, `message?`). `scope: 'folder'` likewise when the caller keeps it for the folder. A sub-agent's messages go out as `sub` events (`parent`: the `tool_use` id of the step that started it, `message`), which the chat shows inside that step. Sub-agents and background commands are also tasks: `task` events (`id`, `status`: `started`, `progress`, then `completed` / `failed` / `stopped` / `killed`; `tool`: the step's `tool_use` id; `kind`: `local_agent`, `local_bash` or `local_workflow`; `description`, `tools`, `tokens`), which make the agent rows above the message box, and `bgtasks` (`count`: background tasks still running, which keeps the turn's input open). A `permission` event whose tool is `ExitPlanMode` (input `{ plan }`) is drawn as a plan to approve; when it is allowed, the window moves the chat from the mode `plan` to `acceptEdits` (where the provider lists that mode) and tells the running turn.

## `Provider`: optional members

Leave out what your CLI can't do and set the matching capability to `false`. A route whose member is missing answers HTTP 501 (`not supported by <displayName>`).

| Member | Called by | Meaning |
| --- | --- | --- |
| `sessionCost(h)` | `GET /api/session/<id>/cost` | `{ total, main, subagents, subagentFiles, byModel, unpriced, perReply }`, API-equivalent USD. |
| `sessionPrompt(h)` | `GET /api/session/<id>/prompt` | The system prompt the session used: `{ version, timestamp, blocks, tools }`, or `null`. |
| `sessionUsage(h, id, { refresh })` | `GET /api/session/<id>/usage` | `{ data: { context, usage }, rateLimit? }`: the context by category (`context: { totalTokens, maxTokens, percentage, categories, note? }`) and, where it has one, plan usage. Not called while the session is busy. Without it the route answers from `sessionMeta` (`contextTokens`, `contextWindow`). |
| `sessionStats(h)` | lifetime stats | `{ byModel, byDay }`: a chat's tokens per model, for a provider without `sessionCost` (which is used when there). |
| `renameSession(h, id, title)` | `POST /api/session/<id>/rename` | May be async (a CLI that is asked over its protocol). Title is already trimmed to 200 characters. For a CLI with a rename record of its own, so the CLI shows the name too. Without it Prompter keeps the name ([`titles.js`](../src/server/titles.js)) and puts it on the session list and metadata. |
| `autoTitle(h, id)` | `runs.js`, after a turn | Give a session nobody named a short generated name. Record it yourself, or (without `renameSession`) return it and Prompter keeps it; a name the user gives wins. |
| `trashSession(h)` | `POST /api/session/<id>/trash` | Move the transcript to `<dataDir>/trash/<providerId>/...` and return the new path. Don't delete. |
| `restoreSession(id, from, to)` | `POST /api/session/<id>/restore` | Undo `trashSession`: `from` is the trashed path, `to` the original one. Check both are yours. |
| `forkSession(h, { atUuid?, title? })` | `POST /api/session/<id>/fork` | Copy a session, optionally only up to one message; returns `{ sessionId }`. May be async. |
| `exportSession(h, format)`, `sessionFile(h)` | `GET /api/session/<id>/export`, `/file` | The session as Markdown or JSONL (`{ text, type, ext }`; [`exportMarkdown.js`](../src/server/providers/exportMarkdown.js) writes the Markdown from `transcript`), and the transcript's path for "show in folder". |
| `buildTerminal({ kind, sessionId, cwd, opts, mcpServers })` | `POST /api/term` | Spec for the interactive CLI in a pseudo-terminal: `{ command, env, displayArgs, authChange?, cleanup? }`. `mcpServers` as in `buildTurn`'s `extras` (only for the agent itself, never for auth kinds). `kind` is `null` for the agent itself (the window's kind `agent`; resume `sessionId` if given) or an auth command (`login`, `logout`, `status`); throw on unknown kinds. Set `authChange: true` for login / logout. |
| `trustFolder(dir)` | `POST /api/term` | Mark a folder trusted before opening the interactive CLI there, when the user enabled auto-trust. Receives a real path. Claude Code, Codex CLI and Gemini CLI each write their own CLI's trust record. |
| `scrubShellEnv(env)` | `POST /api/term` (shell tabs) | Remove variables that would confuse your CLI when the user types it in a plain shell. Called for every provider. |
| `onAuthChanged()` | Terminal exit | A login / logout terminal finished: refresh account-dependent caches. |
| `catalog(force)` | Server start, `GET /api/catalog` | CLI and account info for the UI. `models`, `permissionModes`, `permissionMode`, `efforts`, `version`, and `commands`: the slash commands that make sense for this provider, `[{ name, description, argumentHint, terminal?, conversation? }]` (`terminal`: only in the CLI's terminal UI, so Prompter opens the Terminal view for it; `conversation`: it changes the conversation, so it waits for a running reply). The slash menu shows these and Prompter's own. Optional: `outputStyles`, `agents`, `subscriptionType`, `spinnerVerbs` (`{ mode: 'append' \| 'replace', verbs }`), `cacheWriteRatio`, an `accountKey` (a one-way hash used only to notice an account switch; no email is kept). Cache it. |
| `listModels({ recheck, probe })` | `GET /api/models` | Model picker list. |
| `isValidModel(id)` | `POST /api/models/mark`, `/probe` | Strict model id validation. |
| `markModelUnavailable(id, error)` | `POST /api/models/mark` | A reply failed because the model isn't available to this account. Optional: Prompter keeps the mark itself for a provider without it and puts it on the model list as `status`. |
| `taskOutputFile(sessionId, taskId)` | `runs.js`, while a turn runs | The file the CLI writes a running shell command's output to, or `null` while there is none. Followed after a `task` event with `status: 'started'`, `kind: 'local_bash'` and `tool` (the step's `tool_use` id), and stopped at the task's end. See [`taskOutput.js`](../src/server/taskOutput.js). |
| `probeModel(id)` | `POST /api/models/probe` | Queue an access check. Must go through the user's own CLI. |
| `flags()` | `GET /api/flags` | CLI flags for the advanced options modal: `[{ flag, aliases, arg, description, takesValue, variadic, managed, blocked, ui? }]`. Flags with `blocked` are filtered out. `ui` says how a flag is presented (`{ sec, type, label, hint, ph, options }`). A CLI without such a list takes extra flags as typed (`runOptions: ['extraFlags']`). |
| `saveSettingsText(text)` | `POST /api/settings` with `text` | For a settings file that is not JSON (Codex CLI's `config.toml`): writes the text as it is, with a backup next to the file, and returns the new text. The provider says so with `settingsEditor: { format: 'text' }`. |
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
| `usage(force)` | `GET /api/usage` | What is left on the account: `{ limits: [...], at }`, or `null`. API presets with `admin` also read an optional admin / management key (a settings field of type `adminSecret`, stored by `config.js` in the `admin` slot; `ADMIN` in `compat/index.js`) for what an ordinary key can't see: spend (`{ spent: true, period: 'month', account: true }`), spending limits as windows, balances. A limit is a plan window (`{ label, percent, resetsAt, ... }`, the shape of `makeWindow` in [`providers/limitWindow.js`](../src/server/providers/limitWindow.js)) or a balance (`{ label, amount, currency }`). API presets name a reader with `balance`, and an endpoint the user added is matched by host (see `BALANCES` and `balanceFor` in `compat/index.js`); Codex CLI asks its app-server (`codex/limits.js`). Windows from the provider's last reply replace older ones from here. A provider with no windows also gets a "Last 7 days" line from the stats (`spent: true`: cost at API prices, tokens, replies). Shown in the sidebar and kept in `state.usage`. |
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
- `effort: true` when its chat completions take `reasoning_effort` (a preset without it says why in `effortNote`); `echoReasoning: true` when it wants the thinking text sent back during a tool loop.
- `prices`: a key of `PRICES`, the table of a service whose model list states no prices. Every table is taken from the vendor's pricing page, with the page and the date in a comment; a model that is not in it stays unpriced. An entry may have prices for other tiers (`fast`, `flex`), for long prompts (`long: { from, ... }`) or a prompt size past which nothing is known (`maxInput`). The user can type prices for any endpoint (the settings field `prices`).
- By host rather than by preset, so that an endpoint the user added for the same service gets them too: the account balance (`BALANCE_HOSTS`), how the prompt cache is asked for (`cacheStyle`) and the service's own web search (`SEARCH_HOSTS`). By preset: `LIMIT_HEADERS` (replies carry rate-limit headers, with the period each covers) and `FAST_TIER` (the `service_tier` that is its Fast mode).

Endpoints the user adds in Settings get the id `custom-<name>` and the same implementation.

A turn is one process of the built-in agent ([`src/server/agent/turn.js`](../src/server/agent/turn.js)), started the way a CLI would be: `buildTurn` returns the command (`prompter --agent-turn`, or `node turn.js` outside the desktop app), and the turn as JSON for stdin, API key included (so it is in neither the arguments nor the environment). The process writes UI events as JSON lines, so `createTurnParser` only parses them. What the agent does:

- Streams `POST <baseUrl>/chat/completions` and assembles text, thinking (`reasoning_content` or `reasoning`) and tool calls. Optional request fields a server rejects with HTTP 400 (`stream_options`, `reasoning_effort`, `tools`) are dropped and the request retried, each at most once.
- Runs its tools ([`agent/tools.js`](../src/server/agent/tools.js)): `Read`, `LS`, `Glob`, `Grep`, `Write`, `Edit`, `Bash` and more (below), named and shaped like Claude Code's so the chat view renders them the same way. The permission mode decides what is refused: `plan` reads only, `acceptEdits` also writes inside the session folder and runs shell commands (started in that folder; the folder rule binds the file tools, not the shell), `bypassPermissions` also writes anywhere. A turn built with `extras.noShell` (one `agent_run` started) has no `Bash` in any mode. Each reply is recorded with what it cost (`cost`, USD): the service's own figure when its `usage` has one, else the token counts at the model's prices, which come from the service's model list (Venice, OpenRouter) or a preset's table (`prices`; DeepSeek's by the time of day); `sessionCost` adds them up in the shape every provider's has. A call the mode refuses is put to the user through the `approve` tool when the turn has it (`spec.approveTool`), and runs once if they allow it; "Always allow" is kept for the folder (below), or as a `{ t: 'allow', rule }` record of the session when the turn has no rules file. Otherwise it is answered with the reason.
- Connects to the MCP servers it was handed (Prompter's own) and offers their tools as `mcp__<server>__<tool>`.
- Appends every message to `<dataDir>/sessions/<providerId>/<sessionId>.jsonl` ([`agent/sessions.js`](../src/server/agent/sessions.js)) as it goes, in the shape the API takes back, so resuming is replaying the file. Old tool output is replaced by a stub when the request would outgrow the model's context window.
- Uses `AGENTS.md` (else `CLAUDE.md`) from the session folder as project instructions.

- Compacts the conversation: on the message `/compact` (optionally followed by what to keep in mind), and by itself, at the start of a reply or between its steps, when the last reply used 80% of the model's context window. The model writes a summary; a `compact` record holds it, and what is sent from then on starts with it. The request is the conversation as it was sent before plus the instruction, so it reads the prompt cache.

- Takes live input: the turn is the first line on stdin (`liveInput.first`, API key included), and stdin stays open for the same lines a bridge turn takes (`bridgeInputLine`, `bridgeModeLine`). A message sent into the running turn becomes the next user message after the tool results of the step in progress (a `user` event with `pushed: true`); **Send now** also cuts short what the model is writing, and what it had written stays as its message. A mode change applies to the calls after it. The process ends when the reply has ended and stdin is closed, or nothing came for a moment after the reply (a message not taken up goes back to the queue).
- Opens the attachments a session's messages name, and nothing else of Prompter's data dir: `denyDirs` stays the whole data dir, and the turn exempts the single files (by real path, inside `<dataDir>/attachments`) that the `<attachments>` blocks of the session's user messages list.
- Sends images as images: a message's image attachments as `image_url` parts (data URLs) of the user message; an image `Read` returns, or an MCP tool (a screenshot, saved beside the attachments), in a user-role message after that step's tool results, since a tool result is text in this API. The transcript keeps paths (`images` on the record), never the bytes. Images are sent again with every request while they are among the newest 8 of the conversation; older ones leave four at a time (so the prompt cache breaks once per batch, not per image) with a note that the file can be read again, and a compaction drops them all. An endpoint that answers 400 to image content is asked again without (a note in the reply, and a `cap` record so the session does not try again with that model); a model list that says a model takes no images (OpenRouter's `input_modalities`) is believed.
- Has, beside the file tools: `MultiEdit`, `NotebookEdit` (one cell of an `.ipynb`: replace, insert, delete; under the limits of `Edit`), `WebFetch` (asks first in Read only and for an agent another agent started), `TodoWrite` (the chat's todo list), `AskUserQuestion` (the question card, through the approve tool; offered only when the turn has one), `Agent`, and background commands (`Bash` with `run_in_background`, `BashOutput`, `KillShell`: `task` and `bgtasks` events, the end told to the model as a `<task-notification>` message).
- Background commands live as long as the turn's process, as a CLI's do: Prompter keeps the turn's input open while `bgtasks` says one runs, the pipe outlives a restart of Prompter, and Stop ends them. They are not handed to Prompter's server, so a turn started without live input (all of stdin at once) has none. Moving them to the server would take a task registry there that owns the processes (start, output file, stop, limits per session), a way for the turn to start one through its MCP grant, and waking the session with the result when no turn runs (as `wake_when_done` does); `runs.js` and `taskOutput.js` would then follow those tasks instead of the turn's events.
- Presents a plan before changing things in Read only (`ExitPlanMode`, input `{ plan }`, offered when the turn has the approve tool): the plan goes to the user through that tool. Approved, the turn switches itself to Edit files and carries on (the window moves the chat's mode along); rejected, it stays in Read only with the user's reason.
- Searches the web (`WebSearch`, input `{ query, allowed_domains?, blocked_domains? }`) where the service has a search of its own that the user's key can call (`spec.search`, from `SEARCH_HOSTS`): one more request to the same service, whose answer and sources are the tool's result, and whose cost is recorded (an `aux` record). OpenRouter (the `web` plugin), Venice (`venice_parameters.enable_web_search`), OpenAI (its search model on chat completions), DeepSeek (`deepseek_web_search`), Groq (`browser_search` on its gpt-oss models), xAI (`web_search` on `/v1/responses`), Mistral (`web_search` on `/v1/conversations`) and Google AI Studio (grounding on the native `generateContent`). It sends the query out, so Read only and an agent another agent started ask first. Ollama and LM Studio have no search for the local server's key, and an endpoint nobody knows has none; the tool is not offered there.
- Runs sub-agents (`Agent`): a conversation of its own with the same system prompt, tools (without `Agent`, `AskUserQuestion` and `ExitPlanMode`), mode and rules as the turn, so it can do nothing the turn could not. Several in one reply run at the same time. Their messages are `sub` events (`parent`: the Agent call's id) and `sub` records in the transcript, which a saved session shows again inside the step; they are never sent back to the model, and their cost is `subagents` in `sessionCost`. Each is a task (`task` events, kind `local_agent`), and a message the user writes in its row is routed to it while it runs, as its next user message after the step in progress (the turn recognises the window's wrapping of such a message; for one whose agent has ended, the session's agent gets it, said so).
- Obeys Prompter's settings: with Thinking text on Hide (`thinkingSummaries: false`) the thinking is neither streamed nor kept, with Subagents on Result only (`subagentText: false`) a sub-agent's messages are neither shown nor kept (what they cost still is: `aux` records of kind `sub`), and Suggested reply off sends no suggestion request.
- Takes the Advanced options it lists in `runOptions`: `env` (variables for the commands `Bash` runs, never for the turn's own process), `fallbackModel` (when the model answers that it is overloaded, busy or gone, the reply goes on with the next one, at that model's price, with a note), `maxBudgetUsd` (the reply ends once its calls have cost that much; without a price the note says the cap cannot apply), `maxSteps`, and `requestFields` (a JSON object merged into every request; `model`, `messages`, `tools`, `stream`, `stream_options` and `n` cannot be set).
- Fast mode is the service's faster tier (`service_tier: "priority"`: OpenAI, Google AI Studio), offered for a model whose price entry has `fast`. A reply is priced by the tier its response names, so one the service served at the standard tier costs the standard price.
- Reports rate limits where replies carry `x-ratelimit-*` headers (`chat.js` `rateLimitsOf`): a `ratelimits` line per reply, which `createTurnParser` turns into windows marked `rate`.
- Keeps "Always allow" for the folder: with `spec.rulesFile` the approve tool is called with `scope: 'folder'` and the rule goes to `<dataDir>/agent-permissions.json`, `{ "version": 1, "folders": { "<folder's real path>": [{ "toolName", "ruleContent"? }] } }`, read by every API provider's sessions in that folder. The model menu lists a folder's rules under the permission mode, with Remove (`permissionRules`, `removePermissionRule`). A rule covers what `allowedByRule` says and no more: a command prefix only for a command without shell syntax, never the shell as a whole.
- Reports costs and context: the `result` event has `cost` and `modelUsage` (with `contextWindow`, when the model list states it), `sessionMeta` has `contextWindow`, and `sessionUsage` gives the context by category from the transcript alone: the total is the service's count for the last reply, its split an estimate by size (`sessions.contextUsage`; `context.note` says which). The `costs` capability is on where prices are known (`prices`, `listPrices`, a model list that turned out to state them, or prices the user typed).
- Keeps requests cache-friendly: system prompt and tool list are the same bytes in every request of a session (the system prompt changes with the date, the mode, the instructions and `AGENTS.md`), and history goes back as recorded. Where a service has to be asked (`cacheStyle`): `prompt_cache_key` (the session id) for OpenAI, `cache_control` breakpoints on the system prompt and the last message for Anthropic models through OpenRouter; dropped if the endpoint refuses them. Cache writes a service reports are counted (`cache_creation_input_tokens`) and priced.
- Suggests the next message (`suggestion` event) after a reply that was read from a warm cache, as one more request on the same prefix (an `aux` record, counted in the costs), unless suggestions are off.

What it does not have, each with its reason in `missing`: a terminal view (there is no CLI to open), per-model access checks, plan windows (billed per token; balance and spend are shown instead), captured prompts and the picker built on them, a settings file, an account to sign in to, a CLI flag list, and folder trust (it is bounded by the session folder and its mode). Per service: costs where no price is known, rate limits where no headers come, Fast mode where no faster tier is documented, web search where the service has none.

## Bridge turns

Some CLIs are driven over a JSON-RPC protocol on stdio instead of printing a stream: the Codex CLI's app-server (`codex app-server`) and the Gemini CLI's Agent Client Protocol mode (`gemini --acp`). Such a protocol asks things back while the turn runs (approvals, and for ACP possibly file reads or terminals), so the CLI is not the turn's process itself. A turn is a process of Prompter's own turn runner (`agentCommand`, as for the API providers) that runs a bridge ([`agent/bridge.js`](../src/server/agent/bridge.js)) between `runs.js` and the CLI:

- `buildTurn` returns `bridgeTurn(ctx.agentCommand, turn, ...)` from [`providers/cli.js`](../src/server/providers/cli.js). `turn` is `{ bridge: '<id>', label, command, cwd, text, ...}`: `command` is the CLI's own (`cli.commandFor(args)`); the rest is whatever the provider's bridge needs (session id, model, permission mode, instructions, MCP servers, `approveTool`). It goes to the turn process as its first stdin line (`liveInput.first`).
- The provider's bridge module (`providers/<id>/bridge.js`) exports `createSession({ spec, rpc, emit, ask, signal })` returning `{ run(), onNotification(method, params), onRequest(method, params), push(text, now), setMode?(mode), inputEnded(), id() }`, and `jsonrpcVersion: false` when the CLI leaves out the `"jsonrpc"` member (Codex). Register it in `BRIDGES` in `agent/bridge.js`.
- `ask(toolName, input, opts?)` asks the user through Prompter's approve tool (`{ allow, always, message }`, or `null` when there is nobody to ask). `opts`: `{ scope, rule, noAlways, toolUseId }` says what "Always allow" will keep (`scope: 'provider'` with `rule`: a rule of the CLI's own, as Codex CLI's rule for a command prefix; `noAlways` when it can keep nothing) and which step the card belongs to; `emit` writes a UI event (the list above, `tooloutput` included); `signal` aborts on Stop.
- Later stdin lines are live input (`bridgeInputLine`, `bridgeModeLine`): set `liveInputLine` and `liveModeLine` on the provider so a turn picked up after a restart takes them too.
- `createTurnParser` returns `createBridgeParser(ownParser)`: a bridge turn's output starts with `{ type: 'bridge' }` and is passed through; anything else goes to the CLI's own parser, for CLIs too old for the protocol.

What the Codex bridge does with the CLI's traffic, each tried against a real CLI (0.177):

- The Codex CLI provider's `progressUpdates` setting requests milestone or detailed commentary in `turn/start` via `additionalContext.prompter_progress` with kind `application`. Default and delegated tasks send no preference. The CLI supplies the note separately from the user's prompt, developer instructions and reasoning summaries. Verified with CLI 0.177.3 against a local test endpoint. Older CLIs may ignore the field. The interactive terminal and legacy `codex exec` path are unchanged.
- The bridge and rollout reader keep the Codex item ID on text and thinking blocks as `itemId`. The window uses it to recognize an item when a running turn replays over the saved transcript. A saved message can group several items.
- A step the model runs from a code-mode script (its `exec` tool) reports as an item of its own (`commandExecution`, `fileChange`, `mcpToolCall`, `webSearch`): those items are the rows. The script's own row shows only when nothing in it reported. `sessions.js` reads the same items from the rollout (`event_msg item_completed`), so a saved chat shows what the live turn did.
- Plan mode: `turn/start` with `collaborationMode: { mode: 'plan' }` for the mode `plan` (not for an agent another agent started). The turn's `plan` item goes to the user as `ExitPlanMode`; approved, the mode becomes `acceptEdits` and the thread gets "Implement the plan." in the default collaboration mode, inside the same reply.
- A question asked without waiting (`request_user_input_async`: an `agentMessage` with `questions`) is an `AskUserQuestion` step and card; the answer goes in with `turn/steer`, or starts the next turn. While it is open the bridge counts it in `bgtasks`, so the turn's input stays open.
- "Always allow" for a command answers with the `acceptWithExecpolicyAmendment` the request offers (`availableDecisions`), as offered; `acceptForSession` only where the CLI offers that.
- `/review` (`review/start`) runs under a second turn id and ends under the first; the end of a turn can arrive before the request that started it has answered.
- A sub-agent of the multi-agent runtime is announced by `subAgentActivity`; its brief is encrypted, so its step is named after its task and ends with its last message. Its rollout starts with a copy of the parent's conversation (`session_meta.subagent_history_start_ordinal`), which is not shown again.

The bridges are tested against stand-ins that speak the protocols as the CLIs' sources describe them ([`test/fixtures`](../test/fixtures), [`test/bridges.test.js`](../test/bridges.test.js)).

