# Prompter

A desktop front end for coding-agent CLIs. Prompter runs **your own installed agent CLI** with **your own login** and gives it a chat UI, a real terminal view, a terminal pane with your shell, an in-app browser pane, session history, model and cost information, and settings editors.

Today Prompter supports one provider: **Claude Code** (the `claude` CLI). The server is built around a [provider interface](docs/PROVIDERS.md) so other agents can be plugged in. **If you use Codex CLI, Gemini CLI, Aider, OpenCode or any other agent, please open a pull request adding a provider** (or improving anything else). See [CONTRIBUTING.md](CONTRIBUTING.md).

> Prompter is an independent project. It is **not affiliated with, endorsed by, or sponsored by Anthropic**. "Claude" and "Claude Code" are trademarks of Anthropic and are used here only to name the CLI Prompter can drive.

<!-- Screenshots: replace these placeholders with real captures (docs/screenshots/*.png). -->
| Chat | Terminal view | Panes |
| --- | --- | --- |
| _screenshot: chat with tool rows and diffs_ | _screenshot: interactive CLI in the Terminal view_ | _screenshot: terminal pane + browser pane_ |

## Features

- **Chat** with live token streaming, tool rows with diffs, todo checklists and highlighted code. Sessions use the CLI's own system prompt, settings, `CLAUDE.md`, plugins, hooks and login.
- **Terminal view**: the interactive CLI in a real pseudo-terminal (xterm.js), so every slash command (`/login`, `/model`, `/config`, ...) works. Switch with Ctrl+`.
- **Terminal pane** (Ctrl+J): tabs of your own shell in the session's folder. Resizable, kept running across UI reloads, killed when you close the tab or quit.
- **Browser pane** (desktop app, Ctrl+Shift+B): tabs, URL bar, back / forward / reload, open in your browser. Local dev-server links (`localhost`, `127.0.0.1`, `*.localhost`) open there; other links open there while the pane is showing, else in your browser. Ctrl/Cmd- or Shift-click always uses your browser. Pages run sandboxed in their own profile, separate from Prompter's.
- **Built-in tools** for every session: Prompter adds its own MCP server (`prompter`) to each chat turn and Terminal view, next to your MCP servers, so the agent can open, read and screenshot pages in the browser pane, run commands in a terminal-pane shell you can watch, and send you a notification. Turn it off in Settings. See [docs/MCP.md](docs/MCP.md).
- **Sidebar**: pinned sessions (new sessions pin themselves), folders, archived. Right-click a session to open it, open it in the terminal, pin, rename (same record as the CLI's `/rename`), mark unread, archive, copy the resume command / ID / path, open its folder, start a new session there, or delete it.
- **Sidebar footer**: Chat / Terminal switch, plan usage bars, account with sign in / switch and sign out.
- **New session**: pick a folder (or **No folder**, which makes a scratch folder) and an instruction set before the first message.
- **Message bar**: folder, instructions (CLI default, captured system prompts, custom, extra instructions), context usage ring, API-equivalent cost, permission mode, model picker (account models, favourites, effort, fast mode, 1M context) and advanced options (fallback order, agent, output style, spend cap, env vars, tool lists, MCP, every other CLI flag, live command preview).
- **Themes**: RoeLite (warm black and gold, the default), Claude (the original Claude Deck look, dark and light), Midnight, Paper, High contrast, Nord and Solarized, plus a System / Dark / Light mode for themes with both variants. See [docs/THEMES.md](docs/THEMES.md).
- **Settings**: account, Claude Code defaults written to `~/.claude/settings.json`, a full editor for that file, Prompter preferences.
- **Updates** (desktop app): checks GitHub Releases at startup and every 6 hours, and shows a banner when a new version is out. It installs only when you click Update, after checking the SHA-256 (and on Windows, the code signature). No sign-in needed. **Settings > Updates > Update channel** picks Latest release or Prerelease (every push to main). See [docs/UPDATES.md](docs/UPDATES.md).
- **Cache warning** when the prompt cache expired or a switch would re-send the whole context.

Shortcuts: Enter send, Shift+Enter newline, Esc stop, Ctrl+K new session, Ctrl+B toggle sidebar (Esc, Ctrl+K and Ctrl+B go to the program when a terminal has focus), Ctrl+` Chat / Terminal view, Ctrl+J terminal pane (not inside the session Terminal view, where Ctrl+J is the CLI's newline), Ctrl+Shift+` new terminal tab, Ctrl+Shift+B browser pane (desktop), `/` command suggestions. On macOS use Cmd.

## Requirements

- The [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) installed and signed in (`claude` works in your terminal).
- Running from source: Node.js 22.12 or newer and npm (Electron 44 and its build tools need it; headless web mode alone, installed with `npm install --omit=dev`, runs on Node.js 18.17+). On Linux, `node-pty` is compiled during install, which needs `build-essential` and Python. macOS and Windows use node-pty's prebuilt binaries, so no compiler is needed there.

## Install

Download the installer for your platform from the [Releases](https://github.com/roe69/prompter/releases) page and run it:

| Platform | File |
| --- | --- |
| Windows (x64, arm64) | `PrompterInstaller.exe`, `PrompterInstaller-arm64.exe` |
| macOS (Intel, Apple silicon) | `PrompterInstaller.dmg`, `PrompterInstaller-arm64.dmg` |
| Linux (x64, arm64) | `PrompterInstaller.AppImage`, `.deb` or `.rpm` (`PrompterInstaller-arm64.*` for arm64) |

Each release has a `sha256sums.txt` to check the downloads against. The Windows installers are code-signed; the macOS app is not signed or notarized, so the first time you open it, right-click it and choose **Open** (or allow it under System Settings > Privacy & Security). How the installers are built and signed is described in [docs/BUILDING.md](docs/BUILDING.md) and [docs/SIGNING.md](docs/SIGNING.md).

Prompter finds the `claude` CLI on its own (see [Platforms](#platforms)). If it doesn't, set `CLAUDE_BIN` to the CLI's full path.

## Run from source

```bash
npm install      # installs dependencies and rebuilds node-pty for Electron
npm start        # desktop app
```

Headless web mode, for development:

```bash
npm run web      # prints http://127.0.0.1:4747/?token=...
```

Open the printed link in a browser. It signs that browser in with an HttpOnly cookie; the token changes every launch. Everything except the browser pane works in web mode.

Other scripts:

```bash
npm run smoke    # starts the desktop app, opens a terminal and a browser tab, prints a JSON report, quits
npm run check    # syntax-checks every JS file
npm test         # unit tests (node --test)
npm run rebuild  # rebuild node-pty for Electron (e.g. after switching Node or Electron versions)
```

Packaging (local builds are always unsigned; details in [docs/BUILDING.md](docs/BUILDING.md)):

```bash
npm run make:win:x64       # on Windows: Squirrel setup.exe in out/make/
npm run make:mac:arm64     # on macOS: .dmg in out/make/
npm run build:linux:x64    # on Linux: AppImage, deb and rpm in dist/ (rpm needs rpmbuild)
npm run package:linux:x64  # on Linux: unpacked app only, in dist/linux-unpacked/
```

### Environment variables

| Variable | Meaning |
| --- | --- |
| `PORT` | Web mode only: port (default 4747, falls back to a free port when 4747 is taken and `PORT` isn't set). The desktop app picks a random port once and reuses it. |
| `PROMPTER_DATA_DIR` | Where Prompter keeps its state (web mode default `~/.prompter`; desktop default is the OS app-data folder, and the override also moves the window state and browser-pane profile). |
| `PROMPTER_TOKEN` | Web mode only: fixed launch token instead of a random one (scripts, testing). The desktop app always generates its own. |
| `CLAUDE_BIN` | Path or name of the `claude` executable. |
| `CLAUDE_ARGS` | Extra flags added to every chat turn (split on spaces, no quoting). |
| `PROMPTER_UPDATE_REPO` | Desktop app: `owner/repo` to take updates from (default: the repository the build was released to, `roe69/prompter`). |
| `PROMPTER_UPDATE_DISABLE` | Desktop app: `1` turns the updater off. |

API clients other than the browser can send the token in an `X-Prompter-Token` header.

### Platforms

- **Windows**: finds `claude.exe` (native installer) or the npm `claude.cmd` shim. Terminals use `node-pty` (ConPTY); shells are PowerShell 7 (`pwsh`) when installed, else Windows PowerShell.
- **macOS / Linux**: terminals use `node-pty`; web mode falls back to a small Python bridge (`python3`) when `node-pty` isn't available. Shells are your `$SHELL` (a login shell on macOS). The desktop app imports your login shell's `PATH` at startup, so the CLI and the tools it runs are found even when Prompter is launched from Finder or a desktop launcher.

## Compliance and privacy

Prompter is a local front end. It drives the CLI you already use, the same way you would in a terminal.

- **Your own CLI, unmodified.** Prompter only launches the `claude` binary you installed. It doesn't bundle, patch or replace it, and environment variables that would inject code into it (`NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_*` and similar) can't be set from the advanced options.
- **Your own login.** Sign-in and sign-out run the CLI's own `claude auth login` / `claude auth logout` in a terminal. The login flow and token storage stay entirely inside the CLI.
- **Credentials are never touched.** Prompter never reads, copies, stores, proxies or transmits Claude credentials or OAuth tokens (`~/.claude/.credentials.json`, the OS keychain, or anything else). It never makes model requests itself; every request comes from the CLI. One caveat: if you keep an API key *inside* `settings.json` or `~/.claude.json`, the settings editor shows `settings.json` as-is (locally, in your own window) and the `*.prompter-backup` copies below contain whatever those files contained.
- **Local only, for you.** The server binds to `127.0.0.1`, checks the Host and Origin of every request, and requires a random per-launch token. It never routes requests for other users. Keep Prompter for your own use and don't share access to it.
- **What it reads and writes.** Session transcripts under `~/.claude/projects` (read; rename appends the CLI's own title record, delete moves the file to Prompter's trash), captured system prompts in those transcripts, `~/.claude/settings.json` (read for the settings editor and default model, written only when you change settings), and from `~/.claude.json` it uses only the model price cache (read) and per-folder trust flags (written when auto-trust is on). With `CLAUDE_CONFIG_DIR` set, these paths follow it. Before editing `settings.json` or `.claude.json`, Prompter keeps the previous version next to the file as `*.prompter-backup`; the backups stay in the CLI's folder because those files can contain API keys.
- **Your terms apply.** Use of Claude Code through Prompter is subject to Anthropic's terms for your account.

**Costs are estimates.** Cost figures in Prompter are *API-equivalent* estimates: token usage from the transcripts priced with the CLI's own price data. On a subscription plan you aren't billed these amounts; they show what the same usage would cost at API prices.

## Data

Prompter's own state lives in its data dir (`~/.prompter` in web mode, the OS app-data folder in the desktop app), never inside the app bundle:

- `state.json`: pins, archive, preferences, model checks, plan usage.
- `scratch/`: folders for "No folder" sessions.
- `trash/`: transcripts you delete (move a file back to restore it).
- Desktop app only: `desktop.json` (window position, server port) and the browser pane's separate profile (`Partitions/prompter-browser`).

Run options (model, effort, advanced flags, ...) are kept in the UI's local storage.

## Notes

- Chat turns use print mode (`claude -p`), whose built-in system prompt is the Agent SDK flavour. For the interactive CLI's exact prompt, pick "CLI (interactive)" under Instructions, or use the Terminal view.
- Prompter strips `CLAUDE*` variables (except `CLAUDE_CONFIG_DIR`) inherited from whatever launched it, so runs behave like a plain terminal. Its own `PROMPTER_*` variables never reach the CLI or your shells.

## Documentation

- [CONTRIBUTING.md](CONTRIBUTING.md): development setup, project layout, adding a provider.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): server, providers, web UI, Electron shell, security model.
- [docs/PROVIDERS.md](docs/PROVIDERS.md): provider interface reference.
- [docs/MCP.md](docs/MCP.md): the built-in MCP server (tools, injection, security).
- [docs/UPDATES.md](docs/UPDATES.md): the self-updater (channels, private-repo access, verification, per-platform install).
- [docs/THEMES.md](docs/THEMES.md): colour themes, their tokens, adding a theme.
- [CHANGELOG.md](CHANGELOG.md)

## License

All rights reserved until a license is chosen.
