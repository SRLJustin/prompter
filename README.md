# Prompter

A desktop front end for coding-agent CLIs. Prompter runs **your own installed agent CLI** with **your own login** and gives it a chat UI, a real terminal view, session history, model and cost information, and settings editors.

Today Prompter supports one provider: **Claude Code** (the `claude` CLI). The code is built around a provider interface so other agents (Codex CLI, Gemini CLI, Aider, OpenCode, …) can be added. **If you use another agent, please contribute a provider** — see [CONTRIBUTING.md](CONTRIBUTING.md).

> Prompter is an independent project. It is **not affiliated with, endorsed by, or sponsored by Anthropic**. "Claude" and "Claude Code" are trademarks of Anthropic and are used here only to name the CLI Prompter can drive.

## How it works

- Chat turns run `claude -p --output-format stream-json --resume <id>` and stream the reply to the UI. Sessions use the CLI's own system prompt, settings (`~/.claude/settings.json`), CLAUDE.md, plugins, hooks and login.
- The Terminal view runs the interactive CLI in a pseudo-terminal, so every slash command (`/login`, `/model`, `/config`…) works.
- Session lists and transcripts are read from the CLI's own files (`~/.claude/projects`).

### What Prompter never does

- It never reads, copies, stores, proxies or transmits your Claude credentials or OAuth tokens. Sign-in and sign-out run the CLI's own `claude auth login` / `logout`.
- It only launches the unmodified `claude` binary you installed. It doesn't bundle or patch it.
- It serves only you, on this machine: the local server binds to `127.0.0.1`, checks the Host and Origin of every request, and requires a random per-launch token. It never routes requests for other users.

## Run

Requirements: Node 18.17+ and the [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) installed and signed in.

Headless web mode (development):

```bash
npm install      # optional: installs node-pty for the terminal view
npm run web
```

Open the printed link (`http://127.0.0.1:4747/?token=…`). It signs that browser in with an HttpOnly cookie; the token changes every launch.

The desktop app (Electron) is the main way to use Prompter; packaging is set up separately.

Environment variables:

| Variable | Meaning |
| --- | --- |
| `PORT` | Port for web mode (default 4747, falls back to a free port). |
| `PROMPTER_DATA_DIR` | Where Prompter keeps its state (default `~/.prompter`). |
| `PROMPTER_TOKEN` | Fixed launch token instead of a random one (scripts, testing). |
| `CLAUDE_BIN` | Path or name of the `claude` executable. |
| `CLAUDE_ARGS` | Extra flags passed to every chat turn. |

API clients other than the browser can send the token in an `X-Prompter-Token` header.

### Platforms

- **Windows**: finds `claude.exe` (native installer) or the npm `claude.cmd` shim. The terminal view needs `node-pty` (bundled in the desktop app).
- **macOS / Linux**: the terminal view uses `node-pty` when available, else a small Python bridge (`python3`) in web mode.

## Data

Prompter's own state lives in its data dir (`~/.prompter` in web mode, the OS app-data folder in the desktop app):

- `state.json`: pins, archive, preferences, model checks, plan usage.
- `scratch/`: folders for "No folder" sessions.
- `trash/`: transcripts you delete (move a file back to restore it).

Before Prompter edits `~/.claude/settings.json` or `~/.claude.json`, it keeps the previous version next to the file (`*.prompter-backup`). These backups stay in the CLI's own folder because those files can contain API keys.

Run options (model, effort, advanced flags…) are kept in the UI's local storage.

## Features

- **Sidebar**: pinned sessions (new sessions pin themselves), folders, archived. Right-click a session: open, open in terminal, pin, rename (same record as the CLI's `/rename`), mark unread, archive, copy resume command / ID / path, open folder, new session here, delete.
- **Sidebar footer**: Chat / Terminal switch (Ctrl+`), plan usage bars, account with sign in / switch and sign out.
- **Chat**: live token streaming, tool rows with diffs, todo checklists, highlighted code.
- **New session**: pick a folder (or **No folder**) and an instruction set before the first message.
- **Message bar**: folder, instructions (CLI default, captured prompts, custom, extra instructions), context usage ring, API-equivalent cost, permission mode, model picker (account models, favourites, effort, fast mode, 1M context), advanced options (fallback order, agent, output style, spend cap, env vars, tool lists, MCP, every other CLI flag, live command preview).
- **Settings**: account, Claude Code defaults written to `~/.claude/settings.json`, a full editor for that file, Prompter preferences.
- **Cache warning** when the prompt cache expired or a switch will re-send the whole context.

Shortcuts: Enter send, Shift+Enter newline, Esc stop, Ctrl+K new session, Ctrl+B toggle sidebar, `/` command suggestions.

## Layout

```
bin/web.js                      headless web mode
src/server/index.js             start({ host, port, dataDir, token, platformHooks })
src/server/routes.js            HTTP API
src/server/security.js          Host/Origin checks, launch token
src/server/runs.js              chat turns (SSE)
src/server/terminals.js, pty.js interactive terminals (node-pty or python bridge)
src/server/providers/           provider registry + interface
src/server/providers/claude/    everything specific to the Claude Code CLI
src/web/                        the UI
```

## Notes

- Chat turns use print mode (`claude -p`), whose built-in prompt is the Agent SDK flavour. For the interactive CLI's exact prompt, pick "CLI (interactive)" under Instructions, or use the Terminal view.
- Prompter strips `CLAUDE*` variables inherited from whatever launched it, so runs behave like a plain terminal.
- Use of Claude Code through Prompter is subject to Anthropic's terms for your account. Keep Prompter for your own use; don't share access to it.
