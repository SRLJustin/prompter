'use strict';
// One plan-limit window in the shape the UI shows, for every provider that reports such windows:
//   { key, group, label, short, percent (0..100), resetsAt (ms), startedAt (ms), scopeModel, scopeMatch, active, severity }
// A provider converts its own figures to percent (0..100) and milliseconds before calling this.

const WINDOW_MS = { weekly: 7 * 86400e3, session: 5 * 3600e3 };
const DOT = String.fromCharCode(0xB7); // middle dot; source files stay ASCII (see .githooks)
const isFive = k => /five|session/.test(String(k || ''));
const groupOf = (group, kind) => (group === 'weekly' || group === 'session') ? group : isFive(group) || isFive(kind) ? 'session' : 'weekly';
const firstWord = s => { const m = String(s).toLowerCase().match(/[a-z]+/); return m ? m[0] : null; };

/**
 * `scopeModel`: the model a window is for, as shown ("Fable"). `scopeMatch`: the lower-case token
 * a model id must contain to fall under it; when left out, the first word of `scopeModel`.
 */
function makeWindow({ key, group, percent, resetsAt, scopeModel = null, scopeMatch, active = false, severity = null }) {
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
    // The UI matches a model id on it without knowing any provider's id format.
    scopeMatch: !scope ? null : scopeMatch !== undefined ? scopeMatch : firstWord(scope),
    active: !!active, severity,
  };
}

module.exports = { makeWindow, WINDOW_MS };
