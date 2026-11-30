# Built-in MCP server

Prompter gives every agent CLI session it launches a small set of tools of its own, the way the Claude desktop app gives its sessions browser and terminal tools. They are served by Prompter's local server as an [MCP](https://modelcontextprotocol.io) server named `prompter`. Claude Code shows them as `mcp__prompter__<tool>`.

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
| `terminal_run` | `command`, `id?`, `waitMs?` (0 to 30000, default 2000) | Types one command line plus Enter into a shell tab, as if the user typed it, and returns the output printed within `waitMs` (stops early after 500 ms of quiet). Without `id`, uses the last shell this session opened, or opens one. |
| `terminal_read` | `id?`, `lines?` (1 to 2000, default 100) | Recent output of a shell tab with escape codes removed. |
| `notify` | `title`, `body?` | An in-app toast in every open Prompter window, plus a system notification when the window isn't focused. |

Everything happens in the user's visible UI: the browser pane opens and brings the tab forward, the terminal pane opens on the shell being used, and commands appear in the shell like typed ones.

**Web mode.** Browser tools need the desktop app (the pane is a native Electron view); in web mode they are still listed, marked "Desktop app only" in their description, and return an error saying so. Terminal tools and `notify` work in both modes, but need an open Prompter window to show the result in (they return an error otherwise).

Terminal tools only reach shells opened through `terminal_open` / `terminal_run` in the session's folder (or below it): never a shell the user opened in the terminal pane, the agent's own Terminal view or a sign-in terminal. Each chat turn is a new process, so `terminal_run` without `id` reuses the newest such shell in the session folder.

## How it is injected

1. Prompter's server serves MCP over Streamable HTTP at `POST http://127.0.0.1:<port>/mcp` (JSON responses only; `GET` answers 405, since the server never sends requests or notifications of its own).
2. For every chat turn (`claude -p ...`) and every Terminal view (`claude [--resume <id>]`), the server creates a **grant**: a fresh random token tied to that process's working folder. Sign-in and sign-out terminals get none.
3. The provider adds the server to the command line. The Claude Code provider writes `{"mcpServers":{"prompter":{"type":"http","url":"http://127.0.0.1:<port>/mcp","headers":{"X-Prompter-Token":"<grant token>"}}}}` to a temp file (mode 0600) and passes `--mcp-config=<file>`. It does **not** pass `--strict-mcp-config`, so the user's own MCP servers keep working.
4. When the process exits, the temp file is deleted and the grant is revoked; the token stops working. Files still in use when Prompter quits are deleted on exit; any left behind by a crash (their tokens died with that Prompter) are swept after 24 hours, the next time a run starts.

The command preview in the UI shows the `--mcp-config=<file>` argument, never the token.

Other providers opt in with the `mcp` capability flag: `buildTurn(opts, extras)` and `buildTerminal({ ..., mcpServers })` then receive `extras.mcpServers` (the map above) and add it in whatever form their CLI accepts. See [PROVIDERS.md](PROVIDERS.md).

## Turning it off

Settings > Prompter > **Built-in tools**. When off, new chat turns and Terminal views start without `--mcp-config`; processes already running keep the tools until they exit. The preference is `mcpServer` in `state.json` (default on).

## Protocol

Implemented directly in [`src/server/mcp/`](../src/server/mcp/) (`protocol.js`: JSON-RPC 2.0 with `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`; `index.js`: HTTP transport, grants, UI events; `tools.js`: the tools) rather than with `@modelcontextprotocol/sdk`. Prompter needs only the tools subset over a single POST endpoint, which is about 150 lines, and the project avoids runtime dependencies.

- Protocol versions `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`: a client asking for one of them gets it, any other request gets `2025-11-25`. A `MCP-Protocol-Version` header with an unknown version is refused with 400.
- JSON-RPC batches (2025-03-26) are accepted, up to 50 messages, handled one after another.
- Unknown methods answer `-32601`, unknown tools and malformed `params` `-32602`, bad JSON `-32700`. Invalid tool *arguments* and failures come back as a tool result with `isError: true`, so the model can read the message and correct itself.

The desktop side of the browser tools is [`electron/mcp-bridge.js`](../electron/mcp-bridge.js), passed to the server as `platformHooks.browser(op, args)`: a direct function call in the Electron main process, not a network hop. Terminal tabs and notifications reach the UI over an SSE stream, `GET /api/mcp/events`, which the UI (`src/web/panes.js`) listens to.

## Security model

- **Same gate as the rest of the server.** `/mcp` is on the loopback-only server behind the Host, Origin and `Sec-Fetch-Site` checks ([ARCHITECTURE.md](ARCHITECTURE.md#security-model)), so web pages, including those in the browser pane, can't call it.
- **Token per process.** Each CLI process gets its own random 32-byte token, sent as `X-Prompter-Token` (or `Authorization: Bearer`). It only opens `/mcp`, not the rest of the API, and is revoked when the process exits. Tokens are looked up by SHA-256 hash. The launch token also works on `/mcp` (scripts, `npm run smoke`); the UI's cookie does not. Requests without a valid token get 401.
- **The token stays out of reach of pages and the process list.** It's in a 0600 temp file, not on the command line, and nothing from Prompter is ever passed to page content: pages are only read and captured.
- **Validated input.** Every argument is type- and range-checked. URLs must be `http:` or `https:` without credentials (`file:`, `javascript:`, `data:` and the like are refused), and Prompter's own address is refused by the pane. Commands are one line without control characters. Tab and terminal ids must be UUIDs of existing tabs.
- **Folder limits.** `terminal_open` resolves symlinks and only accepts the session's folder or folders inside it; if the session folder no longer exists, it refuses. `terminal_run` and `terminal_read` only reach shells opened through these tools that started in the session's folder (the launch token reaches all of those, never the user's own shells).
- **Browser isolation unchanged.** The pane keeps its own sandboxed profile (`persist:prompter-browser`) with no preload; `browser_read` runs in an isolated world.
- **Rate limit.** Screenshots: one per second, 20 per minute.
- **Visible.** Tools act on the panes the user sees and bring them forward; nothing runs hidden.

These tools give the agent nothing it couldn't already do through its own shell tools; they make the work visible in Prompter's panes. The agent's own permission settings still apply to them (for example, in `-p` mode a tool must be allowed before it runs, as with any MCP tool).

## Trying it by hand

```bash
PROMPTER_TOKEN=dev npm run web
curl -s -H 'Content-Type: application/json' -H 'Authorization: Bearer dev' http://127.0.0.1:4747/mcp \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
curl -s -H 'Content-Type: application/json' -H 'Authorization: Bearer dev' http://127.0.0.1:4747/mcp \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"notify","arguments":{"title":"Hi","body":"from curl"}}}'
```

`notify` needs the UI open in a browser to show the toast. `npm run smoke` drives the browser and terminal tools in the desktop app and reports the results under `ui.mcp`.
