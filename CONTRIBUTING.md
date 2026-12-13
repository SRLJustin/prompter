# Contributing to Prompter

Bug reports, feature requests and pull requests are welcome. To just use
Prompter, see the [README](README.md).

- Bugs and ideas: [open an issue](https://github.com/roe69/prompter/issues/new/choose)
  with your OS, the Prompter version, `claude --version`, what you did and what
  you expected.
- Fixes: fork, branch, and open a pull request against `main`. Keep a change
  small and say how you tested it.
- **Other providers:** fixes for the **Codex CLI** and **Gemini CLI** providers
  and the **API providers** (OpenAI, DeepSeek, Ollama, OpenRouter and other
  OpenAI-compatible endpoints, through the built-in agent) are welcome; say in
  the pull request what you tested. Providers for **Aider, OpenCode, Goose or
  Cline** are welcome too; see [Adding a provider](#adding-a-provider).

## Ground rules

These apply to every change, and to providers in particular:

- CLI providers only launch the user's **own installed, unmodified** CLI, signed in with the user's **own account**.
- Prompter **never** reads, copies, stores, proxies or transmits a CLI's credentials or tokens. Sign-in and sign-out use the CLI's own commands, run in a terminal.
- API providers use a key the user typed into Prompter for that service. It is stored only in `secrets.json` in the data dir (0600, keychain-encrypted when possible), sent only to that provider's base URL, and never returned to the window, logged, or put on a command line.
- Everything runs **locally, for the one user of the machine**. Prompter has no network listener: the window talks to the back end over IPC, and the built-in MCP server only listens on a 0600 local socket (a named pipe on Windows) with a token. Don't add a port or weaken that.
- Prompter isn't affiliated with any AI provider or agent vendor. Don't use their logos or branding in the UI.

## Build from source

Needs Node.js 22.12 or newer and npm (Electron 44 and its build tools need it).
On Linux, `node-pty` is compiled during install, which needs
`build-essential` and Python; macOS and Windows use its prebuilt binaries. You
also need the agent CLI you work on, installed and signed in.

```sh
git clone https://github.com/roe69/prompter.git
cd prompter
npm install        # dependencies, node-pty rebuilt for Electron, git hooks enabled
npm start          # the app
```

Prompter is only the Electron app; there is no browser mode. To look at the UI
from a script or an agent, use its MCP server (below).

Tips:

- Set `PROMPTER_DATA_DIR=/some/tmp/dir` to keep development state away from your real data. It also gives a second instance its own single-instance lock, so it can run next to an installed Prompter.
- For a throwaway copy to test with (agents: always use this, never start Electron in the background by hand): `npm run instance -- start` starts one from this checkout with its own data folder and DevTools port and prints them as JSON; `npm run instance -- stop <id>` ends it. Stopping kills every process the copy started and deletes its folder; the same happens on its own when Electron exits or crashes, when the launcher is killed, and after a time limit (30 minutes, `--ttl <minutes>`). `npm run instance -- run -- <command>` starts a copy, runs the command (`PROMPTER_TEST_PORT`, `PROMPTER_TEST_DIR`) and stops it; `list` shows what runs; `stop --all` ends all of them. See `scripts/dev-instance.js`.
- The UI has no build step: edit `src/web/*` and reload the window (Ctrl/Cmd+R, or the `app_reload` MCP tool).
- Back-end (`src/server/`) and `electron/` changes need a restart.
- On a machine without a display (CI, SSH), run under `xvfb-run -a npm start`, or pass `--ozone-platform=headless --ozone-override-screen-size=1600,1000` on Linux.
- `npm run rebuild` rebuilds node-pty for Electron after you switch Node or Electron versions.

### Looking at and driving the UI (MCP)

Agents and smoke tests see and control Prompter through its MCP server: start
the app, then register `prompter --mcp` (or, from a checkout,
`npx electron /path/to/prompter --mcp`) with any MCP client:

```json
{
  "mcpServers": {
    "prompter": {
      "command": "npx",
      "args": ["electron", "/path/to/prompter", "--mcp"],
      "env": { "PROMPTER_DATA_DIR": "/some/tmp/dir" }
    }
  }
}
```

Leave out `env` for a Prompter on its default data dir; an installed Prompter
is `{ "command": "prompter", "args": ["--mcp"] }`. Then `app_state`, `app_dom`
and `app_screenshot` show the UI, `app_click`, `app_type`, `app_key` and
`app_navigate` drive it, `app_reload` reloads it after you edit `src/web/`, and
`app_logs` shows the main process's output. See [docs/MCP.md](docs/MCP.md).
### Environment variables

| Variable | Meaning |
| --- | --- |
| `PROMPTER_DATA_DIR` | Where Prompter keeps its state (default: the OS app-data folder; the override also moves the window state, the browser-pane profile and the MCP endpoint). `prompter --mcp` uses it to find the app. |
| `CLAUDE_BIN` | Path or name of the `claude` executable. |
| `CLAUDE_ARGS` | Extra flags added to every chat turn (split on spaces, no quoting). |
| `PROMPTER_UPDATE_REPO` | Desktop app: `owner/repo` to take updates from (default `roe69/prompter`). |
| `PROMPTER_UPDATE_DISABLE` | Desktop app: `1` turns the updater off. |
| `PROMPTER_NO_SANDBOX` | Linux: `1` or `0` forces Chromium's sandbox off or on (see [docs/BUILDING.md](docs/BUILDING.md#linux-sandbox)). |

Prompter strips `CLAUDE*` variables (except `CLAUDE_CONFIG_DIR`)
inherited from whatever launched it, and its own `PROMPTER_*` variables never
reach the CLI or your shells.

### Platform notes

- **Windows**: finds `claude.exe` (native installer) or the npm `claude.cmd`
  shim. Terminals use `node-pty` (ConPTY); shells are PowerShell 7 (`pwsh`)
  when installed, else Windows PowerShell.
- **macOS / Linux**: terminals use `node-pty`. Shells are your
  `$SHELL` (a login shell on macOS). The desktop app imports your login shell's
  `PATH` at startup, so the CLI is found even when Prompter is started from
  Finder or a desktop launcher.
- Chat turns use print mode (`claude -p`), whose built-in system prompt is the
  Agent SDK flavour. For the interactive CLI's exact prompt, pick "CLI
  (interactive)" under Instructions, or use the Terminal view.

## Run the tests

```sh
npm run check      # syntax-checks every JS file
npm test           # unit tests (node --test, files in test/)
npm run smoke      # self-test: UI and IPC, a terminal and a browser tab, the MCP tools over the socket and `--mcp`; prints JSON, quits
```

The pre-push hook runs `npm run check` and `npm test` before anything leaves your
machine (see below), and every release build runs them again first.

## Git hooks

`npm install` points git at the repo's hooks (`scripts/setup-hooks.js`, the
`prepare` script). To do it by hand: `git config core.hooksPath .githooks`.

| Hook | What it does |
| --- | --- |
| `pre-commit` | Rejects added lines with non-ASCII characters (em dashes, curly quotes, ellipsis, emoji, arrows, ...), their HTML-entity, backslash-escape or percent-encoded spellings, mojibake and AI credit lines. |
| `commit-msg` | The same checks for the commit message, including `Co-Authored-By:` or "Generated with" lines that credit an AI tool. |
| `pre-push` | Runs `npm run check && npm test` when the pushed commits touch `src/`, `electron/`, `test/`, `bin/`, `scripts/`, `forge.config.js` or `package*.json`. |

Source files stay plain ASCII. A glyph the UI really needs is built from its
code point; the UI keeps them in one table, `GL` in
[`src/web/helpers.js`](src/web/helpers.js) (for example `GL.dot`, `GL.warn`).
For a commit that genuinely needs typography in a doc,
`ALLOW_UNICODE=1 git commit ...` relaxes the typography rules for that commit
(AI credit lines stay blocked).

## Working with a coding agent

`AGENTS.md` holds the rules every agent follows here (commit your work, stay in sync with `origin/main`, the
installed copy); `CLAUDE.md` loads it for Claude Code. `.claude/` holds the playbook skills, the hooks that
route to them and enforce the rules, and `.claude/memory/`, Claude Code's project memory, shared through git:
`npm install` points this clone's memory there (`scripts/setup-agents.js`, again with `npm run setup:agents`).
The repository is public, so a memory holds no names, paths or anything else private.

## Project layout

| Path | What |
| --- | --- |
| `electron/main.js` | The app: `app://` protocol, back end, window, menu, IPC, shutdown, `--smoke`; `--mcp` hands off to `mcp-stdio.js`. |
| `electron/mcp-stdio.js` | `prompter --mcp`: stdio bridge from any MCP client to the running app's MCP socket. |
| `electron/appControl.js` | The window side of the `app_*` MCP tools (state, screenshot, DOM, input, logs). |
| `electron/preload.js` | The `window.prompter` bridge (contextBridge, no raw IPC). |
| `electron/browserPane.js`, `mcp-bridge.js` | Browser pane (WebContentsView tabs, separate profile) and its side of the MCP server. |
| `electron/menu.js`, `tray.js`, `contextMenu.js` | App menu, tray icon, native context menus. |
| `electron/windowState.js`, `loginPath.js`, `squirrel.js` | Window bounds, login-shell `PATH`, Windows installer events. |
| `electron/updater/` | Self-updater: release lookup, channels, checksum and signature checks, per-platform install. |
| `src/server/index.js` | The back end in the main process: `start({ dataDir, platformHooks, mcpBridge })`. No HTTP server. |
| `src/server/dispatch.js`, `routes.js`, `assets.js` | The in-process dispatcher for IPC calls, the API routes, and the UI files and CSP served at `app://prompter/`. |
| `src/server/runs.js` | Chat turns, streamed to the window. |
| `src/server/terminals.js`, `pty.js`, `shell.js` | Interactive terminals (node-pty) and the user's shell. |
| `src/server/store.js`, `scratch.js` | `state.json` in the data dir; scratch folders for "No folder" sessions. |
| `src/server/mcp/` | Built-in MCP server: protocol, local socket, tools (`app_*` included), per-run grants. |
| `src/server/vendor.js` | Front-end libraries from `node_modules` for `app://prompter/vendor/` (no CDNs). |
| `src/server/providers/index.js` | Provider registry and interface (JSDoc, the source of truth). |
| `src/server/providers/claude/` | The Claude Code provider, the reference implementation. |
| `src/server/providers/codex/`, `gemini/` | Codex CLI (tried against CLI 0.177) and Gemini CLI (unconfirmed) providers. `cli.js` finds and launches a CLI for them. |
| `src/server/providers/compat/`, `config.js` | API providers (OpenAI-compatible presets and user-added endpoints); provider settings and API key storage. |
| `src/server/agent/` | The built-in agent the API providers run: one process per turn (`turn.js`), its tools, chat-completions client, transcripts and MCP client. |
| `src/web/` | The UI, plain JS: `transport.js` (IPC to the back end), `app.js`, `panes.js` (terminal and browser panes), `git.js`, `agent.js` (hooks for the `app_*` tools), `contextmenu/`, `theme.js` and `themes.css`, `helpers.js`. |
| `scripts/` | `check.js`, `rebuild-native.js`, `setup-hooks.js`, `dev-instance.js` (throwaway test copies), packaging and signing helpers. |
| `test/` | Unit tests (`node:test`). |
| `.githooks/` | The git hooks above. |
| `docs/` | Design docs, listed below. |

Docs to read first:

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): back end, providers, web UI, Electron shell, security model.
- [docs/PROVIDERS.md](docs/PROVIDERS.md): the provider interface reference.
- [docs/MCP.md](docs/MCP.md): the built-in MCP server.
- [docs/UPDATES.md](docs/UPDATES.md): the self-updater.
- [docs/THEMES.md](docs/THEMES.md): colour themes and their tokens.
- [docs/CONTEXT-MENUS.md](docs/CONTEXT-MENUS.md): the context menu system.
- [docs/BUILDING.md](docs/BUILDING.md) and [docs/SIGNING.md](docs/SIGNING.md): packaging, CI and code signing.

