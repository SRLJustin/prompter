'use strict';
// Claude Code provider: drives the user's own installed `claude` CLI.
// Implements the Provider interface documented in ../index.js.

const fs = require('fs');
const os = require('os');
const path = require('path');
const bin = require('./bin');
const { cleanEnv, scrubEnv } = require('./env');
const transcripts = require('./transcripts');
const { forkSession, exportMarkdown } = require('./fork');
const { sessionCost } = require('./costs');
const { capturedPrompts, sessionPrompt, ENTRY_LABEL } = require('./prompts');
const { claudeControl, getCatalog, invalidateCatalog } = require('./control');
const { getFlags } = require('./flags');
// A CLI that reads messages while a turn runs and says when it takes each one up.
// One message for a turn's live input, as the CLI reads it (--input-format stream-json).
// A permission mode change for a running turn (runs.setMode), as a control request on its input.
let modeReq = 0;
const liveModeLine = mode => JSON.stringify({ type: 'control_request', request_id: `prompter-mode-${++modeReq}`, request: { subtype: 'set_permission_mode', mode: String(mode) } }) + '\n';
const liveInputLine = (text, priority, id) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: String(text) }] }, ...(priority ? { priority } : {}), ...(id ? { uuid: id } : {}) }) + '\n';
// Take back a message sent in (by the uuid it went with) while it still waits in the CLI's queue.
// The CLI answers { cancelled }: false once the agent has taken the message up (stream.js: 'retracted').
const liveRetractLine = id => JSON.stringify({ type: 'control_request', request_id: `${RETRACT_REQ}${id}`, request: { subtype: 'cancel_async_message', message_uuid: String(id) } }) + '\n';
async function liveInputSupported() {
  try { const f = await getFlags(); return ['--input-format', '--replay-user-messages'].every(x => f.some(y => y.flag === x)); } catch { return false; }
}
const { authStatus, AUTH_COMMANDS } = require('./auth');
const { settingArgs, turnArgs, removeTempFiles, MODEL_RE } = require('./args');
const { createTurnParser, RETRACT_REQ } = require('./stream');
const { claudeTaskFile } = require('./taskFile');
const { createModels } = require('./models');
const { createPlan } = require('./plan');
const limits = require('./limits');
const { ensureTrusted } = require('./globalConfig');
const settings = require('./settings');
const { CONFIG_DIR } = require('./paths');
const { cleanTitle, TITLE_HINT } = require('../title');
const { PERMISSION_MODES, LINKS, PROMPT_SOURCES } = require('./info');
const { withUi } = require('./flagUi');
const statsSource = require('./statsSource');
const { priceTable } = require('./globalConfig');

const shortArgs = args => args.map(a => a.length < 200 ? a : `<${a.length} chars>`);

