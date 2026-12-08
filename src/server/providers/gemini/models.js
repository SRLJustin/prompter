'use strict';
// The model picker's list for the Gemini CLI.
//
// The account's own list comes with every chat turn: session/new and session/load answer with
// `models.availableModels` ([{ modelId, name, description? }], acp/acpUtils.ts buildAvailableModels:
// what the account has access to, preview models included or not). The bridge passes it on and the
// provider remembers it (state.gemini.models), so from the first turn on the picker shows that
// list. Until then, and for ids the CLI does not list, there is a seed: the ids in the CLI's
// packages/core/src/config/models.ts (v0.71, November 2026), plus the ids the user adds in
// Settings > Providers ("Extra model IDs"). An id that is in neither still works when typed in as
// an extra id. (`gemini models list -o json` exists on the CLI's main branch too, but an older
// CLI would read those words as a prompt and send it, so it is not run.)

const { MODEL_RE } = require('./args');
const { pricing } = require('./costs');
const { contextWindowOf } = require('./sessions');

const SEED = [
  // Aliases the CLI resolves itself; which model each one lands on depends on the account.
  { id: 'auto', label: 'Auto', family: 'alias', version: 1000, blurb: 'The CLI picks the model per request (its own default)' },
  { id: 'pro', label: 'Pro', family: 'alias', version: 999, blurb: 'Alias: the Pro model your account gets' },
  { id: 'flash', label: 'Flash', family: 'alias', version: 998, blurb: 'Alias: the Flash model your account gets' },
  { id: 'flash-lite', label: 'Flash-Lite', family: 'alias', version: 997, blurb: 'Alias: the Flash-Lite model your account gets' },
  { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro (preview)' },
  { id: 'gemini-3-pro-preview', label: 'Gemini 3 Pro (preview)' },
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', blurb: 'Rolling out; not on every account yet' },
  { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash' },
  { id: 'gemini-3-flash-preview', label: 'Gemini 3 Flash (preview)' },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite', blurb: 'Rolling out; not on every account yet' },
  { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash-Lite' },
];

const isValidModel = id => typeof id === 'string' && MODEL_RE.test(id);
const familyOf = id => (/flash-lite/.test(id) ? 'flash-lite' : /flash/.test(id) ? 'flash' : /pro/.test(id) ? 'pro' : /^gemma/.test(id) ? 'gemma' : 'other');
const versionOf = id => { const m = /-(\d+(?:\.\d+)?)(?=-|$)/.exec(id); return m ? Number(m[1]) : 0; };

/** What session/new reported, cleaned: [{ id, label, blurb }] (at most 100 valid ids). */
function fromAcp(list) {
  const out = [];
  for (const m of Array.isArray(list) ? list : []) {
    const id = m && typeof m.modelId === 'string' ? m.modelId.trim() : '';
    if (!isValidModel(id) || out.some(x => x.id === id) || out.length >= 100) continue;
    out.push({ id, label: typeof m.name === 'string' ? m.name.trim().slice(0, 80) : '', blurb: typeof m.description === 'string' ? m.description.trim().slice(0, 200) : '' });
  }
  return out;
}

/**
 * @param {{ defaultModel?: string, models?: string[] }} cfg  The provider's settings.
 * @param {{ id:string, label:string, blurb:string }[]} [reported]  The account's list from its last turn (fromAcp).
 */
function listModels(cfg, reported) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const rows = new Map();
  const seed = new Map(SEED.map(s => [s.id, s]));
  const row = s => { const price = pricing(s.id); return { aliases: [], family: familyOf(s.id), version: versionOf(s.id), blurb: '', contextWindow: contextWindowOf(s.id), ...(price ? { pricing: price } : {}), ...s }; };
  // The account's own list replaces the seed (the aliases stay: the CLI resolves them itself).
  const own = Array.isArray(reported) ? reported.filter(m => m && isValidModel(m.id)) : [];
  if (own.length) {
    for (const s of SEED) if (s.family === 'alias') rows.set(s.id, row(s));
    for (const m of own) rows.set(m.id, row({ ...(seed.get(m.id) || {}), id: m.id, label: m.label || (seed.get(m.id) || {}).label || m.id, ...(m.blurb ? { blurb: m.blurb } : {}), reported: true }));
  } else for (const s of SEED) rows.set(s.id, row(s));
  const settingsModel = isValidModel(c.defaultModel) ? c.defaultModel : null;
  for (const id of [...(Array.isArray(c.models) ? c.models : []), settingsModel]) {
    const v = typeof id === 'string' ? id.trim() : '';
    if (isValidModel(v) && !rows.has(v)) rows.set(v, row({ id: v, label: v, extra: true }));
  }
  const models = [...rows.values()].sort((a, b) => b.version - a.version || a.id.localeCompare(b.id));
  const latest = {};
  for (const r of models) if (r.family !== 'alias' && r.family !== 'other' && !latest[r.family]) latest[r.family] = r; // sorted newest first
  for (const r of Object.values(latest)) r.latest = true;
  // Without -m the CLI uses GEMINI_MODEL, then `model.name` from its settings, then "auto".
  // Prompter doesn't read that settings key, so this is the default as far as it can tell.
  const envModel = isValidModel(process.env.GEMINI_MODEL) ? process.env.GEMINI_MODEL : null;
  return { models, settingsModel, defaultModel: { resolvedModel: settingsModel || envModel || 'auto' } };
}

module.exports = { listModels, isValidModel, fromAcp, SEED };
