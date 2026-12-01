# Architecture

Prompter is a local web app wrapped in a desktop shell. A small zero-framework Node HTTP server drives the user's own agent CLI and serves a single-page UI; the Electron app hosts that server in its main process and shows the UI in a locked-down window, plus native panes the browser can't provide.

```
+------------------------ Electron main process (electron/) -----------------------+
|  main.js: window, menu, IPC, shutdown      browserPane.js: WebContentsView tabs  |
|        | start({ dataDir: userData, platformHooks })                             |
|        v                                                                         |
|  +------------ Prompter server (src/server/, 127.0.0.1 only) -------------+      |
|  | security.js gate -> routes.js -> runs.js (chat turns, SSE)             |      |
|  |                                +> terminals.js + pty.js (node-pty)     |      |
|  |                                +> store.js, scratch.js, vendor.js      |      |
|  |                                +> providers/<id>/  --- spawns --> user's CLI |
|  +------------------------------------------------------------------------+      |
+----------------------------------------------------------------------------------+
          ^ HTTP + SSE (cookie token)                ^ IPC (window.prompter)
+---------+-------- Renderer: src/web/ (sandboxed, context-isolated) --------------+
|  index.html, app.js (chat, sidebar, settings), panes.js (terminal/browser panes) |
+----------------------------------------------------------------------------------+
```

In headless web mode (`npm run web`, [`bin/web.js`](../bin/web.js)) the same server runs on its own and any browser on the machine opens the printed link. Everything except the browser pane works there.

## Server (`src/server/`)

