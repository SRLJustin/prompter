'use strict';
// Codex CLI provider: drives the user's own installed `codex` CLI (github.com/openai/codex).
// Implements the Provider interface documented in ../index.js and docs/PROVIDERS.md.
//
// Chat turns run `codex exec --json` (args.js, stream.js); sessions are the CLI's rollout files
// (sessions.js). Sign-in and sign-out are the CLI's own `codex login` / `codex logout`, run in a
// terminal; the credential store (auth.json / keychain) is never read.
// Written against the CLI's source, without a local install to try it on: see the "unverified"
// notes in each file.

const os = require('os');
const path = require('path');
const { createCli, cleanEnv, shortArgs } = require('../cli');
const { exportMarkdown } = require('../claude/fork'); // works on the provider-neutral message shape
const sessions = require('./sessions');
const { turnArgs, terminalArgs, MODEL_RE, EFFORTS, PERMISSION_MODES, DEFAULT_MODE } = require('./args');
const { createTurnParser } = require('./stream');
const { listModels } = require('./models');
const { codexHome, configFile } = require('./paths');

const AUTH_COMMANDS = { login: ['login'], logout: ['logout'], status: ['login', 'status'] };
const AGENT_KINDS = new Set(['agent', 'codex', 'claude']); // the UI still says `claude` for "the agent"

/** `codex login status` output (it prints to stderr; exit code 0 = signed in) -> { text, json }. */
function parseAuthStatus(r) {
  // "API key configured - sk-...abc": the masked key is dropped, the rest shown as is.
  const text = String(r.stdout.trim() || r.stderr.trim() || r.error || '').replace(/(API key configured)\s*-\s*\S+/i, '$1').trim();
  const loggedIn = r.ok && !/not logged in/i.test(text);
  const json = { loggedIn };
  if (loggedIn) {
    const m = /logged in using ([^\n]+)/i.exec(text);
    json.authMethod = /api key configured/i.test(text) ? 'apiKey' : m ? (/chatgpt/i.test(m[1]) ? 'chatgpt' : m[1].trim()) : 'unknown';
  }
  return { text, json };
}

/** @type {import('../index').ProviderModule} */
module.exports = {
  id: 'codex',
  displayName: 'Codex CLI',

  /** @returns {import('../index').Provider} */
  create(ctx) {
    const config = () => { const c = typeof ctx.config === 'function' ? ctx.config() : null; return c && typeof c === 'object' ? c : {}; };
    const cli = createCli({ name: 'codex', label: 'Codex CLI', envVar: 'CODEX_BIN', installHint: 'Install it in Settings > Providers.', configured: () => config().bin });
    const trashRoot = path.join(ctx.dataDir, 'trash');
    let catalogCache = null;

    return {
      id: 'codex',
      displayName: 'Codex CLI',
      assistantName: 'Codex',
      cliName: 'codex',
      kind: 'cli',
      vendor: 'OpenAI',
      description: 'Runs your own codex CLI, signed in with your ChatGPT plan or an OpenAI API key.',
      capabilities: { terminal: true, models: true, auth: true, effort: true, permissionModes: true, rename: false, trash: true, restore: true, export: true, mcp: true, instructionSets: true },
      permissionModes: PERMISSION_MODES,
      defaultPermissionMode: DEFAULT_MODE,
      efforts: EFFORTS,
      settingsFields: [
        { key: 'bin', label: 'CLI path', type: 'text', placeholder: 'codex (found on PATH)' },
        { key: 'defaultModel', label: 'Default model', type: 'model' },
        { key: 'models', label: 'Extra model IDs', type: 'list', placeholder: 'one per line' },
      ],

      detect: () => cli.detect(),
      paths() { return { configDir: codexHome(), settingsFile: configFile() }; },

      // ---- sessions
      isValidSessionId: id => typeof id === 'string' && sessions.ID_RE.test(id),
      listSessions: limit => sessions.listSessions(limit),
      findSession: id => sessions.findSessionFile(id),
      sessionMeta: h => sessions.sessionMeta(h),
      sessionUsage: h => sessions.sessionUsage(h),
      transcript(h) { return { meta: sessions.sessionMeta(h), messages: sessions.loadTranscript(h), cost: null }; },
      trashSession: h => sessions.trashSession(h, trashRoot),
      restoreSession: (id, from, to) => sessions.restoreSession(id, from, to, trashRoot),
      sessionFile: h => h,
      exportSession(h, format) {
        if (format === 'jsonl') return { text: sessions.readText(h), type: 'application/x-ndjson', ext: 'jsonl' };
        return { text: exportMarkdown(sessions.loadTranscript(h), sessions.sessionMeta(h)), type: 'text/markdown', ext: 'md' };
      },

      // ---- chat turns
      async buildTurn(opts, extras) {
        const built = turnArgs(opts, extras || {}, config());
        return { command: cli.commandFor(built.args), env: cleanEnv(), cwd: opts.cwd || os.homedir(), input: opts.text, displayArgs: shortArgs(built.displayArgs) };
      },
      createTurnParser,

      // ---- interactive terminal
      async buildTerminal({ kind, sessionId, opts, mcpServers } = {}) {
        let args, displayArgs = null;
        if (kind && !AGENT_KINDS.has(kind)) {
          if (typeof kind !== 'string' || !Object.hasOwn(AUTH_COMMANDS, kind)) throw new Error('unknown terminal kind'); // not inherited keys like 'constructor'
          args = AUTH_COMMANDS[kind];
        } else {
          const built = terminalArgs({ ...opts, sessionId }, { mcpServers }, config());
          args = built.args; displayArgs = shortArgs(built.displayArgs);
        }
        return { command: cli.commandFor(args), env: cleanEnv({ TERM: 'xterm-256color', COLORTERM: 'truecolor' }), displayArgs, authChange: kind === 'login' || kind === 'logout' };
      },
      onAuthChanged() { catalogCache = null; },

      // ---- account
      async authStatus() { return parseAuthStatus(await cli.run(AUTH_COMMANDS.status, { env: cleanEnv() })); },

      // ---- catalog, models
      async catalog(force) {
        if (catalogCache && !force) return catalogCache;
        const d = await cli.detect();
        const cat = { models: [], permissionModes: PERMISSION_MODES.map(m => m.id), permissionMode: DEFAULT_MODE, efforts: EFFORTS, commands: [], version: d.version || null };
        if (d.installed) catalogCache = cat; // keep asking until the CLI is there
        return cat;
      },
      listModels: async () => listModels(config()),
      isValidModel: id => typeof id === 'string' && MODEL_RE.test(id),
    };
  },
  parseAuthStatus, // for tests
};
