'use strict';
// The model picker list. The real list is the CLI's own: `model/list` on a short-lived app-server
// (./appServer.js; no model call), which is what the CLI's picker shows for this account, with
// each model's effort levels and service tiers. It is cached by the provider (index.js); until it
// has been read, and for a CLI too old for the app-server, the list is the seed below: the CLI's
// bundled catalog (codex-rs/models-manager/models.json, entries with visibility "list", read
// 2026-12-12). Ids the user added in Settings > Providers are always added.
//
// model/list (app-server-protocol v2/model.rs): params { cursor?, limit?, includeHidden? },
// response { data: Model[], nextCursor }; Model { id, model, displayName, description, hidden,
// supportedReasoningEfforts: [{ reasoningEffort, description }], defaultReasoningEffort,
// serviceTiers: [{ id, name, description }], isDefault, ... }. It has no context window: that
// comes from the seed (the bundled catalog's context_window) where the id is known.

const fs = require('fs');
const { configFile } = require('./paths');
const { MODEL_RE, EFFORTS } = require('./args');
const { pricing } = require('./prices');

const ALL = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], NO_ULTRA = ALL.slice(0, 5);
// [id, label, blurb, context window, effort levels]
const SEED = [
  ['gpt-6.3-astra', 'GPT-6.3 Astra', 'Our most capable and intuitive model.', 272000, ALL],
  ['gpt-6.2-sol', 'GPT-6.2 Sol', 'Fast, go-to model for coding and everyday work.', 500000, ALL],
  ['gpt-6.2-astra', 'GPT-6.2 Astra', 'Previous generation model for complex coding and professional work.', 272000, ALL],
  ['gpt-6.1-terra', 'GPT-6.1 Terra', 'Efficient model that excels at visual understanding and computer use.', 500000, ALL],
  ['gpt-6.1-sol', 'GPT-6.1 Sol', 'Previous generation model for coding and everyday work.', 500000, ALL],
  ['gpt-6-astra', 'GPT-6 Astra', 'Previous generation model for complex coding and professional work.', 272000, ALL],
  ['gpt-6-sol', 'GPT-6 Sol', 'Legacy model for coding and everyday work.', 272000, ALL],
  ['gpt-6-luna', 'GPT-6 Luna', 'Fast and affordable model for easier tasks.', 272000, NO_ULTRA],
  ['gpt-5.6-sol', 'GPT-5.6 Sol', 'Legacy model for coding and everyday work.', 272000, ALL],
  ['gpt-5.6-terra', 'GPT-5.6 Terra', 'Legacy balanced model for agentic coding.', 272000, ALL],
  ['gpt-5.6-luna', 'GPT-5.6 Luna', 'Legacy fast model for simpler tasks.', 272000, NO_ULTRA],
  ['gpt-5.5', 'GPT-5.5', 'Legacy coding model.', 272000, ALL.slice(0, 4)],
];
// The service tier the CLI calls "Fast" (models.json service_tiers: { id: "priority", name: "Fast" }).
const FAST_TIER = 'priority';

const versionOf = id => { const m = /(\d+(?:\.\d+)?)/.exec(id); return m ? Number(m[1]) : 0; };
// "gpt-6.2-sol" -> "sol"; ids without a tier name fall back to the part before the version.
const familyOf = id => { const m = /^[a-z]+-[\d.]+-([a-z]+)/i.exec(id); return (m ? m[1] : id.split(/[-\d]/)[0] || 'other').toLowerCase(); };
/**
 * One row of the picker. `catalog` is what the CLI says about the model (the window reads
 * supportedEffortLevels, supportsEffort and supportsFastMode from it); null for an id the CLI
 * did not list.
 */
function entry(id, { label, blurb, contextWindow, efforts, fast, listed } = {}) {
  // Only levels Prompter can pass on (args.js EFFORTS): the CLI also lists modes such as
  // "persistent" (GPT-6.3 Astra's long-running mode) that are not a reasoning effort here.
  const levels = Array.isArray(efforts) ? efforts.filter(e => EFFORTS.includes(e)) : null;
  const price = pricing(id, !!fast);
  return {
    id, label: label || id, aliases: [], family: familyOf(id), version: versionOf(id), ...(blurb ? { blurb } : {}),
    ...(contextWindow ? { contextWindow } : {}), ...(price ? { pricing: price } : {}),
    catalog: listed ? { value: id, ...(blurb ? { description: blurb } : {}), supportsEffort: !levels || levels.length > 0, ...(levels && levels.length ? { supportedEffortLevels: levels } : {}), supportsFastMode: !!fast } : null,
  };
}
const SEED_BY_ID = new Map(SEED.map(s => [s[0], s]));

/**
 * model/list's answer (every page) -> the rows kept in the cache: only what the picker uses.
 * Hidden models are left out, as in the CLI's own picker.
 */
