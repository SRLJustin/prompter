# Changelog

All notable changes to Prompter are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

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
- Installers built in GitHub Actions: Windows Squirrel setup (x64, arm64), macOS DMG and zip (x64, arm64), Linux AppImage, deb and rpm (x64, arm64), with opt-in Authenticode and Developer ID signing, a packaged-app smoke test and `SHA256SUMS.txt` on releases.
- Routes answer HTTP 501 when the active provider lacks an optional member; child processes don't inherit an AppImage's own `PATH` / `LD_LIBRARY_PATH` entries.
- Docs: README, CONTRIBUTING (with a provider skeleton), architecture and provider references, issue and PR templates.

[Unreleased]: https://github.com/roe69/prompter/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/roe69/prompter/releases/tag/v0.1.0
