'use strict';
// Plan-limit windows as each provider last reported them during a reply (a rate_limit_event, a
// Codex rate-limit snapshot...): state.rateLimits[providerId] = { windows, source, at }.
// Kept per provider so one provider's figures never replace another's. Claude Code's are also
// kept in state.rateLimit, where older versions (and its own account reset) look for them.

function all(store) {
  const st = store.state;
  if (!st.rateLimits || typeof st.rateLimits !== 'object' || Array.isArray(st.rateLimits)) st.rateLimits = {};
  return st.rateLimits;
}
/** Stores a provider's snapshot ({ windows, source }); returns the stored record. */
function setRateLimit(store, providerId, snap) {
  if (!providerId || !snap || !Array.isArray(snap.windows)) return null;
  const rec = { ...snap, at: Date.now() };
  all(store)[providerId] = rec;
  if (providerId === 'claude') store.state.rateLimit = rec;
  store.save();
  return rec;
}
/** A provider's last snapshot, or null. */
function getRateLimit(store, providerId) {
  const r = all(store)[providerId] || (providerId === 'claude' ? store.state.rateLimit : null);
  return r && Array.isArray(r.windows) ? r : null;
}
function clearRateLimit(store, providerId) {
  delete all(store)[providerId];
  if (providerId === 'claude') store.state.rateLimit = null;
}

module.exports = { setRateLimit, getRateLimit, clearRateLimit };