## Coding style

- Plain CommonJS JavaScript with `'use strict'`, no transpiler, no framework. The UI is vanilla JS.
- Keep modules small and focused. One concern per file; put CLI-specific code inside its provider.
- Comment the **why** of non-obvious decisions, briefly. Don't narrate what the code does.
- Avoid new dependencies. Runtime dependencies must be justified; front-end libraries are served through `src/server/vendor.js` (add them to its allowlist), never from a CDN.
- Cross-platform always: use `path` and `os` APIs, never hard-code `/` or `~`. Spawn without a shell; see `providers/claude/bin.js` for Windows `.exe` / `.cmd` handling and `proc.js` for stopping process trees.
- Writable data goes in the data dir (`ctx.dataDir`), never next to the code.
- Validate every value that reaches a command line or file path.
- Commits: focused, with a clear imperative subject ("Add Gemini CLI provider"), and a body explaining why when it isn't obvious.
- Commits and all added text are plain ASCII, with no AI co-author or "generated with" lines; the git hooks check this.

## Adding a provider

A provider is one folder: `src/server/providers/<id>/`. The full interface is in [docs/PROVIDERS.md](docs/PROVIDERS.md); the JSDoc in [`src/server/providers/index.js`](src/server/providers/index.js) is the source of truth, and [`src/server/providers/claude/`](src/server/providers/claude/) is the reference implementation.

