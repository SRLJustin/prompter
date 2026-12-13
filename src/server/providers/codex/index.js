'use strict';
// Codex CLI provider: drives the user's own installed `codex` CLI (github.com/openai/codex).
// Implements the Provider interface documented in ../index.js and docs/PROVIDERS.md.
//
// Chat turns run the CLI's app-server (`codex app-server`, JSON-RPC) through a bridge process
// (bridge.js, src/server/agent/bridge.js): live command output, streamed replies and reasoning,
// approvals asked in the chat, messages sent into a running turn, a suggested next message. A CLI older than the app-server's
// v2 API with streamed items (0.59) runs `codex exec --json` instead (args.js, stream.js), which
// shows each step when it ends and can't ask. Sessions are the CLI's rollout files (sessions.js). Sign-in and sign-out are the CLI's own `codex login` / `codex logout`, run in a
// terminal; the credential store (auth.json / keychain) is never read.
// Written against the CLI's source and then tried against CLI 0.177 (see bridge.js's header);
// what was never tried says "unverified" where it stands.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCli, cleanEnv, shortArgs, versionAtLeast, bridgeTurn, bridgeInputLine, bridgeModeLine, bridgeRetractLine } = require('../cli');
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
const prompts = require('./prompts');
const settings = require('./settings');
const { createPlan } = require('./plan');
const { flagList } = require('./flags');
const { priceTable } = require('./prices');
const { FAST_TIER } = require('./models');
const { checkEnv } = require('../runOptions');
const crypto = require('crypto');

