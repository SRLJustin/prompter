'use strict';
// API providers: any service or local server that speaks OpenAI-compatible chat completions
// (OpenAI, DeepSeek, Ollama, OpenRouter, Groq, Mistral, xAI, Google AI Studio, LM Studio, and
// endpoints the user adds). These have no agent CLI of their own, so the agent is Prompter's
// built-in one (src/server/agent): one process per turn, with its own file and shell tools and
// its transcripts in <dataDir>/sessions/<providerId>.
//
// One implementation, one provider instance per preset below or per user-added endpoint. The API
// key is the user's own, typed into Settings > Providers (stored by ../config.js) or taken from an
// environment variable; it is sent only to that provider's base URL.

const fs = require('fs');
const os = require('os');
const path = require('path');
const sessions = require('../../agent/sessions');
const { MODES } = require('../../agent/tools');
const { listModels: fetchModels, streamChat } = require('../../agent/chat');
const { cleanTitle, TITLE_PROMPT } = require('../title');
const { exportMarkdown } = require('../claude/fork');
const { cleanEnv } = require('../cli');
const { checkBaseUrl } = require('../config');
const instructionSets = require('../../instructions');

const MODEL_RE = /^[A-Za-z0-9][\w.:\/@+-]{0,199}$/;
const EFFORTS = ['low', 'medium', 'high'];
const NOT_CHAT = /embed|whisper|tts|dall-e|moderation|transcri|image|audio|realtime|rerank|speech|babbage|davinci|guard|sora|veo|imagen|aqa/i;
const MODELS_TTL_MS = 5 * 60 * 1000;

const PERMISSION_MODES = [
  { id: 'plan', label: 'Read only', tiny: 'Read only', description: 'Reads and searches; changes nothing' },
  { id: 'acceptEdits', label: 'Edit files', tiny: 'Edit files', description: 'Edits files in the session folder; no shell' },
  { id: 'bypassPermissions', label: 'Full access', tiny: 'Full access', description: 'Runs commands and edits anywhere, unasked', danger: true },
];

/**
 * @typedef {Object} Preset
 * @property {string} id
 * @property {string} name
 * @property {string} baseUrl
 * @property {string} [keyEnv]      Environment variable used when no key is stored.
 * @property {boolean} [keyless]    Works without a key (local servers).
 * @property {string} [keyUrl]      Where the user gets a key.
 * @property {string[]} [models]    Shown when the endpoint's own model list can't be read.
 * @property {boolean} [effort]     Models take `reasoning_effort`.
 * @property {boolean} [echoReasoning]  Wants the thinking text back during a tool loop.
 * @property {string} description
 */