### 1. Know your CLI

Find out:

- How to run one **non-interactive turn** with machine-readable streaming output (JSON lines are ideal), and how to **resume** a session by id.
- Where it stores **session transcripts** and in what format.
- How to run it **interactively** (for the Terminal view) and how its **login / logout** commands work.
- Where its user settings live, and which environment variables could leak into it from a parent process.

### 2. Create the module

The skeleton below is for a hypothetical CLI called `acme` that has `acme run --json --resume <id>` and stores sessions as `~/.acme/sessions/<id>.jsonl`. Adapt names, paths and formats to your CLI.

```js
'use strict';
// Acme provider: drives the user's own installed `acme` CLI.
// Implements the Provider interface documented in ../index.js.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const SESSIONS_DIR = path.join(os.homedir(), '.acme', 'sessions');
const ID_RE = /^[A-Za-z0-9-]{8,64}$/;

// Real code should mirror claude/bin.js: honour an ACME_BIN override, search PATH and common
// install folders, and handle Windows .exe / .cmd shims.
function command(args) { return { file: process.platform === 'win32' ? 'acme.exe' : 'acme', args }; }

// Don't leak Prompter's own variables into the CLI. Also drop your CLI's own session variables
// inherited from a parent session (claude/env.js does this for CLAUDE*).
function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('PROMPTER_')) env[k] = v;
  return { ...env, ...extra };
}

function readLines(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

function meta(file) {
  const st = fs.statSync(file);
  const recs = readLines(file);
  const first = recs.find(r => r.role === 'user');
  return {
    id: path.basename(file, '.jsonl'),
    cwd: (recs.find(r => r.cwd) || {}).cwd || null,
    title: String((first && first.text) || '(empty session)').slice(0, 140),
    model: (recs.find(r => r.model) || {}).model || null,
    mtime: st.mtimeMs,
  };
}

/** @type {import('../index').ProviderModule} */
module.exports = {
  id: 'acme',
  displayName: 'Acme CLI',

  /** @returns {import('../index').Provider} */
  create(ctx) {
    return {
      id: 'acme',
      displayName: 'Acme CLI',
      assistantName: 'Acme',
      cliName: 'acme',
      // Say what works; the UI will hide the rest once it reads these flags.
      capabilities: { terminal: true, auth: true, rename: false, trash: false, models: false, costs: false },

      detect() {
        return new Promise(resolve => {
          const c = command(['--version']);
          execFile(c.file, c.args, { env: cleanEnv(), timeout: 20000, windowsHide: true }, (err, stdout) =>
            resolve({ installed: !err, path: c.file, version: String(stdout || '').trim() || null, error: err ? err.message : null }));
        });
      },

      // ---- sessions
      isValidSessionId: id => ID_RE.test(String(id || '')),
      listSessions(limit) {
        let files = [];
        try { files = fs.readdirSync(SESSIONS_DIR).filter(f => f.endsWith('.jsonl')).map(f => path.join(SESSIONS_DIR, f)); } catch {}
        return files.map(meta).sort((a, b) => b.mtime - a.mtime).slice(0, limit);
      },
      findSession(id) {
        if (!ID_RE.test(id)) return null;
        const f = path.join(SESSIONS_DIR, id + '.jsonl');
        return fs.existsSync(f) ? f : null;
      },
      sessionMeta: file => meta(file),
      transcript(file) {
        // Map the CLI's records to Anthropic-style messages with content blocks.
        const messages = readLines(file)
          .filter(r => r.role === 'user' || r.role === 'assistant')
          .map(r => ({ type: r.role, ts: r.time, message: { role: r.role, content: [{ type: 'text', text: String(r.text || '') }] } }));
        return { meta: meta(file), messages, cost: null };
      },

      // ---- chat turns
      async buildTurn(opts) {
        const args = ['run', '--json'];
        if (opts.sessionId) { if (!ID_RE.test(opts.sessionId)) throw new Error('bad session id'); args.push('--resume', opts.sessionId); }
        if (opts.model) { if (!/^[\w.:-]{1,80}$/.test(opts.model)) throw new Error('bad model name'); args.push('--model', opts.model); }
        return { command: command(args), env: cleanEnv(), cwd: opts.cwd || os.homedir(), input: opts.text, displayArgs: args };
      },
      createTurnParser() {
        return line => {
          const out = { events: [] };
          let ev; try { ev = JSON.parse(line); } catch { return out; }
          if (ev.type === 'session') {
            out.sessionId = ev.id;
            out.events.push({ type: 'init', sessionId: ev.id, model: ev.model, cwd: ev.cwd });
          } else if (ev.type === 'token') {
            out.events.push({ type: 'delta', kind: 'text', text: ev.text });
          } else if (ev.type === 'message') {
            out.events.push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: ev.text }] } });
          } else if (ev.type === 'done') {
            out.events.push({ type: 'result', isError: !!ev.error, result: ev.error || null, durationMs: ev.ms });
          }
          return out;
        };
      },

      // ---- interactive terminal and sign-in (the CLI's own commands)
      async buildTerminal({ kind, sessionId }) {
        let args;
        if (kind === 'login') args = ['login'];
        else if (kind === 'logout') args = ['logout'];
        else if (kind) throw new Error('unknown terminal kind');
        else args = sessionId ? ['--resume', sessionId] : [];
        return { command: command(args), env: cleanEnv({ TERM: 'xterm-256color' }), displayArgs: args, authChange: kind === 'login' || kind === 'logout' };
      },
    };
  },
};
```