| Module | Role |
| --- | --- |
| `index.js` | `start({ host, port, dataDir, token, platformHooks })`. Refuses non-loopback hosts, creates the store, providers, runs and terminals, wires the security gate, returns `{ url, loginUrl, port, token, dataDir, close }`. `close()` stops chat runs and kills every terminal. |
| `security.js` | The request gate (see [Security model](#security-model)). |
| `routes.js` | Static UI files, `/vendor/*`, and the JSON / SSE API under `/api/`. Applies the CSP and security headers. |
| `runs.js` | Chat turns: one CLI process per turn. Feeds stdout lines to the provider's turn parser and broadcasts the events over SSE. Late subscribers get the whole event log replayed, so a reloaded UI picks up a running turn. |
| `terminals.js` | Interactive terminals (the agent CLI, its login / logout, plain shells). Keeps a scrollback buffer, streams output over SSE, takes input and resize over POST. |
| `pty.js`, `ptybridge.py` | Pseudo-terminals: `node-pty` (ConPTY on Windows), or on macOS/Linux in web mode a fallback through Python's `pty` module. |
| `shell.js` | The user's shell for terminal-pane tabs: `pwsh` / Windows PowerShell, or `$SHELL` (login shell on macOS). |
| `hostEnv.js` | Removes an AppImage's own `PATH` / `LD_LIBRARY_PATH` / `XDG_DATA_DIRS` entries from every child process's environment. |
| `proc.js` | Stopping child processes; on Windows the whole tree via `taskkill`. |
| `store.js` | `<dataDir>/state.json`: pins, archive, prefs, model checks, plan usage. Atomic writes. |
| `scratch.js` | Fresh `<dataDir>/scratch/scratch-<date>-<hex>` folders for "No folder" sessions. |
| `files.js` | Open / reveal / open-in-editor for the context menus (`/api/open`), path metadata (`/api/paths/stat`). Never launches executables; nothing goes through a shell. |
| `mcp/` | The built-in MCP server at `/mcp` ([MCP.md](MCP.md)): `protocol.js` (JSON-RPC), `index.js` (Streamable HTTP, per-process grants, UI event stream), `tools.js` (browser, terminal and notify tools). |
| `vendor.js` | Serves the UI's libraries (marked, DOMPurify, highlight.js, xterm, fonts) from `node_modules` through an allowlist, so the app works offline and loads no code from CDNs. |

`activeBySession` (a `Map` shared by runs, terminals and routes) records which session is busy with a chat turn or an open terminal, so two processes never write to one session.

### API overview

| Endpoint | Purpose |
| --- | --- |
| `GET /api/app` | App info, platform, paths, terminal backend, providers and their capabilities. |
| `GET /api/sessions`, `GET /api/session/<id>[/prompt\|/usage\|/cost]` | Session list and details. |
| `POST /api/session/<id>/<pin\|archive\|rename\|trash\|restore\|fork\|open-folder>`, `GET /api/session/<id>/<export\|file>`, `POST /api/sessions/bulk` | Sidebar and context-menu actions. |
| `POST /api/open`, `POST /api/paths/stat` | Open or reveal files and folders; path metadata for menus. See [CONTEXT-MENUS.md](CONTEXT-MENUS.md). |
| `POST /api/send`, `GET /api/run/<runId>` (SSE), `POST /api/stop/<runId>` | Chat turns. |
| `POST /mcp`, `GET /api/mcp/events` (SSE) | Built-in MCP server (per-process token, see [MCP.md](MCP.md)); terminal tabs and notifications it sends to the UI. |
| `GET /api/terms`, `POST /api/term`, `/api/term/<id>/<stream\|input\|resize\|kill\|info\|signal>` | Terminals. |
| `GET /api/catalog`, `/api/models`, `/api/flags`, `/api/commands`, `/api/prompts`, `/api/auth`, `/api/limits`, `/api/plan`, `/api/provider/detect` | Provider data for the UI. `/api/limits` is the last plan usage seen; `/api/plan` asks the provider for current windows plus their "$ per 1%" calibration (no model call, cached 2 min). |
| `POST /api/models/mark`, `/api/models/probe` | Remember a model as unavailable; queue an access check. |
| `GET/POST /api/settings`, `GET/POST /api/prefs` | CLI settings file, Prompter preferences. |

## Providers (`src/server/providers/`)

Everything specific to one agent CLI lives in a provider module. `providers/index.js` documents the interface and holds the registry; routes only talk to that interface. Full reference: [PROVIDERS.md](PROVIDERS.md).

The Claude Code provider (`providers/claude/`):

| Module | Role |
| --- | --- |
| `bin.js` | Finds the user's `claude` (`CLAUDE_BIN`, `PATH`, common install folders). On Windows runs `claude.exe` directly; for the npm `claude.cmd` shim it runs the native exe the shim points at, or its JS entry point with `node`, and only if the shim can't be parsed goes through `cmd.exe` with careful escaping (Node won't spawn `.cmd` files without a shell). |
| `env.js` | Clean child environment: strips inherited `CLAUDE*` variables (except `CLAUDE_CONFIG_DIR`), a few related ones (`ELECTRON_RUN_AS_NODE`, MCP tuning vars) and Prompter's own `PROMPTER_*` ones. |
| `args.js` | Validated CLI arguments from UI options; long system prompts go through temp files removed after exit. |
| `stream.js` | `stream-json` output to UI events. |
| `control.js` | Short-lived `claude -p --input-format stream-json` process for control requests (`initialize` for the model catalog, `get_context_usage`, `get_usage`). Nothing is sent to the model. |
| `transcripts.js` | Session list and transcripts from `~/.claude/projects/*/*.jsonl`; rename (the CLI's own `custom-title` record), trash and restore. |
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

A single page with no build step: `index.html`, `theme.js`, `app.js`, `panes.js`, `themes.css`, `app.css`, `icon.svg`, `manifest.webmanifest`. All colours are CSS custom properties in `themes.css`, one block per theme and variant; `app.css` only uses them. `theme.js` lists the themes and runs in `<head>`, setting `<html data-theme data-mode>` from the Theme and Mode settings (stored in the server's prefs) before first paint; see docs/THEMES.md. Libraries come from `/vendor/`. Assistant markdown is rendered with marked and sanitized with DOMPurify; the CSP blocks inline scripts and remote images (so viewing a transcript can't ping third-party servers).

- `app.js`: sidebar, chat view, message bar dropups, settings and advanced options modals, Terminal view (xterm.js). It reads provider names and paths from `/api/app` and keeps run options in local storage.
- `contextmenu/`: right-click menus for every surface, one DOM menu component plus native menus where the DOM can't reach. See [CONTEXT-MENUS.md](CONTEXT-MENUS.md).
- `panes.js`: the terminal pane (works in both modes) and the browser pane's tab strip and URL bar (desktop only; it reports where the native view should sit). Detects the desktop app through `window.prompter`.

## Desktop app (`electron/`)

| Module | Role |
| --- | --- |
| `main.js` | Single-instance lock; imports the login shell's `PATH`; starts the server with `dataDir = app.getPath('userData')` and `platformHooks: { desktop: true, openPath }`; reuses one random port across launches (local storage is per origin); locks down permissions; creates the window and loads the one-time login URL; registers IPC; shuts the server down before quitting. `--smoke` runs a self-test and prints a JSON report. |
| `preload.js` | Exposes `window.prompter` through `contextBridge`: `appInfo`, `openFolder`, `openExternal`, `onCommand`, `menu.*`, `inspect`, `clipboard.*`, `shell.*`, `dialog.*`, `browser.*`, `updates.*`, `terminal.*`. No raw `ipcRenderer`. |
| `contextMenu.js` | Native context menus: validated renderer items for menus over the browser pane, and the edit menu (spelling, roles, field extras) for editable fields. |
| `browserPane.js` | Browser pane tabs as `WebContentsView`s over the pane area, in their own session partition (`persist:prompter-browser`), sandboxed, no preload, minimal permissions, at most 30 tabs. Builds the native right-click menu for pages and keeps the last 20 closed tabs for Reopen. |
| `mcp-bridge.js` | Browser-pane side of the built-in MCP server: open, navigate, read (isolated world) and capture tabs, passed to the server as `platformHooks.browser`. Also the MCP part of `--smoke`. |
| `menu.js` | App menu with pane commands (accelerators shown, handled by the page so web mode behaves the same), Check for Updates... and help links. |
| `updater/` | Self-updater (see [UPDATES.md](UPDATES.md)). It checks GitHub Releases with a saved token, the `gh` login or no credentials. It verifies SHA-256 (and on Windows, Authenticode) and installs through Squirrel, an AppImage swap, `pkexec`, or a macOS helper. The renderer reaches it as `window.prompter.updates` over the `prompter:updates` IPC channel, and its UI is `src/web/updates.js`. |
| `windowState.js` | `<userData>/desktop.json`: window bounds, maximized state, server port. |
| `loginPath.js` | Merges the login shell's `PATH` (macOS/Linux) so the CLI is found when launched from Finder or a launcher. Bounded by a timeout. |

Packaging and code signing: see [SIGNING.md](SIGNING.md).

## Data dir

| Mode | Location |
| --- | --- |
| Desktop | `app.getPath('userData')` (e.g. `%APPDATA%\Prompter`, `~/Library/Application Support/Prompter`, `~/.config/Prompter`) |
| Web | `~/.prompter` |
| Either | `PROMPTER_DATA_DIR` overrides |

Contents: `state.json`, `scratch/`, `trash/<provider>/...`, and in the desktop app `desktop.json`, `updater/` (settings, the encrypted GitHub token, the current download) plus Chromium profile data (including the browser pane's `Partitions/prompter-browser`). Nothing writable lives in the app bundle, which is read-only when packaged (asar).

The CLI's own files stay where the CLI keeps them. Backups of `settings.json` and `.claude.json` are written next to the originals (`*.prompter-backup`), not into the data dir, because those files can hold API keys.

## Security model

Threats: other local processes, and web pages open in any browser on the machine, trying to drive a server that can run the CLI with the user's login.

1. **Loopback only.** `start()` refuses any host other than `127.0.0.1` / `localhost`.
2. **Host check.** The `Host` header must name this server and port (blocks DNS rebinding).
3. **Origin and `Sec-Fetch-Site` checks.** Browser requests must come from the server's own origin. Other localhost ports are same-site for cookies, so `SameSite` alone isn't enough.
4. **Per-launch token.** 32 random bytes per launch (in web mode `PROMPTER_TOKEN` can fix it). The login link `/?token=...` sets an `HttpOnly; SameSite=Strict` cookie named per port and redirects to `/`, dropping the token from the URL. API clients can send `X-Prompter-Token`. Comparison is constant-time. Unauthorized API calls get 401; static assets without secrets are still served so the 401 page renders.
5. **CSP and headers.** `default-src 'self'`, no inline scripts, no remote images, `frame-ancestors 'none'`, `nosniff`, `no-referrer`, `X-Frame-Options: DENY`.
6. **Input validation.** Session ids, model ids, permission modes, env var names and free-form flags are validated before anything is spawned. Model, agent and style names must start with a letter or digit, and variadic flag values can't start with `-`, so no value can be read by the CLI as another (possibly blocked) flag. Working folders must be absolute paths to existing directories. The agent CLI is spawned with argument arrays and no shell, except the `cmd.exe` fallback for npm shims on Windows that can't be parsed: there every argument is escaped twice (cross-spawn's rules for `.cmd` targets, whose `%*` re-parses once), and arguments containing `%` or a line break are refused because no escaping makes those safe. The terminal pane runs the user's shell on purpose, and the desktop app runs the login shell once at startup to read its `PATH`.
7. **Environment variables from the UI.** The advanced options can add env vars to a CLI run, but not ones that inject code into or change how the CLI itself is loaded: `NODE_OPTIONS`, `NODE_PATH`, `NODE_REPL_EXTERNAL_MODULE`, `BUN_OPTIONS`, `ELECTRON_RUN_AS_NODE`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `LD_AUDIT`, `DYLD_*`, `CLAUDE_BIN`, `CLAUDE_CONFIG_DIR` (Prompter reads transcripts and settings from the config dir, so it must match) and `PROMPTER_*` (`envAllowed` in `providers/claude/args.js`). The point is the compliance rule "the user's own, unmodified CLI", not a sandbox: the user can run anything in the terminal pane anyway. API, proxy and CA settings and `CLAUDE_CODE_*` switches pass through.
8. **Config files.** `settings.json` and `~/.claude.json` are written via a temp file and rename (atomic, original mode kept, symlinks written through), with a `*.prompter-backup` of the previous version next to the original. Settings key paths can't contain `__proto__`, `prototype` or `constructor`. In `~/.claude.json` only `projects[<folder>].hasTrustDialogAccepted` is ever changed. The CLI can write that file at the same moment; that race is inherent to sharing the file and would lose at most one of the two writes.
9. **Electron.** The app window is sandboxed and context-isolated without Node; every IPC call is checked to come from the app page in the main window; navigation away from the app and `<webview>` are blocked; only notification and clipboard permissions are granted. `shell.openPath` never receives executables or scripts (the same check as `/api/open`), `shell.openExternal` only http(s) and mailto links. Context-menu items from the page are plain data, validated in main, and only the renderer runs the chosen item. Browser-pane pages live in a separate profile and can't reach the app's cookie or token. Packaged builds flip Electron fuses before signing (`scripts/packaging/fuses.js`): no `ELECTRON_RUN_AS_NODE`, no `NODE_OPTIONS`, no `--inspect`, app code only from `app.asar`, so the signed binary can't be borrowed as a signed Node runtime; `verify-package.js` checks them in CI.
10. **Built-in MCP server.** `/mcp` sits behind the same gate and needs a per-process token (handed to each CLI run in a 0600 temp file, revoked when it exits) or the launch token; the UI cookie doesn't open it. Tool arguments are validated (http(s) URLs only, terminal folders inside the session folder, one-line commands), screenshots are rate-limited, and pages are only read in an isolated world. Details in [MCP.md](MCP.md#security-model).
11. **Credentials.** Prompter never reads the CLI's credentials file or keychain entries; sign-in runs the CLI's own commands in a terminal. Provider environments never receive `PROMPTER_*` variables.