function fromModelList(data) {
  const out = [];
  for (const m of Array.isArray(data) ? data : []) {
    if (!m || typeof m !== 'object' || m.hidden === true) continue;
    const id = typeof m.model === 'string' && m.model ? m.model : m.id;
    if (typeof id !== 'string' || !MODEL_RE.test(id) || out.some(x => x.id === id)) continue;
    const efforts = (Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : []).map(e => (e && typeof e === 'object' ? e.reasoningEffort : e)).filter(e => typeof e === 'string');
    const tiers = (Array.isArray(m.serviceTiers) ? m.serviceTiers : []).map(t => (t && typeof t.id === 'string' ? t.id : null)).filter(Boolean);
    // additionalSpeedTiers: the older spelling of serviceTiers ("Deprecated: use serviceTiers instead").
    const fast = tiers.includes(FAST_TIER) || (Array.isArray(m.additionalSpeedTiers) && m.additionalSpeedTiers.includes('fast'));
    out.push({
      id, label: typeof m.displayName === 'string' && m.displayName ? m.displayName.slice(0, 80) : id,
      blurb: typeof m.description === 'string' ? m.description.slice(0, 200) : '',
      efforts, defaultEffort: typeof m.defaultReasoningEffort === 'string' ? m.defaultReasoningEffort : null, fast, isDefault: m.isDefault === true,
    });
  }
  return out;
}

/** Asks an app-server for its model list (all pages). Rejects when it can't be read. */
async function readModels(rpc) {
  const data = [];
  for (let cursor = null, page = 0; page < 20; page++) {
    const r = await rpc.request('model/list', { limit: 100, ...(cursor ? { cursor } : {}) });
    if (r && Array.isArray(r.data)) data.push(...r.data);
    cursor = r && typeof r.nextCursor === 'string' && r.nextCursor ? r.nextCursor : null;
    if (!cursor) break;
  }
  return fromModelList(data);
}

/** Top-level `model = "..."` of config.toml (only that key is read, with a regex; no TOML parser). */
function configuredModel() {
  let text; try { text = fs.readFileSync(configFile(), 'utf8'); } catch { return null; }
  const top = text.split(/^\s*\[/m)[0]; // keys before the first [table]
  const m = /^\s*model\s*=\s*(?:"([^"\\\n]*)"|'([^'\n]*)')\s*(?:#.*)?$/m.exec(top);
  const id = m ? (m[1] ?? m[2]) : null;
  return id && MODEL_RE.test(id) ? id : null;
}

/**
 * @param {Object} config  The provider's settings ({ models, defaultModel }).
 * @param {Object[]|null} [live]  The CLI's own list (fromModelList), when it has been read.
 */
function listModels(config, live) {
  const models = live && live.length
    ? live.map(m => { const s = SEED_BY_ID.get(m.id); return entry(m.id, { label: m.label, blurb: m.blurb, contextWindow: s ? s[3] : null, efforts: m.efforts, fast: m.fast, listed: true }); })
    : SEED.map(([id, label, blurb, contextWindow, efforts]) => entry(id, { label, blurb, contextWindow, efforts, fast: true, listed: true }));
  const have = new Set(models.map(m => m.id));
  const add = id => { if (typeof id === 'string' && MODEL_RE.test(id.trim()) && !have.has(id.trim())) { have.add(id.trim()); const s = SEED_BY_ID.get(id.trim()); models.push(entry(id.trim(), s ? { label: s[1], blurb: s[2], contextWindow: s[3] } : {})); } };
  for (const id of Array.isArray(config.models) ? config.models : []) add(id);
  const saved = typeof config.defaultModel === 'string' && MODEL_RE.test(config.defaultModel) ? config.defaultModel : null;
  const settingsModel = saved || configuredModel();
  add(settingsModel);
  // Newest of each family is marked; the list is sorted newest first.
  const newest = new Map();
  for (const m of models) if (!newest.has(m.family) || m.version > newest.get(m.family).version) newest.set(m.family, m);
  for (const m of newest.values()) if (m.version) m.latest = true;
  models.sort((a, b) => b.version - a.version);
  // Without a configured model the CLI uses the one its list marks as default; with only the
  // seed that is not knowable here.
  const cliDefault = live ? live.find(m => m.isDefault) : null;
  const def = settingsModel || (cliDefault && cliDefault.id) || null;
  return { models, settingsModel, defaultModel: def ? { resolvedModel: def } : null, source: live && live.length ? 'cli' : 'seed' };
}

/** Does the model take the Fast service tier? Unknown ids: no. */
function hasFastTier(id, live) {
  const m = live && live.find(x => x.id === id);
  return m ? !!m.fast : !live && SEED_BY_ID.has(id);
}

module.exports = { listModels, configuredModel, readModels, fromModelList, hasFastTier, FAST_TIER, SEED, EFFORTS };
