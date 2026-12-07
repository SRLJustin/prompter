# Architecture

Prompter is one self-contained Electron app. There is no server: the back end (`src/server/`, zero-framework Node) runs in Electron's main process, drives the user's own agent CLI, and answers the UI over IPC. The UI is a single page loaded from the app's own `app://prompter/` protocol into a locked-down window. Nothing listens on TCP; the only listener is the built-in MCP server's local socket, which agents (the CLI inside Prompter, or any MCP client through `prompter --mcp`) use to work with the app.

```
+------------------------ Electron main process (electron/) -----------------------+
|  main.js: window, app:// protocol, IPC, menu, shutdown                           |
|  browserPane.js: WebContentsView tabs     appControl.js / mcp-bridge.js (MCP)    |
|        | start({ dataDir: userData, platformHooks, mcpBridge })                  |
|        v                                                                         |
|  +--------------------- back end (src/server/) ---------------------------+      |
|  | dispatch.js -> routes.js -> runs.js (chat turns, event streams)        |      |
|  |                           +> terminals.js + pty.js (node-pty)          |      |
|  |                           +> store.js, scratch.js, git/                |      |
|  |                           +> providers/<id>/  --- spawns --> user's CLI ---+   |
|  | mcp/ (protocol, tools) <- mcp/socket.js (socket in 0700 dir / pipe)     |  |   |
|  +------------------------------------------------------------------------+  |   |
+--------------------------------------^-------------------------^-------------|---+
          IPC: window.prompter.api /    |                         | socket        v
          .stream, browser, menus...    |        prompter --mcp (stdio bridge) <- CLI
+---------------------------------------+-- Renderer: src/web/ (sandboxed) --------+
|  index.html, transport.js (the only API path), app.js, panes.js, git.js, agent.js |
+----------------------------------------------------------------------------------+
```

## Back end (`src/server/`)

