'use strict';
// Gemini CLI provider: drives the user's own installed `gemini` CLI (github.com/google-gemini/gemini-cli).
// Implements the Provider interface documented in ../index.js and docs/PROVIDERS.md.
//
// Written from the CLI's source and docs at v0.71 (November 2026), without a CLI to run against:
// the comments in each file say what was read where and what is unverified. Chat turns run
// `gemini --acp` (the Agent Client Protocol) through a bridge process (bridge.js,
// src/server/agent/bridge.js): approvals asked in the chat, streamed thinking, edit diffs, token
// usage, messages sent into a running turn. A CLI older than 0.33 runs
// `gemini --output-format stream-json` with the prompt on stdin instead. Sessions are read from the
// CLI's own files (ACP session ids are the same ids); signing in happens inside the interactive
// CLI (its sign-in dialog, `/auth`, or GEMINI_API_KEY in the environment): the CLI has no login,
// logout or status commands. So the "login" terminal is the interactive CLI itself and the chosen
// sign-in method is read from its settings (auth.js): the account view shows that, with a
// "Sign in / switch" button and no "Sign out" (authCommands names no logout: the CLI has none;
// choosing another method in its `/auth` dialog is how its stored sign-in is replaced). Its
// credential files are never read.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCli, cleanEnv, shortArgs, versionAtLeast, bridgeTurn, bridgeInputLine, bridgeModeLine, bridgeRetractLine } = require('../cli');
const { createBridgeParser } = require('../../agent/bridge');
const { exportMarkdown } = require('../exportMarkdown');
const paths = require('./paths');
const { createSessions, ID_RE } = require('./sessions');
const { acpArgs, settingArgs, turnArgs, runDefaults, compressAt, memoryDir, systemPromptEnv, removeTempFiles, PERMISSION_MODES, EFFORTS } = require('./args');
const { flagList } = require('./flags');
const settingsFile = require('./settings');
const { contextUsage, contextWindowOf } = require('./sessions');
const { priceTable } = require('./costs');
const { checkEnv } = require('../runOptions');
const instructionSets = require('../../instructions');
const { createTurnParser } = require('./stream');
const models = require('./models');
const { trustFolder } = require('./trust');
const { authStatus } = require('./auth');
const { TITLE_PROMPT, cleanTitle } = require('../title');
const { spawn } = require('child_process');
const crypto = require('crypto');

const DEFAULT_MODE = 'acceptEdits';
// Variables the Advanced options may not set: another binary, another home (settings, sign-in and
// the sessions Prompter reads), and the two this provider sets itself for a run (args.js).
const BLOCKED_ENV = ['GEMINI_BIN', 'GEMINI_CLI_HOME', 'GEMINI_SYSTEM_MD', 'GEMINI_WRITE_SYSTEM_MD', 'GEMINI_CLI_SYSTEM_DEFAULTS_PATH', 'GEMINI_CLI_SYSTEM_SETTINGS_PATH'];
const ACP_MIN = [0, 33, 0]; // --acp, packages/cli/src/acp/ (before: --experimental-acp, zed-integration/)
// The commands of the CLI's ACP mode (acp/acpCommandHandler.ts, acp/commands/*.ts), for the list
// before a session's first turn; a turn reports its own (available_commands_update). The terminal
// UI's other commands (/compress, /model, /stats ...) do not exist in a chat turn.
const ACP_COMMANDS = [
  { name: 'memory', description: 'Manage memory.', argumentHint: 'show | refresh | list | inbox' },
  { name: 'extensions', description: 'Manage extensions.', argumentHint: 'list | explore | enable | disable | install | link | uninstall | restart | update' },
  { name: 'init', description: 'Analyzes the project and creates a tailored GEMINI.md file', argumentHint: '' },
  { name: 'restore', description: 'Restore to a previous checkpoint, or list available checkpoints to restore.', argumentHint: 'list | <checkpoint>' },
  { name: 'about', description: 'Show version and environment info', argumentHint: '' },
  { name: 'help', description: 'Show available commands', argumentHint: '' },
];