// Variables the Advanced options may not set: they would run another binary, or move the CLI's
// home (config, sign-in and the sessions Prompter reads) somewhere else.
const BLOCKED_ENV = ['CODEX_BIN', 'CODEX_HOME'];
// A captured base prompt for `codex exec` and the terminal goes in as a file (config.toml's
// model_instructions_file): private, removed when the CLI exits and at the latest with Prompter.
const liveTempFiles = new Set();
process.once('exit', () => { for (const f of liveTempFiles) { try { fs.unlinkSync(f); } catch {} } });
function removeTempFiles(files) { for (const f of files || []) { try { fs.unlinkSync(f); } catch {} liveTempFiles.delete(f); } }
function baseFileWriter(tempFiles) {
  return text => {
    const f = path.join(os.tmpdir(), `prompter-codex-base-${crypto.randomUUID()}.md`);
    fs.writeFileSync(f, text, { mode: 0o600, flag: 'wx' }); // wx: never through an existing file or link
    liveTempFiles.add(f); tempFiles.push(f);
    return f;
  };
}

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
    // ChatGPT sign-in has no idle expiry. Only a confirmed API key warrants an
    // expiry warning or a background /compact. Share one status check across
    // sidebar refreshes, transcript reads and the idle watcher.
    let login = null;
    function authStatus() {
      if (login?.pending) return login.pending;
      const check = { bin: config().bin, until: 0, apiKey: false, pending: null };
      login = check;
      check.pending = cli.run(AUTH_COMMANDS.status, { env: cleanEnv(), timeout: 5000 }).then(r => {
        const result = parseAuthStatus(r);
        check.apiKey = result.json.authMethod === 'apiKey';
        check.until = Date.now() + 60000;
        return result;
      }).finally(() => { check.pending = null; });
      return check.pending;
    }
    async function prepareSessionMeta() {
      if (login && login.bin !== config().bin) login = null;
      if (!login || Date.now() >= login.until) await authStatus();
    }
    const withCache = meta => login?.apiKey ? { ...meta, cacheTtlMs: sessions.cacheTtlMs(meta.model) } : meta;
    const titleTries = new Map(); // session id -> title requests made
    const userEnv = opts => { try { return checkEnv(opts && opts.env, BLOCKED_ENV) || {}; } catch (e) { throw new Error('invalid env (' + e.message + ')'); } };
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
    const plan = createPlan({ appServer, store: ctx.store });
    const usageMemo = new Map(); // session id -> { mtimeMs, data }: the context estimate, per state of the file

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
      ownPromptNote: "Codex CLI's own base prompt for the model; nothing added",
      promptSources: prompts.PROMPT_SOURCES,
      links: [
        { id: 'docs', label: 'Codex CLI Documentation', url: 'https://developers.openai.com/codex/cli' },
        { id: 'usage', label: 'Open usage page', url: 'https://chatgpt.com/codex/settings/usage' },
        { id: 'site', label: 'Open Codex', url: 'https://chatgpt.com/codex' },
      ],
      capabilities: {
        terminal: true, models: true, auth: true, effort: true, fastMode: true, permissionModes: true, rename: true, fork: true, costs: true, folderTrust: true, trash: true, restore: true, export: true, mcp: true, instructionSets: true, permissionPrompts: true, rateLimits: true, compact: true,
        contextUsage: true, planLimits: true, instructions: true, capturedPrompts: true, settingsFile: true, advancedFlags: true,
        thinkingSummaries: true, subagentText: true, promptSuggestions: true, agentMessages: true,
      },
      // Why a capability is not there (docs/PROVIDERS.md, "Provider parity").
      missing: {
        modelProbe: "The CLI lists the models the account can use itself (model/list); there is nothing to try out one by one.",
        customInstructions: 'Has the fuller `instructions`: custom text and extra instructions go in as developer instructions, and its base prompts are captured.',
        apiKey: 'Signs in through the codex CLI (`codex login`, with a ChatGPT account or an API key); Prompter never holds its credentials.',
      },
      // Options of the Advanced window its turns take (args.js, flags.js); buildTurn keeps nothing, so the command preview shows them all.
      runOptions: ['env', 'extraFlags'], blockedEnv: BLOCKED_ENV, purePreview: true,
      // source: cli/src/mcp_cmd.rs, "codex mcp add [OPTIONS] <NAME> (--url <URL> | -- <COMMAND>...)".
      mcpAddCommand: (name, line) => `codex mcp add ${name} -- ${line}`,
      // Controls for top-level keys of config.toml (config/src/config_toml.rs); the file is TOML, saved as text (settings.js).
      settingsEditor: { fileName: 'config.toml', format: 'text', backupNote: 'backup: config.toml.prompter-backup', fields: [
        { key: 'model', label: 'Default model', kind: 'model' },
        { key: 'model_reasoning_effort', label: 'Reasoning effort', kind: 'options', options: EFFORTS },
        { key: 'model_reasoning_summary', label: 'Reasoning summaries', kind: 'options', options: ['auto', 'concise', 'detailed', 'none'] },
        { key: 'approval_policy', label: 'Approvals', kind: 'options', options: ['untrusted', 'on-request', 'never'] },
        { key: 'sandbox_mode', label: 'Sandbox', kind: 'options', options: ['read-only', 'workspace-write', 'danger-full-access'] },
        { key: 'service_tier', label: 'Service tier', kind: 'options', options: ['default', FAST_TIER, 'flex'] },
        { key: 'web_search', label: 'Web search', kind: 'options', options: ['disabled', 'cached', 'indexed', 'live'] },
      ] },
      priceTable,
      permissionModes: PERMISSION_MODES,
      defaultPermissionMode: DEFAULT_MODE,
      efforts: EFFORTS,
      settingsFields: [
        { key: 'bin', label: 'CLI path', type: 'text', placeholder: 'codex (found on PATH)' },
        { key: 'defaultModel', label: 'Default model', type: 'model' },
        { key: 'progressUpdates', label: 'Progress updates', type: 'select', options: [
          { id: 'default', label: 'Default' },
          { id: 'descriptive', label: 'Descriptive' },
          { id: 'detailed', label: 'Detailed' },
        ], help: 'Descriptive explains key findings and next steps. Detailed asks for more frequent updates and can use more tokens.' },
        { key: 'models', label: 'Extra model IDs', type: 'list', placeholder: 'one per line' },
      ],

      detect: () => cli.detect(),
      paths() { return { configDir: codexHome(), settingsFile: configFile(), settingsBackup: settings.backupFile() }; },

      // ---- sessions
      isValidSessionId: id => typeof id === 'string' && sessions.ID_RE.test(id),
      prepareSessionMeta,
      listSessions: limit => sessions.listSessions(limit).map(withCache),
      findSession: id => sessions.findSessionFile(id),
      sessionMeta: h => withCache(sessions.sessionMeta(h)),
      sessionStats: h => sessions.sessionUsage(h), // { byModel, byDay } for the lifetime stats (src/server/stats.js)
      transcript(h) {
        // One read for the messages and for what each reply cost; the history a fork continues
        // (another rollout's records) is shown but paid for by the session it came from.
        const own = sessions.readRecords(h), owners = new Map(), id = sessions.idOf(h);
        const messages = sessions.loadTranscript(h, sessions.historyRecords(h, own), { owners, children: () => sessions.childFiles(id) });
        return { meta: withCache(sessions.sessionMeta(h)), messages, cost: sessions.sessionCost(h, own, owners) };
      },
      sessionCost: h => sessions.sessionCost(h),
      sessionPrompt: h => prompts.sessionPrompt(h),
      // The context by category: the CLI's own total for the last model call, split by an
      // estimate from the rollout (prompts.js contextUsage; `context.note` says so). Read from the
      // file alone: no process is started and the session is not touched.
      async sessionUsage(h, id) {
        const st = fs.statSync(h), hit = usageMemo.get(id);
        if (hit && hit.mtimeMs === st.mtimeMs) return { data: hit.data };
        const data = { context: prompts.contextUsage(h), usage: null };
        usageMemo.set(id, { mtimeMs: st.mtimeMs, data });
        if (usageMemo.size > 50) usageMemo.delete(usageMemo.keys().next().value);
        return { data };
      },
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
      // beforeTurnId?: "fork before, excluding that turn and all later turns" (experimental),
      // excludeTurns } -> { thread }; "Persistent forks materialize their own rollout
      // immediately"). A thread is cut at a turn's end, so a message's id names its turn
      // (sessions.js forkPoint). At a reply: through its turn. At a user message: through the turn
      // before it, and the message itself is then appended to the fork's history (thread/inject_items:
      // "Append raw Responses API items to the thread history without starting a user turn"), so
      // the fork ends with that message as it does for the other providers. Only the first
      // message of a session has no turn before it: that cut needs beforeTurnId, and so the
      // experimental opt-in for this one request. Unverified against a real CLI; one too old for
      // beforeTurnId would hand back the whole thread, which is noticed (the fork still has turns)
      // and then nothing is appended.
      async forkSession(h, { atUuid, title } = {}) {
        const id = sessions.idOf(h);
        const pt = atUuid ? sessions.forkPoint(h, atUuid) : {};
        if (!pt) throw new Error('message not found in this session');
        const atStart = !!pt.before && !pt.through;
        return appServer(async rpc => {
          const r = await rpc.request('thread/fork', { threadId: id, excludeTurns: !atStart, ...(pt.through ? { lastTurnId: pt.through } : atStart ? { beforeTurnId: pt.before } : {}) });
          const sessionId = r && r.thread && r.thread.id;
          if (typeof sessionId !== 'string' || !sessions.ID_RE.test(sessionId)) throw new Error('Codex did not fork the session');
          const cut = !atStart || !(Array.isArray(r.thread.turns) && r.thread.turns.length);
          if (pt.before && cut && pt.text && pt.text.trim()) { try { await rpc.request('thread/inject_items', { threadId: sessionId, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: pt.text }] }] }); } catch {} }
          const name = title ? String(title).replace(/\s+/g, ' ').trim().slice(0, 200) : '';
          if (name) { try { await rpc.request('thread/name/set', { threadId: sessionId, name }); } catch {} }
          return { sessionId };
        }, { timeoutMs: 30000, experimental: atStart });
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
        extras = { ...(extras || {}), capturedPrompt: prompts.capturedText };
        const cwd = (opts && typeof opts.cwd === 'string' && opts.cwd) || os.homedir();
        const env = cleanEnv(userEnv(opts)); // the Advanced options' variables, checked (../runOptions.js)
        if (ctx.agentCommand && versionAtLeast(await cliVersion(), APP_SERVER_MIN)) {
          const built = bridgeArgs(opts, extras, config());
          const approveTool = extras.mcpServers && typeof extras.permissionPromptTool === 'string' && /^mcp__[\w-]+__[\w-]+$/.test(extras.permissionPromptTool) ? extras.permissionPromptTool : null;
          // Fast mode: the service tier the CLI calls Fast, for a model that has it.
          const fast = opts.fast === true && hasFastTier(built.turn.model || '', (saved() || {}).list || null);
          const spec = bridgeTurn(ctx.agentCommand, {
            bridge: 'codex', label: 'Codex CLI', command: cli.commandFor(built.args), cwd, text: opts.text, ...built.turn, fast,
            ...(built.turn.sessionId ? { proxyCommand: cli.commandFor(['app-server', 'proxy']) } : {}),
            dataDir: ctx.dataDir, // where pasted files are: the bridge sends a message's images along (attachments.imagesIn)
            // Prompter's MCP server: Codex gets it in its arguments (built.args); the bridge connects
            // to it itself for the approve tool only.
            mcpServers: approveTool ? extras.mcpServers : null, approveTool,
          }, { env, displayArgs: shortArgs(built.displayArgs) });
          // The suggested next message comes a moment after the reply: runs.js keeps the turn's input open for it.
          if (built.turn.suggest) spec.liveInput.suggest = true;
          return spec;
        }
        const tempFiles = [];
        let built;
        try { built = turnArgs(opts, { ...extras, baseFile: baseFileWriter(tempFiles), fastTier: opts && opts.fast === true && hasFastTier(opts.model || config().defaultModel || '', (saved() || {}).list || null) ? FAST_TIER : null }, config()); }
        catch (e) { removeTempFiles(tempFiles); throw e; }
        return { command: cli.commandFor(built.args), env, cwd, input: opts.text, displayArgs: shortArgs(built.displayArgs), cleanup: () => removeTempFiles(tempFiles) };
      },
      // Bridge turns write Prompter's events; `codex exec --json` turns (an older CLI) its own.
      createTurnParser: () => createBridgeParser(createTurnParser),
      liveInputLine: bridgeInputLine,
      liveRetractLine: bridgeRetractLine,
      liveModeLine: bridgeModeLine,

      // ---- interactive terminal
      async buildTerminal({ kind, sessionId, opts, mcpServers, compactAtTokens } = {}) {
        let args, displayArgs = null, env = {};
        const tempFiles = [];
        if (kind && !AGENT_KINDS.has(kind)) {
          if (typeof kind !== 'string' || !Object.hasOwn(AUTH_COMMANDS, kind)) throw new Error('unknown terminal kind'); // not inherited keys like 'constructor'
          args = AUTH_COMMANDS[kind];
        } else {
          const o = opts && typeof opts === 'object' ? opts : {};
          env = userEnv(o);
          // Fast mode in the terminal: the same service tier a chat turn asks for, as a config override.
          const fastTier = o.fast === true && hasFastTier(o.model || config().defaultModel || '', (saved() || {}).list || null) ? FAST_TIER : null;
          let built;
          try { built = terminalArgs({ ...o, sessionId }, { mcpServers, capturedPrompt: prompts.capturedText, baseFile: baseFileWriter(tempFiles), fastTier, compactAtTokens }, config()); }
          catch (e) { removeTempFiles(tempFiles); throw e; }
          args = built.args; displayArgs = shortArgs(built.displayArgs);
        }
        return { command: cli.commandFor(args), env: cleanEnv({ ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor' }), displayArgs, authChange: kind === 'login' || kind === 'logout', cleanup: () => removeTempFiles(tempFiles) };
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
      onAuthChanged() { login = null; catalogCache = null; versionLine = null; usageCache = null; plan.reset(); if (ctx.store && ctx.store.state && ctx.store.state.codex) delete ctx.store.state.codex.models; },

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

      // The plan, how it is billed and what 1% of each window is worth (plan.js). No model call.
      plan: force => plan.plan(force),

      // ---- account
      authStatus,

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
      // The CLI's flags the Advanced options offer: a list read from its source (flags.js).
      flags: async () => flagList(),
      capturedPrompts: () => prompts.capturedPrompts(),

      // ---- settings file (config.toml, edited as text: settings.js)
      readSettings: () => settings.read(),
      saveSettingsText(text) { const t = settings.saveText(text); catalogCache = null; return t; },
      setSettingKeys(set) { const t = settings.setKeys(set); catalogCache = null; return t; },
    };
  },
  parseAuthStatus, // for tests
};
