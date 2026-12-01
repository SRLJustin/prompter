# Prompter

[![Latest release](https://img.shields.io/github/v/release/roe69/prompter?include_prereleases&sort=semver&label=release&logo=github&color=D4A017)](https://github.com/roe69/prompter/releases)
[![Downloads](https://img.shields.io/github/downloads/roe69/prompter/total?label=downloads&logo=github&color=D4A017)](https://github.com/roe69/prompter/releases)
[![GitHub stars](https://img.shields.io/github/stars/roe69/prompter?style=flat&logo=github&color=D4A017)](https://github.com/roe69/prompter/stargazers)
[![Platforms: Windows, macOS, Linux](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-555)](#download)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**Prompting and Git in one desktop app.** Prompter gives your AI coding agent a
proper window: chat with it, drop into its terminal, see what every
conversation costs, then review and push the result in a Git view that feels
like GitHub Desktop. Free and open source, for Windows, Linux and macOS.

![Prompter: sessions sidebar, a chat with an edit diff, cost and usage bars](docs/screenshot.png)

## Download

| Your computer | Download |
|---|---|
| **Windows 10 or 11** | **[PrompterInstaller.exe](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.exe)** |
| Windows on ARM | [PrompterInstaller-arm64.exe](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.exe) |
| **Mac (Apple silicon)** | **[PrompterInstaller-arm64.dmg](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.dmg)** |
| Mac (Intel) | [PrompterInstaller.dmg](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.dmg) |
| **Linux (64-bit)** | **[AppImage](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.AppImage)**, [.deb](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.deb), [.rpm](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.rpm), [.tar.gz](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller.tar.gz) |
| Linux (ARM) | [AppImage](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.AppImage), [.deb](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.deb), [.rpm](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.rpm), [.tar.gz](https://github.com/roe69/prompter/releases/latest/download/PrompterInstaller-arm64.tar.gz) |

Prompter works with the [Claude Code](https://docs.claude.com/en/docs/claude-code)
CLI today; install it and sign in once. On a Mac, the first time, right-click
Prompter and choose **Open**. More install help is in the [guide](docs/GUIDE.md#installing).

## What you get

- **Chat and terminal views** of the same session. Switch any time.
- **Every session in one sidebar**, grouped by folder. Pin, search and drag to reorder.
- **Cost of every conversation**, and how much of your plan limit it used.
- **Git view** (Ctrl+Shift+G): repositories, changes, history, branches,
  pull requests and Actions runs. Switch GitHub accounts in a click.
- **Browser and terminal panes** next to the chat, for your dev server and shell.
- **Built-in MCP server**, so the agent can use those panes too, and any AI
  agent can look at and drive Prompter itself (`prompter --mcp`, see [MCP](docs/MCP.md)).
- **One self-contained app**: no local web server and no network port.
- **Themes**, in dark and light.
- **Automatic updates**, from stable releases or every new build.

## More

- [Guide](docs/GUIDE.md): installing, features, shortcuts and updates
- [FAQ, privacy and security](docs/FAQ.md)
- [Contributing](CONTRIBUTING.md): build from source, add support for another agent CLI
- [Changelog](CHANGELOG.md)

Found a bug or want a feature? [Open an issue](https://github.com/roe69/prompter/issues/new/choose).
Like Prompter? A star helps other people find it.

## License

[MIT](LICENSE)
