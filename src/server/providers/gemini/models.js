'use strict';
// The model picker's list for the Gemini CLI.
//
// The CLI has no machine-readable model listing that works signed out, so the list is seeded with
// the ids in its packages/core/src/config/models.ts (v0.71, November 2026) plus the ids the user
// adds in Settings > Providers ("Extra model IDs"). Which of them an account can actually use
// depends on its plan and on Google's rollouts; nothing here checks that. Update SEED when the
// CLI's list changes: an id missing here still works when typed in as an extra id.

const { MODEL_RE } = require('./args');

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

/** @param {{ defaultModel?: string, models?: string[] }} cfg  The provider's settings. */
function listModels(cfg) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const rows = new Map();
  for (const s of SEED) rows.set(s.id, { aliases: [], family: familyOf(s.id), version: versionOf(s.id), blurb: '', ...s });
  const settingsModel = isValidModel(c.defaultModel) ? c.defaultModel : null;
  for (const id of [...(Array.isArray(c.models) ? c.models : []), settingsModel]) {
    const v = typeof id === 'string' ? id.trim() : '';
    if (isValidModel(v) && !rows.has(v)) rows.set(v, { id: v, label: v, aliases: [], family: familyOf(v), version: versionOf(v), blurb: '', extra: true });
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

module.exports = { listModels, isValidModel, SEED };