### 3. Register it

Add `require('./acme')` to `CLI_MODULES` in `src/server/providers/index.js`. It then appears in **Settings, Providers**, off until you turn it on there; once on, the model menu offers it for new sessions and its sessions join the sidebar. Set `confirmed: false` until it has been used end to end.

The UI shows a feature only when its capability flag is set (effort, instructions, terminal view, costs, plan usage, advanced options...), and a provider lists its own `permissionModes`, `efforts` and `settingsFields` (see [docs/PROVIDERS.md](docs/PROVIDERS.md)). The Codex and Gemini providers are closer starting points for a new CLI than the Claude one.

For a service with an OpenAI-compatible API there is nothing to write: add a preset to `PRESETS` in `src/server/providers/compat/index.js` (or let users add the endpoint themselves in Settings).

### 4. Map the output carefully

- `createTurnParser()` must never throw; return `{ events: [] }` for lines you don't understand.
- Emit `init` with the session id as early as possible, `delta` events while streaming, a full `assistant` message when one completes, `user` messages for tool results, and one `result` at the end.
- Use Anthropic-style content blocks (`text`, `thinking`, `tool_use`, `tool_result`) for messages, in both the live stream and `transcript()`. The UI draws tool calls, diffs and todo lists from `tool_use` inputs; use the closest equivalents your CLI offers.