| Module | Role |
| --- | --- |
| `index.js` | `start({ dataDir, platformHooks, mcpBridge })`. Creates the store, providers, runs, terminals, Git service and MCP server, opens the MCP socket (a socket that fails to open is logged and the app runs without MCP; `mcpStatus()` says why, for Settings), returns `{ request, stream, appToken, mcpSocket, mcpStatus, prefs, close }`. `close()` stops chat runs, kills every terminal and closes the socket. |
| `dispatch.js` | The in-process dispatcher: `request(method, path, body)` and `stream(path, onData, onEnd)` hand IPC calls to the route handlers through small Node-style request / response objects. Checks the transport (GET/POST, `/api/` paths only, JSON-object bodies up to 5 MB); the routes validate every field. |
| `routes.js` | The JSON API and event streams under `/api/`. Streams use Server-Sent Events framing (`data: ...`), which the dispatcher turns into messages. |
| `assets.js` | What `app://prompter/` serves: files in `src/web` (by extension, no dot-files or `..`) and `/vendor/*`; the page's CSP. |
| `runs.js` | Chat turns: one CLI process per turn. Feeds stdout lines to the provider's turn parser and broadcasts the events to the window's stream. Late subscribers get the whole event log replayed, so a reloaded UI picks up a running turn. Holds the permission prompts of a turn (`ask` / `answer`): each is a `permission` event answered by a `permission_result`, and stopping, ending or quitting denies the ones still waiting. |
| `terminals.js` | Interactive terminals (the agent CLI, its login / logout, tool installs, plain shells). Keeps a scrollback buffer, streams output, takes input and resize calls. |
| `pty.js` | Pseudo-terminals through `node-pty` (ConPTY on Windows). |
| `shell.js` | The user's shell for terminal-pane tabs: `pwsh` / Windows PowerShell, or `$SHELL` (login shell on macOS). |
| `instructions/` | Prompter's instruction sets: provider-neutral system prompts (`sets/*.txt`; a shared core plus working modes) and `index.js`, which lists them, renders one with the run's folder, platform, date and provider, and resolves a request's `instructions` choice to text. "Prompter" is the default for new sessions of every provider. Each provider applies the text its own way: `--system-prompt` (Claude Code), `developer_instructions` (Codex CLI), a `GEMINI_SYSTEM_MD` file (Gemini CLI), the system message (built-in agent). |
| `autocompact.js` | Compacts an idle session a random 2 to 5 minutes before its prompt cache expires, so a later turn re-sends a summary instead of the whole conversation. For providers with the `compact` capability (Claude Code, Codex CLI, the API providers; each compacts its own way when sent `/compact`), sessions whose last turn ran in Prompter (the compaction runs with that turn's model and options, to read the cache; the sessions still to compact are saved in `<dataDir>/autocompact.json`, so a restart keeps them), a cache lifetime longer than the lead time and at least 40k tokens of context; once per reply. Off with `prefs.autoCompact`. |
| `wakes.js` | Wake-ups a session's agent sets through the built-in MCP server (`mcp/wakeTools.js`): a timer, or a background command whose end wakes the session. When one fires, its message goes to the session through the queue. Saved to `<dataDir>/wakes.json`; `GET /api/wakes?session=` and `POST /api/wakes/<id>/cancel` are the UI's view of them. |
| `install.js` | Installing the tools Prompter drives (agent CLIs, Ollama, LM Studio, Git, GitHub CLI, Node.js). A fixed catalog of commands per platform: the vendor's installer, or Homebrew, winget, apt, dnf, pacman, zypper, npm. It reports what is missing and which commands this computer can run, and builds the terminal that runs one. The window names a tool and a method by id, never a command line. |
| `hostEnv.js` | Removes an AppImage's own `PATH` / `LD_LIBRARY_PATH` / `XDG_DATA_DIRS` entries from every child process's environment. |
| `proc.js` | Stopping child processes; on Windows the whole tree via `taskkill`. |
| `store.js` | `<dataDir>/state.json`: pins, archive, prefs, model checks, plan usage. Atomic writes. |
| `stats.js` | `<dataDir>/stats.json`: lifetime usage as counters (per day and per provider and model: replies, tokens, API-priced cost; per provider: turns and time; per plan window: percent added up). A chat is counted by difference against what was already counted for it, from its provider's `sessionCost`, when a turn ends and in an hourly sweep, so counting is idempotent. Days older than 120 days are folded into their month. `GET /api/stats`. |
| `shellAgents.js` | Agents a turn started from its shell (`claude -p ...`, `codex exec ...` in a command) instead of with `agent_run`. Every few seconds the process table is read (`ps`; Unix only) for agent CLIs of the providers that are on; one belongs to a turn by `PROMPTER_RUN` in its environment (Linux, `/proc`; also when it was put in the background) or by hanging below the turn with a shell in between. Its session (named on the command line, or the one that came into being in its folder as it started) is recorded as a subchat of the turn's chat and reported as `external` (at work) until the process is gone. |
| `scratch.js` | Fresh `<dataDir>/scratch/scratch-<date>-<hex>` folders for "No folder" sessions. |
| `files.js` | Open / reveal / open-in-editor for the context menus (`/api/open`), path metadata (`/api/paths/stat`). Never launches executables; nothing goes through a shell. |
| `mcp/` | The built-in MCP server ([MCP.md](MCP.md)): `protocol.js` (JSON-RPC), `socket.js` (the local socket, its authentication and the endpoint file), `client.js` (socket client for the bridge and tests), `index.js` (per-process grants, the app token, UI event stream), `tools.js` (browser, terminal and notify tools), `appTools.js` (`app_*` tools for Prompter's own window), `permissionTools.js` (`approve`: the agent CLI's permission prompts, answered in the chat). |
| `git/` | The Git view: `git` / `gh` calls (`service.js`, `run.js`), output parsers, its `/api/git/*` routes and read-only git MCP tools. Every git call passes `--no-optional-locks`, so reads never take `index.lock` and can't collide with an agent's git commands. `status` returns a signature, and when the caller already has that one only `{ unchanged }` comes back. `watch.js` watches the open repository (git dir plus working tree, skipping folders git ignores; on Linux one inotify watch per folder, up to 5000, then `partial`) and coalesces events into change notices; `service.subscribe` shares one watcher per repository and stops it when the last subscriber leaves. `service.avatar` fetches GitHub profile pictures (`github.com/<login>.png`, cached a day in `<dataDir>/avatars/`) and returns them as `data:` URLs, since the page's CSP blocks remote images. |
| `vendor.js` | Maps `/vendor/*` to the UI's libraries (marked, DOMPurify, highlight.js, xterm, fonts) in `node_modules` through an allowlist, so the app works offline and loads no code from CDNs. |

`activeBySession` (a `Map` shared by runs, terminals and routes) records which session is busy with a chat turn or an open terminal, so two processes never write to one session.

### API overview

The window calls these over IPC (`window.prompter.api(method, path, body)`, and `window.prompter.stream(path, onMessage)` for streams); paths and status codes are kept from the HTTP days so routes and tests read the same.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/app` | App info, platform, paths, terminal backend, providers and their capabilities. |
| `GET /api/sessions`, `GET /api/session/<id>[/prompt\|/usage\|/cost]` | Session list and details. |
| `POST /api/session/<id>/<pin\|archive\|rename\|trash\|restore\|fork\|open-folder>`, `GET /api/session/<id>/<export\|file>`, `POST /api/sessions/bulk` | Sidebar and context-menu actions. |
| `POST /api/open`, `POST /api/paths/stat` | Open or reveal files and folders; path metadata for menus. See [CONTEXT-MENUS.md](CONTEXT-MENUS.md). |
| `POST /api/send`, `GET /api/run/<runId>` (stream), `POST /api/stop/<runId>` | Chat turns. |
| `POST /api/run/<runId>/permission` | The user's answer to a permission prompt of a running turn: `{ id, allow, always?, message? }` ([MCP.md](MCP.md#permission-prompts-approve)). |
| `GET /api/mcp/events` (stream) | Terminal tabs, notifications and `app_*` input toasts the built-in MCP server sends to the UI. |
| `GET /api/mcp/info` | For Settings: whether the MCP socket is listening (or why not) and the exact `prompter --mcp` command for this install, plus the line that registers it with each provider's CLI that has such a command. |
| `/api/git/*` | The Git view (reads GET, changes POST). |
| `GET /api/instructions[/<id>]` | Prompter's instruction sets for the picker; one set's text for the viewer. |
| `GET /api/install[/<tool>]` | Command-line tools Prompter can install: whether each is there and the commands this computer could install it with. Installing is `POST /api/term` with `kind: "install"`, `tool` and optionally `method`. |
| `GET /api/git/watch?repo=` (stream) | Change notices for one repository: `{ ready, partial }` once watching, then `{ kinds, paths }` per burst. The Git view holds it only for the open repository, while the view is open and the window visible, and falls back to polling (every 60 s, or every few seconds when the watch is partial). |
| `GET /api/terms`, `POST /api/term`, `/api/term/<id>/<stream\|input\|resize\|kill\|info\|signal>` | Terminals. |
| `GET /api/catalog`, `/api/models`, `/api/flags`, `/api/commands`, `/api/prompts`, `/api/auth`, `/api/limits`, `/api/plan`, `/api/provider/detect` | Provider data for the UI. `/api/limits` is the last plan usage seen; `/api/plan` asks the provider for current windows plus their "$ per 1%" calibration (no model call, cached 2 min). |
| `POST /api/models/mark`, `/api/models/probe` | Remember a model as unavailable; queue an access check. |
| `GET/POST /api/settings`, `GET/POST /api/prefs` | CLI settings file, Prompter preferences. |

## Providers (`src/server/providers/`)

Everything specific to one way of running an agent lives in a provider. `providers/index.js` documents the interface and holds the registry; routes only talk to that interface. Full reference: [PROVIDERS.md](PROVIDERS.md).

Several providers can be on at once (`providers/config.js`: `state.providers[id].enabled`; at the first start the CLI providers whose CLI is installed). A request finds its provider by the session it names (`providers.forSession(id)`), by `?provider=` / `provider` in the body, or falls back to the default provider (`prefs.defaultProvider`, else the first one that is on). `/api/sessions` merges every enabled provider's sessions.

- **CLI providers** (`claude/`, `codex/`, `gemini/`) drive a CLI the user installed and signed in to; `cli.js` finds and launches the binary for the newer ones.
- **Bridge turns** (Codex CLI 0.59+, Gemini CLI 0.33+): these CLIs speak JSON-RPC on stdio (Codex's `app-server`, Gemini's `--acp`), which needs answers while the turn runs, so a turn is again a process of Prompter's turn runner (`prompter --agent-turn`). Its first stdin line names the bridge (`agent/bridge.js`), which starts the CLI, talks to it (`agent/rpc.js`; the protocol in `providers/codex/bridge.js` and `providers/gemini/bridge.js`), puts the CLI's approval requests to the user through Prompter's approve tool, and writes UI events, beginning with `{ type: 'bridge' }` so the provider's parser passes them through. Later stdin lines are live input: messages sent into the turn (Codex steers the running turn, Gemini takes them as the next prompt) and permission mode changes. Older CLIs run the way they did before (`codex exec --json`, `gemini -o stream-json`).
- **API providers** (`compat/`) are one implementation instantiated per preset (OpenAI, DeepSeek, Ollama, OpenRouter...) and per endpoint the user added. They have no CLI, so a turn is a process of Prompter's built-in agent (`src/server/agent/turn.js`, started as `prompter --agent-turn` because the packaged app has Electron's node mode fused off): it reads the turn as JSON on stdin and the API key from its environment, streams chat completions, runs its tools (`tools.js`: Read, LS, Glob, Grep, Write, Edit, Bash, gated by the permission mode) and any MCP tools it was handed, appends to `<dataDir>/sessions/<provider>/<id>.jsonl`, and writes UI events to stdout. To `runs.js` it is a CLI like any other, so stopping, queueing and surviving a restart work the same.

The Claude Code provider (`providers/claude/`):

| Module | Role |
| --- | --- |
| `bin.js` | Finds the user's `claude` (`CLAUDE_BIN`, `PATH`, common install folders). On Windows runs `claude.exe` directly; for the npm `claude.cmd` shim it runs the native exe the shim points at, or its JS entry point with `node`, and only if the shim can't be parsed goes through `cmd.exe` with careful escaping (Node won't spawn `.cmd` files without a shell). |
| `env.js` | Clean child environment: strips inherited `CLAUDE*` variables (except `CLAUDE_CONFIG_DIR`), a few related ones (`ELECTRON_RUN_AS_NODE`, MCP tuning vars) and Prompter's own `PROMPTER_*` ones. |
| `args.js` | Validated CLI arguments from UI options; long system prompts go through temp files removed after exit. |
| `stream.js` | `stream-json` output to UI events. |
| `control.js` | Short-lived `claude -p --input-format stream-json` process for control requests (`initialize` for the model catalog, `get_context_usage`, `get_usage`). Nothing is sent to the model. |
| `transcripts.js` | Session list and transcripts from `~/.claude/projects/*/*.jsonl`; rename (the CLI's own `custom-title` record), generated names (`ai-title`, asked from the CLI after a turn when a session has no name: `autoTitle`), trash and restore. |
| `fork.js` | Fork a session (whole, or the parentUuid chain up to one message) into a new transcript file; Markdown export. |
| `costs.js` | API-equivalent cost per reply, priced from the CLI's own price cache in `~/.claude.json`. |
| `limits.js` | Plan-limit windows normalized to one 0..100 shape. `rate_limit_event` reports a 0..1 fraction and `get_usage` an integer percent; each is converted at ingest so the two scales are never mixed. |
| `plan.js` | `GET /api/plan`: billing mode from `claude auth status`, windows from `get_usage`, and per-window calibration (API-priced spend of local replies since the window started, for scoped windows only that model family, divided by the percent once it is at least 3). Drives the cold-cache warning's "~X% of your weekly limit". |
| `models.js` | Model picker list and optional per-model access checks (one tiny request per model through the CLI, cached 24 h). |
| `prompts.js` | System prompts captured in transcripts. |
| `flags.js` | Flags parsed from `claude --help` for the advanced options, minus the ones Prompter manages or blocks. |
| `auth.js` | `claude auth status`; login / logout run in a terminal. |
| `settings.js`, `globalConfig.js`, `paths.js` | `settings.json` editing with a backup next to it; folder trust flags in `~/.claude.json`; CLI config locations (`CLAUDE_CONFIG_DIR` aware). |

## Web UI (`src/web/`)

A single page with no build step: `index.html`, `theme.js`, `transport.js`, `app.js`, `panes.js`, `git.js`, `agent.js`, `themes.css`, `app.css`, `icon.svg`, `manifest.webmanifest`, served from `app://prompter/`. All colours are CSS custom properties in `themes.css`, one block per theme and variant; `app.css` only uses them. `theme.js` lists the themes and runs in `<head>`, setting `<html data-theme data-mode>` from the Theme and Mode settings (stored in the server's prefs) before first paint; see docs/THEMES.md. Libraries come from `/vendor/`. Assistant markdown is rendered with marked and sanitized with DOMPurify; the CSP blocks inline scripts and remote images (so viewing a transcript can't ping third-party servers).

- `transport.js`: the UI's only way to the back end: `getJSON` / `postJSON` / `getText` over `window.prompter.api`, and `openStream` (an EventSource-like wrapper over `window.prompter.stream`; with `reconnectMs` it reopens a long-lived stream after it ends, as EventSource does, used for `/api/mcp/events`). There is no `fetch` and the CSP has `connect-src 'none'`.
- `app.js`: sidebar, chat view, message bar dropups, settings and advanced options modals, Terminal view (xterm.js). It reads provider names and paths from `/api/app` and keeps run options in local storage (origin `app://prompter`, so it survives restarts).
- `agent.js`: `window.PrompterAgent.state()` / `.navigate()`, used by the `app_state` and `app_navigate` MCP tools.
- `contextmenu/`: right-click menus for every surface, one DOM menu component plus native menus where the DOM can't reach. See [CONTEXT-MENUS.md](CONTEXT-MENUS.md).
- `panes.js`: the terminal pane and the browser pane's tab strip and URL bar (it reports where the native view should sit).
- `split.js`: the split view and its pairs of chats (the sidebar's renamable "Side by side" groups, kept in local storage; one pair is on screen at a time). The second chat is this same page in a same-origin frame (`/?split`), so each half is a whole chat with its own state; the frame's page hides the sidebar and panes and uses the window's (`SPLIT` in the scripts). The main process keeps streams per frame.
- `git.js`: the Git view. Keeps the last 16 repositories' state so switching back draws at once, pre-loads a repository's status on hover, renders the changed-files list virtualised, and refreshes from the `/api/git/watch` stream.

## Desktop app (`electron/`)

| Module | Role |
| --- | --- |
| `main.js` | `--mcp` hands off to `mcp-stdio.js` before anything else. Otherwise: single-instance lock; imports the login shell's `PATH`; registers the `app://` protocol (UI files, CSP); starts the back end with `dataDir = app.getPath('userData')`, the platform hooks and the bridge command; copies browser storage from the old `http://127.0.0.1:<port>` origin once; locks down permissions; creates the window; registers IPC (`prompter:api`, `prompter:stream-*` and the desktop calls); shuts the back end down before quitting. A window's streams are closed when its page announces a new nonce (a reload), when the renderer is gone or when the web contents are destroyed, never merely because a navigation started; a stream opened from a replaced page is answered with a 403 end. The page itself cancels file drops that nothing handles, so they can't navigate it away. A second launch only brings the window forward (there are no deep links). `--smoke` runs a self-test and prints a JSON report. |
| `preload.js` | Exposes `window.prompter` through `contextBridge`: `api`, `stream`, `appInfo`, `openFolder`, `openExternal`, `onCommand`, `menu.*`, `inspect`, `clipboard.*`, `shell.*`, `dialog.*`, `browser.*`, `updates.*`, `terminal.*`. No raw `ipcRenderer`. |
| `mcp-stdio.js` | `prompter --mcp`: the stdio bridge from any MCP client to the running app's MCP socket (grant from the environment, else `mcp-endpoint.json`). Opens no window; Chromium's profile goes to a temp folder. On stdin EOF it waits for replies still in flight (at most 30 s) before exiting. |
| `appControl.js` | Main-process side of the `app_*` MCP tools: state, capture, DOM outline (terminal contents redacted for session agents), real mouse and key input, navigation, reload, and a ring buffer of the main process's console output. Input refuses while the window is hidden or minimized, and, for session agents, inside terminals. |
| `contextMenu.js` | Native context menus: validated renderer items for menus over the browser pane, and the edit menu (spelling, roles, field extras) for editable fields. |
| `browserPane.js` | Browser pane tabs as `WebContentsView`s over the pane area, in their own session partition (`persist:prompter-browser`), sandboxed, no preload, minimal permissions, at most 30 tabs. Builds the native right-click menu for pages and keeps the last 20 closed tabs for Reopen. |
| `mcp-bridge.js` | Browser-pane side of the built-in MCP server: open, navigate, read (isolated world) and capture tabs, passed to the back end as `platformHooks.browser`. |
| `menu.js` | App menu with pane commands (accelerators shown, handled by the page), Check for Updates... and help links. |
| `updater/` | Self-updater (see [UPDATES.md](UPDATES.md)). It checks GitHub Releases with a saved token, the `gh` login or no credentials. It verifies SHA-256 (and on Windows, Authenticode) and installs through Squirrel, an AppImage swap, `pkexec`, or a macOS helper. The renderer reaches it as `window.prompter.updates` over the `prompter:updates` IPC channel, and its UI is `src/web/updates.js`. |
| `windowState.js` | `<userData>/desktop.json`: window bounds and maximized state. |
| `loginPath.js` | Merges the login shell's `PATH` (macOS/Linux) so the CLI is found when launched from Finder or a launcher. Bounded by a timeout. |

Packaging and code signing: see [SIGNING.md](SIGNING.md).

## Data dir

`app.getPath('userData')` (e.g. `%APPDATA%\Prompter`, `~/Library/Application Support/Prompter`, `~/.config/Prompter`); `PROMPTER_DATA_DIR` overrides it.

Contents: `state.json`, `stats.json` (lifetime usage), `git.json` (Git view repositories, roots and favourites), `avatars/` (GitHub profile pictures, kept a day), `scratch/`, `trash/<provider>/...`, `desktop.json`, `mcp-endpoint.json` and `run/mcp.sock` (in a 0700 folder) while the app runs (see [MCP.md](MCP.md)), `updater/` (settings, the encrypted GitHub token, the current download) plus Chromium profile data (including the browser pane's `Partitions/prompter-browser`). Nothing writable lives in the app bundle, which is read-only when packaged (asar).

The CLI's own files stay where the CLI keeps them. Backups of `settings.json` and `.claude.json` are written next to the originals (`*.prompter-backup`), not into the data dir, because those files can hold API keys.

## Security model

Threats: other local processes (and other users of the machine) trying to drive a back end that can run the CLI with the user's login, and web pages, including those in the browser pane, trying to reach it.

1. **No network listener.** There is no HTTP server, so there is no port for a web page, another local process or a DNS-rebinding trick to reach. The UI talks to the back end over Electron IPC only. Nothing listens on TCP.
2. **IPC from the app page only.** Every IPC handler checks that the sender is the main window's web contents and that its frame is on `app://prompter`. Browser-pane pages run in another session partition with no preload, so they have no `window.prompter` at all.
3. **Transport validation.** The dispatcher accepts only GET and POST, only `/api/` paths (no `..`, `//host`, control characters or fragments), and only JSON-object bodies up to 5 MB; stream ids from the renderer are checked and capped at 200 per window. The route handlers keep validating every field as before.
4. **MCP socket.** A 0600 Unix domain socket in a 0700 folder (or a named pipe with a random per-run name on Windows), plus a token per CLI process or the per-process app token in a 0600 endpoint file. See [MCP.md](MCP.md#security-model).
5. **CSP and headers.** `app://prompter/` serves only UI files and allowlisted libraries. The page's CSP: `default-src 'self'`, no inline scripts, `connect-src 'none'` (the page makes no network requests), no remote images, frames only from the app itself (`frame-src 'self'`, `frame-ancestors 'self'`: the split view's second chat); `nosniff` and `no-referrer` on every file.
6. **Input validation.** Session ids, model ids, permission modes, env var names and free-form flags are validated before anything is spawned. Model, agent and style names must start with a letter or digit, and variadic flag values can't start with `-`, so no value can be read by the CLI as another (possibly blocked) flag. Working folders must be absolute paths to existing directories. The agent CLI is spawned with argument arrays and no shell, except the `cmd.exe` fallback for npm shims on Windows that can't be parsed: there every argument is escaped twice (cross-spawn's rules for `.cmd` targets, whose `%*` re-parses once), and arguments containing `%` or a line break are refused because no escaping makes those safe. The terminal pane runs the user's shell on purpose, and the desktop app runs the login shell once at startup to read its `PATH`.
7. **Environment variables from the UI.** The advanced options can add env vars to a CLI run, but not ones that inject code into or change how the CLI itself is loaded: `NODE_OPTIONS`, `NODE_PATH`, `NODE_REPL_EXTERNAL_MODULE`, `BUN_OPTIONS`, `ELECTRON_RUN_AS_NODE`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `LD_AUDIT`, `DYLD_*`, `CLAUDE_BIN`, `CLAUDE_CONFIG_DIR` (Prompter reads transcripts and settings from the config dir, so it must match) and `PROMPTER_*` (`envAllowed` in `providers/claude/args.js`). The point is the compliance rule "the user's own, unmodified CLI", not a sandbox: the user can run anything in the terminal pane anyway. API, proxy and CA settings and `CLAUDE_CODE_*` switches pass through.
8. **Config files.** `settings.json` and `~/.claude.json` are written via a temp file and rename (atomic, original mode kept, symlinks written through), with a `*.prompter-backup` of the previous version next to the original. Settings key paths can't contain `__proto__`, `prototype` or `constructor`. In `~/.claude.json` only `projects[<folder>].hasTrustDialogAccepted` is ever changed. The CLI can write that file at the same moment; that race is inherent to sharing the file and would lose at most one of the two writes.
9. **Electron.** The app window is sandboxed and context-isolated without Node; every IPC call is checked to come from the app page in the main window; navigation away from the app and `<webview>` are blocked; only notification and clipboard permissions are granted. `shell.openPath` never receives executables or scripts (the same check as `/api/open`), `shell.openExternal` only http(s) and mailto links. Context-menu items from the page are plain data, validated in main, and only the renderer runs the chosen item. Browser-pane pages live in a separate profile and can't reach the app's IPC or storage. Packaged builds flip Electron fuses before signing (`scripts/packaging/fuses.js`): no `ELECTRON_RUN_AS_NODE`, no `NODE_OPTIONS`, no `--inspect`, app code only from `app.asar`, so the signed binary can't be borrowed as a signed Node runtime; `verify-package.js` checks them in CI.
10. **Built-in MCP server.** Only on the local socket, with a per-process token (handed to each CLI run in a 0600 temp file, revoked when it exits) or the app token. Tool arguments are validated (http(s) URLs only, terminal folders inside the session folder, one-line commands, key names, selectors), screenshots are rate-limited, and pages are only read in an isolated world. The `app_*` input tools act on Prompter's own window as the user would, so only MCP clients the user connected get them (session agents only with an opt-in setting, never in terminals), only while the window is visible, each with a toast. Details in [MCP.md](MCP.md#security-model).
11. **Credentials.** Prompter never reads a CLI's credentials file or keychain entries; sign-in runs the CLI's own commands in a terminal. CLI environments never receive `PROMPTER_*` variables, except `PROMPTER_RUN`, the id of the turn: not a secret and no key to anything, it lets a process a turn started be traced back to its chat (`shellAgents.js`).
12. **API keys.** Keys for API providers live in `<dataDir>/secrets.json` (0600; encrypted with Electron `safeStorage` when the OS has a keychain, and stored as they are otherwise, which Settings says). They are written once from the window and never returned: the UI only learns whether one is set. A key reaches the built-in agent's turn process on stdin with the turn (a 0600 file in `<dataDir>/runs`, deleted when the turn ends): not in its arguments, its environment or the command preview. The agent's file tools can't read the data dir or `/proc/<pid>/environ` in any mode. That limit is on the file tools only: in Edit files and Full access the agent runs shell commands as the user, and such a command can reach whatever the user can, these files included. It is sent only as a bearer token to that provider's base URL (validated http(s), no credentials in the URL).
13. **The built-in agent's tools.** Arguments come from a model. In *Read only* nothing is written; in *Edit files* (the default) writes must resolve, after following symlinks (dangling ones too), inside the session folder or an attached folder and outside `.git`; *Full access* (confirmed in the UI like Bypass) writes anywhere. Both run shell commands, started in the session folder. *Edit files* confines the file tools, not the shell: nothing sandboxes a command, it runs as the user and can read, write and send whatever the user can, outside the session folder too. So *Edit files* is a guard against a stray write, not against a model that means harm or was misled by what it read; *Read only* is the mode with no shell. MCP tools that run commands (`terminal_*`, `wake_when_done`) follow the shell; those that drive the window (`app_*`) need Full access, since they could switch the session's mode. A turn started by `agent_run` for another agent has no shell in any mode, so a caller that must ask before running a command cannot run one through a delegate. A call the mode refuses is put to the user when the turn has Prompter's `approve` tool (Built-in tools on, and not a delegate): a card in the reply, and the call runs once, outside the mode's limits, only on their answer. "Always allow" is kept in the session's transcript as a rule for that session; a command prefix rule never covers a command line with shell syntax in it. The model is not offered the approve tool and cannot call it. The data dir stays closed to the file tools whatever is answered. Without the tool, the refusal is answered with the reason, so the model can tell the user.
