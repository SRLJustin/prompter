# Changelog

All notable changes to Prompter are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **Split view**: two chats side by side. Drag a chat from the sidebar onto the right half of the chat, or right-click it and choose **Open to the side**. Each half has its own thread, message box, model and running reply; drag the divider to resize. The pair becomes a group in the sidebar, below Active, named **Side by side** until you rename it, and you can have several: click a row to show that pair, any other chat to show it alone. Drop a chat on a row (or on a half of the pair on screen) to put it in that half, drop one row on the other or use the group's swap button to swap sides, drag a row out to anywhere else in the list to take that chat out of the group, and use the group's close button to ungroup. Groups come back after a restart.

## [0.1.6]

### Fixed

- A conversation was shown as "no longer cached" (and left the sidebar's Active group) five minutes after a reply whose last message had only read the prompt cache and written nothing new to it, although the session's cache lasts an hour and the next reply still used it. The lifetime now comes from the newest reply that wrote to the cache.
- A session whose transcript ends in more than 256 KB of the CLI's own records after the last reply no longer loses its cache status or counts as idle since an early reply.

## [0.1.5]

### Added

- **Shell commands that change files show a diff.** Most edits an agent makes go through a shell command (`sed`, a script), and those showed only the command and its output. Claude Code reports which files such a command changed, and the step now lists them as a diff under its output, with the added and removed line counts in its header.
- **Subagents show their work in full.** Each tool call inside an Agent step is a step of its own with what it returned, and an edit shows its diff, where there was one line naming the tool. Saved sessions show the same, read from the subagent's own transcript; before, a past agent kept only its result.
- Codex CLI: an `apply_patch` step shows the patch as a diff per file (new, changed, moved and deleted files) in saved sessions. A live turn still only names the files, as Codex's stream has no patch text.
- A hook that failed shows as a line in the reply with what it printed, a request the CLI is retrying shows in the status line, and a compaction shows as a divider while the turn runs, not only when the session is opened again.
- An Agent step's header shows the model it ran on, its tool uses, tokens and time. A step notes when its command was interrupted, runs in the background, or when you changed an edit before accepting it.
- Web search and code execution that the API runs itself show as steps with their results.

### Changed

- **Edits stay visible in the reply.** A step that changes a file (an edit, a written file, a patch) is no longer folded into a collapsed "N steps" group with the tool calls around it: it stands in the reply on its own with its diff open, like in the terminal.
- Diffs of Claude Code's edits use the patch the CLI reports: they have the file's line numbers and the lines around the change, and a file that was written over shows only what changed, where every line counted as added before.

## [0.1.4]

### Changed

- When a reply ends but its agent keeps running because it is waiting for background work (a command it started in the background, a background agent), the status line under the reply now stays and says what it is waiting for and for how long, where before only the sidebar spinner showed that anything was going on. It goes back to the normal status when the task reports in.
- Prompter's instruction sets now tell the agent to be economical: read only the part of a file it needs, keep command output short, run the narrow check while iterating, write densely without repeating what you can already see, do the work itself when it is a handful of steps, and ask before starting more than two or three sub-agents, a multi-agent workflow or anything else that multiplies the cost. The Autonomous, Code review, Minimal and General assistant sets carry the same limits.
- The instructions viewer shows the one prompt you opened, named in its header, without the row of other prompts next to the title.
- Git view: after a fetch, pull or push the toolbar button, the ahead and behind counts and the "not pushed" marks in History change at once, before the "Pushed" notice shows. Before, the button kept saying "Pushing..." until the next status had run, and History went blank while it reloaded.
- The Prompting / Git switch in the sidebar footer is the same two icon buttons in the same corner in both views. From a session, its Git button opens that session's repository (as Ctrl+Shift+G does), and its Prompting button goes back to the session.
- Git view: the repository list has an **Active** group on top, like the session list: repositories with a session whose agent is running or whose prompt cache is still warm, with a spinner while an agent runs and the number of active sessions.
- In the Bypass permissions mode, a permission prompt the CLI still raises (its own safety checks) no longer blocks the turn until you answer: the card counts down and the call runs by itself after 30 seconds. Deny stops it; "Wait for me", or typing a reason, keeps it waiting for you. Questions from the agent always wait.

### Fixed

- The Prompting / Git switch no longer shows cut-off labels in the Git view.

## [0.1.3]

### Added

- **Wake-ups: agents can wait for things.** A session's agent can now ask to be woken later instead of sleeping in a command or leaving the waiting to you: after a delay (`wake_after`), or when a command it starts in the background ends (`wake_when_done`), for example `gh run watch <id> --exit-status` for a GitHub Actions run. It sets the wake-up, ends its turn, and the session gets a message with the result when it fires, like a message you queued. What a session is waiting for shows above the message box (the reason, when it wakes or how long the command has run, and a button to cancel), the sidebar marks the session with a clock, and the wake-up itself shows in the chat as "Woke up: (reason)". Wake-ups survive restarting Prompter. Part of the built-in tools, for every provider that has them; Prompter's instruction sets tell agents to use it instead of polling.
- **Run on more commands.** The Run button on a command in a reply (it types the command into a terminal in the session folder and sends the output to the agent when it finishes) now also shows on blocks the agent did not mark as shell: an unmarked or "text" block whose lines read as commands (a known program, a script path such as `sh /path/go.sh` or `./build.sh`, a `$` prompt), or a short one the text before it tells you to run. Prompter's instruction sets tell agents to give such commands in their own shell block.
- **Instruction sets for every provider.** Prompter now comes with its own instruction sets, and the Instructions picker offers them for Claude Code, Codex CLI, Gemini CLI and API or local models alike. **Prompter** is the default for new sessions of every provider: a provider-neutral set of working rules in the spirit of Claude Code's (read before changing, stay in scope, verify, ask before anything hard to undo, report plainly). Eight more build on it or stand alone: Autonomous, Collaborative, Plan first, Code review, Debugging, Explain as you go, Minimal (for small local models) and General assistant. The eye icon shows a set in full. Claude Code's own prompt, the captured prompts and Custom are still there; Codex CLI and Gemini CLI get the picker for the first time. Agents that a session hands work to run under the Prompter set as well. If you had never changed the choice for new sessions, it moves from the CLI's default to the Prompter set once.
- **Install tools from Settings.** A provider whose CLI is missing has an **Install** button on its card in Settings, Providers: Claude Code, Codex CLI and Gemini CLI, and the local servers Ollama and LM Studio. The card shows the exact command before you click: the vendor's own installer where there is one, otherwise Homebrew, winget or npm, with a menu when this computer has more than one way. It runs in the Terminal view, where you watch it and answer its prompts; nothing runs with administrator rights unasked. When an agent CLI is in, Prompter offers to sign in next. The "not installed" bar above a new session and the Git view's GitHub CLI bar have the same button, and Settings lists **Other tools** (Git, GitHub CLI, Node.js) with their versions and an Install button for any that are missing. On Linux, npm installs go to `~/.local` when npm's own folder needs root.
- **Session names.** A new session gets a short name from its model after the first reply, in place of your first message in the sidebar. Claude Code sessions are named by the CLI's own title model and the name is saved the way the CLI saves it, so `claude --resume` shows it too; sessions of API and local providers are named by the session's model. Each costs one small extra request per session; turn it off in Settings (Session names) to keep your first message. A name you give with Rename always wins, and names that Claude Code, the Claude desktop app or Gemini CLI already saved are shown as before.
- **Questions in chat.** When Claude Code asks you something (its `AskUserQuestion` tool), the reply shows the question with its options to click and a field for an answer of your own, instead of a permission card with the raw request. One single-choice question is answered by the click; several questions come one at a time with Previous and Next, and Send on the last one. An option's preview shows beside the options while it is picked or pointed at. Skip tells the model to carry on without an answer. The answered question stays in the reply as one line per question.
- **Permission prompts in chat.** When Claude Code wants to run a tool its permission mode does not allow by itself (a shell command in Ask or Accept edits, a web fetch), the reply shows a card with the command, diff or URL and **Allow once**, **Always allow in this folder** and **Deny**, with an optional reason for the model. Always allow adds the rule shown on the card (for example `Bash(curl:*)`) to the folder's `.claude/settings.local.json`, as the CLI's own "don't ask again" does. The turn waits for your answer; a session that is not in view gets a toast, a dot in the sidebar and, when the window is not focused, a system notification. Stopping the turn or quitting Prompter denies what is still waiting. Works in every permission mode, through the built-in tools (Settings, Built-in tools on).

### Fixed

- Run on a command with several lines, sent to a terminal that had only just opened: the lines after the first were read by whatever the first one ran, so a `sudo` password prompt took the next command as the password, failed, and showed what you typed next on screen, which then went to the agent with the output. Run now waits for a new shell to be ready, sends a command a line at a time to a shell that does not take a paste as one piece, and leaves what you type while it runs out of what the agent gets.
- Run on a command in a reply failed with "sendText is not a function"; it now types the command into the terminal pane as intended.
- Agents started with `agent_run` worked in your home folder instead of the session's folder, and `agents_list` did not mark the caller's own provider.
- Claude Code chat turns in the Ask and Accept edits modes denied every tool call that needed approval ("requires approval ... this session can't take interactive input"), so only Bypass could run shell commands. They ask in the chat now.

## [0.1.2]

### Changed

- Git view: a commit that is not pushed yet has an accent-coloured marker in History instead of a small grey arrow, and the numbers in the push and pull badges line up with their arrows.
- README: badges for what Prompter is built with.

### Fixed

- Git view: History showed an old list after a commit, checkout, pull or push made while the window was hidden or the Prompting view was open. The toolbar counted the new commit but History did not list it until the repository was reopened. History now reloads whenever the branch tip, the branch or the distance to the remote changes, and after a fetch.

## [0.1.1]

### Added

- **Session commits.** When a session commits, the reply shows a "Committed" line with the commit's summary and a **View diff** link that opens it in the Git view's History, also for commits in repositories nested inside the session folder. The message box has a **Git** button that opens the session's repository in the Git view and lists the commits the session made; the Git view's toolbar has **Back to session**. Ctrl+Shift+G from a session goes to that session's repository.
- **Providers.** Settings has a Providers section instead of a Claude Code one: turn on Codex CLI (ChatGPT plans, through OpenAI's own CLI), Gemini CLI, and API or local models (OpenAI, DeepSeek, Ollama, OpenRouter, Google AI Studio, xAI, Mistral, Groq, LM Studio, or any OpenAI-compatible endpoint you add) next to Claude Code. Each card shows whether the provider is installed or reachable and signed in, and holds its settings; Claude Code's defaults and `settings.json` editor moved into its card. Pick a provider per new session in the model menu; sessions of all providers share the sidebar. Only Claude Code is confirmed working: the others are marked unconfirmed and need testing.
- **Built-in agent** for API and local providers: reads, searches and edits files and (in Full access mode) runs shell commands, with Read only / Edit files / Full access modes, streaming, thinking text, custom instructions and Prompter's built-in tools.
- **Agents of other providers**: sessions can hand a task to an agent of another provider (`agents_list` and `agent_run` in the built-in MCP server), for example a Codex review of a Claude change. Can be turned off in Settings.

### Changed

- Sidebar: chats in Active and chats pinned in a folder can be dragged (or moved with Alt+Up/Down) into your own order, like favourites. Active chats have a "Mark inactive" button in place of the pin, which sends the chat back to its folder until its next reply. Active chats also keep their place while they stay active (new ones are added on top) instead of re-sorting on every reply. The pin and favourite buttons swapped places, so the star sits next to the menu button.
- `@` file references find files and folders inside repositories nested in the session folder (a workspace of separate clones), at any depth, by name or by path. A typed folder narrows the search to anything below it (`plugins/osrs/acc` finds `plugins/osrs/_api/.../accountmanager`).
- `@` file references list main code before test and resources folders (and what is in them), unless the search asks for those. Those rows carry a `test` or `resources` tag and a quieter name.
- `@` file references: a typed path (`../repo/name`, `~/code/repo/name`, an absolute path) searches inside the repository on that path instead of only listing one folder at a time; `../name` searches the folder above the session folder.
- Prompter is one self-contained Electron app: no local HTTP server and no browser "web mode". The UI loads from the app's own `app://prompter/` protocol with a strict CSP (`connect-src 'none'`) and reaches the back end over IPC (`window.prompter.api` / `window.prompter.stream`), handled in the main process by the same route code through an in-process dispatcher. Nothing listens on TCP; the per-launch token cookie, Host / Origin checks and the saved port are gone. `npm run web`, `bin/web.js` and the Python terminal fallback are removed.
- The built-in MCP server moved from HTTP to a local per-user socket (a 0600 Unix domain socket, or a named pipe on Windows) that the agent CLI reaches through a stdio bridge, `prompter --mcp`, authenticated with a per-run token as before.
- Browser storage (model picker, sidebar state and other UI choices) is copied once from the old `http://127.0.0.1:<port>` origin, so it survives the move.
- Git view: the commit identity (name and email) sits above the commit summary instead of behind a toolbar button. Its popover shows the GitHub account `gh` uses with its profile picture, lets you switch or add accounts, and saves the name and email for this repository or all repositories (Save only lights up when something changed).
- Git view toolbar: smaller buttons, and Fetch / Pull / Push is one split button.
- Dropdown buttons close their menu when clicked again, everywhere in the app.
- Sidebar footer: the Prompting / Git switch always comes first, and the plan usage bars are hidden in the Git view.
- RoeLite theme: higher contrast, with neutral near-black surfaces instead of brown ones and clearly stepped layers.
- Releases: only the newest pre-release is kept (publishing one deletes the others and their tags), and only the 3 newest releases keep their downloads.

### Added

- Git view updates live: while it is open and the window is visible, the open repository is watched, so edits, commits, staging, branch switches and fetches (including an agent's or a terminal's) show up within a fraction of a second. Polling stays as a fallback.
- Git view favourites: click a repository's icon in the list or the toolbar. Favourites get a gold icon and are listed first as `owner/repo`; the filter matches `owner/repo` too. The repository menu has a Switch to section with favourites and recently opened repositories.
- Git view: a repository with its own commit identity offers Use global to go back to the global one.
- GitHub profile pictures in the Git view's account list and commit box, fetched by the app and cached for a day (see the FAQ).
- `app_*` MCP tools for Prompter's own window: `app_state`, `app_screenshot`, `app_dom`, `app_click`, `app_type`, `app_key`, `app_navigate`, `app_reload` and `app_logs`. They are on by default, behind the existing Built-in tools setting.
- `prompter --mcp`: register Prompter's MCP server with any MCP client (Claude Code: `claude mcp add prompter -- prompter --mcp`). It replaces web mode as the way agents and CI smoke tests look at and fix the UI. See docs/MCP.md.

- Public-repo docs: a rewritten README with downloads and FAQ, CONTRIBUTING (build, tests, layout, providers, releases), SECURITY.md, issue and pull request templates, the MIT license and a demo screenshot.
- Git hooks (`.githooks`, enabled by `npm install`): commits and added lines must be plain ASCII with no AI credit lines; `npm run check && npm test` run before a push that touches code.
- Themes: a Theme setting with RoeLite (warm black and gold, default), Claude (the original Claude Deck palette, dark and light), Midnight, Paper, High contrast, Nord and Solarized, and a Mode setting (System / Dark / Light) for themes with both variants. Every colour now comes from one token block per theme in `src/web/themes.css` (syntax highlighting, the terminal's 16 ANSI colours, diffs, context-usage categories and the window background included); open terminals recolour live and the desktop window and title bar follow the theme. The app icon is the original Claude Deck logo again. The old Appearance setting carries over as the Mode. See docs/THEMES.md.
- Self-updater for the desktop app, which updates from GitHub Releases. It checks on launch and every hour, and from Settings or the app menu. A banner offers Update / Release notes / Later, and nothing installs without a click. Channels: Automatic (pre-releases until the first stable release), Stable or Pre-release. Private repository access comes from a token saved in Settings (encrypted with safeStorage) or the GitHub CLI login; anonymous access works once the repository is public. Every download is checked against `sha256sums.txt`, and on Windows against the Authenticode signer. Windows updates through Squirrel's `Update.exe`, AppImages replace themselves atomically, `.deb`/`.rpm` installs go through `pkexec`, and on macOS a helper swaps the app bundle from the DMG. See docs/UPDATES.md.
- Releases also carry Squirrel's `RELEASES` and full `.nupkg` per Windows arch (`squirrel-<arch>-*`), and builds record their release repository in `package.json` (`prompterUpdateRepo`).
- Built-in MCP server: every chat turn and Terminal view gets Prompter's own tools as the MCP server `prompter` (browser pane: open, navigate, back / forward / reload, read, screenshot, tabs; terminal pane: open, run, read; notify), injected with `--mcp-config` next to the user's own MCP servers. Per-process tokens, input validation, folder limits and a screenshot rate limit; a Settings switch turns it off. Providers opt in with the `mcp` capability. See docs/MCP.md.
- New look: warm black-and-gold theme (orange for actions, gold for highlights) with a light theme and an Appearance setting (System / Dark / Light). Warm syntax colours for code and the terminal; new gold-and-orange icon.
- Plan usage in the sidebar comes from `GET /api/plan`, including model-scoped windows such as "Weekly - Fable", with a dot on the limit that applies right now.
- The cold-cache warning states how many tokens the next reply re-sends and what share of your plan limit it uses, e.g. "re-sends 187.51k tokens: ~0.034% of your weekly limit ($0.750) instead of <0.001% ($0.019)". The share is calibrated from your own replies since the window started; API-billed accounts see dollars.
- Settings: what the cache warning shows (% with $, % only, $ only, off) and the token count above which Send asks twice (0 = never).

### Fixed

- A reply with nothing to show (only blank text, or thinking the CLI sent without its text) no longer leaves an empty bubble in the thread.
- Readability: the Undo button in toasts was gold on a gold toast in most themes and is now the toast's own text colour. Secondary text, error text, links and diff colours were too faint in Claude, Nord and Solarized (and slightly in Paper) and are stronger; Solarized's accent buttons and Nord's and Solarized Dark's danger buttons use dark text.
- Git view speed: switching back to a repository is instant, hovering one in the list starts loading it, and lists with thousands of changed files stay fast. Its git reads no longer take git's lock, so they never collide with an agent's git commands.
- Git view: loading shows spinners, and no panel stays stuck on "Loading".
- The message box keeps its controls on one row: the folder and instruction labels shorten instead of pushing Send onto a second line.
- Sidebar category headers highlight on hover like the rows under them.
- Plan usage no longer mixes the CLI's two scales (a 0..1 fraction per turn, integer percent from `get_usage`); both are stored as 0..100.
- Plan calibration counts a reply copied into a forked transcript once, and model-scoped windows match their family from display names like "Opus 4.5" as well as "Fable".
- Light theme: orange text (warnings, tags, checks) uses a darker shade for readable contrast; dark-theme placeholders use RoeLite's #c8c8c8.

## [0.1.0]

First release of Prompter, a desktop front end for coding-agent CLIs. It grew out of an earlier single-folder prototype.

### Added

- Desktop app (Electron) for Windows, macOS and Linux, with the server running in the main process, a locked-down sandboxed window, an app menu and remembered window state. `npm run smoke` self-test.
- Headless web mode (`npm run web`) for development (removed since; see Unreleased).
- Provider interface (`src/server/providers/`) so other agent CLIs can be added; Claude Code is the first provider.
- Claude Code provider: chat turns over `stream-json` with live streaming, session list and transcripts from the CLI's own files, rename, archive, pin and trash, captured system prompts and instruction sets, model picker from the account catalog with optional access checks, context usage, plan usage bars, API-equivalent cost estimates, advanced CLI flags, permission modes, effort and fast mode, folder trust, `settings.json` editor with backups, sign in / out through the CLI's own commands.
- Terminal view running the interactive CLI in a pseudo-terminal (node-pty; Python bridge fallback in web mode on macOS/Linux).
- Terminal pane with tabs of the user's own shell in the session's folder.
- Browser pane (desktop) with tabs, URL bar and navigation, in a separate sandboxed profile; local dev-server links open there.
- Windows support for `claude.exe` and the npm `claude.cmd` shim; login-shell `PATH` import on macOS/Linux.
- Security: loopback-only server, Host / Origin / Sec-Fetch-Site checks, per-launch token exchanged for an HttpOnly cookie, CSP, no CDN code (libraries served from `node_modules`).
- Hardening from the final security audit: Electron fuses in packaged builds (no RunAsNode / NODE_OPTIONS / inspect, asar only), no prototype-polluting settings keys, atomic settings/config writes, double cmd.exe escaping for npm shims, flag-like model/agent values and loader env vars (`NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_*`, ...) refused.
- Data dir outside the app bundle (OS app-data folder, `~/.prompter` in web mode, or `PROMPTER_DATA_DIR`).
- Installers built in GitHub Actions with the RoeLite installer-src pipeline: Windows Squirrel setup (x64, arm64) EV-signed through Cloud KMS, macOS DMG (x64, arm64, unsigned), Linux AppImage, deb and rpm (x64, arm64), a packaged-app smoke test and checksums on releases.
- Routes answer HTTP 501 when the active provider lacks an optional member; child processes don't inherit an AppImage's own `PATH` / `LD_LIBRARY_PATH` entries.
- Docs: README, CONTRIBUTING (with a provider skeleton), architecture and provider references, issue and PR templates.

[Unreleased]: https://github.com/roe69/prompter/compare/v0.1.4...HEAD
[0.1.6]: https://github.com/roe69/prompter/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/roe69/prompter/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/roe69/prompter/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/roe69/prompter/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/roe69/prompter/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/roe69/prompter/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/roe69/prompter/releases/tag/v0.1.0
