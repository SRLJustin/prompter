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
the npm version. If it does not, set `CLAUDE_BIN` to the CLI's full path. If
the CLI is not installed yet, Prompter says so above the message box and has
an **Install** button there (see [Installing tools](#installing-tools)).

## Features

- **Instruction sets**: choose the system prompt each session runs with, or
  write your own. See [Instructions](#instructions).
- **Git view** (Ctrl+Shift+G): a GitHub Desktop-style home for your
  repositories, in the same window. See [Git view](#git-view).
- **Chat view** with live streaming, tool calls with diffs, todo lists and
  highlighted code. Sessions use the CLI's own settings, `CLAUDE.md`, plugins,
  hooks and login.
- **Terminal view**: the interactive CLI in a real terminal, so every slash
  command (`/login`, `/model`, `/config`, ...) works. Switch with Ctrl+`.
- **Cost per conversation**: what each conversation and each reply would cost
  at API prices, priced with the CLI's own price data and broken down by model.
- **Plan usage limits in percent**: the 5-hour and weekly limits of your
  Claude plan as bars in the sidebar, and on subscription plans the share of
  your limit each conversation used.
- **Sessions sidebar**: every Claude Code session from `~/.claude/projects`,
  grouped by folder, with pinned and archived groups, search, drag to reorder,
  rename, export and delete (to a trash folder you can restore from).
- **Split view**: two chats side by side. Drag a chat from the sidebar onto
  the right half of the chat (or right-click it, **Open to the side**). Each
  half has its own message box, model and running reply; the terminal,
  browser and Git views stay the window's. Drag the divider to resize.
  The pair is a group in the sidebar, below Active (rows L and R), named
  **Side by side** until you rename it with the pencil on its header. You
  can have several such groups; one is on screen at a time. Click a row to
  show its pair, any other chat to show that chat alone. Drop a chat on a
  row, or on a half, to replace the chat there, and drag a row out to
  anywhere else in the list to take that chat out of its group; the
  header's buttons swap the sides or ungroup the two chats.
- **Model picker**: the models your account offers, favourites, effort, fast
  mode and the 1M context window, plus advanced options for every other CLI
  flag with a live command preview.
- **Questions**: when Claude Code asks you something (its
  `AskUserQuestion` tool), the reply shows the question with its options to
  click and a field for your own answer. A single question is answered by the
  click. Several questions come one at a time, with **Previous** and **Next**
  and **Send** on the last one. An option's preview, when it has one, shows
  beside the options while you point at it or have it picked. **Skip** tells the model to carry on without an answer.
- **Permission prompts**: when Claude Code wants to run something its
  permission mode does not allow by itself (a shell command in Ask or Accept
  edits, a web fetch), the reply shows a card with the command, file or URL
  and **Allow once**, **Always allow in this folder** (adds the rule shown on
  the card to the folder's `.claude/settings.local.json`) and **Deny**, with
  an optional reason for the model. The turn waits for your answer; a session
  that is not in view gets a toast and a dot in the sidebar. Needs Built-in
  tools on (the default).
- **Context and cache**: a context usage ring, and a warning before a message
  would re-send the whole conversation because the prompt cache expired.
- **Terminal pane** (Ctrl+J): tabs of your own shell in the session's folder.
- **Browser pane** (Ctrl+Shift+B): open your local dev server next to the
  chat. Pages run sandboxed in their own profile.
- **Built-in MCP server**: the agent can open, read and screenshot pages in the
  browser pane, run commands in a terminal you can watch and send you a
  notification. Turn it off in Settings. See [docs/MCP.md](MCP.md).
- **Themes**: RoeLite (near-black and gold, the default), Claude, Midnight,
  Paper, High contrast, Nord and Solarized, in dark and light. See
  [docs/THEMES.md](THEMES.md).
- **Providers**: Claude Code by default, plus Codex CLI, Gemini CLI and API
  or local models you turn on. See [Providers](#providers).
- **Settings editor** for `~/.claude/settings.json` (in Claude Code's card
  under Settings, Providers), with a backup before every
  change.
- **Automatic updates** with checksum (and on Windows, signature) checks.

## How to use

1. Start Prompter. The first time, check that the sidebar footer shows your
   account. If it says "Not signed in", click it and choose **Sign in**; that
   runs the CLI's own `claude auth login`.
2. Click **New Session**, choose a folder (or **No folder** for a scratch
   folder), pick a model and [instructions](#instructions), and type your
   message. Enter sends,
   Shift+Enter adds a new line, Esc stops the reply.
3. Pick up any older session from the sidebar. Right-click it for more:
   open it in the terminal, pin, rename, archive, copy the resume command,
   open its folder or delete it.
4. Click the cost next to the model picker to see what the conversation cost
   per model, and how much of your plan limit it used.
5. Need the full CLI? Press Ctrl+` for the terminal view of the same session.

Shortcuts: Ctrl+K new session, Ctrl+B sidebar, Ctrl+` chat or terminal view,
Ctrl+J terminal pane, Ctrl+Shift+B browser pane, Ctrl+Shift+G Git view, `/`
slash commands. On macOS use Cmd.

## Instructions

The **Instructions** button under the message box picks the system prompt a
session runs with. It applies to the chat and the terminal view.

![The Instructions menu open under the message box](screenshot-instructions.png)

- **Prompter's instruction sets**: system prompts that come with Prompter and
  work the same under every provider. **Prompter** is the default for new
  sessions: a provider-neutral set of working rules in the spirit of Claude
  Code's own (read before changing, stay in scope, check the work, ask before
  anything hard to undo, report plainly). The others are that set plus a
  working mode, or stand alone:

  | Set | For |
  | --- | --- |
  | Prompter | Everyday coding work. The default. |
  | Autonomous | Handing a task over: it decides for itself and reports at the end. |
  | Collaborative | Staying in the loop: plans first, small steps, offers choices. |
  | Plan first | Investigating and writing a plan to follow; changes nothing. |
  | Code review | Reviewing changes for bugs and risks; edits only when asked. |
  | Debugging | Finding the cause with evidence, then the smallest fix. |
  | Explain as you go | Learning from the work: the why and the trade-offs. |
  | Minimal | A few lines of rules, for small or local models. |
  | General assistant | Work that is not programming: writing, research, files. |

  Click the eye icon to read a set in full. Prompter adds the working folder,
  platform, date and provider at the end.
- **Session default** (an existing session): whatever the session started
  with.
- **Claude Code default**, **Codex CLI default**, **Gemini CLI default**: the
  CLI's own prompt, unchanged.
- **Claude Code CLI** and **Claude desktop app**: the exact system prompt the
  CLI recorded in your most recent session from that app. These show up once
  you have such a session. Click the eye icon to read the prompt, its blocks
  and the tools it offered the model.
- **Custom**: write your own system prompt. Copy one of the sets from its
  viewer to start from.
- **Add extra instructions**: text added at the end of whichever prompt you
  picked.

How a provider takes the instructions differs. Claude Code, Gemini CLI and the
built-in agent (API and local models) use them as the system prompt, in place
of their own. Codex CLI keeps its own base prompt and takes them as developer
instructions on top of it. With Gemini CLI, extra instructions need a set or
Custom under them, since its own prompt can only be replaced. Agents that a
session hands work to (other providers' agents) run under the Prompter set.

The choice for new sessions is remembered. In an open session you can switch
at any time: the new instructions apply from your next reply, and switching
means the whole conversation is re-read once instead of coming from the prompt
cache (the cache warning says so before you send).

## Providers

**Settings, Providers** lists where your models can come from. Claude Code is
on by default; everything else is off until you turn it on, and is marked
*unconfirmed* until someone has tested it properly.

- **Agent CLIs** (Claude Code, Codex CLI, Gemini CLI): turn the provider on.
  The card shows whether the CLI was found and whether you are signed in,
  with an **Install** button when it is missing and **Sign in** and
  **Sign out** buttons that run the CLI's own commands in a terminal. Codex CLI is how a
  ChatGPT plan is used; Gemini signs in inside its own terminal view.
- **APIs and local models** (OpenAI, DeepSeek, OpenRouter, Google AI Studio,
  xAI, Mistral, Groq, Ollama, LM Studio): paste an API key, or name an
  environment variable that holds it; local servers need none. **Test
  connection** lists the models the endpoint offers. Change the base URL for
  a proxy or another host, and **Add an OpenAI-compatible endpoint** for
  anything else.

### Installing tools

A provider whose CLI or local server is missing has an **Install** button on
its card, and so do the "not installed" bars above a new session and in the
Git view. **Other tools** at the end of the Providers section lists Git, the
GitHub CLI and Node.js the same way.

- The card shows the exact command before you click. It is the vendor's own
  installer where there is one (Claude Code, Ollama), otherwise your package
  manager: Homebrew on macOS, winget on Windows, apt, dnf, pacman or zypper on
  Linux, or npm for Codex CLI and Gemini CLI. When your computer has more than
  one way, pick one from the menu next to the button.
- The install runs in the Terminal view, as you. You see everything it prints
  and answer its questions yourself; a command that needs administrator rights
  says `sudo` and asks for your password there.
- When an agent CLI is installed, Prompter offers to sign in next.
- Codex CLI and Gemini CLI are npm packages. Without npm the card offers
  Node.js first. On Linux, when npm's own folder belongs to root, the install
  goes to `~/.local` instead of failing.
- If your computer has none of these, the card links to the tool's download
  page instead.

Prompter only starts the installer: it downloads nothing itself, and the list
of commands is fixed in the app.

With more than one provider on, the model menu under the message box has a
**Provider** list for new sessions; a session keeps the provider it started
with, and the sidebar tags sessions of the non-default ones. The menu then
shows that provider's models and permission modes. **Use for new sessions**
on a card makes it the default.

API and local providers run through Prompter's built-in agent. Its modes:
**Read only** (reads and searches), **Edit files** (the default: also creates
and edits files inside the session folder, no shell commands) and **Full
access** (also runs shell commands and edits files anywhere, without asking).
There is no terminal view, cost or plan-usage display for these. A model
needs tool calling to act on files; without it, it can only chat. An
`AGENTS.md` (or `CLAUDE.md`) in the folder is given to the model as project
instructions.

**Agents of other providers.** With Built-in tools on, a session can hand a
task to an agent of another provider when you ask ("have Codex review this
change", "ask the local model") or when another model suits the task. The
other agent works in the same folder, never with full access, and appears as
its own session in the sidebar so you can see what it did. It uses that
provider's quota or credit. Turn this off under **Settings, Other providers'
agents**.

## Git view

Press Ctrl+Shift+G, or use the Prompting / Git switch in the sidebar footer,
to switch between prompting and Git. In a session whose folder is a
repository, both open that repository (so does the **Git** button in the
message box), and the same switch or shortcut returns to the session.

When a session commits, its reply shows a **Committed** line with a **View
diff** link that opens the commit in History, also for repositories nested
inside the session folder. The **Git** button lists the session's commits.

![The Git view: repository list with favourites, changed files, a diff and the commit box](screenshot-git.png)

- **Repositories**: found next to the folders your sessions use, plus any you
  add. Filter by name or `owner/repo`. Click a repository's icon (in the list
  or the toolbar) to make it a favourite: favourites get a gold icon and are
  listed first under **Favourites** as `owner/repo`. The toolbar's repository
  menu has a **Switch to** section with your favourites and the repositories
  you opened last.
- **Changes**: stage per file or per hunk, discard, ignore, and commit with a
  summary and description (Ctrl+Enter commits). Lists with thousands of
  changed files stay fast. Up and Down move through files and commits.
- **History, branches and pull requests**: commit history with unpushed
  commits marked, create, switch, merge and delete branches, and check out a
  pull request. Fetch, Pull and Push share one split button.
- **Actions**: GitHub Actions runs with their jobs and logs; re-run or cancel.
- **Live updates**: while the Git view is open and the window is visible, the
  open repository is watched. Edits, commits, staging, branch switches and
  fetches show up within a fraction of a second, including ones made by an
  agent or in a terminal. Only that repository is watched, and folders git
  ignores are skipped. If a repository is too big to watch in full (more than
  5000 folders on Linux), Prompter checks it every few seconds instead.
- **Fast switching**: a repository you opened before shows at once, and
  hovering one in the list starts loading it. Prompter's own git reads never
  take git's lock, so they don't get in the way of an agent's git commands.
- **Commit identity**: the name and email row sits above the commit summary.
  Click it to see the GitHub account `gh` uses (switch accounts, or add one
  with `gh auth login` in a terminal), and to
  set the name and email for this repository or for all repositories.
  A repository with its own identity offers **Use global** to drop it.

Prompter only runs `git` and `gh`; it never reads your tokens. GitHub profile
pictures are the one extra request, see the [FAQ](FAQ.md#privacy-and-security).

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
