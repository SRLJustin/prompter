# Claude Deck

Local web UI over the real `claude` CLI. Every turn runs `claude -p --resume <id> --output-format stream-json`, so sessions use the CLI's own system prompt, settings (`~/.claude/settings.json`), CLAUDE.md, plugins, hooks and login. No dependencies beyond Node 18+.

## Run

```bash
node server.js
```

Open http://127.0.0.1:4747

- Inside the Claude desktop app: open that URL in the built-in browser pane.
- As its own app window: in Chrome/Edge open the URL, then menu → "Install Claude Deck" (or Cast, save and share → Install page as app).

Shortcuts: Enter send, Shift+Enter newline, Esc stop, Ctrl+K new session, Ctrl+B toggle sidebar, `/` command suggestions.

Env vars: `PORT`, `HOST` (default `127.0.0.1`), `CLAUDE_BIN` (default `claude`), `CLAUDE_ARGS` (extra flags passed to every turn, e.g. `--append-system-prompt "..."`).

## What it does

- **Sidebar**: Pinned sessions first (sessions started in Deck pin themselves), then folders, then Archived. Right-click (or ⋯) a session: Open, Open in terminal, Pin, Rename (writes the same record as the CLI's `/rename`), Mark as unread/read, Archive, Copy resume command / session ID / folder path, Open folder, New session in this folder, Delete (moves the transcript to `~/.claude/deck-trash`).
- **Sidebar footer**: Chat / Terminal switch (Ctrl+`), plan usage bars (5-hour / weekly, reported by the CLI after each reply), account with sign in / switch (`claude auth login`) and sign out.
- **Chat**: full-width, live token streaming, tool rows with diffs, todo checklists, highlighted code.
- **Terminal**: the real interactive CLI in a pseudo-terminal, so every slash command works (`/login`, `/model`, `/config`…). Interactive-only commands typed in chat open there.
- **New session**: pick a folder (or **No folder**, a fresh scratch folder in `~/.claude-deck/scratch`) and an instruction set before the first message.
- **Settings** (gear, bottom left): account, Claude Code defaults written to `~/.claude/settings.json`, and a full editor for that file (backup kept as `settings.json.deck-backup`).
- **Message bar** (all dropups):
  - Folder: `RoeLite (/mnt/e/GitHub/RoeLite)` with copy path, open folder, resume in terminal, copy resume command; for new sessions, pick or type a folder.
  - Instructions: Session/CLI default, Claude Code CLI, Claude desktop app, or Custom, with an eye button to read each one, plus optional extra instructions. Works for new and existing sessions (existing ones use `--system-prompt-snapshot off`).
  - Context ring: exact `/context` breakdown and session cost.
  - Model: the models the CLI reports for the signed-in account, priced from the CLI's own price data, grouped Favourites (star any model) / Latest (newest per family) / Other, with that model's effort, fast mode and 1M options below. Optional access check per account.
  - Advanced options: draggable fallback order, agent, output style, spend cap, custom model ID, env vars, tool allow/block lists, extra folders, MCP, setting sources and every other CLI flag, with a live command preview.
- **Cache warning**: above the input when the prompt cache expired or a model/instructions switch will re-send the whole context; replies over 50k tokens need a second Send.

## Notes

- Chat turns use print mode (`claude -p`), whose built-in prompt is the Agent SDK flavour. For the interactive CLI's exact prompt, pick "CLI (interactive)" under Instructions, or use the Terminal view.
- Deck strips `CLAUDE*` variables inherited from whatever launched it (e.g. the desktop app), so runs behave like a plain terminal.
- Resumed sessions may keep the model they last used; the turn footer shows the model that actually ran.
- Personal use only: keep it bound to 127.0.0.1 and don't share access. See Anthropic's Claude Code legal and compliance page.
