'use strict';
// Codex CLI provider: drives the user's own installed `codex` CLI (github.com/openai/codex).
// Implements the Provider interface documented in ../index.js and docs/PROVIDERS.md.
//
// Chat turns run the CLI's app-server (`codex app-server`, JSON-RPC) through a bridge process
// (bridge.js, src/server/agent/bridge.js): live command output, streamed replies and reasoning,
// approvals asked in the chat, messages sent into a running turn. A CLI older than the app-server's
// v2 API with streamed items (0.59) runs `codex exec --json` instead (args.js, stream.js), which
// shows each step when it ends and can't ask. Sessions are the CLI's rollout files (sessions.js). Sign-in and sign-out are the CLI's own `codex login` / `codex logout`, run in a
// terminal; the credential store (auth.json / keychain) is never read.
// Written against the CLI's source, without a local install to try it on: see the "unverified"
// notes in each file.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCli, cleanEnv, shortArgs, versionAtLeast, bridgeTurn, bridgeInputLine, bridgeModeLine } = require('../cli');
const { createBridgeParser } = require('../../agent/bridge');
const { exportMarkdown } = require('../exportMarkdown');
const sessions = require('./sessions');
const { turnArgs, terminalArgs, bridgeArgs, MODEL_RE, EFFORTS, PERMISSION_MODES, DEFAULT_MODE } = require('./args');
const { createTurnParser } = require('./stream');
const { listModels, readModels, hasFastTier } = require('./models');
const limits = require('./limits');
const { codexHome, configFile } = require('./paths');
const { withAppServer } = require('./appServer');
const { trustProject } = require('./toml');
const { COMMANDS } = require('./bridge');
const { TITLE_PROMPT, cleanTitle } = require('../title');

const AUTH_COMMANDS = { login: ['login'], logout: ['logout'], status: ['login', 'status'] };
const AGENT_KINDS = new Set(['agent', 'codex', 'claude']); // the UI still says `claude` for "the agent"
// The app-server's thread / turn API came in rust-v0.56, streamed item deltas in rust-v0.59.
const APP_SERVER_MIN = [0, 59, 0];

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

const MODELS_TTL = 6 * 3600e3; // the CLI's model list is asked for again after this long

/**
 * A name for a session from its first message: one small request to the model, on a thread that
 * is never saved (source: ThreadStartParams.ephemeral; Thread.ephemeral "should not be
 * materialized on disk"), so nothing is added to the user's Codex history. Its instructions are
 * the title request alone (baseInstructions replaces the CLI's own prompt), read-only, never asking.
 */
