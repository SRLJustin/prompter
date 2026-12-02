'use strict';
// The model picker list. Codex has no "list models" command, so this is seeded from the CLI's
// bundled catalog (codex-rs/models-manager/models.json, entries with visibility "list", read
// 2026-12) plus the ids the user added in Settings > Providers. The CLI refreshes its own catalog
// from the server, so newer models may exist: add them under "Extra model IDs".

const fs = require('fs');
const { configFile } = require('./paths');
const { MODEL_RE } = require('./args');

const SEED = [
  ['gpt-6.2-sol', 'GPT-6.2 Sol', 'Fast, go-to model for coding and everyday work.'],
  ['gpt-6.2-astra', 'GPT-6.2 Astra', 'Most capable model for complex coding and professional work.'],
  ['gpt-6.1-terra', 'GPT-6.1 Terra', 'Efficient model that excels at visual understanding and computer use.'],
  ['gpt-6.1-sol', 'GPT-6.1 Sol', 'Previous generation model for coding and everyday work.'],
  ['gpt-6-astra', 'GPT-6 Astra', 'Previous generation model for complex coding and professional work.'],
  ['gpt-6-sol', 'GPT-6 Sol', 'Legacy model for coding and everyday work.'],
  ['gpt-6-luna', 'GPT-6 Luna', 'Fast and affordable model for easier tasks.'],
  ['gpt-5.6-sol', 'GPT-5.6 Sol', 'Legacy model for coding and everyday work.'],
  ['gpt-5.6-terra', 'GPT-5.6 Terra', 'Legacy balanced model for agentic coding.'],
  ['gpt-5.6-luna', 'GPT-5.6 Luna', 'Legacy fast model for simpler tasks.'],
  ['gpt-5.5', 'GPT-5.5', 'Legacy coding model.'],
];

const versionOf = id => { const m = /(\d+(?:\.\d+)?)/.exec(id); return m ? Number(m[1]) : 0; };
// "gpt-6.2-sol" -> "sol"; ids without a tier name fall back to the part before the version.
const familyOf = id => { const m = /^[a-z]+-[\d.]+-([a-z]+)/i.exec(id); return (m ? m[1] : id.split(/[-\d]/)[0] || 'other').toLowerCase(); };
const entry = (id, label, blurb) => ({ id, label: label || id, aliases: [], family: familyOf(id), version: versionOf(id), ...(blurb ? { blurb } : {}) });

/** Top-level `model = "..."` of config.toml (only that key is read, with a regex; no TOML parser). */
function configuredModel() {
  let text; try { text = fs.readFileSync(configFile(), 'utf8'); } catch { return null; }
  const top = text.split(/^\s*\[/m)[0]; // keys before the first [table]
  const m = /^\s*model\s*=\s*(?:"([^"\\\n]*)"|'([^'\n]*)')\s*(?:#.*)?$/m.exec(top);
  const id = m ? (m[1] ?? m[2]) : null;
  return id && MODEL_RE.test(id) ? id : null;
}

function listModels(config) {
  const models = SEED.map(([id, label, blurb]) => entry(id, label, blurb));
  const have = new Set(models.map(m => m.id));
  const add = id => { if (typeof id === 'string' && MODEL_RE.test(id.trim()) && !have.has(id.trim())) { have.add(id.trim()); models.push(entry(id.trim())); } };
  for (const id of Array.isArray(config.models) ? config.models : []) add(id);
  const saved = typeof config.defaultModel === 'string' && MODEL_RE.test(config.defaultModel) ? config.defaultModel : null;
  const settingsModel = saved || configuredModel();
  add(settingsModel);
  // Newest of each family is marked; the list is sorted newest first.
  const newest = new Map();
  for (const m of models) if (!newest.has(m.family) || m.version > newest.get(m.family).version) newest.set(m.family, m);
  for (const m of newest.values()) if (m.version) m.latest = true;
  models.sort((a, b) => b.version - a.version);
  // Without a configured model the CLI picks its own default (from the server); not knowable here.
  return { models, settingsModel, defaultModel: settingsModel ? { resolvedModel: settingsModel } : null };
}

module.exports = { listModels, configuredModel, SEED };
