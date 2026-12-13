---
name: mcp-tools
description: Work on Prompter's built-in MCP server and its tools - "add an MCP tool", "the app_ tools", "the browser tools", "wake_when_done", "wake up the session", "agent_run", "permission prompt", "the approve tool", "a tool is missing", "MCP grant", tools a session lost. Where each tool is declared, what an added tool must touch, who may call what.
argument-hint: "[tool name]"
---

# mcp-tools

Agents reach the running app through a local socket; `prompter --mcp` bridges stdio to it.

## Where things live
- `node .claude/tools/atlas.js mcp [text]`: every tool name with its file and line.
- `src/server/mcp/index.js`: the server, the grants (a token per run, tied to the run's folder) and the
  `instructions` text every client reads. `src/server/mcp/protocol.js`: the tool shape and `ToolError`.
  `src/server/mcp/socket.js`: the socket.
- Tools by file: `src/server/mcp/tools.js` (browser, terminal, notify), `src/server/mcp/appTools.js` (`app_*`),
  `src/server/mcp/agentTools.js` (`agents_list`, `agent_run`), `src/server/mcp/wakeTools.js` with
  `src/server/wakes.js`, `src/server/mcp/permissionTools.js` (`approve`, the permission cards),
  `src/server/git/mcpTools.js` (`git_*`).
- `electron/mcp-stdio.js` and `electron/mcp-bridge.js`: the bridge and what the tools reach in the main process.
  `src/web/agent.js`: the window's side of `app_*`.
- `docs/MCP.md`: the tool tables, who may use `app_*`, the security model.
- Tests: `test/mcp.test.js`, `test/mcp-scope.test.js`, `test/mcp-grants.test.js`, `test/wakes.test.js`,
  `test/permissions.test.js`. `npm run smoke` calls the tools over the socket and through `--mcp`.

## Add or change a tool
1. Declare it beside its family: `name`, `description`, `inputSchema` (`additionalProperties: false`),
   `annotations.title`, `run(args, ctx)`; `visible(ctx)` to hide it from callers that may not use it. Throw
   `ToolError` for anything the model should read as an error.
2. The description is the model's only manual: say when to use it and what to do afterwards (see the wake tools).
3. A new family or a new reason to use the server: add it to `instructions` in `src/server/mcp/index.js`.
4. `docs/MCP.md` table, `CHANGELOG.md`, a test next to the family's tests.

## Traps
- A session that was running when the app restarted has no built-in tools until its next turn.
- A tool is filtered twice: `visible(ctx)` and the grant's `only` list. "Missing tool" is usually one of them.
- "A wait with a 3 hour timeout for something that takes minutes": the agent picks `timeout_minutes` itself, so the
  fix is the argument's description in `src/server/mcp/wakeTools.js` (it says about twice the expected wait), not
  the default in `src/server/wakes.js`. The row's "gives up at" is `timeoutAt` (`src/web/app.js`, section "wake-ups").
- A card that stays open after the agent moved on (a message sent past a question): the CLI cancels the call with
  `notifications/cancelled`; `protocol.js` aborts that call's `ctx.signal` (reason `'cancelled'`) via the socket's
  per-client `ctx.calls`, and `runs.ask` settles it. A waiting tool must listen to `ctx.signal` (`test/mcp-cancel.test.js`).
- An "asks permission" toast with nothing to answer: `approve` emits the UI `permission` event only when `runs.ask(...).waiting` (Bypass and "Allow all this turn" settle at once).
- `terminal_run` without id = a `kind: 'command'` pty (`shellOnce` in `src/server/shell.js`); still running after `waitMs` -> `wakes.addTerminal` (`finish` on `terms.whenDone`). With id: still running after the quiet wait (`terms.busy`: tty foreground group on Linux, pty process name on macOS, null on Windows) -> `wakeWhenIdle` polls each second and finishes with `code: null`, then kills the shell (an agent's tab, `scope` set, closes itself on exit in `panes.js`). The tools get `wakeApi` (`routes.js`), not `wakes.js` itself: a new `add*` must be added there too. Tabs carry `scope` (`chatOf`: session id or `run:<id>`); `setDockScope` in `src/web/panes.js` shows only the open chat's.
- Text a tool returns from a web page or a terminal is untrusted data; keep saying so in descriptions.

## Keep this current
If you had to search for something this skill should have told you, or found a line here wrong, fix this file
before the turn ends. Keep it a playbook: paths, steps, traps. No history, and delete what a new line replaces.
