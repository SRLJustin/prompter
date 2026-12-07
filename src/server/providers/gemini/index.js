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
// logout or status commands. So the "login" terminal is the interactive CLI itself, the chosen
// sign-in method is read from its settings (auth.js), and there is no sign-out, which is why the
// `auth` capability (the account view with both buttons) stays off. Its credential files are
// never read.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCli, cleanEnv, shortArgs, versionAtLeast, bridgeTurn, bridgeInputLine, bridgeModeLine } = require('../cli');
const { createBridgeParser } = require('../../agent/bridge');
const { exportMarkdown } = require('../exportMarkdown');
const paths = require('./paths');
const { createSessions, ID_RE } = require('./sessions');
const { acpArgs, settingArgs, turnArgs, mcpDefaults, systemPromptEnv, removeTempFiles, PERMISSION_MODES } = require('./args');
const instructionSets = require('../../instructions');
const { createTurnParser } = require('./stream');
const models = require('./models');
const { trustFolder } = require('./trust');
const { authStatus } = require('./auth');
const { TITLE_PROMPT, cleanTitle } = require('../title');
const { spawn } = require('child_process');
const crypto = require('crypto');

const DEFAULT_MODE = 'acceptEdits';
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
    /** @returns {{ env: Object<string,string>, onSession: ((id:string) => void)|null }} */
    function instructionEnv(opts, cwd, tempFiles) {
      const o = opts && typeof opts === 'object' ? opts : {};
      const sid = typeof o.sessionId === 'string' && ID_RE.test(o.sessionId) ? o.sessionId : null;
      const sent = (o.instructions && typeof o.instructions === 'object') || (typeof o.appendSystemPrompt === 'string' && o.appendSystemPrompt.trim());
      let choice = null;
      if (sent) {
        const ins = o.instructions && typeof o.instructions === 'object' ? o.instructions : null;
        const append = typeof o.appendSystemPrompt === 'string' && o.appendSystemPrompt.length <= 200000 ? o.appendSystemPrompt.trim() : '';
        choice = { ins: ins && ins.mode === 'set' ? { mode: 'set', id: String(ins.id) } : ins && ins.mode === 'custom' ? { mode: 'custom', text: String(ins.text || '') } : null, append };
      } else if (sid) choice = remembered()[sid] || null;
      if (!choice) return { env: {}, onSession: null };
      // The CLI's own prompt can't be added to, only replaced: extra instructions need a set or custom text under them.
      const base = instructionSets.resolve(choice.ins, { cwd, provider: 'Gemini CLI', model: typeof o.model === 'string' ? o.model : config().defaultModel });
      const kept = base ? choice : null;
      if (sent && sid) remember(sid, kept);
      const env = base ? systemPromptEnv([base, choice.append].filter(Boolean).join('\n\n'), tempFiles) : {};
      return { env, onSession: sent && !sid && kept ? id => remember(id, kept) : null };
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
      links: [{ id: 'docs', label: 'Gemini CLI Documentation', url: 'https://github.com/google-gemini/gemini-cli#readme' }],
      capabilities: {
        terminal: true, models: true, auth: false, permissionModes: true, trash: true, restore: true, export: true, instructionSets: true, permissionPrompts: true,
        costs: true, fork: true, rename: true, folderTrust: true,
        // Per run, through GEMINI_CLI_SYSTEM_DEFAULTS_PATH: see mcpDefaults in args.js for how and its limits.
        mcp: true,
      },
      // No `compact`: the CLI compacts only with /compress in its own terminal UI. Its ACP mode has
      // six commands (memory, extensions, init, restore, about, help: acp/acpCommandHandler.ts) and
      // /compress is not one of them, so a chat turn cannot ask for it, and neither can auto-compact.
      // The CLI does compact by itself once the context is half full (chatCompressionService.ts).
      terminalCommands: { compact: '/compress' },
      permissionModes: PERMISSION_MODES,
      defaultPermissionMode: DEFAULT_MODE,
      settingsFields: [
        { key: 'bin', label: 'CLI path', type: 'text', placeholder: 'gemini (found on PATH)' },
        { key: 'defaultModel', label: 'Default model', type: 'model' },
        { key: 'models', label: 'Extra model IDs', type: 'list', placeholder: 'one per line' },
      ],

      detect: () => cli.detect(),
      paths() { return { configDir: paths.configDir(), settingsFile: paths.settingsFile() }; },

      // ---- sessions
      isValidSessionId: id => typeof id === 'string' && ID_RE.test(id),
      listSessions: limit => sessions.listSessions(limit),
      findSession: id => sessions.findSession(id),
      sessionMeta: h => sessions.sessionMeta(h),
      transcript: h => sessions.transcript(h),
      sessionCost: h => sessions.sessionCost(h),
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
        // An untrusted folder keeps the CLI in its default mode and without stdio MCP servers
        // (Prompter's approvals among them), so auto-trust counts for chat turns too, not only
        // for the terminal (routes.js calls trustFolder there).
        if (autoTrust() && opts && typeof opts.cwd === 'string' && path.isAbsolute(opts.cwd)) { try { trustFolder(fs.realpathSync(opts.cwd)); } catch {} }
        if (ctx.agentCommand && versionAtLeast(await cliVersion(), ACP_MIN)) {
          const a = acpArgs(opts, extras, config());
          const tempFiles = [];
          let command, instr;
          try { instr = instructionEnv(opts, cwd, tempFiles); command = cli.commandFor(a.args); } catch (e) { removeTempFiles(tempFiles); throw e; }
          sessions.rememberFolder(cwd);
          const mcp = extras && extras.mcpServers && typeof extras.mcpServers === 'object' ? extras.mcpServers : null;
          const approveTool = mcp && typeof extras.permissionPromptTool === 'string' && /^mcp__[\w-]+__[\w-]+$/.test(extras.permissionPromptTool) ? extras.permissionPromptTool : null;
          return bridgeTurn(ctx.agentCommand, {
            bridge: 'gemini', label: 'Gemini CLI', command, cwd, text: opts.text,
            sessionId: a.sessionId, model: a.model, permissionMode: a.permissionMode || DEFAULT_MODE,
            mcpServers: mcp, approveTool,
            dataDir: ctx.dataDir, // for the images a message attaches (attachments.js imagesIn)
          }, { env: cleanEnv(instr.env), displayArgs: shortArgs(a.args), cleanup: () => removeTempFiles(tempFiles), onSession: instr.onSession || undefined });
        }
        const built = turnArgs(opts, extras, config());
        let command, instr;
        try { instr = instructionEnv(opts, cwd, built.tempFiles); command = cli.commandFor(built.args); } catch (e) { removeTempFiles(built.tempFiles); throw e; }
        sessions.rememberFolder(cwd);
        return { command, env: cleanEnv({ ...built.env, ...instr.env }), cwd, input: built.input, displayArgs: shortArgs(built.args), cleanup: () => removeTempFiles(built.tempFiles), ...(instr.onSession ? { onSession: instr.onSession } : {}) };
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
      liveModeLine: bridgeModeLine,

      // ---- interactive terminal
      async buildTerminal({ kind, sessionId, cwd, opts, mcpServers } = {}) {
        // 'claude' and 'agent' are what the UI still calls "the agent itself" (docs/PROVIDERS.md).
        // "login" is the CLI itself: started without a session it shows its sign-in dialog when no
        // method is chosen, and takes /auth otherwise. There is no command to sign out with.
        const login = kind === 'login';
        if (login) { sessionId = null; opts = null; mcpServers = null; }
        if (kind && !login && kind !== 'agent' && kind !== 'claude' && kind !== 'gemini') throw new Error('unknown terminal kind');
        const args = settingArgs({ ...(opts && typeof opts === 'object' ? opts : {}), sessionId }, config());
        const tempFiles = [];
        let command, extraEnv;
        try {
          extraEnv = mcpServers ? mcpDefaults(mcpServers, tempFiles) : {};
          // A new session started in the terminal is not known here by id, so only this run gets the choice.
          Object.assign(extraEnv, instructionEnv({ ...(opts && typeof opts === 'object' ? opts : {}), sessionId }, cwd || os.homedir(), tempFiles).env);
          command = cli.commandFor(args);
        } catch (e) { removeTempFiles(tempFiles); throw e; }
        if (cwd) sessions.rememberFolder(cwd);
        return { command, env: cleanEnv({ ...extraEnv, TERM: 'xterm-256color', COLORTERM: 'truecolor' }), displayArgs: shortArgs(args), authChange: login, cleanup: () => removeTempFiles(tempFiles) };
      },
      trustFolder: dir => trustFolder(dir),
      authStatus: async () => authStatus(),

      // ---- catalog, models
      async catalog(force) {
        if (catalog && !force) return catalog;
        const d = await cli.detect();
        versionLine = d.installed ? d.version : null;
        const c = { models: [], permissionModes: PERMISSION_MODES.map(m => m.id), permissionMode: DEFAULT_MODE, efforts: [], commands: liveCommands || ACP_COMMANDS, version: d.version || null };
        if (d.installed) catalog = c; // not cached while the CLI is missing, so installing it is noticed
        return c;
      },
      listModels: () => models.listModels(config(), reportedModels()),
      isValidModel: id => models.isValidModel(id),
    };
  },
};
