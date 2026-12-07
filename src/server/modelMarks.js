'use strict';
// "This model is not available to this account", for providers that keep no such record
// themselves (a provider with markModelUnavailable does): state.modelMarks[providerId][modelId] =
// { ok: false, at, error }. A reply failed on the model, so the picker marks it and falls back
// (POST /api/models/mark); the mark is put on the provider's model list as `status`, the shape
// the Claude provider's own access checks have. It lapses after a while: an account's models change.

const KEEP_MS = 12 * 3600e3;

function marksOf(store, providerId, make) {
  const st = store.state;
  if (!st.modelMarks || typeof st.modelMarks !== 'object' || Array.isArray(st.modelMarks)) { if (!make) return {}; st.modelMarks = {}; }
  if (!st.modelMarks[providerId] || typeof st.modelMarks[providerId] !== 'object') { if (!make) return {}; st.modelMarks[providerId] = {}; }
  return st.modelMarks[providerId];
}
function markModel(store, providerId, modelId, error) {
  const m = marksOf(store, providerId, true);
  m[modelId] = { ok: false, at: Date.now(), resolved: null, error: String(error || 'Reply failed: model not available').slice(0, 300) };
  for (const k of Object.keys(m).slice(0, Math.max(0, Object.keys(m).length - 200))) delete m[k];
  store.save();
}
/** A provider's model list ({ models: [...] }) with the marks still in force as `status`. */
function withMarks(store, providerId, list, now = Date.now()) {
  const m = marksOf(store, providerId, false);
  if (!list || !Array.isArray(list.models) || !Object.keys(m).length) return list;
  return { ...list, models: list.models.map(x => { const r = x && m[x.id]; return r && now - r.at < KEEP_MS && !x.status ? { ...x, status: r } : x; }) };
}

module.exports = { markModel, withMarks, KEEP_MS };
