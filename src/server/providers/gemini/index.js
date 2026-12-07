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
// CLI's own files (ACP session ids are the same ids); signing in happens inside the interactive CLI (`/auth`, or GEMINI_API_KEY in
// the environment), so there is no account view and no login / logout terminal: the CLI has no
// such commands. Its credential files are never read.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCli, cleanEnv, shortArgs, versionAtLeast, bridgeTurn, bridgeInputLine, bridgeModeLine } = require('../cli');
const { createBridgeParser } = require('../../agent/bridge');
const { exportMarkdown } = require('../claude/fork');
const paths = require('./paths');
const { createSessions, ID_RE } = require('./sessions');
const { acpArgs, settingArgs, turnArgs, mcpDefaults, systemPromptEnv, removeTempFiles, PERMISSION_MODES } = require('./args');
const instructionSets = require('../../instructions');
const { createTurnParser } = require('./stream');
const models = require('./models');

const DEFAULT_MODE = 'acceptEdits';
const ACP_MIN = [0, 33, 0]; // --acp, packages/cli/src/acp/ (before: --experimental-acp, zed-integration/)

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
    const sessions = createSessions({ store: ctx.store, knownFolders: ctx.knownFolders, trashRoot: path.join(ctx.dataDir, 'trash') });
    let catalog = null, versionLine = null;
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

    return {
      id: 'gemini',
      displayName: 'Gemini CLI',
      assistantName: 'Gemini',
      cliName: 'gemini',
      kind: 'cli',
      vendor: 'Google',
      description: 'Your gemini CLI, with your Google account or Gemini key.',
      capabilities: {
        terminal: true, models: true, auth: false, permissionModes: true, trash: true, restore: true, export: true, instructionSets: true, permissionPrompts: true,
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
      sessionUsage: h => sessions.sessionUsage(h),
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
          }, { env: cleanEnv(instr.env), displayArgs: shortArgs(a.args), cleanup: () => removeTempFiles(tempFiles), onSession: instr.onSession || undefined });
        }
        const built = turnArgs(opts, extras, config());
        let command, instr;
        try { instr = instructionEnv(opts, cwd, built.tempFiles); command = cli.commandFor(built.args); } catch (e) { removeTempFiles(built.tempFiles); throw e; }
        sessions.rememberFolder(cwd);
        return { command, env: cleanEnv({ ...built.env, ...instr.env }), cwd, input: built.input, displayArgs: shortArgs(built.args), cleanup: () => removeTempFiles(built.tempFiles), ...(instr.onSession ? { onSession: instr.onSession } : {}) };
      },
      // Bridge turns write Prompter's events; stream-json turns (an older CLI) the CLI's own.
      createTurnParser: () => createBridgeParser(createTurnParser),
      liveInputLine: bridgeInputLine,
      liveModeLine: bridgeModeLine,

      // ---- interactive terminal
      async buildTerminal({ kind, sessionId, cwd, opts, mcpServers } = {}) {
        // 'claude' and 'agent' are what the UI still calls "the agent itself" (docs/PROVIDERS.md).
        if (kind && kind !== 'agent' && kind !== 'claude' && kind !== 'gemini') throw new Error('unknown terminal kind');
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
        return { command, env: cleanEnv({ ...extraEnv, TERM: 'xterm-256color', COLORTERM: 'truecolor' }), displayArgs: shortArgs(args), authChange: false, cleanup: () => removeTempFiles(tempFiles) };
      },

      // ---- catalog, models
      async catalog(force) {
        if (catalog && !force) return catalog;
        const d = await cli.detect();
        versionLine = d.installed ? d.version : null;
        const c = { models: [], permissionModes: PERMISSION_MODES.map(m => m.id), permissionMode: DEFAULT_MODE, efforts: [], commands: [], version: d.version || null };
        if (d.installed) catalog = c; // not cached while the CLI is missing, so installing it is noticed
        return c;
      },
      listModels: () => models.listModels(config()),
      isValidModel: id => models.isValidModel(id),
    };
  },
};
