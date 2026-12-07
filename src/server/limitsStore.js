'use strict';
// Plan-limit windows as each provider last reported them during a reply (a rate_limit_event, a
// Codex rate-limit snapshot...): state.rateLimits[providerId] = { windows, source, at }.
// Kept per provider so one provider's figures never replace another's.
//
// Before there were several providers, the one provider's windows were kept in state.rateLimit.
// A state file from then is read once (LEGACY_OWNER) and the old slot emptied; nothing writes it.
const LEGACY_OWNER = 'claude'; // the only provider that existed when state.rateLimit was written

function all(store) {
  const st = store.state;
  if (!st.rateLimits || typeof st.rateLimits !== 'object' || Array.isArray(st.rateLimits)) st.rateLimits = {};
  if (st.rateLimit) {
    if (Array.isArray(st.rateLimit.windows) && !st.rateLimits[LEGACY_OWNER]) st.rateLimits[LEGACY_OWNER] = st.rateLimit;
    st.rateLimit = null;
  }
  return st.rateLimits;
}
/** Stores a provider's snapshot ({ windows, source }); returns the stored record. */
function setRateLimit(store, providerId, snap) {
  if (!providerId || !snap || !Array.isArray(snap.windows)) return null;
  const rec = { ...snap, at: Date.now() };
  all(store)[providerId] = rec;
  store.save();
  return rec;
}
/** A provider's last snapshot, or null. */
function getRateLimit(store, providerId) {
  const r = all(store)[providerId];
  return r && Array.isArray(r.windows) ? r : null;
}
function clearRateLimit(store, providerId) { delete all(store)[providerId]; }

module.exports = { setRateLimit, getRateLimit, clearRateLimit };
