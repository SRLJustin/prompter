# Prompter guide

Everything about installing and using Prompter. The short version is in the [README](../README.md).

## Installing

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
  notification. Turn it off in Settings. See [docs/MCP.md](MCP.md).
- **Themes**: RoeLite (warm black and gold, the default), Claude, Midnight,
  Paper, High contrast, Nord and Solarized, in dark and light. See
  [docs/THEMES.md](THEMES.md).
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

Prompter checks GitHub Releases on launch and every hour. When a new version is
out it downloads it, checks it against the release's SHA-256 sums and installs it
in the background; the new version starts the next time you open Prompter, or
click **Restart now** in the banner. Turn this off with **Settings, Updates,
Install automatically**. A .deb or .rpm install, and macOS, still ask first.

**Settings, Updates, Update channel** picks what you get:

- **Latest release** (default): stable versions only.
- **Prerelease**: test builds published between releases, the newest changes first.

Details per platform are in [docs/UPDATES.md](UPDATES.md).