/** @type {import('../index').ProviderModule} */
module.exports = {
  id: 'claude',
  displayName: 'Claude Code',

  /** @returns {import('../index').Provider} */
  create(ctx) {
    const models = createModels(ctx.store, ctx.dataDir);
    const plan = createPlan(ctx.store);
    const usageCache = new Map(); // sessionId -> { mtimeMs, data }
    const noticeFiles = new Map(); // sessionId -> transcript path (noticesSince)
    const titleTries = new Map(); // sessionId -> generated-name attempts by this Prompter

    return {
      id: 'claude',
      displayName: 'Claude Code',
      assistantName: 'Claude',
      cliName: 'claude',
      kind: 'cli', vendor: 'Anthropic',
      description: 'Your claude CLI, with your Claude plan or API key.',
      capabilities: {
        terminal: true, models: true, modelProbe: true, costs: true, contextUsage: true, rateLimits: true,
        instructions: true, capturedPrompts: true, settingsFile: true, auth: true, advancedFlags: true,
        effort: true, fastMode: true, permissionModes: true, folderTrust: true, rename: true, trash: true, planLimits: true,
        fork: true, restore: true, export: true, mcp: true, instructionSets: true, permissionPrompts: true, compact: true,
        thinkingSummaries: true, subagentText: true, promptSuggestions: true, agentMessages: true,
      },
      // Why a capability is not there (docs/PROVIDERS.md, "Provider parity").
      missing: {
        apiKey: 'Signs in through the claude CLI; Prompter never holds its credentials.',
        customInstructions: 'Has the fuller `instructions`: the CLI takes a system prompt, and its own prompts are captured.',
      },
      permissionModes: PERMISSION_MODES,
      resumeCommand: 'claude --resume {id}',
      links: LINKS,
      promptSources: PROMPT_SOURCES,
      // How its model IDs read ("claude-opus-5-5" is Opus 5.5), for naming a reply's exact model.
      modelIdPattern: '^claude-(?<family>[a-z]+)-(?<major>\\d+)(?:-(?<minor>\\d{1,2}))?(?:-\\d{8})?(?<long>\\[1m\\])?$',
      // What its own prompt is called in the Instructions picker.
      ownPromptNote: "Claude Code's own prompt, as the CLI ships it; nothing added",
      authCommands: AUTH_COMMANDS,
      // Options of the Advanced window its turns take (args.js); its buildTurn keeps nothing, so the command preview shows them all.
      runOptions: ['env', 'extraFlags', 'fallbackModel', 'agent', 'outputStyle', 'maxBudgetUsd'],
      purePreview: true,
      permissionRuleFile: '.claude/settings.local.json',
      mcpAddCommand: (name, line) => `claude mcp add --scope user ${name} -- ${line}`,
      // The settings editor's controls for keys of settings.json. kind: where the choices come from.
      settingsEditor: { fileName: 'settings.json', backupNote: 'backup: settings.json.prompter-backup', fields: [
        { key: 'model', label: 'Default model', kind: 'model', aliases: ['opus', 'sonnet', 'haiku', 'fable'] },
        { key: 'permissions.defaultMode', label: 'Default permission mode', kind: 'permissionMode' },
        { key: 'outputStyle', label: 'Output style', kind: 'outputStyle' },
        { key: 'fastMode', label: 'Fast mode', kind: 'boolean' },
        { key: 'theme', label: 'Theme', kind: 'options', options: ['auto', 'dark', 'light'] },
      ] },
      statsSource,
      priceTable: () => priceTable(),

      async detect() {
        const l = bin.resolveLauncher(true);
        if (!l) return { installed: false, error: new bin.NotInstalledError().message };
        return new Promise(resolve => bin.execClaude(['--version'], { env: cleanEnv(), timeout: 20000 }, (err, stdout) => {
          resolve({ installed: !err, path: l.path, version: String(stdout || '').trim() || null, error: err ? String(err.message || err) : null });
        }));
      },
      // Plain shells in the terminal pane shouldn't inherit a parent Claude session's variables,
      // so `claude` typed there behaves like it does in a normal terminal.
      scrubShellEnv: env => scrubEnv(env),
      paths() { return { configDir: CONFIG_DIR, settingsFile: settings.SETTINGS_FILE, settingsBackup: settings.BACKUP_FILE }; },

      // ---- sessions
      isValidSessionId: id => transcripts.ID_RE.test(String(id || '')),
      listSessions: limit => transcripts.listSessions(limit),
      findSession: id => transcripts.findSessionFile(id),
      sessionMeta: h => transcripts.sessionMeta(h),
      transcript(h) {
        const recs = transcripts.readRecords(h);
        return { meta: transcripts.sessionMeta(h), messages: transcripts.loadTranscript(h, recs), cost: sessionCost(h, recs) };
      },
      sessionCost: h => sessionCost(h),
      sessionPrompt: h => sessionPrompt(h),
      async sessionUsage(h, id, { refresh } = {}) {
        const meta = transcripts.sessionMeta(h);
        const before = fs.statSync(h);
        const ck = usageCache.get(id);
        if (ck && ck.mtimeMs === before.mtimeMs && !refresh) return { data: ck.data };
        const r = await claudeControl({ cwd: meta.cwd, sessionId: id, requests: [{ subtype: 'get_context_usage' }, { subtype: 'get_usage' }] });
        // The probe touches the transcript; put its modified time back so the sidebar order doesn't change.
        try { fs.utimesSync(h, before.atime, before.mtime); transcripts.forget(h); } catch {}
        const context = r.get_context_usage || null;
        if (context) delete context.gridRows;
        const usage = r.get_usage || null;
        const data = { context, usage: usage && { session: usage.session, subscription_type: usage.subscription_type, rate_limits: usage.rate_limits, behaviors: usage.behaviors } };
        if (context) usageCache.set(id, { mtimeMs: before.mtimeMs, data });
        return { data, rateLimit: usage ? limits.snapshot(limits.fromGetUsage(usage.rate_limits), 'get_usage') : null };
      },
      renameSession: (h, id, title) => transcripts.renameSession(h, id, title),
      // The CLI names a session itself only when run interactively. For chat turns Prompter asks
      // it for the name (one small request on the CLI's own title model) and records it the way
      // the CLI would, so the CLI and other apps show the same name. TITLE_HINT keeps it short
      // enough for the sidebar: the CLI's own prompt asks for up to 7 words.
      async autoTitle(h, id, { name } = {}) {
        const prompt = transcripts.untitledPrompt(h);
        const tries = titleTries.get(id) || 0;
        if (!prompt || tries >= 2) return;
        titleTries.set(id, tries + 1);
        let title = name ? await name(prompt).catch(() => null) : null;
        if (!title) {
          const r = await claudeControl({ cwd: transcripts.sessionMeta(h).cwd, requests: [{ subtype: 'generate_session_title', description: prompt.slice(0, 1000) + TITLE_HINT, persist: false }] });
          title = cleanTitle(r.generate_session_title && r.generate_session_title.title);
        }
        if (!title || !transcripts.untitledPrompt(h)) return; // named in the meantime
        const before = fs.statSync(h);
        transcripts.setAiTitle(h, id, title);
        // Keep the modified time, as sessionUsage does: the name is not activity.
        try { fs.utimesSync(h, before.atime, before.mtime); } catch {}
      },
      trashSession: h => transcripts.trashSession(h, path.join(ctx.dataDir, 'trash')),
      restoreSession: (id, from, to) => transcripts.restoreSession(id, from, to, path.join(ctx.dataDir, 'trash')),
      forkSession: (h, o) => forkSession(h, o),
      sessionFile: h => h,
      exportSession(h, format) {
        const meta = transcripts.sessionMeta(h);
        if (format === 'jsonl') return { text: fs.readFileSync(h, 'utf8'), type: 'application/x-ndjson', ext: 'jsonl' };
        return { text: exportMarkdown(transcripts.loadTranscript(h), meta), type: 'text/markdown', ext: 'md' };
      },

      // ---- chat turns
      async buildTurn(opts, extras) {
        // Live input: the turn's process keeps reading messages while it runs, so one can be sent
        // into a running reply (runs.js push). The CLI takes a plain message at its next step (after
        // the tool call or message in progress) and one with priority 'now' at once, cutting short
        // what the agent is writing; neither stops running tools or background agents. A slash
        // command goes in the old way, as the whole input.
        const live = !/^\s*\//.test(String(opts.text || '')) && (await liveInputSupported());
        const built = await turnArgs(opts, { ...extras, liveInput: live });
        let command;
        try { command = bin.commandFor(built.args); } catch (e) { removeTempFiles(built.tempFiles); throw e; }
        // The CLI stops background agents, workflows and commands ten minutes after a reply once its
        // input has ended (a turn without live input, or one whose pipe was closed). A chat's turn waits for them.
        return { command, env: cleanEnv({ CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '0', ...built.env }), cwd: opts.cwd || os.homedir(), input: opts.text, ...(live ? { liveInput: { line: liveInputLine, mode: liveModeLine, retract: liveRetractLine, suggest: !!built.suggest } } : {}), displayArgs: shortArgs(built.args), cleanup: () => removeTempFiles(built.tempFiles) };
      },
      createTurnParser,
      // A running shell command's output so far (runs.js shows it in its step while it runs).
      taskOutputFile: (sessionId, taskId) => claudeTaskFile(sessionId, taskId),
      // Task notices the CLI took up without repeating them in its stream (runs.js missedNotices).
      noticesSince(sessionId, sinceMs) {
        let f = noticeFiles.get(sessionId);
        if (!f || !fs.existsSync(f)) { f = transcripts.findSessionFile(sessionId); if (f) noticeFiles.set(sessionId, f); }
        return f ? transcripts.recentNotices(f, sinceMs) : [];
      },
      liveInputLine,
      liveModeLine,
      liveRetractLine,

      // ---- interactive terminal
      async buildTerminal({ kind, sessionId, opts, mcpServers, noAiCredit, compactAtTokens }) {
        let args, extraEnv = {}, displayArgs = null, tempFiles = [];
        if (kind && kind !== 'claude') {
          if (!Object.hasOwn(AUTH_COMMANDS, kind)) throw new Error('unknown terminal kind'); // not inherited keys like 'constructor'
          args = AUTH_COMMANDS[kind];
        } else {
          const built = await settingArgs({ ...opts, sessionId }, { mcpServers, noAiCredit, compactAtTokens });
          args = built.args; extraEnv = built.env; displayArgs = shortArgs(args); tempFiles = built.tempFiles;
        }
        let command;
        try { command = bin.commandFor(args); } catch (e) { removeTempFiles(tempFiles); throw e; }
        return { command, cleanup: () => removeTempFiles(tempFiles), env: cleanEnv({ ...extraEnv, TERM: 'xterm-256color', COLORTERM: 'truecolor' }), displayArgs, authChange: kind === 'login' || kind === 'logout' };
      },
      trustFolder: dir => ensureTrusted(dir),
      onAuthChanged() { plan.reset(); getCatalog(true).catch(() => {}); },

      // ---- catalog, models, flags
      catalog: force => getCatalog(force),
      listModels: q => models.listModels(q),
      isValidModel: id => MODEL_RE.test(String(id || '')),
      markModelUnavailable: (id, error) => models.markUnavailable(String(id).replace(/\[1m\]$/, ''), error), // [1m] = 1M-context variant of the same model
      probeModel: id => models.queueProbe(id),
      flags: async () => withUi(await getFlags()),
      capturedPrompts: () => capturedPrompts().map(x => ({ ...x, label: ENTRY_LABEL[x.entrypoint] || x.entrypoint })),
      authStatus,
      // Plan windows (0..100) plus calibration from local transcripts; makes no model call.
      plan: force => plan.plan(force),

      // ---- settings file
      readSettings() {
        const text = settings.readSettingsText(); let parsed = null; try { parsed = JSON.parse(text); } catch {}
        return { path: settings.SETTINGS_FILE, text, json: parsed };
      },
      saveSettings(obj) {
        const text = settings.writeSettings(obj);
        invalidateCatalog(); // catalog reflects settings (default model, mode, style)
        return text;
      },
      setSettingKeys(set) {
        const obj = JSON.parse(settings.readSettingsText());
        for (const [k, v] of Object.entries(set)) { if (!/^[A-Za-z0-9_.]+$/.test(k)) throw new Error('bad key ' + k); settings.setPath(obj, k, v); }
        return this.saveSettings(obj);
      },
    };
  },
};