/** @type {Preset[]} */
const PRESETS = [
  { id: 'openai', name: 'OpenAI API', vendor: 'OpenAI', baseUrl: 'https://api.openai.com/v1', keyEnv: 'OPENAI_API_KEY', keyUrl: 'https://platform.openai.com/api-keys', models: ['gpt-5.1', 'gpt-5', 'gpt-5-mini', 'gpt-4.1', 'o4-mini'], effort: true, description: 'GPT models with an OpenAI API key, billed per token. For a ChatGPT plan use Codex CLI instead.' },
  { id: 'deepseek', name: 'DeepSeek', vendor: 'DeepSeek', baseUrl: 'https://api.deepseek.com', keyEnv: 'DEEPSEEK_API_KEY', keyUrl: 'https://platform.deepseek.com/api_keys', models: ['deepseek-chat', 'deepseek-reasoner'], echoReasoning: true, description: 'DeepSeek models with a DeepSeek API key.' },
  { id: 'ollama', name: 'Ollama', vendor: 'Ollama', baseUrl: 'http://localhost:11434/v1', keyless: true, models: [], description: 'Models running on this computer (or another one) through Ollama. No key needed; pick a model that supports tools.' },
  { id: 'openrouter', name: 'OpenRouter', vendor: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY', keyUrl: 'https://openrouter.ai/keys', models: [], effort: true, description: 'Hundreds of models from many vendors behind one API key.' },
  { id: 'google', name: 'Google AI Studio', vendor: 'Google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', keyEnv: 'GEMINI_API_KEY', keyUrl: 'https://aistudio.google.com/apikey', models: ['gemini-2.5-pro', 'gemini-2.5-flash'], effort: true, description: 'Gemini models with a Gemini API key. For a Google account sign-in use Gemini CLI instead.' },
  { id: 'xai', name: 'xAI', vendor: 'xAI', baseUrl: 'https://api.x.ai/v1', keyEnv: 'XAI_API_KEY', keyUrl: 'https://console.x.ai', models: [], description: 'Grok models with an xAI API key.' },
  { id: 'mistral', name: 'Mistral', vendor: 'Mistral AI', baseUrl: 'https://api.mistral.ai/v1', keyEnv: 'MISTRAL_API_KEY', keyUrl: 'https://console.mistral.ai/api-keys', models: ['mistral-large-latest', 'codestral-latest', 'devstral-medium-latest'], description: 'Mistral and Codestral models with a Mistral API key.' },
  { id: 'groq', name: 'Groq', vendor: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', keyEnv: 'GROQ_API_KEY', keyUrl: 'https://console.groq.com/keys', models: [], description: 'Open models served fast, with a Groq API key.' },
  { id: 'lmstudio', name: 'LM Studio', vendor: 'LM Studio', baseUrl: 'http://localhost:1234/v1', keyless: true, models: [], description: 'Models running on this computer through LM Studio\'s local server. No key needed.' },
];

const family = id => {
  const s = String(id).toLowerCase();
  if (s.includes('/')) return s.split('/')[0];
  const m = s.match(/^[a-z]+/);
  return m ? m[0] : 'other';
};
const modelEntry = (m, i) => ({ id: m.id, label: m.name || m.id, aliases: [], family: family(m.id), version: m.created || 0, order: i, contextWindow: m.contextWindow || null });

/**
 * @param {Preset & { custom?: boolean }} def
 * @param {Object} ctx
 * @param {string} ctx.dataDir
 * @param {() => object} ctx.config                       This provider's settings (../config.js).
 * @param {{ get: () => string|null, storage: () => string|null }} ctx.key  The stored API key.
 * @param {() => { command:string, args:string[] }} ctx.agentCommand  How to start src/server/agent/turn.js.
 * @returns {import('../index').Provider}
 */
function createCompat(def, ctx) {
  const dir = sessions.sessionsDir(ctx.dataDir, def.id);
  const trashDir = path.join(ctx.dataDir, 'trash', def.id);
  const cfg = () => ctx.config() || {};
  const baseUrl = () => { try { return checkBaseUrl(cfg().baseUrl || def.baseUrl); } catch { return def.baseUrl; } };
  const keyEnv = () => String(cfg().keyEnv || def.keyEnv || '').trim();
  function apiKey() {
    const stored = ctx.key.get();
    if (stored) return { key: stored, source: ctx.key.storage() === 'keychain' ? 'keychain' : 'file' };
    const env = keyEnv();
    if (env && /^[A-Za-z_][A-Za-z0-9_]*$/.test(env) && process.env[env]) return { key: process.env[env], source: 'env:' + env };
    return { key: null, source: null };
  }
  const extraHeaders = () => (def.id === 'openrouter' ? { 'HTTP-Referer': 'https://github.com/roe69/prompter', 'X-Title': 'Prompter' } : null);

  const titleTries = new Map(); // sessionId -> generated-name attempts by this Prompter
  let modelCache = null; // { at, key, live: [{ id, ... }], error }
  async function liveModels(force) {
    const k = baseUrl() + '|' + (apiKey().source || '');
    if (modelCache && !force && modelCache.key === k && Date.now() - modelCache.at < MODELS_TTL_MS) return modelCache;
    let live = [], error = null;
    if (apiKey().key || def.keyless || def.custom) {
      try { live = (await fetchModels({ baseUrl: baseUrl(), apiKey: apiKey().key, extraHeaders: extraHeaders() })).filter(m => !NOT_CHAT.test(m.id)); }
      catch (e) { error = e.message; }
    } else error = 'no API key';
    modelCache = { at: Date.now(), key: k, live, error };
    return modelCache;
  }
  async function listModels({ recheck } = {}) {
    const c = await liveModels(!!recheck);
    const seen = new Set(), models = [];
    const add = (m, i) => { if (!seen.has(m.id) && MODEL_RE.test(m.id)) { seen.add(m.id); models.push(modelEntry(m, i)); } };
    c.live.forEach(add);
    if (!c.live.length) (def.models || []).forEach((id, i) => add({ id }, i));
    (Array.isArray(cfg().models) ? cfg().models : []).forEach((id, i) => add({ id: String(id) }, i));
    // Grouped by family, newest first inside one (by the service's own "created" time when it gives one).
    models.sort((a, b) => a.family.localeCompare(b.family) || (b.version - a.version) || (a.order - b.order));
    const settingsModel = cfg().defaultModel && MODEL_RE.test(cfg().defaultModel) ? cfg().defaultModel : null;
    const first = settingsModel || (def.models || []).find(id => seen.has(id)) || (models[0] && models[0].id) || null;
    return { models, settingsModel, defaultModel: first ? { resolvedModel: first, displayName: first } : null, error: c.error, live: c.live.length > 0 };
  }

  const provider = {
    id: def.id, displayName: def.name, assistantName: def.name, cliName: null, kind: 'api', confirmed: false, custom: !!def.custom,
    vendor: def.vendor || def.name, description: def.description || 'An OpenAI-compatible endpoint you added.',
    keyUrl: def.keyUrl || null, keyless: !!def.keyless,
    capabilities: {
      terminal: false, models: true, modelProbe: false, costs: false, contextUsage: false, rateLimits: false, planLimits: false,
      instructions: false, customInstructions: true, instructionSets: true, capturedPrompts: false, settingsFile: false, auth: false, apiKey: true, advancedFlags: false,
      effort: !!def.effort || !!def.custom, fastMode: false, permissionModes: true, folderTrust: false,
      rename: true, trash: true, restore: true, fork: true, export: true, mcp: true,
    },
    permissionModes: PERMISSION_MODES, defaultPermissionMode: 'acceptEdits', efforts: def.effort || def.custom ? EFFORTS : [],
    settingsFields: [
      { key: 'baseUrl', label: 'Base URL', type: 'text', placeholder: def.baseUrl, help: 'The OpenAI-compatible API root, up to but not including /chat/completions.' },
      { key: 'apiKey', label: 'API key', type: 'secret', placeholder: def.keyless ? 'Not needed' : 'Paste a key', help: def.keyUrl ? `Get one at ${def.keyUrl}` : '' },
      { key: 'keyEnv', label: 'Or read the key from', type: 'text', placeholder: def.keyEnv || 'ENVIRONMENT_VARIABLE', help: 'An environment variable, used when no key is stored here.' },
      { key: 'defaultModel', label: 'Default model', type: 'model' },
      { key: 'models', label: 'Extra model IDs', type: 'list', placeholder: 'one per line', help: 'Models the endpoint does not list itself.' },
    ],

    /** For an API there is nothing to install: "installed" means it can be used (a key, or none needed). */
    async detect() {
      const k = apiKey();
      if (!k.key && !def.keyless && !def.custom) return { installed: false, error: `Add your ${def.name} API key in Settings > Providers.` };
      return { installed: true, path: baseUrl(), version: null };
    },
    /** Settings > Providers: can the endpoint be reached with this key, and how many models it lists. */
    async status(force) {
      const k = apiKey();
      const c = await liveModels(!!force);
      return { ok: !c.error, error: c.error === 'no API key' ? 'No API key yet' : c.error, models: c.live.length, baseUrl: baseUrl(), key: k.source, keyStored: !!ctx.key.get() };
    },
    paths() { return { configDir: dir }; },

    // ---- sessions
    isValidSessionId: id => sessions.ID_RE.test(String(id || '')),
    listSessions: limit => sessions.listSessions(dir, limit),
    findSession: id => sessions.findSession(dir, id),
    sessionMeta: h => sessions.sessionMeta(h),
    transcript(h) { return { meta: sessions.sessionMeta(h), messages: sessions.transcript(sessions.readRecords(h)), cost: null }; },
    renameSession(h, id, title) { sessions.append(h, { t: 'title', title }); },
    // A short name from the session's own model once its first answer is in: one small request.
    async autoTitle(h, id) {
      const src = sessions.untitled(h);
      const tries = titleTries.get(id) || 0;
      if (!src || !src.model || tries >= 2) return;
      titleTries.set(id, tries + 1);
      const k = apiKey();
      if (!k.key && !def.keyless && !def.custom) return;
      const ask = `First message:\n${src.prompt.slice(0, 1000)}` + (src.reply ? `\n\nStart of the answer:\n${src.reply.slice(0, 500)}` : '');
      const r = await streamChat({ baseUrl: baseUrl(), apiKey: k.key, extraHeaders: extraHeaders(), signal: AbortSignal.timeout(60000),
        body: { model: src.model, messages: [{ role: 'system', content: TITLE_PROMPT }, { role: 'user', content: ask }] } });
      const title = cleanTitle(r.content);
      if (title && sessions.untitled(h)) sessions.append(h, { t: 'aititle', title });
    },
    trashSession: h => sessions.trash(h, trashDir),
    restoreSession: (id, from, to) => sessions.restore(from, to, trashDir, dir),
    forkSession: (h, o) => sessions.fork(dir, h, o),
    sessionFile: h => h,
    exportSession(h, format) {
      if (format === 'jsonl') return { text: fs.readFileSync(h, 'utf8'), type: 'application/x-ndjson', ext: 'jsonl' };
      return { text: exportMarkdown(sessions.transcript(sessions.readRecords(h)), sessions.sessionMeta(h)), type: 'text/markdown', ext: 'md' };
    },

    // ---- chat turns
    async buildTurn(opts, extras = {}) {
      const k = apiKey();
      if (!k.key && !def.keyless && !def.custom) throw new Error(`No API key for ${def.name}. Add one in Settings > Providers.`);
      const sess = opts.sessionId ? sessions.findSession(dir, opts.sessionId) : null;
      if (opts.sessionId && !sess) throw new Error('session not found');
      // The folder bounds what the agent may change, so there is no falling back to the home folder.
      const cwd = opts.cwd || (sess && sessions.sessionMeta(sess).cwd);
      if (!cwd) throw new Error('choose a folder for the session');
      let model = opts.model || cfg().defaultModel;
      if (!model) { const l = await listModels(); model = l.defaultModel && l.defaultModel.resolvedModel; }
      if (!model) throw new Error(`Pick a model for ${def.name} (none is set, and the endpoint lists none).`);
      if (!MODEL_RE.test(String(model))) throw new Error('bad model id');
      if (opts.effort != null && opts.effort !== '' && !EFFORTS.includes(opts.effort)) throw new Error('bad effort');
      if (opts.permissionMode != null && opts.permissionMode !== '' && !MODES.includes(opts.permissionMode)) throw new Error(`permission mode must be one of ${MODES.join(', ')}`);
      const mode = opts.permissionMode || (MODES.includes(cfg().permissionMode) ? cfg().permissionMode : 'acceptEdits');
      const text = v => (typeof v === 'string' && v.trim() ? v.slice(0, 200000) : null);
      const live = modelCache && modelCache.live.find(m => m.id === model);
      const spec = {
        text: opts.text, sessionId: opts.sessionId || null, cwd, sessionsDir: dir, denyDirs: [ctx.dataDir],
        apiKey: k.key || null,
        providerId: def.id, providerName: def.name, baseUrl: baseUrl(), model, permissionMode: mode,
        effort: provider.capabilities.effort && opts.effort ? opts.effort : null,
        // set = one of Prompter's instruction sets; custom = the user's own system prompt; fresh =
        // back to the default set. Kept by the session.
        instructions: opts.instructions && opts.instructions.mode === 'set' && instructionSets.has(opts.instructions.id) ? { mode: 'set', id: opts.instructions.id }
          : opts.instructions && opts.instructions.mode === 'custom' && text(opts.instructions.text) ? { mode: 'custom', text: text(opts.instructions.text) } : opts.instructions && opts.instructions.mode === 'fresh' ? { mode: 'fresh' } : null,
        appendSystemPrompt: text(opts.appendSystemPrompt),
        mcpServers: extras.mcpServers || null,
        addDirs: Array.isArray(extras.addDirs) ? extras.addDirs.filter(d => typeof d === 'string' && path.isAbsolute(d)) : [],
        contextWindow: (live && live.contextWindow) || null, echoReasoning: !!def.echoReasoning, extraHeaders: extraHeaders(),
      };
      const cmd = ctx.agentCommand();
      return {
        command: { file: cmd.command, args: cmd.args.slice() },
        // The key travels on stdin; a key that came from the environment is not passed on to the
        // process (and so not to the commands it runs).
        env: cleanEnv({}, name => name === keyEnv()),
        cwd: spec.cwd, input: JSON.stringify(spec),
        displayArgs: ['POST', `${spec.baseUrl}/chat/completions`, `model=${model}`, `mode=${mode}`, ...(spec.effort ? [`effort=${spec.effort}`] : [])],
      };
    },
    // The turn process already writes UI events, one JSON object per line.
    createTurnParser() {
      return line => {
        let ev; try { ev = JSON.parse(line); } catch { return { events: [] }; }
        if (!ev || typeof ev.type !== 'string') return { events: [] };
        return { events: [ev], ...(ev.type === 'init' && ev.sessionId ? { sessionId: ev.sessionId } : {}) };
      };
    },

    // ---- catalog, models
    async catalog() { return { models: [], permissionModes: MODES, permissionMode: MODES.includes(cfg().permissionMode) ? cfg().permissionMode : 'acceptEdits', efforts: provider.efforts, commands: [], version: null }; },
    listModels,
    isValidModel: id => MODEL_RE.test(String(id || '')),
    onConfigChanged() { modelCache = null; },
  };
  return provider;
}

module.exports = { createCompat, PRESETS, PERMISSION_MODES, MODEL_RE };