async function titleFor(rpc, on, { prompt, model }) {
  let text = '', done;
  const ended = new Promise(res => { done = res; });
  on((method, p) => {
    if (method === 'item/completed' && p.item && p.item.type === 'agentMessage' && typeof p.item.text === 'string') text = p.item.text;
    else if (method === 'turn/completed') done();
  });
  const r = await rpc.request('thread/start', { ephemeral: true, cwd: os.tmpdir(), approvalPolicy: 'never', sandbox: 'read-only', baseInstructions: TITLE_PROMPT, ...(model ? { model } : {}) });
  const threadId = r && r.thread && r.thread.id;
  if (typeof threadId !== 'string' || !threadId) return null;
  await rpc.request('turn/start', { threadId, input: [{ type: 'text', text: `First message:\n${prompt.slice(0, 1000)}`, text_elements: [] }], effort: 'low' });
  await ended;
  return cleanTitle(text);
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
    let catalogCache = null, versionLine = null, usageCache = null;
    const titleTries = new Map(); // session id -> title requests made
    // A short-lived app-server (./appServer.js) for what is not a chat turn. Needs a CLI with the
    // v2 protocol; the error says so when it is older.
    async function appServer(fn, opts) {
      if (!versionAtLeast(await cliVersion(), APP_SERVER_MIN)) throw new Error('This needs a newer Codex CLI.');
      return withAppServer(cli.commandFor(['app-server']), fn, { env: cleanEnv(), ...opts });
    }
    // The CLI's own model list (model/list), kept in Prompter's state so the picker has it at
    // once after a restart; read again when it is older than MODELS_TTL, or on request.
    const saved = () => { const st = ctx.store && ctx.store.state; const c = st && st.codex && st.codex.models; return c && Array.isArray(c.list) && c.list.length ? c : null; };
    let modelsBusy = null;
    function refreshModels() {
      if (!modelsBusy) modelsBusy = appServer(rpc => readModels(rpc), { timeoutMs: 15000 }).then(list => {
        if (list.length && ctx.store && ctx.store.state) { (ctx.store.state.codex || (ctx.store.state.codex = {})).models = { at: Date.now(), list }; if (ctx.store.save) ctx.store.save(); }
        return list;
      }).catch(() => null).finally(() => { modelsBusy = null; });
      return modelsBusy;
    }
    async function liveModels(recheck) {
      const c = saved();
      // Nothing saved yet: wait a moment for the CLI, then show the seed until its list is in.
      if (!c || recheck) { const got = await Promise.race([refreshModels(), new Promise(res => setTimeout(() => res(null), recheck ? 15000 : 4000).unref())]); return got && got.length ? got : c ? c.list : null; }
      if (Date.now() - c.at > MODELS_TTL) refreshModels(); // in the background: the saved list answers now
      return c.list;
    }
    // The installed CLI's version (asked once, again after the CLI path changes or a failed check).
    async function cliVersion() {
      if (versionLine && cli.resolve()) return versionLine;
      const d = await cli.detect();
      versionLine = d.installed ? d.version : null;
      return versionLine;
    }

    return {
      id: 'codex',
      displayName: 'Codex CLI',
      assistantName: 'Codex',
      cliName: 'codex',
      kind: 'cli',
      vendor: 'OpenAI',
      description: 'Your codex CLI, with your ChatGPT plan or OpenAI key.',
      resumeCommand: 'codex resume {id}', authCommands: AUTH_COMMANDS, statsSource: require('./statsSource'),
      instructionsNote: 'Codex CLI keeps its own base prompt and takes these as developer instructions on top of it.',
      links: [{ id: 'docs', label: 'Codex CLI Documentation', url: 'https://developers.openai.com/codex/cli' }],
      capabilities: { terminal: true, models: true, auth: true, effort: true, fastMode: true, permissionModes: true, rename: true, fork: true, costs: true, folderTrust: true, trash: true, restore: true, export: true, mcp: true, instructionSets: true, permissionPrompts: true, rateLimits: true, compact: true },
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
      sessionStats: h => sessions.sessionUsage(h), // { byModel, byDay } for the lifetime stats (src/server/stats.js)
      transcript(h) {
        // One read for the messages and for what each reply cost; the history a fork continues
        // (another rollout's records) is shown but paid for by the session it came from.
        const own = sessions.readRecords(h), owners = new Map(), id = sessions.idOf(h);
        const messages = sessions.loadTranscript(h, sessions.historyRecords(h, own), { owners, children: () => sessions.childFiles(id) });
        return { meta: sessions.sessionMeta(h), messages, cost: sessions.sessionCost(h, own, owners) };
      },
      sessionCost: h => sessions.sessionCost(h),
      // The CLI's own rename (source: thread/name/set { threadId, name } -> {}; it works on a
      // stored thread and appends to session_index.jsonl, which sessionMeta reads), so `codex
      // resume` and Prompter show the same name.
      renameSession(h, id, title) {
        const p = appServer(rpc => rpc.request('thread/name/set', { threadId: id, name: title })).then(() => { sessions.forget(h); });
        p.catch(() => {}); // a caller that does not wait must not crash on a failure
        return p;
      },
      // A short name once the first reply is in, as the other providers give: one small model
      // request on the user's plan (titleFor), then the CLI's own rename. Returns the name.
      async autoTitle(h, id, { name } = {}) {
        const prompt = sessions.untitledPrompt(h), tries = titleTries.get(id) || 0;
        if (!prompt || tries >= 2) return null;
        titleTries.set(id, tries + 1);
        const model = sessions.sessionMeta(h).model;
        const local = name ? await name(prompt).catch(() => null) : null;
        return appServer(async (rpc, { onNotification }) => {
          const title = local || await titleFor(rpc, onNotification, { prompt, model: typeof model === 'string' && MODEL_RE.test(model) ? model : null });
          if (!title || !sessions.untitledPrompt(h)) return null; // named in the meantime
          await rpc.request('thread/name/set', { threadId: id, name: title });
          return title;
        }, { timeoutMs: 60000 });
      },
      // The CLI's own fork (source: thread/fork { threadId, lastTurnId?: "fork through, inclusive",
      // excludeTurns } -> { thread }; "Persistent forks materialize their own rollout
      // immediately"). A thread can be cut at the end of a turn only, so a message's id names
      // its turn (sessions.js, message ids): forking at a reply keeps its whole turn, and at a
      // user message that message's turn with it.
      async forkSession(h, { atUuid, title } = {}) {
        const id = sessions.idOf(h);
        const turn = atUuid ? sessions.turnOfUuid(atUuid) : null;
        if (atUuid && !turn) throw new Error('message not found in this session');
        return appServer(async rpc => {
          const r = await rpc.request('thread/fork', { threadId: id, excludeTurns: true, ...(turn ? { lastTurnId: turn } : {}) });
          const sessionId = r && r.thread && r.thread.id;
          if (typeof sessionId !== 'string' || !sessions.ID_RE.test(sessionId)) throw new Error('Codex did not fork the session');
          const name = title ? String(title).replace(/\s+/g, ' ').trim().slice(0, 200) : '';
          if (name) { try { await rpc.request('thread/name/set', { threadId: sessionId, name }); } catch {} }
          return { sessionId };
        }, { timeoutMs: 30000 });
      },
      trashSession: h => sessions.trashSession(h, trashRoot),
      restoreSession: (id, from, to) => sessions.restoreSession(id, from, to, trashRoot),
      sessionFile: h => h,
      exportSession(h, format) {
        if (format === 'jsonl') return { text: sessions.readText(h), type: 'application/x-ndjson', ext: 'jsonl' };
        return { text: exportMarkdown(sessions.loadTranscript(h), sessions.sessionMeta(h)), type: 'text/markdown', ext: 'md' };
      },

      // ---- chat turns
      async buildTurn(opts, extras) {
        extras = extras || {};
        const cwd = (opts && typeof opts.cwd === 'string' && opts.cwd) || os.homedir();
        if (ctx.agentCommand && versionAtLeast(await cliVersion(), APP_SERVER_MIN)) {
          const built = bridgeArgs(opts, extras, config());
          const approveTool = extras.mcpServers && typeof extras.permissionPromptTool === 'string' && /^mcp__[\w-]+__[\w-]+$/.test(extras.permissionPromptTool) ? extras.permissionPromptTool : null;
          // Fast mode: the service tier the CLI calls Fast, for a model that has it.
          const fast = opts.fast === true && hasFastTier(built.turn.model || '', (saved() || {}).list || null);
          return bridgeTurn(ctx.agentCommand, {
            bridge: 'codex', label: 'Codex CLI', command: cli.commandFor(built.args), cwd, text: opts.text, ...built.turn, fast,
            dataDir: ctx.dataDir, // where pasted files are: the bridge sends a message's images along (attachments.imagesIn)
            // Prompter's MCP server: Codex gets it in its arguments (built.args); the bridge connects
            // to it itself for the approve tool only.
            mcpServers: approveTool ? extras.mcpServers : null, approveTool,
          }, { env: cleanEnv(), displayArgs: shortArgs(built.displayArgs) });
        }
        const built = turnArgs(opts, extras, config());
        return { command: cli.commandFor(built.args), env: cleanEnv(), cwd, input: opts.text, displayArgs: shortArgs(built.displayArgs) };
      },
      // Bridge turns write Prompter's events; `codex exec --json` turns (an older CLI) its own.
      createTurnParser: () => createBridgeParser(createTurnParser),
      liveInputLine: bridgeInputLine,
      liveModeLine: bridgeModeLine,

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
      // Before the interactive CLI opens in a folder (auto-trust): config.toml's
      // [projects."<path>"] trust_level = "trusted", the CLI's own record of the answer to its
      // trust question. The user's file is edited in place (./toml.js trustProject); a folder
      // they marked untrusted stays so. Returns whether the file was changed.
      trustFolder(dir) {
        if (typeof dir !== 'string' || !path.isAbsolute(dir) || /[\r\n\0]/.test(dir)) return false;
        const file = configFile();
        let text = '';
        try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT' || !fs.existsSync(codexHome())) return false; } // no Codex home: the CLI was never run
        const next = trustProject(text, dir);
        if (next == null) return false;
        const tmp = `${file}.prompter-${process.pid}.tmp`;
        let mode = 0o600; try { mode = fs.statSync(file).mode & 0o777; } catch {}
        fs.writeFileSync(tmp, next, { mode });
        fs.renameSync(tmp, file);
        return true;
      },
      onAuthChanged() { catalogCache = null; versionLine = null; usageCache = null; if (ctx.store && ctx.store.state && ctx.store.state.codex) delete ctx.store.state.codex.models; },

      // ---- plan usage
      // The ChatGPT plan's five-hour and weekly windows and its credits (limits.js): asked of a
      // short-lived app-server (no model call), else read from the newest rollout. Asked at most
      // every 30 seconds, and every 5 minutes unless forced.
      async usage(force) {
        const age = usageCache ? Date.now() - usageCache.at : Infinity;
        if (usageCache && (age < 30000 || (!force && age < 5 * 60000))) return usageCache.value;
        let value = null;
        try { if (versionAtLeast(await cliVersion(), APP_SERVER_MIN)) value = await limits.fromAppServer(cli.commandFor(['app-server']), { env: cleanEnv() }); } catch {}
        if (!value) { try { value = limits.fromRollouts(sessions.listSessionFiles); } catch {} }
        usageCache = { at: Date.now(), value };
        return value;
      },

      // ---- account
      async authStatus() { return parseAuthStatus(await cli.run(AUTH_COMMANDS.status, { env: cleanEnv() })); },

      // ---- catalog, models
      async catalog(force) {
        if (catalogCache && !force) return catalogCache;
        const d = await cli.detect();
        versionLine = d.installed ? d.version : null;
        // What a chat message can start with a slash: the CLI's own compaction and review
        // (bridge.js), and the user's skills (skills/list, no model call). A turn adds the
        // skills of its folder. The CLI's other slash commands belong to its terminal UI.
        const cat = { models: [], permissionModes: PERMISSION_MODES.map(m => m.id), permissionMode: DEFAULT_MODE, efforts: EFFORTS, commands: [...COMMANDS], version: d.version || null };
        if (d.installed) {
          catalogCache = cat; // keep asking until the CLI is there
          // The skills come in a moment later, into the same catalog: it never waits for them.
          cat.skillsLoaded = (async () => {
            const skills = await appServer(async rpc => {
              const r = await rpc.request('skills/list', { cwds: [os.homedir()] }), out = [];
              for (const e of r && Array.isArray(r.data) ? r.data : []) for (const k of e && Array.isArray(e.skills) ? e.skills : []) {
                if (!k || k.enabled === false || typeof k.name !== 'string' || !/^[\w:.-]{1,80}$/.test(k.name) || out.some(x => x.name === k.name) || COMMANDS.some(c => c.name === k.name)) continue;
                const desc = [k.shortDescription, k.interface && k.interface.shortDescription, k.description].find(x => typeof x === 'string' && x.trim()) || '';
                out.push({ name: k.name, description: desc.replace(/\s+/g, ' ').slice(0, 200), argumentHint: '' });
              }
              return out;
            }, { timeoutMs: 8000 });
            cat.commands = [...COMMANDS, ...skills];
          })().catch(() => {});
          Object.defineProperty(cat, 'skillsLoaded', { enumerable: false }); // for tests; not part of what the window gets
        }
        return cat;
      },
      async listModels({ recheck } = {}) {
        let live = null;
        try { live = await liveModels(!!recheck); } catch {}
        return listModels(config(), live);
      },
      isValidModel: id => typeof id === 'string' && MODEL_RE.test(id),
    };
  },
  parseAuthStatus, // for tests
};
