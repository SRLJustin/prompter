# Changelog

All notable changes to Prompter are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Public-repo docs: a rewritten README with downloads and FAQ, CONTRIBUTING (build, tests, layout, providers, releases), SECURITY.md, issue and pull request templates, the MIT license and a demo screenshot.
- Git hooks (`.githooks`, enabled by `npm install`): commits and added lines must be plain ASCII with no AI credit lines; `npm run check && npm test` run before a push that touches code.
- Themes: a Theme setting with RoeLite (warm black and gold, default), Claude (the original Claude Deck palette, dark and light), Midnight, Paper, High contrast, Nord and Solarized, and a Mode setting (System / Dark / Light) for themes with both variants. Every colour now comes from one token block per theme in `src/web/themes.css` (syntax highlighting, the terminal's 16 ANSI colours, diffs, context-usage categories and the window background included); open terminals recolour live and the desktop window and title bar follow the theme. The app icon is the original Claude Deck logo again. The old Appearance setting carries over as the Mode. See docs/THEMES.md.
- Self-updater for the desktop app, which updates from GitHub Releases. It checks at startup and every 6 hours, and from Settings or the app menu. A banner offers Update / Release notes / Later, and nothing installs without a click. Channels: Automatic (pre-releases until the first stable release), Stable or Pre-release. Private repository access comes from a token saved in Settings (encrypted with safeStorage) or the GitHub CLI login; anonymous access works once the repository is public. Every download is checked against `sha256sums.txt`, and on Windows against the Authenticode signer. Windows updates through Squirrel's `Update.exe`, AppImages replace themselves atomically, `.deb`/`.rpm` installs go through `pkexec`, and on macOS a helper swaps the app bundle from the DMG. See docs/UPDATES.md.
- Releases also carry Squirrel's `RELEASES` and full `.nupkg` per Windows arch (`squirrel-<arch>-*`), and builds record their release repository in `package.json` (`prompterUpdateRepo`).
- Built-in MCP server: every chat turn and Terminal view gets Prompter's own tools as the MCP server `prompter` (browser pane: open, navigate, back / forward / reload, read, screenshot, tabs; terminal pane: open, run, read; notify), injected with `--mcp-config` next to the user's own MCP servers. Per-process tokens, input validation, folder limits and a screenshot rate limit; a Settings switch turns it off. Providers opt in with the `mcp` capability. See docs/MCP.md.
- New look: warm black-and-gold theme (orange for actions, gold for highlights) with a light theme and an Appearance setting (System / Dark / Light). Warm syntax colours for code and the terminal; new gold-and-orange icon.
- Plan usage in the sidebar comes from `GET /api/plan`, including model-scoped windows such as "Weekly - Fable", with a dot on the limit that applies right now.
- The cold-cache warning states how many tokens the next reply re-sends and what share of your plan limit it uses, e.g. "re-sends 187.51k tokens: ~0.034% of your weekly limit ($0.750) instead of <0.001% ($0.019)". The share is calibrated from your own replies since the window started; API-billed accounts see dollars.
- Settings: what the cache warning shows (% with $, % only, $ only, off) and the token count above which Send asks twice (0 = never).

### Fixed

- Plan usage no longer mixes the CLI's two scales (a 0..1 fraction per turn, integer percent from `get_usage`); both are stored as 0..100.
- Plan calibration counts a reply copied into a forked transcript once, and model-scoped windows match their family from display names like "Opus 4.5" as well as "Fable".
- Light theme: orange text (warnings, tags, checks) uses a darker shade for readable contrast; dark-theme placeholders use RoeLite's #c8c8c8.

## [0.1.0]

First release of Prompter, a desktop front end for coding-agent CLIs. It grew out of an earlier single-folder prototype.

### Added

- Desktop app (Electron) for Windows, macOS and Linux, with the server running in the main process, a locked-down sandboxed window, an app menu and remembered window state. `npm run smoke` self-test.
- Headless web mode (`npm run web`) for development.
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

[Unreleased]: https://github.com/roe69/prompter/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/roe69/prompter/releases/tag/v0.1.0