/** @type {import('../index').ProviderModule} */
module.exports = {
  id: 'gemini',
  displayName: 'Gemini CLI',

  /** @returns {import('../index').Provider} */
  create(ctx) {
    const config = () => { try { const c = ctx.config && ctx.config(); return c && typeof c === 'object' ? c : {}; } catch { return {}; } };
    // Prompter's "Compact at" for a run on `model`, as the CLI's compression threshold (args.js compressAt).
    const compressFor = (model, extras) => compressAt(extras && extras.compactAtTokens, contextWindowOf(typeof model === 'string' && model ? model : config().defaultModel));
    const cli = createCli({
      name: 'gemini', label: 'Gemini CLI', envVar: 'GEMINI_BIN', installHint: 'Install it in Settings > Providers.',
      configured: () => { const b = config().bin; return typeof b === 'string' ? b : ''; },
    });
    // <dataDir>/gemini-titles: where session names are asked for (titleRun); its sessions are never listed.
    const sessions = createSessions({ store: ctx.store, knownFolders: ctx.knownFolders, trashRoot: path.join(ctx.dataDir, 'trash'), hiddenFolders: [path.join(ctx.dataDir, 'gemini-titles')] });
    let catalog = null, versionLine = null, liveCommands = null;
    const titleTries = new Map();
    const autoTrust = () => { const p = ctx.store.state.prefs; return !!(p && p.autoTrust); };
    // The models the account's last turn listed (session/new over ACP), kept across restarts.
    const reportedModels = () => { const g = ctx.store.state.gemini; return g && typeof g === 'object' && g.models && Array.isArray(g.models.list) ? g.models.list : null; };
    function rememberModels(list) {
      const next = models.fromAcp(list);
      if (!next.length || JSON.stringify(next) === JSON.stringify(reportedModels())) return;
      const st = ctx.store.state;
      if (!st.gemini || typeof st.gemini !== 'object') st.gemini = {};
      st.gemini.models = { list: next, at: Date.now() };
      ctx.store.save();
    }
    async function cliVersion() {
      if (versionLine && cli.resolve()) return versionLine;
      const d = await cli.detect();
      versionLine = d.installed ? d.version : null;
      return versionLine;
    }

    // Instructions (src/server/instructions). The CLI takes a system prompt per run and keeps none
    // with the session, so the choice a session was started with is remembered here and applied
    // to every later run of it: state.gemini.instructions[sessionId] = { ins, append }.
    const MAX_REMEMBERED = 500;
    const remembered = () => { const g = ctx.store.state.gemini; return g && typeof g === 'object' && g.instructions && typeof g.instructions === 'object' ? g.instructions : {}; };
    function remember(id, choice) {
      if (typeof id !== 'string' || !ID_RE.test(id)) return;
      const st = ctx.store.state;
      if (!st.gemini || typeof st.gemini !== 'object') st.gemini = {};
      if (!st.gemini.instructions || typeof st.gemini.instructions !== 'object') st.gemini.instructions = {};
      const all = st.gemini.instructions;
      delete all[id]; // re-added last: the oldest entries are the ones dropped
      if (choice) all[id] = choice;
      for (const k of Object.keys(all).slice(0, Math.max(0, Object.keys(all).length - MAX_REMEMBERED))) delete all[k];
      ctx.store.save();
    }
    const userEnv = opts => { try { return checkEnv(opts && opts.env, BLOCKED_ENV) || {}; } catch (e) { throw new Error('bad env (' + e.message + ')'); } };
    // The name the user's settings give context files (`context.fileName`: a name or a list), for memoryDir.
    const contextFileName = () => { const j = settingsFile.read().json, f = j && j.context && j.context.fileName; return typeof f === 'string' ? f : Array.isArray(f) && typeof f[0] === 'string' ? f[0] : null; };
    /**
     * `preview`: the command preview builds a turn that never runs, so nothing is remembered.
     * `includeDir`: a folder to add to the workspace (extra instructions on the CLI's own prompt).
     * @returns {{ env: Object<string,string>, includeDir: string|null, onSession: ((id:string) => void)|null }}
     */
    function instructionEnv(opts, cwd, tempFiles, { preview = false } = {}) {
      const o = opts && typeof opts === 'object' ? opts : {};
      const sid = typeof o.sessionId === 'string' && ID_RE.test(o.sessionId) ? o.sessionId : null;
      const sent = (o.instructions && typeof o.instructions === 'object') || (typeof o.appendSystemPrompt === 'string' && o.appendSystemPrompt.trim());
      let choice = null;
      if (sent) {
        const ins = o.instructions && typeof o.instructions === 'object' ? o.instructions : null;
        const append = typeof o.appendSystemPrompt === 'string' && o.appendSystemPrompt.length <= 200000 ? o.appendSystemPrompt.trim() : '';
        choice = { ins: ins && ins.mode === 'set' ? { mode: 'set', id: String(ins.id) } : ins && ins.mode === 'custom' ? { mode: 'custom', text: String(ins.text || '') } : null, append };
      } else if (sid) choice = remembered()[sid] || null;
      if (!choice) return { env: {}, includeDir: null, onSession: null };
      const base = instructionSets.resolve(choice.ins, { cwd, provider: 'Gemini CLI', model: typeof o.model === 'string' ? o.model : config().defaultModel });
      const kept = base || choice.append ? choice : null;
      if (sent && sid && !preview) remember(sid, kept);
      // A set or custom text replaces the CLI's own prompt (GEMINI_SYSTEM_MD), extra instructions
      // at its end. Extra instructions alone leave the CLI's prompt as it is and go in as memory.
      let env = {}, includeDir = null;
      if (base) env = systemPromptEnv([base, choice.append].filter(Boolean).join('\n\n'), tempFiles);
      else if (choice.append) { const d = memoryDir(choice.append, tempFiles, contextFileName()); if (!/[,\0\r\n]/.test(d)) includeDir = d; } // the CLI splits the option on commas
      return { env, includeDir, onSession: sent && !sid && kept && !preview ? id => remember(id, kept) : null };
    }

    /**
     * One headless request for a session name: `gemini --output-format stream-json` with the
     * question on stdin (as chat turns ran before ACP), TITLE_PROMPT in place of the CLI's own
     * system prompt (GEMINI_SYSTEM_MD) and the Flash alias as the model. A headless run records a
     * session like any other, so it runs in a folder of Prompter's own (<dataDir>/gemini-titles)
     * under a session id chosen here (--session-id), and that one session file is deleted when
     * it ends: nothing is added to the history of the user's projects. Unverified against a real
     * CLI; a CLI that does not know --session-id exits with a usage error and there is no name.
     * @returns {Promise<string|null>}
     */
    function titleRun(ask) {
      return new Promise(resolve => {
        const dir = path.join(ctx.dataDir, 'gemini-titles'), id = crypto.randomUUID(), tempFiles = [];
        let child, done = false, text = '';
        const finish = v => {
          if (done) return; done = true;
          removeTempFiles(tempFiles);
          // The run's own session: found by its id, and removed only when it is this folder's.
          try { const f = sessions.findSession(id); if (f && sessions.isHidden(sessions.sessionMeta(f).cwd)) fs.unlinkSync(f); } catch {}
          resolve(v);
        };
        try {
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
          sessions.rememberFolder(dir);
          const c = cli.commandFor(['--output-format', 'stream-json', '-m', 'flash', '--session-id', id]);
          child = spawn(c.file, c.args, { cwd: dir, env: cleanEnv(systemPromptEnv(TITLE_PROMPT, tempFiles)), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, windowsVerbatimArguments: !!c.verbatim });
        } catch { return finish(null); }
        const timer = setTimeout(() => { try { child.kill(); } catch {} }, 60000);
        const parse = createTurnParser();
        let buf = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', d => {
          buf += d;
          for (let i; (i = buf.indexOf('\n')) >= 0;) {
            const line = buf.slice(0, i); buf = buf.slice(i + 1);
            for (const e of line.trim() ? parse(line).events : []) if (e.type === 'result' && !e.isError && typeof e.result === 'string') text = e.result;
          }
        });
        child.on('error', () => { clearTimeout(timer); finish(null); });
        child.on('close', code => { clearTimeout(timer); finish(code === 0 && text ? text : null); });
        child.stdin.on('error', () => {});
        child.stdin.end(ask);
      });
    }

    return {
      id: 'gemini',
      displayName: 'Gemini CLI',
      assistantName: 'Gemini',
      cliName: 'gemini',
      kind: 'cli',
      vendor: 'Google',
      description: 'Your gemini CLI, with your Google account or Gemini key.',
      resumeCommand: 'gemini --resume {id}',
      statsSource: { dir: '.gemini', chats: home => require('./sessions').chatsIn(home) }, // other user folders, for the lifetime stats
      links: [
        { id: 'docs', label: 'Gemini CLI Documentation', url: 'https://github.com/google-gemini/gemini-cli#readme' },
        { id: 'usage', label: 'Open AI Studio usage (API key)', url: 'https://aistudio.google.com/usage' },
        { id: 'site', label: 'Open geminicli.com', url: 'https://geminicli.com' },
      ],
      capabilities: {
        terminal: true, models: true, permissionModes: true, trash: true, restore: true, export: true, instructionSets: true, permissionPrompts: true,
        costs: true, fork: true, rename: true, folderTrust: true,
        // Per run, through GEMINI_CLI_SYSTEM_DEFAULTS_PATH: see mcpDefaults in args.js for how and its limits.
        mcp: true,
        // The account view, with sign-in only (see the header).
        auth: true,
        // A custom system prompt (GEMINI_SYSTEM_MD) and extra instructions (as memory when the CLI's own prompt stays): instructionEnv.
        customInstructions: true,
        // Per run, through the same settings layer as the MCP servers (args.js runDefaults, thinkingOverrides).
        effort: true,
        contextUsage: true, settingsFile: true, advancedFlags: true, thinkingSummaries: true, subagentText: true,
      },
      // Why a capability is not there (docs/PROVIDERS.md, "Provider parity"). Each was looked up in
      // the CLI's source (google-gemini/gemini-cli main, 2026-12-07).
      missing: {
        modelProbe: "Each turn's session lists the models the account can pick (ACP session/new), so there is nothing to try out one by one.",
        // acp/acpSession.ts: `_meta.quota` is { token_count, model_usage }. The quota itself is
        // fetched for the terminal UI's /stats (code_assist retrieveUserQuota), which no command prints.
        rateLimits: 'ACP reports token counts only; the quota its terminal /stats shows is not given to other programs.',
        planLimits: 'The CLI gives no plan windows to other programs (see rateLimits), so there is nothing to measure a reply against.',
        instructions: 'The CLI records no system prompt in its session files, so there are none to capture; it has `customInstructions` instead.',
        capturedPrompts: 'The CLI records no system prompt in its session files.',
        apiKey: 'Signs in inside the gemini CLI (or with GEMINI_API_KEY in its environment); Prompter never holds its credentials.',
        // settingsSchema.ts: the only tier setting is billing.vertexAi.sharedRequestType (a Vertex AI request header).
        fastMode: 'The CLI has no speed tier for a Google account or a Gemini API key (only a Vertex AI request-type setting).',
        // acp/acpCommandHandler.ts registers memory, extensions, init, restore, about (and help).
        compact: 'Its ACP mode has no compress command: /compress exists only in its terminal UI, and the CLI compresses by itself when the context fills.',
        promptSuggestions: 'ACP cannot ask the model anything outside the conversation: a prompt becomes part of the session, and a session cannot be forked there.',
        // acp/acpSession.ts runs tools one after the other (`await this.runTool`), a sub-agent inside its tool call.
        agentMessages: 'A sub-agent runs inside one tool call of the turn; the CLI has no way to send it a message while it runs.',
      },
      // Sign-in is the CLI itself (buildTerminal kind `login`); it has no sign-out command.
      authCommands: { login: [] },
      efforts: EFFORTS,
      // Options of the Advanced window its turns take (args.js, flags.js). Under `extras.preview`
      // buildTurn remembers and trusts nothing, so the command preview shows them all.
      runOptions: ['env', 'extraFlags'], blockedEnv: BLOCKED_ENV, purePreview: true,
      // source: cli/src/commands/mcp/add.ts, "gemini mcp add [options] <name> <commandOrUrl> [args...]",
      // --scope user | project (default project); unknown options after the command are the server's arguments.
      mcpAddCommand: (name, line) => `gemini mcp add --scope user ${name} ${line}`,
      // Controls for keys of settings.json (cli/src/config/settingsSchema.ts).
      settingsEditor: { fileName: 'settings.json', format: 'text', backupNote: 'backup: settings.json.prompter-backup', fields: [
        { key: 'model.name', label: 'Default model', kind: 'model', aliases: ['auto', 'pro', 'flash', 'flash-lite'] },
        { key: 'general.defaultApprovalMode', label: 'Default approval mode', kind: 'options', options: ['default', 'auto_edit', 'plan'] },
        { key: 'general.checkpointing.enabled', label: 'Checkpointing', kind: 'boolean' },
        { key: 'general.enableAutoUpdate', label: 'Auto update', kind: 'boolean' },
        { key: 'general.vimMode', label: 'Vim mode', kind: 'boolean' },
      ] },
      priceTable,
      // No `compact` (see `missing`): what the window offers instead is typing the CLI's own
      // command into the Terminal view. The CLI does compact by itself once the context is half
      // full (chatCompressionService.ts).
      terminalCommands: { compact: '/compress' },
      permissionModes: PERMISSION_MODES,
      defaultPermissionMode: DEFAULT_MODE,
      settingsFields: [
        { key: 'bin', label: 'CLI path', type: 'text', placeholder: 'gemini (found on PATH)' },
        { key: 'defaultModel', label: 'Default model', type: 'model' },
        { key: 'models', label: 'Extra model IDs', type: 'list', placeholder: 'one per line' },
      ],

      detect: () => cli.detect(),
      paths() { return { configDir: paths.configDir(), settingsFile: paths.settingsFile(), settingsBackup: settingsFile.backupFile() }; },

      // ---- sessions
      isValidSessionId: id => typeof id === 'string' && ID_RE.test(id),
      listSessions: limit => sessions.listSessions(limit),
      findSession: id => sessions.findSession(id),
      sessionMeta: h => sessions.sessionMeta(h),
      transcript: h => sessions.transcript(h),
      sessionCost: h => sessions.sessionCost(h),
      // The context by category: the CLI's own total for the last model call, split by an estimate
      // from the session file (sessions.js contextUsage; `context.note` says so). The file alone is read.
      sessionUsage: async h => ({ data: { context: contextUsage(h), usage: null } }),
      renameSession: (h, id, title) => sessions.renameSession(h, title),
      forkSession: (h, o) => sessions.forkSession(h, o),
      // A short name for a session the CLI has not named (its own summaries are written only by
      // the terminal UI): one small headless request, see titleRun. Returned, and written as
      // the CLI's own record so `gemini --resume` lists it too.
      async autoTitle(h, id, { name } = {}) {
        const src = sessions.untitled(h), tries = titleTries.get(id) || 0;
        if (!src || tries >= 2 || !ctx.dataDir) return;
        titleTries.set(id, tries + 1);
        const ask = `First message:\n${src.prompt.slice(0, 1000)}` + (src.reply ? `\n\nStart of the answer:\n${src.reply.slice(0, 500)}` : '');
        const title = (name ? await name(src.prompt).catch(() => null) : null) || cleanTitle(await titleRun(ask));
        if (!title || !sessions.untitled(h)) return; // named in the meantime
        try {
          const before = fs.statSync(h);
          sessions.renameSession(h, title);
          try { fs.utimesSync(h, before.atime, before.mtime); } catch {} // the name is not activity
        } catch {} // an old .json session: the name is still returned
        return title;
      },
      trashSession: h => sessions.trashSession(h),
      restoreSession: (id, from, to) => sessions.restoreSession(id, from, to),
      sessionFile: h => h,
      exportSession(h, format) {
        // "jsonl" means the raw session file: JSON Lines in current CLI versions, one JSON document in old ones.
        if (format === 'jsonl') { const old = /\.json$/i.test(h); return { text: fs.readFileSync(h, 'utf8'), type: old ? 'application/json' : 'application/x-ndjson', ext: old ? 'json' : 'jsonl' }; }
        const t = sessions.transcript(h);
        return { text: exportMarkdown(t.messages, t.meta), type: 'text/markdown', ext: 'md' };
      },

      // ---- chat turns
      async buildTurn(opts, extras) {
        const cwd = (opts && typeof opts.cwd === 'string' && opts.cwd) || os.homedir();
        // The command preview (routes.js POST /api/preview) builds a turn that never runs: it
        // trusts no folder, remembers none and no instructions (temp files go in its cleanup).
        const preview = !!(extras && extras.preview);
        const env = userEnv(opts); // the Advanced options' variables, checked (../runOptions.js)
        // An untrusted folder keeps the CLI in its default mode and without stdio MCP servers
        // (Prompter's approvals among them), so auto-trust counts for chat turns too, not only
        // for the terminal (routes.js calls trustFolder there).
        if (!preview && autoTrust() && opts && typeof opts.cwd === 'string' && path.isAbsolute(opts.cwd)) { try { trustFolder(fs.realpathSync(opts.cwd)); } catch {} }
        if (ctx.agentCommand && versionAtLeast(await cliVersion(), ACP_MIN)) {
          const a = acpArgs(opts, extras, config());
          const tempFiles = [];
          let command, instr, layer;
          try {
            instr = instructionEnv(opts, cwd, tempFiles, { preview });
            if (instr.includeDir) a.args.push('--include-directories', instr.includeDir);
            // MCP servers go to the session over ACP; the run's settings layer holds the rest.
            layer = runDefaults({ effort: a.effort, memoryFromDirs: !!instr.includeDir, compressAt: compressFor(a.model, extras) }, tempFiles);
            command = cli.commandFor(a.args);
          } catch (e) { removeTempFiles(tempFiles); throw e; }
          if (!preview) sessions.rememberFolder(cwd);
          const mcp = extras && extras.mcpServers && typeof extras.mcpServers === 'object' ? extras.mcpServers : null;
          const approveTool = mcp && typeof extras.permissionPromptTool === 'string' && /^mcp__[\w-]+__[\w-]+$/.test(extras.permissionPromptTool) ? extras.permissionPromptTool : null;
          return bridgeTurn(ctx.agentCommand, {
            bridge: 'gemini', label: 'Gemini CLI', command, cwd, text: opts.text,
            sessionId: a.sessionId, model: a.model, permissionMode: a.permissionMode || DEFAULT_MODE,
            mcpServers: mcp, approveTool,
            // Prompter's settings Thinking text and Subagents (docs/PROVIDERS.md): applied by the bridge.
            thinking: opts.thinkingSummaries !== false, subagentText: opts.subagentText !== false,
            dataDir: ctx.dataDir, // for the images a message attaches (attachments.js imagesIn)
          }, { env: cleanEnv({ ...env, ...layer, ...instr.env }), displayArgs: shortArgs(a.args), cleanup: () => removeTempFiles(tempFiles), onSession: instr.onSession || undefined });
        }
        const built = turnArgs(opts, extras, config());
        let command, instr, layer;
        try {
          instr = instructionEnv(opts, cwd, built.tempFiles, { preview });
          if (instr.includeDir) built.args.push('--include-directories', instr.includeDir);
          layer = runDefaults({ mcpServers: extras && extras.mcpServers, effort: opts && opts.effort, memoryFromDirs: !!instr.includeDir, compressAt: compressFor(opts && opts.model, extras) }, built.tempFiles);
          command = cli.commandFor(built.args);
        } catch (e) { removeTempFiles(built.tempFiles); throw e; }
        if (!preview) sessions.rememberFolder(cwd);
        return { command, env: cleanEnv({ ...env, ...layer, ...instr.env }), cwd, input: built.input, displayArgs: shortArgs(built.args), cleanup: () => removeTempFiles(built.tempFiles), ...(instr.onSession ? { onSession: instr.onSession } : {}) };
      },
      // Bridge turns write Prompter's events; stream-json turns (an older CLI) the CLI's own.
      // A bridge turn also reports the account's models (remembered for the picker) and the
      // session's commands (kept for the catalog; runs.js keeps them for the composer).
      createTurnParser() {
        const parse = createBridgeParser(createTurnParser);
        return line => {
          const r = parse(line);
          if (Array.isArray(r.commands) && r.commands.length) { liveCommands = r.commands; catalog = null; }
          if (!r.events.some(e => e.type === 'models')) return r;
          for (const e of r.events) if (e.type === 'models') { try { rememberModels(e.models); } catch {} }
          return { ...r, events: r.events.filter(e => e.type !== 'models') };
        };
      },
      liveInputLine: bridgeInputLine,
      liveRetractLine: bridgeRetractLine,
      liveModeLine: bridgeModeLine,

      // ---- interactive terminal
      async buildTerminal({ kind, sessionId, cwd, opts, mcpServers, compactAtTokens } = {}) {
        // 'claude' and 'agent' are what the UI still calls "the agent itself" (docs/PROVIDERS.md).
        // "login" is the CLI itself: started without a session it shows its sign-in dialog when no
        // method is chosen, and takes /auth otherwise. There is no command to sign out with.
        const login = kind === 'login';
        if (login) { sessionId = null; opts = null; mcpServers = null; }
        if (kind && !login && kind !== 'agent' && kind !== 'claude' && kind !== 'gemini') throw new Error('unknown terminal kind');
        const o = opts && typeof opts === 'object' ? opts : {};
        const env = login ? {} : userEnv(o);
        const args = settingArgs({ ...o, sessionId }, config(), Object.keys(mcpServers && typeof mcpServers === 'object' ? mcpServers : {}));
        const tempFiles = [];
        let command, extraEnv;
        try {
          // A new session started in the terminal is not known here by id, so only this run gets the choice.
          const instr = instructionEnv({ ...o, sessionId }, cwd || os.homedir(), tempFiles);
          if (instr.includeDir) args.push('--include-directories', instr.includeDir);
          // The terminal has no protocol to hand MCP servers over: they go in the run's settings layer, with the effort.
          extraEnv = { ...runDefaults({ mcpServers, effort: o.effort, memoryFromDirs: !!instr.includeDir, ...(login ? {} : { compressAt: compressFor(o.model, { compactAtTokens }) }) }, tempFiles), ...instr.env };
          command = cli.commandFor(args);
        } catch (e) { removeTempFiles(tempFiles); throw e; }
        if (cwd) sessions.rememberFolder(cwd);
        return { command, env: cleanEnv({ ...env, ...extraEnv, TERM: 'xterm-256color', COLORTERM: 'truecolor' }), displayArgs: shortArgs(args), authChange: login, cleanup: () => removeTempFiles(tempFiles) };
      },
      trustFolder: dir => trustFolder(dir),
      authStatus: async () => authStatus(),

      // ---- catalog, models
      async catalog(force) {
        if (catalog && !force) return catalog;
        const d = await cli.detect();
        versionLine = d.installed ? d.version : null;
        const c = { models: [], permissionModes: PERMISSION_MODES.map(m => m.id), permissionMode: DEFAULT_MODE, efforts: EFFORTS, commands: liveCommands || ACP_COMMANDS, version: d.version || null };
        if (d.installed) catalog = c; // not cached while the CLI is missing, so installing it is noticed
        return c;
      },
      listModels: () => models.listModels(config(), reportedModels()),
      isValidModel: id => models.isValidModel(id),
      // The CLI's flags the Advanced options offer: a list read from its source (flags.js).
      flags: async () => flagList(),

      // ---- settings file (settings.json, saved as the text the user wrote: settings.js)
      readSettings: () => settingsFile.read(),
      saveSettingsText(text) { const t = settingsFile.saveText(text); catalog = null; return t; },
      setSettingKeys(set) { const t = settingsFile.setKeys(set); catalog = null; return t; },
    };
  },
};