### 5. Test it

Add `test/<id>.test.js` with `node:test`. At minimum, test the turn parser on recorded output lines and the session-id validation. Keep fixtures small and free of personal data.

### Testing checklist

Before opening a PR, check what applies:

- [ ] `npm run check` and `npm test` pass.
- [ ] `npm run smoke` reports success (desktop changes).
- [ ] New session from a folder and from **No folder**; a reply streams and finishes.
- [ ] Resuming a session from the sidebar; the transcript renders (text, tool calls, diffs).
- [ ] Stop (Esc) ends a running turn and leaves no stray process.
- [ ] Terminal view opens the interactive CLI for the session; sign in / sign out work through the CLI's own commands.
- [ ] Terminal pane opens your shell in the session's folder; browser pane opens a `localhost` link (desktop).
- [ ] Tried on Windows, macOS and Linux, or said in the PR which ones you couldn't test.
- [ ] No credential or token files are read, copied, logged or sent; the CLI is unmodified.
- [ ] Docs updated (README features, `docs/PROVIDERS.md` if the interface changed, `CHANGELOG.md` under *Unreleased*).

## Building installers and releasing

Local builds are always unsigned; details in [docs/BUILDING.md](docs/BUILDING.md).

```sh
npm run make:win:x64       # on Windows: Squirrel setup .exe in out/make/
npm run make:mac:arm64     # on macOS: .dmg in out/make/
npm run build:linux:x64    # on Linux: AppImage, deb and rpm in dist/ (rpm needs rpmbuild)
npm run package:linux:x64  # on Linux: unpacked app only, in dist/linux-unpacked/
```

