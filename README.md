# Prompter: desktop app for Claude Code CLI on Windows, Linux and macOS

[![Latest release](https://img.shields.io/github/v/release/roe69/prompter?include_prereleases&sort=semver&label=release&logo=github&color=D4A017)](https://github.com/roe69/prompter/releases)
[![Downloads](https://img.shields.io/github/downloads/roe69/prompter/total?label=downloads&logo=github&color=D4A017)](https://github.com/roe69/prompter/releases)
[![GitHub stars](https://img.shields.io/github/stars/roe69/prompter?style=flat&logo=github&color=D4A017)](https://github.com/roe69/prompter/stargazers)
[![Platforms: Windows, macOS, Linux](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-555)](#download)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![CI](https://github.com/roe69/prompter/actions/workflows/build-all.yml/badge.svg?branch=main)](https://github.com/roe69/prompter/actions/workflows/build-all.yml)

Prompter is a free, open source desktop app for the **Claude Code CLI**. It runs
the `claude` command you already have, signed in with your own account, and
gives it a proper window: a chat view with live streaming, tool calls and
diffs, the real interactive CLI in a terminal view, a sidebar with all your
sessions, the **cost of every conversation**, your **plan usage limits in
percent**, a model picker, a terminal pane, a browser pane and a built-in MCP
server. It runs on **Windows, Linux and macOS** and updates itself.

![Prompter showing a Claude Code session: sessions sidebar, chat with an edit diff, cost and plan-limit bars](docs/screenshot.png)

> Prompter is an independent project. It is not affiliated with, endorsed by or
> sponsored by Anthropic. "Claude" and "Claude Code" are trademarks of
> Anthropic and are used here only to name the CLI that Prompter works with.

## Download

Click the file for your computer. You also need the
[Claude Code CLI](https://docs.claude.com/en/docs/claude-code) installed and
signed in (`claude` works in your terminal).

| Your computer | Download |
|---|---|
| **Windows 10 or 11 (64-bit)** | **[PrompterInstaller.exe](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.exe)** |
| Windows on ARM | [PrompterInstaller-arm64.exe](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.exe) |
| **Mac with Apple silicon (M1 or newer)** | **[PrompterInstaller-arm64.dmg](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.dmg)** |
| Mac with an Intel chip | [PrompterInstaller.dmg](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.dmg) |
| **Linux, Intel / AMD (64-bit)** | **[PrompterInstaller.AppImage](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.AppImage)**, [.deb](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.deb), [.rpm](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.rpm), [.tar.gz](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.tar.gz) |
| Linux, ARM (64-bit) | [PrompterInstaller-arm64.AppImage](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.AppImage), [.deb](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.deb), [.rpm](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.rpm), [.tar.gz](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.tar.gz) |

Every push to `main` is also built as a **prerelease**. Those builds are on the
[Releases page](https://github.com/roe69/prompter/releases), together with
`sha256sums.txt` to check any download against.

Not sure which Mac you have? Apple menu, About This Mac: "Chip: Apple M..." is
Apple silicon, "Processor: Intel" is Intel.

### How to open it

- **Windows:** double-click `PrompterInstaller.exe`. It installs Prompter for
  your user (no admin rights needed), adds a Start menu entry and starts it.
  The installer and the app are code-signed. If SmartScreen still shows "Windows
  protected your PC", click **More info**, check that the publisher is shown,
  then **Run anyway**.
- **Mac:** open the .dmg and drag Prompter to Applications. The app is not
  signed with an Apple Developer ID and not notarized, so the first time,
  **right-click Prompter and choose Open**, then Open again. (Or allow it under
  System Settings, Privacy & Security.)
- **Linux, AppImage:** right-click the file, open Properties and tick "Allow
  executing as program" (or run `chmod +x PrompterInstaller.AppImage`), then
  double-click it. The AppImage needs FUSE; without it, use the `.tar.gz`.
- **Linux, .deb or .rpm:** open it with your software installer, or run
  `sudo apt install ./PrompterInstaller.deb` or
  `sudo dnf install ./PrompterInstaller.rpm`. Prompter then shows up in your
  app menu.
- **Linux, home-folder install (no root):** unpack the `.tar.gz` into a folder
  you own and start `prompter` from there:

  ```sh
  mkdir -p ~/.local/opt/Prompter
  tar -xzf PrompterInstaller.tar.gz -C ~/.local/opt/Prompter
  ~/.local/opt/Prompter/prompter
  ```

  A copy in a folder you own updates itself in place.

Prompter finds the `claude` CLI on its own, including the native installer and
the npm version. If it does not, set `CLAUDE_BIN` to the CLI's full path.

## Features

- **Chat view** with live streaming, tool calls with diffs, todo lists and
  highlighted code. Sessions use the CLI's own system prompt, settings,
  `CLAUDE.md`, plugins, hooks and login.
- **Terminal view**: the interactive CLI in a real terminal, so every slash
  command (`/login`, `/model`, `/config`, ...) works. Switch with Ctrl+`.
- **Sessions sidebar**: every Claude Code session from `~/.claude/projects`,
  grouped by folder, with pinned and archived groups, search, drag to reorder,
  rename, export and delete (to a trash folder you can restore from).
- **Cost per conversation**: what each conversation and each reply would cost
  at API prices, priced with the CLI's own price data and broken down by model.
- **Plan usage limits in percent**: the 5-hour and weekly limits of your
  Claude plan as bars in the sidebar, and on subscription plans the share of
  your limit each conversation used.
- **Model picker**: the models your account offers, favourites, effort, fast
  mode and the 1M context window, plus advanced options for every other CLI
  flag with a live command preview.
- **Instruction sets**: start a session with the CLI default prompt, a captured
  system prompt, your own prompt or extra instructions.
- **Context and cache**: a context usage ring, and a warning before a message
  would re-send the whole conversation because the prompt cache expired.
- **Terminal pane** (Ctrl+J): tabs of your own shell in the session's folder.
- **Browser pane** (Ctrl+Shift+B): open your local dev server next to the
  chat. Pages run sandboxed in their own profile.
- **Built-in MCP server**: the agent can open, read and screenshot pages in the
  browser pane, run commands in a terminal you can watch and send you a
  notification. Turn it off in Settings. See [docs/MCP.md](docs/MCP.md).
- **Themes**: RoeLite (warm black and gold, the default), Claude, Midnight,
  Paper, High contrast, Nord and Solarized, in dark and light. See
  [docs/THEMES.md](docs/THEMES.md).
- **Settings editor** for `~/.claude/settings.json`, with a backup before every
  change.
- **Automatic updates** with checksum (and on Windows, signature) checks.
- **Git view** (Ctrl+Shift+G): a GitHub Desktop-style home for your
  repositories. Favourites, changes with per-file and per-hunk staging,
  commit history, branches, pull, push, pull requests and GitHub Actions runs
  with logs. Switch GitHub accounts (`gh auth switch`) and the commit
  identity per repository. Prompter only runs `git` and `gh`; it never reads
  your tokens.

## How to use

1. Start Prompter. The first time, check that the sidebar footer shows your
   account. If it says "Not signed in", click it and choose **Sign in**; that
   runs the CLI's own `claude auth login`.
2. Click **New Session**, choose a folder (or **No folder** for a scratch
   folder), pick a model and instructions, and type your message. Enter sends,
   Shift+Enter adds a new line, Esc stops the reply.
3. Pick up any older session from the sidebar. Right-click it for more:
   open it in the terminal, pin, rename, archive, copy the resume command,
   open its folder or delete it.
4. Click the cost next to the model picker to see what the conversation cost
   per model, and how much of your plan limit it used.
5. Need the full CLI? Press Ctrl+` for the terminal view of the same session.

Shortcuts: Ctrl+K new session, Ctrl+B sidebar, Ctrl+` chat or terminal view,
Ctrl+J terminal pane, Ctrl+Shift+B browser pane, `/` slash commands. On macOS
use Cmd.

## Updates

Prompter checks GitHub Releases at startup and every 6 hours and shows a banner
when a new version is out. Nothing is installed until you click **Update**, and
every download is checked against the release's SHA-256 sums first.

**Settings, Updates, Update channel** picks what you get:

- **Latest release** (default): stable versions only.
- **Prerelease**: every build of `main`, the newest changes first.

Details per platform are in [docs/UPDATES.md](docs/UPDATES.md).

## Privacy and security

- **It only runs your own, unmodified `claude` binary.** Prompter does not
  bundle, patch or replace the CLI. Every model request comes from the CLI
  itself; Prompter never calls a model API.
- **It never reads your Claude credentials or tokens.** Sign in and sign out
  run the CLI's own `claude auth login` / `claude auth logout`. Prompter never
  reads, copies, stores or sends `~/.claude/.credentials.json`, the keychain or
  any OAuth token.
- **It is local only.** Prompter's server binds to `127.0.0.1`, checks the Host
  and Origin of every request and requires a random per-launch token. Apart
  from the CLI's own traffic, pages you open in the browser pane and the
  update check against GitHub, Prompter itself sends nothing anywhere.
- **What it reads and writes:** session transcripts under `~/.claude/projects`,
  `~/.claude/settings.json` (written only when you change a setting, with a
  `*.prompter-backup` copy first), and from `~/.claude.json` only the model
  price cache and per-folder trust flags. Its own state (pins, archive,
  preferences) lives in its data folder: `%APPDATA%\Prompter` on Windows,
  `~/.config/Prompter` on Linux, `~/Library/Application Support/Prompter` on
  macOS.

Costs are estimates: token usage from your transcripts priced at API rates. On a
subscription plan you are not billed these amounts.

Found a security problem? See [SECURITY.md](SECURITY.md).

## FAQ

### Is there a Claude Code GUI?
Yes, Prompter is one. It is a desktop app that drives the official Claude Code
CLI, so you get a chat window, a session list and cost tracking while keeping
everything the CLI does: your settings, `CLAUDE.md`, MCP servers, plugins and
hooks.

### Is there a Claude Code desktop app for Linux?
Prompter runs on Linux (x64 and ARM) as an AppImage, a .deb, an .rpm or a
tar.gz for a home-folder install, as well as on Windows and macOS.

### How do I see Claude Code cost per conversation?
Open the conversation in Prompter and look at the cost next to the model
picker. Click it for a breakdown by model with input, cache and output tokens.
The numbers are API-equivalent prices from the CLI's own price data.

### How do I see my Claude Code plan usage limit percentage?
The sidebar footer shows your 5-hour session and weekly limits as bars with
percentages, taken from the CLI. On a subscription plan Prompter also estimates
how much of your limit each conversation used.

### Is this allowed?
Prompter uses the official Claude Code CLI exactly as you would in a terminal:
your own installation, your own login, on your own computer. It does not touch
your credentials, does not call the model API itself and does not share your
account with anyone. Your use of Claude Code is still subject to Anthropic's
terms for your account, so check them if you are unsure.

### Does it work with an API key, Bedrock or Vertex?
Yes, whatever the CLI is set up to use. Plan limits only show for Claude plan
logins; costs show for every setup.

### Does it replace the CLI?
No. Prompter needs the CLI and uses it for everything. You can keep using
`claude` in your terminal; both see the same sessions.

### Does it support Codex, Gemini CLI or Aider?
Not yet. Prompter is built around provider plugins, and Claude Code is the
first one. Pull requests adding other agent CLIs are welcome, see below.

### Is it free?
Yes. MIT licensed and open source.

## Like Prompter?

Give it a star: click **Star** at the top right of
[the Prompter GitHub page](https://github.com/roe69/prompter). It helps other
Claude Code users find it.

## Found a bug? Want a feature?

- [Open an issue](https://github.com/roe69/prompter/issues/new/choose). Say
  which system, Prompter version and `claude --version` you use, what you did
  and what you expected.
- Never paste tokens, API keys, the sign-in link or the contents of credential
  files into an issue.

## Contributing

Pull requests are welcome: bug fixes, UI work, platform fixes and docs. Support
for **other agent CLIs** such as **Codex CLI, Gemini CLI and Aider** is
especially welcome; each one is a provider plugin in
`src/server/providers/<name>/`. [CONTRIBUTING.md](CONTRIBUTING.md) explains how
to build from source, run the tests, the project layout and how to add a
provider.

More docs: [architecture](docs/ARCHITECTURE.md),
[provider interface](docs/PROVIDERS.md), [MCP server](docs/MCP.md),
[updates](docs/UPDATES.md), [themes](docs/THEMES.md),
[context menus](docs/CONTEXT-MENUS.md), [building](docs/BUILDING.md),
[signing](docs/SIGNING.md) and the [changelog](CHANGELOG.md).

## License

[MIT](LICENSE). Prompter is not affiliated with Anthropic.
