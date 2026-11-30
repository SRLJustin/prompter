# Contributing to Prompter

Thanks for helping! Prompter is meant to be a front end for **any** coding-agent CLI. Only Claude Code is supported today, so:

> **If you use Codex CLI, Gemini CLI, Aider, OpenCode, Goose, Cline, or any other agent CLI, please open a pull request adding a provider for it.** Partial providers are fine (chat turns and session history are enough to start; see the caveat in [step 3](#3-register-it)). Improvements of any kind are welcome too: bug fixes, UI work, platform fixes, docs.

Not sure where to start? Open an issue with the **New provider** template, or look at [Current limitations](docs/PROVIDERS.md#current-limitations): making the UI honour provider capabilities and adding a provider picker are the next steps toward multi-agent support.

## Ground rules

These apply to every change, and to providers in particular:

- Prompter only launches the user's **own installed, unmodified** CLI, signed in with the user's **own account**.
- It **never** reads, copies, stores, proxies or transmits the CLI's credentials or tokens. Sign-in and sign-out use the CLI's own commands, run in a terminal.
- Everything runs **locally, for the one user of the machine**. The server binds to `127.0.0.1` and requires the per-launch token; don't weaken that.
- Prompter isn't affiliated with Anthropic or any other agent vendor. Don't use their logos or branding in the UI.

## Development setup

Requirements: Node.js 22.12+ (Electron 44 and its build tools need it; web mode alone runs on 18.17+), npm, on Linux a native build toolchain for `node-pty` (`build-essential` and Python; macOS and Windows use its prebuilt binaries), and the agent CLI you're working on, installed and signed in.

```bash
git clone https://github.com/roe69/prompter.git
cd prompter
npm install        # also rebuilds node-pty for Electron (scripts/rebuild-native.js)
npm start          # desktop app
npm run web        # headless web mode: prints a sign-in link
npm run smoke      # desktop self-test: starts, opens a terminal and a browser tab, prints JSON, quits
npm run check      # syntax-check every JS file
npm test           # unit tests (node --test, files in test/)
npm run rebuild    # rebuild node-pty for Electron after switching Node or Electron versions
```

Tips:

- Set `PROMPTER_DATA_DIR=/some/tmp/dir` to keep development state away from your real data.
- `PROMPTER_TOKEN=dev npm run web` gives a stable sign-in link while you iterate on the server.
- The UI has no build step: edit `src/web/*` and reload the window (Ctrl/Cmd+R in the desktop app).
- Server changes need a restart (`npm start` / `npm run web` again).
- `npm install --omit=dev` installs only what web mode needs (no Electron).

## Project layout

```
bin/web.js                      headless web mode entry point
electron/main.js                desktop app: starts the server, window, menu, IPC, shutdown, --smoke
electron/preload.js             window.prompter bridge (contextBridge, no raw IPC)
electron/browserPane.js         browser pane (WebContentsView tabs, separate profile)
electron/mcp-bridge.js          browser-pane side of the built-in MCP server
electron/menu.js                app menu
electron/windowState.js         window bounds and server port (desktop.json)
electron/loginPath.js           imports the login shell's PATH on macOS/Linux
src/server/index.js             start({ host, port, dataDir, token, platformHooks })
src/server/routes.js            HTTP API, static files, CSP
src/server/security.js          Host/Origin checks, launch token
src/server/runs.js              chat turns (SSE)
src/server/terminals.js, pty.js interactive terminals (node-pty, or ptybridge.py in web mode)
src/server/shell.js             the user's shell for the terminal pane
src/server/store.js             state.json in the data dir
src/server/mcp/                 built-in MCP server (/mcp): protocol, tools, per-run grants
src/server/vendor.js            serves front-end libraries from node_modules (no CDNs)
src/server/providers/index.js   provider registry and interface (JSDoc)
src/server/providers/claude/    the Claude Code provider (reference implementation)
src/web/                        the UI (app.js; panes.js for the terminal and browser panes)
scripts/                        check.js, rebuild-native.js
test/                           unit tests
docs/                           ARCHITECTURE.md, PROVIDERS.md, MCP.md, SIGNING.md
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the pieces fit together.

## Coding style

- Plain CommonJS JavaScript with `'use strict'`, no transpiler, no framework. The UI is vanilla JS.
- Keep modules small and focused. One concern per file; put CLI-specific code inside its provider.
- Comment the **why** of non-obvious decisions, briefly. Don't narrate what the code does.
- Avoid new dependencies. Runtime dependencies must be justified; front-end libraries are served through `src/server/vendor.js` (add them to its allowlist), never from a CDN.
- Cross-platform always: use `path` and `os` APIs, never hard-code `/` or `~`. Spawn without a shell; see `providers/claude/bin.js` for Windows `.exe` / `.cmd` handling and `proc.js` for stopping process trees.
- Writable data goes in the data dir (`ctx.dataDir`), never next to the code.
- Validate every value that reaches a command line or file path.
- Commits: focused, with a clear imperative subject ("Add Gemini CLI provider"), and a body explaining why when it isn't obvious.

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

Add `require('./acme')` to `MODULES` in `src/server/providers/index.js`. Routes currently use the first provider (`providers.default()`), so to try yours end to end, temporarily put it first in the list. Making the provider selectable in the UI is part of the multi-provider work; include it in your PR or open an issue to coordinate.

Caveat: the UI still requests every feature (see [Current limitations](docs/PROVIDERS.md#current-limitations)). For a partial provider such as the skeleton above, endpoints like `/api/catalog`, `/api/models`, `/api/flags` and `/api/settings` answer HTTP 501 (not supported), and the UI shows that as an error until it honours `capabilities`. Hiding those features by capability flag is a welcome part of a first provider PR.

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

## Pull requests

- One topic per PR. Fill in the PR template.
- Describe how you tested, on which OS, with which CLI version.
- UI changes: include a screenshot.
- Be patient and kind in review; this is a small project.

## Reporting bugs and security issues

Use the bug report template. Include the OS, Prompter version, the CLI and its version, and what you saw. **Never paste tokens, credentials, or the contents of `~/.claude/.credentials.json` or similar files** into issues or logs.

If you find a security problem (for example a way for another process or website to drive the local server), please don't open a public issue with exploit details; contact the maintainer privately through GitHub first.
