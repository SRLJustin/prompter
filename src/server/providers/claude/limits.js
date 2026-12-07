'use strict';
// Plan-limit windows, normalized to one shape for the UI:
//   { key, group, label, short, percent (0..100), resetsAt (ms), startedAt (ms), scopeModel, scopeMatch, active, severity }
//
// The CLI reports utilization on two different scales: `rate_limit_event` (per turn) gives a
// 0..1 fraction, `get_usage` (control request) gives integer percent 0..100. They also round
// differently (0.31 vs 32 at the same moment). Each source is converted here, at ingest, so
// nothing downstream ever has to guess the scale or mixes the two.

const WINDOW_MS = { weekly: 7 * 86400e3, session: 5 * 3600e3 };
const DOT = String.fromCharCode(0xB7); // middle dot; source files stay ASCII (see .githooks)
const isFive = k => /five|session/.test(String(k || ''));
const groupOf = (group, kind) => (group === 'weekly' || group === 'session') ? group : isFive(group) || isFive(kind) ? 'session' : 'weekly';
// Model family a scope names: display_name "Fable" or "Opus 4.5" -> "fable"/"opus"; an id
// "claude-fable-5" -> "fable". Matches plan.js famOf(), so scoped spend and the UI agree.
const scopeFamily = s => { const x = String(s).toLowerCase(); const m = x.match(/^claude-([a-z]+)-/) || x.match(/[a-z]+/); return m ? (m[1] || m[0]) : null; };
const toMs = v => v == null ? null : typeof v === 'number' ? (v > 1e12 ? v : v * 1000) : (Date.parse(v) || null);

function makeWindow({ key, group, percent, resetsAt, scopeModel = null, active = false, severity = null }) {
  const g = groupOf(group, key);
  const scope = scopeModel ? String(scopeModel) : null;
  return {
    key, group: g,
    label: (g === 'session' ? 'Session (5h)' : 'Weekly') + (scope ? ` ${DOT} ${scope}` : ''),
    // Used inside sentences: "~0.4% of your weekly Fable limit".
    short: (g === 'session' ? '5-hour' : 'weekly') + (scope ? ` ${scope}` : ''),
    percent: Math.max(0, Number(percent) || 0),
    resetsAt, startedAt: resetsAt ? resetsAt - WINDOW_MS[g] : null,
    scopeModel: scope,
    // Lower-case token a model id must contain to fall under this window ("fable" matches
    // claude-fable-5-2). The UI matches on it without knowing Claude's id format.
    scopeMatch: scope ? scopeFamily(scope) : null,
    active: !!active, severity,
  };
}

/** `get_usage.rate_limits` (integer percent) -> windows. Prefers the `limits[]` list, which includes model-scoped windows. */
function fromGetUsage(rl) {
  const out = [];
  if (!rl || typeof rl !== 'object') return out;
  if (Array.isArray(rl.limits) && rl.limits.length) {
    for (const l of rl.limits) {
      if (!l || l.percent == null) continue;
      const scope = l.scope && l.scope.model && (l.scope.model.display_name || l.scope.model.id);
      out.push(makeWindow({ key: scope ? `${l.kind}:${String(scope).toLowerCase()}` : l.kind, group: l.group || l.kind, percent: l.percent, resetsAt: toMs(l.resets_at), scopeModel: scope, active: l.is_active, severity: l.severity || null }));
    }
    return out;
  }
  // Older CLIs: named windows only. Unknown codename keys come back null and are skipped.
  for (const [k, v] of Object.entries(rl)) {
    if (!v || typeof v !== 'object' || v.utilization == null) continue;
    out.push(makeWindow({ key: k, group: k, percent: v.utilization, resetsAt: toMs(v.resets_at) }));
  }
  return out;
}

/** `rate_limit_event.rate_limit_info` (0..1 fractions) -> windows. */
function fromRateLimitEvent(info) {
  const out = [];
  if (!info || typeof info !== 'object') return out;
  const pct = u => Math.round(Number(u) * 100);
  const uw = info.unifiedWindows;
  if (uw && typeof uw === 'object') {
    for (const [k, v] of Object.entries(uw)) if (v && v.utilization != null) out.push(makeWindow({ key: k, group: k, percent: pct(v.utilization), resetsAt: toMs(v.resetsAt) }));
  } else if (info.utilization != null) {
    out.push(makeWindow({ key: info.rateLimitType || 'limit', group: info.rateLimitType, percent: pct(info.utilization), resetsAt: toMs(info.resetsAt) }));
  }
  return out;
}

/** The normalized record stored as state.rateLimit and sent to the UI. */
const snapshot = (windows, source) => windows.length ? { windows, source } : null;

module.exports = { fromGetUsage, fromRateLimitEvent, snapshot, scopeFamily, makeWindow, WINDOW_MS };