Releases come from the **Build All Installers** workflow (`.github/workflows/build-all.yml`):

- **Prerelease on demand**: run **Build All Installers** (Actions tab, or
  `gh workflow run build-all.yml -f channel=prerelease`, optionally
  `-f version=x.y.z`). It is published as `v<next>`, the next patch after the
  latest release unless a version is given, and offered to the in-app
  **Prerelease** update channel. Only one pre-release exists at a time.
  Pushes to `main` build nothing.
- **Release it**: edit the pre-release on GitHub, untick **Set as a
  pre-release**, tick **Set as the latest release**. Nothing is rebuilt.
- **Stable release on a `v*` tag** (builds directly):
  `git tag v<version> && git push origin v<version>`. The release is marked
  latest and offered to everyone.

Each release carries the Windows, macOS and Linux installers for x64 and arm64,
the Squirrel update feeds and `sha256sums.txt`. Only the maintainer can push
tags and run the signing jobs. Only one pre-release is kept at a time, and only
the 3 newest releases keep their files (`prune-releases.yml`, see
[docs/BUILDING.md](docs/BUILDING.md)).

## Pull requests

- One topic per PR. Fill in the PR template.
- Describe how you tested, on which OS, with which CLI version.
- UI changes: include a screenshot. Take it with the `app_screenshot` MCP tool
  (or `PROMPTER_SMOKE_SHOT=/tmp/shot.png npm run smoke`). Never include real
  session titles, paths or account details; use a throwaway
  `PROMPTER_DATA_DIR` and demo data.
- Update `CHANGELOG.md` under *Unreleased*.
- Be patient and kind in review; this is a small project.

## Reporting bugs and security issues

Use the bug report template. **Never paste tokens, credentials, Prompter's
`mcp-endpoint.json`, or the contents of `~/.claude/.credentials.json` or similar
files** into issues or logs. Security problems go through
[SECURITY.md](SECURITY.md), not public issues.
