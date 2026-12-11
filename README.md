# Prompter

[![Latest release](https://img.shields.io/github/v/release/roe69/prompter?include_prereleases&sort=semver&label=release&logo=github&color=D4A017)](https://github.com/roe69/prompter/releases)
[![Downloads](https://img.shields.io/github/downloads/roe69/prompter/total?label=downloads&logo=github&color=D4A017)](https://github.com/roe69/prompter/releases)
[![GitHub stars](https://img.shields.io/github/stars/roe69/prompter?style=flat&logo=github&color=D4A017)](https://github.com/roe69/prompter/stargazers)
[![Platforms: Windows, macOS, Linux](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-555)](#download)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[![Electron](https://img.shields.io/badge/Electron-2B2E3A?logo=electron&logoColor=9FEAF9)](https://www.electronjs.org/)
[![Node.js](https://img.shields.io/badge/Node.js-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?logo=javascript&logoColor=black)](https://developer.mozilla.org/docs/Web/JavaScript)
[![xterm.js](https://img.shields.io/badge/xterm.js-000000?logo=gnometerminal&logoColor=white)](https://xtermjs.org/)
[![Model Context Protocol](https://img.shields.io/badge/MCP-000000?logo=modelcontextprotocol&logoColor=white)](https://modelcontextprotocol.io/)

**Your coding agents and Git in one desktop app, with instructions you control.**
Run Claude Code, Codex CLI, Gemini CLI and API or local models in one window.
Pick the system prompt each session runs with: the CLI's default, one of
Prompter's sets, or your own. Chat with the agent or drop into
its terminal, see what every conversation costs, then press Ctrl+Shift+G to
review, commit and push in a Git view that updates live as the agent works.
Free and open source, for Windows, Linux and macOS.

Website: [roe69.github.io/prompter](https://roe69.github.io/prompter/)

![Prompter's chat view: sessions sidebar, a chat with an edit diff, cost and plan usage bars](docs/screenshot.png)

## Download

| Your computer | Download |
|---|---|
| **Windows 10 or 11** | **[PrompterInstaller.exe](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.exe)** |
| Windows on ARM | [PrompterInstaller-arm64.exe](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.exe) |
| **Mac (Apple silicon)** | **[PrompterInstaller-arm64.dmg](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.dmg)** |
| Mac (Intel) | [PrompterInstaller.dmg](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.dmg) |
| **Linux (64-bit)** | **[AppImage](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.AppImage)**, [.deb](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.deb), [.rpm](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.rpm), [.tar.gz](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.tar.gz) |
| Linux (ARM) | [AppImage](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.AppImage), [.deb](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.deb), [.rpm](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.rpm), [.tar.gz](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.tar.gz) |

Prompter drives the agent tools you already use: Claude Code, Codex CLI (with a
ChatGPT plan) and Gemini CLI, plus OpenAI, DeepSeek, Ollama, OpenRouter or any
OpenAI-compatible API with your own key. Turn providers on in **Settings,
Providers**; Prompter can install a missing CLI for you, then you sign in once. On a Mac, the first time, right-click
Prompter and choose **Open**. More install help is in the [guide](docs/GUIDE.md#installing).

## What you get

- **Your own instructions.** The Instructions picker under the message box
  sets the system prompt per session. Agents of every provider start under the
  same provider-neutral set, with eight more to pick from (autonomous,
  collaborative, plan first, code review, debugging and others), next to the
  CLI's own default, a prompt captured from your own sessions,
  or one you write. Add extra
  instructions on top of any of them, and view any captured prompt in full.
  Works in chat and terminal, and can change mid-session.

  ![The Instructions menu open under the message box, listing the CLI default, captured prompts, Custom and extra instructions](docs/screenshot-instructions.png)

- **Prompting and Git in one app.** Ctrl+Shift+G switches to the Git view:
  repositories with favourites, changes with per-file and per-hunk staging,
  history, branches, pull requests and Actions runs. It updates live while an
  agent or a terminal changes the repository, and switches GitHub accounts and
  commit identities in a click.

  ![The Git view: repository list with favourites, changed files, a diff and the commit box](docs/screenshot-git.png)

- **An editor next to the chat.** Ctrl+Shift+E opens the Code view: the
  project's files in a tree and tabs, in the editor of VS Code with an IntelliJ
  keymap and JetBrains colours, language servers for completion and
  navigation, Find in Files and git's changes in the margin. Select code and
  add it to the prompt as a reference, or leave notes on lines like review
  comments and send them in one message. Files an agent edits update in place.

- **Your choice of provider.** Claude Code, Codex CLI, Gemini CLI,
  or an API or local model (OpenAI, DeepSeek, Ollama, OpenRouter,
  any OpenAI-compatible endpoint) in Settings, pick one per session, and let
  agents hand work to each other ("have Codex review this"). See
  [Providers](docs/GUIDE.md#providers).
- **Chat and terminal views** of the same session. Switch any time with Ctrl+`.
- **Cost of every conversation**, and how much of your plan limit it used.
- **Every session in one sidebar**, grouped by folder, the fullest folders first. Pin chats and folders, search, and drag to reorder.
- **Browser and terminal panes** next to the chat, for your dev server and shell.
- **Built-in MCP server**, so the agent can use those panes too, and any AI
  agent can look at and drive Prompter itself (`prompter --mcp`, see [MCP](docs/MCP.md)).
- **One self-contained app**: no local web server and no network port.
- **Themes**, in dark and light.
- **Automatic updates**, from stable releases or pre-releases.

## More

- [Guide](docs/GUIDE.md): installing, features, shortcuts and updates
- [FAQ, privacy and security](docs/FAQ.md)
- [Contributing](CONTRIBUTING.md): build from source, add or fix a provider
- [Changelog](CHANGELOG.md)

Found a bug or want a feature? [Open an issue](https://github.com/roe69/prompter/issues/new/choose).
Like Prompter? A star helps other people find it.

## License

[MIT](LICENSE)
