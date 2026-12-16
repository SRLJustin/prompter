# Built-in MCP server

Prompter gives every agent CLI session it launches a small set of tools of its own, the way the Claude desktop app gives its sessions browser and terminal tools, plus tools to look at and drive Prompter's own window. They form an [MCP](https://modelcontextprotocol.io) server named `prompter`. Claude Code shows them as `mcp__prompter__<tool>`.

There is no HTTP endpoint. The MCP server lives in the app's main process and listens on a local socket only the user can open; MCP clients reach it through `prompter --mcp`, a stdio bridge. Any MCP client can be pointed at it (see [Using it from any MCP client](#using-it-from-any-mcp-client)), which is how agents and CI look at and fix Prompter's UI. On macOS the packaged app's bridge is `prompter-mcp` in `Prompter.app/Contents/Resources` (`native/mcp-relay.c`): a plain command-line program, so chat turns that start it never put a Prompter icon in the Dock. It works like `prompter --mcp` and also finds the app through `mcp-endpoint.json`.

## Tools

| Tool | Arguments | What it does |
| --- | --- | --- |
| `browser_open` | `url` | Opens an http(s) page in a new browser-pane tab, waits for it to load, returns `{ tabId, url, title, loading }`. Local dev servers (`http://localhost:3000`) are fine. |
| `browser_navigate` | `url`, `tabId?` | Loads a URL in a tab (the active one by default; opens a tab when there is none). |
| `browser_back`, `browser_forward`, `browser_reload` | `tabId?` | History navigation and reload, then waits for the load. |
| `browser_read` | `tabId?`, `maxChars?` (100 to 200000, default 20000) | The page's visible text (`innerText`), with URL and title. Read in an isolated JavaScript world, so page scripts can't intercept it. |
| `browser_screenshot` | `tabId?` | PNG of the tab as MCP image content, scaled to at most 1280 px wide. At most one per second and 20 per minute. |
| `browser_tabs` | | Tabs in the pane: id, URL, title, loading, active. |
| `terminal_open` | `cwd?` | Opens a shell tab in the terminal pane and returns its id. `cwd` must be the session's folder or a folder inside it (absolute, or relative to the session folder); default is the session folder. |
| `terminal_run` | `command`, `id?`, `waitMs?` (0 to 30000), `reason?` | Without `id`: runs the command in a tab of its own in the session folder (the user's shell, interactive, so their rc file applies), waits up to `waitMs` (default 10000) and returns its exit code and output. A command still running then wakes the session when it ends (a `terminal` wake-up, listed and cancellable like the others; cancelling stops it). The tab closes by itself a few seconds after the command ended. With `id`: types the command plus Enter into that shell and returns the output printed within `waitMs` (default 2000, stops early after 500 ms of quiet). A command still running then (one waiting for a sudo password, say) wakes the session once the shell holds the terminal again, with its output and no exit code, and the shell's tab then closes; cancelling sends it Ctrl+C. Not on Windows, where it cannot be told. |
| `terminal_read` | `id?`, `lines?` (1 to 2000, default 100) | Recent output of a tab this session started (a shell or a command, also one that ended), with escape codes removed. |
| `agents_list` | | The providers that are on (Settings, Providers) with their models; the caller's own is marked. Read-only. |
| `agent_run` | `provider`, `prompt`, `model?`, `mode?` (`read` or `edit`, default `edit`), `cwd?`, `sessionId?` | Hands a task to an agent of another provider and waits for its answer (its session is shown as a subchat of the one that asked): a Claude Code session can ask Codex for a review, a DeepSeek session can ask Claude, and so on. The work runs as an ordinary session of that provider (it appears in the sidebar), in the caller's session folder or a folder inside it, read-only or in that provider's edit mode (with full access only when **Settings, Give them full access when they edit** is on), and without a shell when that provider runs through the built-in agent. Of the built-in tools the delegate gets only the permission prompt, so it can ask the user but can't delegate further; `provider` may be left out when `model` names a model only one provider has; calls made in one reply run side by side, and at most 3 run at once. Pass `sessionId` from an earlier answer to continue. Off when **Settings, Other providers' agents** is off. |
| `notify` | `title`, `body?` | An in-app toast in every open Prompter window, plus a system notification when the window isn't focused. |
| `git_repos` | `query?` | Repositories in the Git view: path, name, GitHub owner, branch, ahead/behind, favourite. Read-only. |
| `git_status`, `git_log` | `repo?`, `limit?` (log) | Working tree status, or recent commits of the current branch. Read-only; `repo` defaults to the session folder, and a session only sees repositories inside (or containing) its folder. |

### Wake-ups (`wake_*`)

A chat turn ends when the agent stops, so an agent that has to wait for something (a CI run, a deploy, a long build) would have to sleep in a command or leave it to you. With these tools it sets a wake-up, ends its turn, and the session gets a message when the wake-up fires. Only a session's own agent has them, for its own session.

| Tool | Arguments | What it does |
| --- | --- | --- |
| `wake_after` | `seconds` (5 to 7 days), `reason`, `prompt?` | Wakes the session after the delay. |
| `wake_when_done` | `command`, `reason`, `prompt?`, `timeout_minutes?` (default 60, at most 1440) | Starts the command in the background in the session folder (`sh -c`, PowerShell on Windows; no terminal, no input) and wakes the session when it ends, with its exit code and the end of its output. For example `gh run watch 123456 --exit-status`, `gh pr checks 12 --watch`, or `until curl -sf https://host/health; do sleep 15; done`. |
| `wake_list` | | What the session is waiting for. |
| `wake_cancel` | `id` | Cancels one; a command it was waiting for is stopped. |

- **What you see.** Each wake-up is a line above the message box: what the agent said it is waiting for, when it wakes or how long the command has run, and a button to cancel it. The sidebar marks the session with a clock.
- **When it fires** the session gets a message like one you queued: sent at once when the session is idle, after the current reply otherwise. The chat shows it as "Woke up: (reason)" with the command and output behind it. The turn runs with the model and permission mode of the turn that set the wake-up.
- **Check-ins.** A `wake_when_done` command does not leave the agent waiting blind until it ends or times out: while it runs, the session gets a check-in every minute (`check_in_minutes`, 1-30) saying how long it has run, with its output since the last check-in. The agent checks that the wait is going as it should and deals with a stuck or mistaken one (and cancels it) instead of sitting out the timeout; if all is well it says so in a line. Check-ins only go out while the session is idle with nothing queued, so they never pile up, and they show in the chat as "Checked in: (reason)".
- **Runs an agent forgot.** When a reply starts a GitHub Actions run (`gh workflow run`, `gh run rerun`) and ends without waiting for it, Prompter sets the wait itself (`src/server/runWatch.js`): a `gh run watch <id> --exit-status` wake-up, shown like any other with the workflow's name and run number, and the agent is woken with the run's result and told to carry on. It is not set when something already waits for that run (a wake-up or a background command naming it), when the run has finished, or while the agent still has background work going. The run is found in the command's output (gh prints its URL), or else as the newest run of that workflow since the command.
- **Restarts.** Wake-ups are saved in `<dataDir>/wakes.json`. After Prompter restarts, a timer that came due meanwhile fires at once, and a command is started again, so the tool asks for commands that only wait or check.
- **Limits.** Ten per session. `wake_when_done` runs a command unattended, so the agent's permission mode applies to it as to any tool that runs commands; the built-in agent only has it in Full access.

### Prompter's own window (`app_*`)

| Tool | Arguments | What it does |
| --- | --- | --- |
| `app_state` | | Version, platform, data dir, window state, and the UI's state: mode (prompting, code or git), view (chat or terminal), open session, selected Git repository, open panes and dialogs, sign-in state, visible banners, focused element, browser-pane tabs, and the last UI console errors. Start here. |
| `app_screenshot` | `maxWidth?` (200 to 2560, default 1280) | PNG of the main window as MCP image content. The browser pane's page is a separate view; capture it with `browser_screenshot`. At most one per second and 20 per minute. |
| `app_dom` | `selector?`, `maxChars?` (500 to 200000, default 20000), `includeHidden?` | An indented outline of the visible UI: tag, id, classes, role, labels, `data-*` attributes, field values (never password fields) and text. Interactive elements are marked `*`. Terminal tabs show their visible text to MCP clients connected with the app token; for session agents (grants) their contents are left out. |
| `app_click` | `selector?` or `text?`, `index?`, `action?` (`click`, `double`, `right`, `hover`) | Finds the element by CSS selector, or by visible text / `aria-label` / `title` (exact match first, then contains), scrolls it into view and sends real mouse input to its centre. `hover` only moves the pointer, for hover styles and tooltips. Reports what it hit and whether something covers it. |
| `app_type` | `text`, `selector?` or `label?`, `index?`, `clear?`, `enter?` | Clicks the target (if given) to focus it, optionally selects its content, inserts the text as typed input, and optionally presses Enter. Works in inputs, the composer and (app token only) terminals. |
| `app_key` | `key`, `repeat?` (1 to 50) | Presses a key or shortcut on the focused element: `Enter`, `Escape`, `Tab`, `Down`, `F5`, `a`, `Ctrl+K`, `Ctrl+Shift+G`, `Mod+J` (`Mod` is Cmd on macOS, Ctrl elsewhere). |
| `app_navigate` | `to` (`chat`, `new-session`, `session`, `terminal`, `git`, `code`, `settings`, `terminal-pane`, `browser-pane`), `sessionId?`, `repo?`, `file?` | Goes there the way the user would (switches mode and view, opens the session, the Git view with an optional repository, or Settings) and returns the new `app_state` UI part. |
| `app_reload` | | Reloads the renderer and waits for it. Chat runs, terminals and the browser pane live in the main process and keep running; the UI reattaches. Use after editing `src/web/`. |
| `app_logs` | `lines?` (1 to 2000, default 200), `filter?` | The main process's recent console output (a ring buffer of 2000 lines). |

Everything happens in the user's visible UI: the browser pane opens and brings the tab forward, the terminal pane opens on the shell being used, commands appear in the shell like typed ones, and `app_*` input arrives as if the user clicked and typed.

Terminal tools, `notify` and the `app_*` tools need an open Prompter window (they return an error otherwise).

### Who may use the `app_*` tools

| Caller | `app_state`, `app_dom`, `app_screenshot`, `app_logs` | `app_click`, `app_type`, `app_key`, `app_navigate`, `app_reload` |
| --- | --- | --- |
| MCP client you connected with `prompter --mcp` (app token) | Yes | Yes |
| Session agent, i.e. a CLI Prompter started (grant) | Yes; `app_dom` leaves terminal contents out | Only with Settings > Prompter > **Let session agents control the Prompter window** on (default off), and never inside a terminal (`.xterm`, `#dockHost`) |

A grant is confined to one folder; its terminal tools only reach shells it opened there. Without these rules it could type into the user's own terminal tabs, prompt other sessions through the composer, change Settings, or read other terminals through `app_dom`. The preference is `agentWindowControl` in `state.json` and applies to the next call.

For every caller, the input tools refuse while the window is hidden to the tray or minimized ("ask the user to show the window"), and every input action shows a toast in the window, such as "An agent clicked #newBtn".

Terminal tools only reach shells opened through `terminal_open` / `terminal_run` in the session's folder (or below it): never a shell the user opened in the terminal pane, the agent's own Terminal view or a sign-in terminal. An agent's tabs belong to its chat: the terminal pane shows them only while that chat is open.

### Permission prompts (`approve`)

A chat turn has no terminal to ask in: on its own an agent CLI denies (or stops at) every tool call it would have prompted for. Every provider's chat turns therefore ask through the server's `approve` tool, each in its own way:

- **Claude Code** takes a permission prompt tool: its turns start with `--permission-prompt-tool mcp__prompter__approve`, and the CLI calls the tool whenever it would prompt.
- **Codex CLI** and **Gemini CLI** ask over their protocols (app-server approval requests, ACP `session/request_permission`); their bridges call the tool for each request and give the CLI the answer.
- **The built-in agent** (API and local providers) calls it for what its permission mode refuses.

This holds in every permission mode (a mode that never prompts, like Bypass or Full access, never calls it). The tool is not for the model: it is kept out of the model's tool list, and the server lists and runs it only for the chat turn it was started for.

| | |
| --- | --- |
| The caller sends | `{ "tool_name": "Bash", "input": { "command": "...", "description": "..." }, "tool_use_id": "toolu_..." }`, with `"scope": "session"` (or `"folder"`, or `"provider"` for a rule of the caller's own CLI) when it keeps an "Always allow" answer itself; then also `"rule"` (what the answer will cover, in the caller's words) or `"always": false` (it can keep none, so the button is not offered) |
| The tool answers | One text content holding JSON: `{ "behavior": "allow", "updatedInput": <the input, unchanged> }`, the same with `"updatedPermissions": [{ "type": "addRules", "rules": [{ "toolName": "Bash", "ruleContent": "curl:*" }], "behavior": "allow", "destination": "localSettings" }]` for Always allow, or `{ "behavior": "deny", "message": "..." }` |

While the tool waits, the reply shows a card with the tool, what it wants to do (the command, the diff, the URL, else the raw input) and **Allow once**, **Allow all this turn**, **Always allow** (in this folder or in this session, see below) and **Deny** with an optional reason for the model. The turn waits as long as the answer takes, and other tool calls of the turn are not held back. A window that opens the session later shows the card (or, once answered, its outcome); a session that is not in view gets a toast, a dot in the sidebar and, when the window is not focused, a system notification.

- **The built-in agent** (API and local providers) uses the same tool for the calls its permission mode refuses: a command or an edit in Read only, a write outside the session folder or into `.git` in Edit files, a window tool outside Full access. It sends `"scope": "session"` with the call, the card then offers **Always allow in this session**, and the agent keeps the returned rule in the session's transcript instead of any settings file. The tool is not in the model's tool list.
- **Questions.** When the model asks you something with an `AskUserQuestion` tool call (Claude Code's tool; other providers' questions are mapped to it), that call comes here too. The card then shows the questions themselves: each with its options to click and a field for an answer of your own. One single-choice question is answered by the click; several questions are shown one at a time with **Previous** and **Next**, and **Send** on the last one. An option's `preview` shows beside the options while it is picked or pointed at. The tool answers `{ "behavior": "allow", "updatedInput": { ...input, "answers": { "<question>": "<label>" } } }` (several labels joined with `, `), which is where the CLI reads the answers from. **Skip** denies the call with a message telling the model to carry on with its best judgment.
- **Always allow** means what the caller can keep, and the card says which. Without a scope the CLI keeps its own rules: the answer adds a rule to its local settings of the session folder (Claude Code: `.claude/settings.local.json`, named by the provider's `permissionRuleFile`), as the CLI's own "don't ask again" does, so the CLI stops asking for matching calls there in every later turn and in the terminal. With `"scope": "session"` the caller keeps the answer for the session (Codex CLI: accepted for the session; Gemini CLI: its "always" option for the session; the built-in agent: a rule in the session's transcript), and the card offers **Always allow in this session**; file changes Codex reports as one patch (`apply_patch`) can be allowed that way too. Prompter builds the rule and shows it on the card: a command prefix for `Bash` / `PowerShell` (`Bash(curl:*)`, with the subcommand for `git`, `npm` and the like: `Bash(git push:*)`; only the exact command line for `sudo`, shells, interpreters and compound commands), the host for `WebFetch` (`WebFetch(domain:example.com)`), the tool for `WebSearch` and MCP tools. File tools get no such button: use the Accept edits mode.
- **Bypass permissions.** In that mode the CLI still asks about the few calls its own safety checks hold back. You chose not to be asked, so the call is allowed at once and the chat only notes "Allowed by itself (Bypass permissions)". Questions from the agent still wait for your answer. Switching to this mode while a reply runs applies to that reply too, a prompt that is already waiting included.
- **Denied without an answer.** Stopping the turn, the turn ending and quitting Prompter deny every prompt still waiting, each with a message saying which. If the bridge loses its connection to Prompter (a restart), the CLI gets an error for the call and does not run the tool; a turn that outlives a restart has no built-in tools any more, so its later prompts end the same way.
- **Without the built-in tools** (Settings, Built-in tools off, or the socket failed to open) there is nothing to ask through, and the CLI denies what it would have prompted for.
- The window answers through `POST /api/run/<runId>/permission` with `{ id, allow, always?, message? }`. Only a prompt still waiting in that run is accepted, and the rule is the one the server offered with the prompt, never one from the request.
- Agents started by `agent_run` get the approve tool and no other built-in tool (their grant is limited to it), where their provider can hand its prompts to a tool: what their read-only or edit mode does not cover is asked in their own chat, under the chat that started them. With **Give them full access when they edit** on, an edit-mode delegate whose provider has a Full access mode runs in it and is never asked. Other providers' delegates get no built-in tools and keep to their mode.

## How it is injected

1. At startup the app opens its MCP socket ([`src/server/mcp/socket.js`](../src/server/mcp/socket.js)) and writes `<data dir>/mcp-endpoint.json` (mode 0600): the socket path and an **app token**, random per app process. Both are removed when Prompter quits.
2. For every chat turn (`claude -p ...`) and every Terminal view (`claude [--resume <id>]`), the back end creates a **grant**: a fresh random token tied to that process's working folder. Sign-in and sign-out terminals get none.
3. The provider adds the server to the command line (and, for a chat turn, `--permission-prompt-tool mcp__prompter__approve`; the grant is then tied to that turn's run). The Claude Code provider writes `{"mcpServers":{"prompter":{"type":"stdio","command":"<Prompter executable>","args":["--no-sandbox","--mcp"],"env":{"PROMPTER_MCP_SOCKET":"<socket>","PROMPTER_MCP_TOKEN":"<grant token>"}}}}` to a temp file (mode 0600) and passes `--mcp-config=<file>` (`--no-sandbox` only on Linux, and the app folder before `--mcp` when running from source). It does **not** pass `--strict-mcp-config`, so the user's own MCP servers keep working.
4. The CLI starts the bridge, which connects to the socket, authenticates with the grant token and copies JSON-RPC lines both ways.
5. A chat turn outlives the app (turns are detached), and so does its grant: the grants of chat turns are kept in `<dataDir>/run/mcp-grants.json` (mode 0600), by the SHA-256 of their token, never the token. After a restart the bridge connects again with the same token (it waits up to 30 seconds for the socket to be back before failing a request), so the turn keeps its tools. A grant is dropped when its turn ends, and at start when its turn is no longer known. Grants of Terminal views are not kept.
5. When the CLI process exits, the temp file is deleted and the grant is revoked; the token stops working. Files still in use when Prompter quits are deleted on exit; any left behind by a crash (their tokens died with that Prompter) are swept after 24 hours, the next time a run starts.

The command preview in the UI shows the `--mcp-config=<file>` argument, never the token.

Other providers opt in with the `mcp` capability flag: `buildTurn(opts, extras)` and `buildTerminal({ ..., mcpServers })` then receive `extras.mcpServers` (the map above) and add it in whatever form their CLI accepts. See [PROVIDERS.md](PROVIDERS.md).

## Using it from any MCP client

`prompter --mcp` is a stdio MCP server that forwards to the running app. Started outside Prompter it finds the app through `mcp-endpoint.json` in the data dir and uses the app token, which is not tied to a folder. Register it like any stdio server:

```json
{
  "mcpServers": {
    "prompter": { "command": "prompter", "args": ["--mcp"] }
  }
}
```

**The exact command for your install is in Settings > Prompter > MCP command**, with Copy buttons for the command line and, for each provider whose CLI has a command that registers an MCP server (the provider's `mcpAddCommand`), that line ready-made. Use it rather than guessing a path:

- Linux: `prompter` from a .deb/.rpm package, the path to the AppImage, or `~/.local/opt/Prompter/prompter` for the home-folder install. Add `--no-sandbox` before `--mcp`.
- macOS: `/Applications/Prompter.app/Contents/MacOS/Prompter`.
- Windows: **not** `%LOCALAPPDATA%\Prompter\Prompter.exe`. That is Squirrel's launcher stub: it starts the app and exits at once, so it can't carry stdio. The real executable is `%LOCALAPPDATA%\Prompter\app-<version>\Prompter.exe`, a path that changes with every update. Instead, the installer (and every update, and every start) writes `%LOCALAPPDATA%\Prompter\prompter-mcp.cmd`, a shim that runs the current version's exe with `--mcp`, waits for it and passes stdio and the exit code through. MCP clients start programs without a shell, so run it through `cmd /c`: `"command": "cmd", "args": ["/c", "%LOCALAPPDATA%\\Prompter\\prompter-mcp.cmd"]` (with the path expanded; Settings shows it expanded). Without the shim (a portable copy), use the path Settings shows and copy it again after updating.
- From a source checkout: `"command": "npx", "args": ["electron", "/path/to/prompter", "--mcp"]` (add `"--no-sandbox"` before `--mcp` on Linux if Electron's sandbox can't start there).
- A Prompter with a non-default data dir (`PROMPTER_DATA_DIR`) needs the same variable in the client's `env` for the server.
- With Claude Code: `claude mcp add --scope user prompter -- prompter --mcp` (Linux: `... -- prompter --no-sandbox --mcp`; Windows: `... -- cmd /c "C:\Users\<you>\AppData\Local\Prompter\prompter-mcp.cmd"`). Settings shows this line for your install.

The bridge opens no window and doesn't touch the app's profile. If Prompter isn't running (or the setting below is off), each request gets a JSON-RPC error saying so, and the next request tries again, so the client can stay configured. When stdin ends, the bridge keeps running until every request it forwarded has been answered (at most 30 seconds), so a client may write its requests, close stdin and read the replies.

This replaces the old browser "web mode" as the way to look at the UI from outside: `app_state`, `app_dom` and `app_screenshot` to see it, `app_click` / `app_type` / `app_key` / `app_navigate` to drive it, `app_reload` after editing the UI, `app_logs` for the main process.

## When the socket can't open

If the socket can't be opened at startup (an unwritable data dir, a socket folder other users can open), Prompter starts anyway without the built-in MCP server: the error goes to the log (`app_logs`, or the console), Settings > Prompter > MCP command says "Not running" with the reason, and sessions run without the tools. Restart Prompter to try again.

## Turning it off

Settings > Prompter > **Built-in tools**. When off, new chat turns and Terminal views start without `--mcp-config`, and the socket turns every client away, including `prompter --mcp` from other MCP clients; processes already running lose access too. The preference is `mcpServer` in `state.json` (default on).

## Protocol

Implemented directly in [`src/server/mcp/`](../src/server/mcp/) rather than with `@modelcontextprotocol/sdk`: `protocol.js` (JSON-RPC 2.0 with `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`), `socket.js` (the socket and its authentication), `client.js` (the client side, used by the bridge and tests), `index.js` (grants, the app token, UI events), `tools.js` (browser, terminal and notify tools), `appTools.js` (the `app_*` tools), `permissionTools.js` (`approve`), and [`../git/mcpTools.js`](../src/server/git/mcpTools.js) (read-only git tools). Prompter needs only the tools subset, and the project avoids runtime dependencies.

- Transport: newline-delimited JSON, as in MCP's stdio transport. On the socket the first line must be `{"prompter-auth":"<token>"}`, answered `{"prompter-auth":"ok"}` or with a denial and a closed connection (nothing the client sent after the refused line is read, so one connection gets one try); a client that sends nothing for 5 seconds is disconnected. The bridge does this step, so MCP clients only see standard stdio MCP.
- Protocol versions `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`: a client asking for one of them gets it, any other request gets `2025-11-25`.
- JSON-RPC batches (2025-03-26) are accepted, up to 50 messages, handled one after another. Messages from one client are handled in order, except a call to `approve`, which waits for a person and is answered whenever it is ready.
- Unknown methods answer `-32601`, unknown tools and malformed `params` `-32602`, bad JSON `-32700`. Invalid tool *arguments* and failures come back as a tool result with `isError: true`, so the model can read the message and correct itself.

The desktop side of the browser tools is [`electron/mcp-bridge.js`](../electron/mcp-bridge.js) and of the `app_*` tools [`electron/appControl.js`](../electron/appControl.js), passed to the back end as `platformHooks.browser(op, args)` and `platformHooks.app(op, args)`: direct function calls in the Electron main process. Terminal tabs, notifications and the toasts for `app_*` input actions reach the UI over the window's IPC event stream `/api/mcp/events`, which `src/web/panes.js` listens to (and reopens by itself if it ends, like an EventSource).

## Security model

- **No network listener.** The socket is a Unix domain socket (mode 0600) inside a folder only you can open (0700): `<data dir>/run/mcp.sock`, or `$XDG_RUNTIME_DIR/prompter-<hash>.sock` when the data dir's path is too long for a socket (the runtime dir is 0700 by spec, and checked), or, without a private runtime dir, a fresh 0700 folder in the temp dir. The folder is what keeps other users out, so the socket is never reachable between `bind()` and `chmod()`, and the process-wide umask is never changed. A `run` folder that is left open is tightened to 0700, and Prompter refuses to bind in a folder it can't make private. On Windows it is a named pipe, `\\.\pipe\prompter-<hash of user and data dir>-<random per run>-mcp` (clients read the name from the endpoint file or the grant's environment, so nobody can create it first); Node can't set a pipe's access list, so there the token is what keeps other users out (by default they can't write to the pipe, and nothing is answered before the token), and the endpoint file is private through the user-only access of `%APPDATA%`. Nothing listens on TCP.
- **Token per process.** Each CLI process gets its own random 32-byte token, revoked when the process exits. Tokens are looked up by SHA-256 hash; the app token is compared in constant time. The app token lives only in memory and in the 0600 endpoint file, which is deleted on quit. Wrong or missing tokens are refused before any JSON-RPC is read.
- **The token stays out of reach of pages and the process list.** Grant tokens are in a 0600 temp file and the bridge's environment, not on the command line, and nothing from Prompter is ever passed to page content: pages are only read and captured.
- **Validated input.** Every argument is type- and range-checked. URLs must be `http:` or `https:` without credentials (`file:`, `javascript:`, `data:` and the like are refused), and Prompter's own address is refused by the pane. Commands are one line without control characters. Tab and terminal ids must be UUIDs of existing tabs.
- **Folder limits.** `terminal_open` resolves symlinks and only accepts the session's folder or folders inside it; if the session folder no longer exists, it refuses. `terminal_run` and `terminal_read` only reach shells opened through these tools that started in the session's folder (the app token reaches all of those, never the user's own shells).
- **Browser isolation unchanged.** The pane keeps its own sandboxed profile (`persist:prompter-browser`) with no preload; `browser_read` runs in an isolated world.
- **Rate limit.** Screenshots: one per second, 20 per minute (browser and app screenshots each).
- **Visible.** Tools act on the panes and the window the user sees and bring them forward; nothing runs hidden.
- **`app_*` input tools act as the user, so only you hand them out.** They can press anything in Prompter's UI, so they are not confined to a folder. Only the app token (MCP clients you connect) gets them; session agents get them only with the **Let session agents control the Prompter window** setting on, and even then never inside a terminal. They refuse while the window is hidden or minimized and announce every action with a toast. Session agents' `app_dom` leaves terminal contents out. All `app_*` tools run only Prompter's own UI code (element lookup and the outline run in Prompter's page, never in a browser-pane page), password fields are never read, and they are part of the Built-in tools setting; turn it off to remove them.
- **Same-user boundary.** The socket and endpoint file keep out other users and web pages. A program running as you can read the endpoint file, as it can read everything else you own; the per-folder limits above keep agents from wandering by accident, they are not a wall against your own processes.
- **`approve` belongs to one chat turn.** It only runs for a grant that the back end tied to a chat turn, and it asks in that turn only; the app token and Terminal view grants don't have it. What it shows comes from a model, so the window escapes all of it, and the answer route takes nothing but allow or deny, the Always flag and a one-line reason.

These tools give the agent little it couldn't already do through its own shell tools; they make the work visible in Prompter's panes. The agent's own permission settings still apply to them, as to any MCP tool: a tool that is not allowed asks first, in a chat turn through the card described under [Permission prompts](#permission-prompts-approve) (without the built-in tools a `-p` turn can't ask, and the CLI denies it).

## Trying it by hand

With Prompter running, pipe JSON-RPC lines into the bridge:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"sh","version":"1"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"app_state","arguments":{}}}' \
  | prompter --mcp
```

(`npx electron . --mcp` from a source checkout.) `npm run smoke` drives the browser, terminal and `app_*` tools over the socket and through a `--mcp` bridge process, and reports the results under `ui.mcp` and `ui.mcpStdio`.
