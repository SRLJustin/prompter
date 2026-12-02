# Changelog

All notable changes to Prompter are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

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

[Unreleased]: https://github.com/roe69/prompter/compare/v0.1.2...HEAD
[0.1.2]: https://github.com/roe69/prompter/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/roe69/prompter/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/roe69/prompter/releases/tag/v0.1.0
