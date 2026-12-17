# Prompter

[![Latest release](https://img.shields.io/github/v/release/roe69/prompter?include_prereleases&sort=semver&label=release&logo=github&color=D4A017)](https://github.com/roe69/prompter/releases)
[![Downloads](https://img.shields.io/github/downloads/roe69/prompter/total?label=downloads&logo=github&color=D4A017)](https://github.com/roe69/prompter/releases)
[![GitHub stars](https://img.shields.io/github/stars/roe69/prompter?style=flat&logo=github&color=D4A017)](https://github.com/roe69/prompter/stargazers)
[![Platforms: Windows, macOS, Linux](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-555)](#download)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**One desktop app for your coding agents, your code and Git.**
Prompter is a window onto the agent CLIs you already use: Claude Code, Codex
CLI and Gemini CLI, plus API and local models. Chat with an agent and watch its
edits as diffs, open the project in an editor beside the chat, then review,
commit and push in a Git view that follows the agent's work. Free and open
source, for Windows, Linux and macOS.

Website: [roe69.github.io/prompter](https://roe69.github.io/prompter/)

![Prompter's chat view: sessions grouped by folder, a reply with an edit shown as a diff, the conversation's cost and the plan limit bars](docs/screenshot.png)

## Download

| Your computer | Download |
|---|---|
| **Windows 10 or 11** | **[PrompterInstaller.exe](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.exe)** |
| Windows on ARM | [PrompterInstaller-arm64.exe](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.exe) |
| **Mac (Apple silicon)** | **[PrompterInstaller-arm64.dmg](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.dmg)** |
| Mac (Intel) | [PrompterInstaller.dmg](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.dmg) |
| **Linux (64-bit)** | **[AppImage](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.AppImage)**, [.deb](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.deb), [.rpm](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.rpm), [.tar.gz](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.tar.gz) |
| Linux (ARM) | [AppImage](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.AppImage), [.deb](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.deb), [.rpm](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.rpm), [.tar.gz](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.tar.gz) |

The agent CLIs found on your computer are on from the first start. Turn on the
others in **Settings, Providers**: Prompter can [install a missing CLI](docs/GUIDE.md#installing-tools)
for you, even when PowerShell blocks `npm.ps1` on Windows. Then you sign in
once with the CLI's own login. On a Mac, the first time,
right-click Prompter and choose **Open** (the app is not notarized). More
install help is in the [guide](docs/GUIDE.md#installing).

Prompter updates itself: it checks GitHub Releases every hour, verifies the
download against the release's SHA-256 sums and installs it in the background.
A .deb or .rpm install, and macOS, ask first. See [Updates](docs/GUIDE.md#updates).

## What it does best

### One chat window for every agent

- **Your sessions, your CLIs.** Prompter runs the CLIs themselves, with their
  own settings, project instructions, hooks and login. Every session of every
  provider is in one sidebar, grouped by folder, with pins, favourites, search
  and undo. When starting a chat, search recent folders by name or path
  and remove old entries from the picker.
- **You see what the agent does.** Edits show as diffs, shell commands show
  their output while they run, subagents and workflows have rows of their own
  above the message box: whether each is working, waiting on a long command
  or quiet, the step it is in, and what it has done so far. Prompter also recognizes commands and patches
  wrapped in Codex `exec` calls, and labels waits for terminal output.
- **[Codex progress updates](docs/GUIDE.md#codex-progress-updates)** can
  highlight key decisions or explain each step as Codex works.
- **Questions and permission prompts are cards in the reply.** Answer with a
  click: allow once, for the turn, always, or deny with a reason.
- **Chat or terminal, same session.** Ctrl+` switches to the CLI in a real
  terminal, so every slash command works.
- **Any provider.** Claude Code, Codex CLI (with a ChatGPT plan), Gemini CLI,
  and with your own key OpenAI, DeepSeek, OpenRouter, Venice, Google AI Studio,
  xAI, Mistral, Groq, or a local model in Ollama or LM Studio, or any
  OpenAI-compatible endpoint. Pick one per session, and let agents hand work to
  each other ("have Codex review this"). See [Providers](docs/GUIDE.md#providers).

### Git in the same window

Ctrl+Shift+G opens the Git view on the session's repository: changed files
with per-file and per-hunk staging, history, branches, pull requests and GitHub
Actions runs. It updates live while an agent or a terminal changes the
repository, and stays quick on repositories with thousands of changed files.
Switch GitHub accounts and commit identities in a click.

Before each message Prompter fetches the session's repositories and
fast-forwards them, so an agent never starts on a stale tree. Commits made by
agents are checked, and by default one that credits an AI is refused.

![The Git view: the session's repository first in the repository list, four changed files, a diff and the commit box](docs/screenshot-git.png)

### An editor next to the chat

Ctrl+Shift+E opens the Code view: the project's files in a tree and tabs, in
the editor of VS Code with IntelliJ or VS Code keys, language servers for
completion, navigation and rename, Find in Files, and git's changes in the
margin. Select code and add it to the prompt as a reference, or leave notes on
lines like review comments and send them in one message. Files an agent edits
update in place. Ctrl+click a view button to put chat, editor and Git side by
side.

![The Code view beside the chat: a file tree, an open file with selected lines added to the message as a code reference](docs/screenshot-code.png)

### Instructions you control

**Instructions** in the model menu sets the system prompt a session runs
with: the CLI's own (the default), one of Prompter's ten sets that work the
same under every provider (autonomous, collaborative, plan first, code review,
debugging and others), a prompt captured from your own sessions, or one you
write. Add extra instructions on top of any of them, and read any of them in
full. It works in chat and terminal, and can change mid-session. The same menu
holds the model, effort, permission mode and advanced options.

![The model menu open over a chat: effort, permission mode and the list of instruction sets](docs/screenshot-instructions.png)

### What it costs

Every conversation and every reply shows its cost at API prices, and how much
of your plan limit it used. The sidebar footer has the 5-hour and weekly limits
of your Claude or ChatGPT plan in percent, and balances or 7-day spend for API
providers. A warning comes up before a message would re-send a whole
conversation because the prompt cache expired, and by default an idle session
is compacted shortly before that happens. Stats keeps lifetime spend, tokens and
working time per day, model and provider.

## Also

- **Split view**: two chats side by side, each with its own model and reply.
- **Terminal and browser panes** next to the chat, for your shell and your dev
  server. Press F5 in the browser to reload the active tab. A command in a
  reply has a Run button that runs it in the terminal.
- **Agents that wait**: an agent can wait for a build, a CI run or a timer and
  is woken when it is done. A reply keeps running when Prompter restarts.
- **Built-in MCP server**: agents can use the browser and terminal panes, and
  any MCP client can look at and drive Prompter itself (`prompter --mcp`, see
  [MCP](docs/MCP.md)).
- **[Dictation](docs/GUIDE.md#dictation)** with your choice of local Whisper
  model. Your draft updates as you speak, even when Prompter is minimized.
  Right-click the microphone to change models.
- **On-device model** (optional): a small local model names chats and suggests
  replies, without a request on your plan.
- **Themes** in dark and light, see [Themes](docs/THEMES.md).
- **One self-contained app**: no local web server and no network port.

## Build from source

Needs Node.js 22.12 or newer. On Linux, `node-pty` is compiled during install,
which needs `build-essential` and Python.

```sh
git clone https://github.com/roe69/prompter.git
cd prompter
npm install
npm start
```

More in [Contributing](CONTRIBUTING.md) and [Building](docs/BUILDING.md).

## More

- [Guide](docs/GUIDE.md): installing, features, shortcuts and updates
- [FAQ, privacy and security](docs/FAQ.md)
- [Contributing](CONTRIBUTING.md): build from source, add or fix a provider
- [Changelog](CHANGELOG.md)

Found a bug or want a feature? [Open an issue](https://github.com/roe69/prompter/issues/new/choose).
Like Prompter? A star helps other people find it.

## License

[MIT](LICENSE)
