// Pure helpers shared by the UI (app.js) and the unit tests: sidebar ordering and the
// conversation-cost chip's plan-limit share. No DOM access here.
'use strict';

var PLogic = (() => {
  // ---------------------------------------------------------------- sidebar order
  /**
   * Order `natural` (ids/keys in their default order) by a saved order. Items the saved order
   * doesn't know yet go first, keeping their natural order (new sessions by recency), except
   * those in `tail`, which go last (e.g. the Archived group). Saved entries no longer present
   * are skipped.
   */
  function mergeOrder(saved, natural, tail) {
    const have = new Set(natural), known = new Set(Array.isArray(saved) ? saved : []);
    const t = new Set(tail || []);
    const head = natural.filter(x => !known.has(x) && !t.has(x));
    const mid = (Array.isArray(saved) ? saved : []).filter((x, i, a) => have.has(x) && a.indexOf(x) === i);
    const end = natural.filter(x => !known.has(x) && t.has(x));
    return [...head, ...mid, ...end];
  }
  /** `list` with `item` moved to index `to` (counted in the list without the item); adds it if absent. */
  function moveTo(list, item, to) {
    const out = list.filter(x => x !== item);
    out.splice(Math.max(0, Math.min(to, out.length)), 0, item);
    return out;
  }
  /**
   * The order to save after a move: the visible order, plus saved entries that aren't visible
   * right now (an empty Pinned group, a folder whose sessions are archived) kept after them,
   * so their place isn't forgotten. Capped at `max` entries.
   */
  function nextSaved(visible, saved, max = 1000) {
    const v = new Set(visible);
    return [...visible, ...(Array.isArray(saved) ? saved : []).filter(x => !v.has(x))].slice(0, max);
  }

  // ---------------------------------------------------------------- plan-limit share
  /** Does a plan window count usage of this model? Scoped windows name a part of the model id. */
  function countsAgainst(limit, modelId) {
    if (!limit.scopeMatch) return true;
    return String(modelId || '').toLowerCase().split(/[^a-z0-9]+/).includes(limit.scopeMatch);
  }
  /**
   * Share of a plan window that `usdByModel` ({ modelId: API-priced USD }) used. Of the
   * calibrated windows, picks the one this usage moves the most (each window counts only the
   * models it applies to). null when there is no calibrated window or no cost.
   */
  function planShare(limits, usdByModel) {
    let best = null;
    for (const l of limits || []) {
      if (!l.usdPerPercent) continue;
      let usd = 0;
      for (const [m, v] of Object.entries(usdByModel || {})) if (v > 0 && countsAgainst(l, m)) usd += v;
      if (!(usd > 0)) continue;
      const pct = usd / l.usdPerPercent;
      if (!best || pct > best.pct) best = { pct, label: l.short || l.label, limit: l };
    }
    return best;
  }
  /** "0.034%", "<0.001%", "12.345%": three decimals, for the conversation-cost chip. */
  const fmtPct3 = x => !(x >= 0.001) ? '<0.001%' : x.toFixed(3) + '%';
  /** "$0.42", "$123.45". */
  const usd2 = n => '$' + (Number(n) || 0).toFixed(2);
  /**
   * Text and tooltip of the conversation-cost chip. mode: 'both' (% then $ in brackets), 'pct',
   * 'usd', 'off'. share: planShare() result or null (API billing, or still calibrating), in
   * which case it falls back to dollars.
   */
  function costChip({ mode = 'both', usd, share, billing }) {
    if (mode === 'off' || !(usd > 0)) return null;
    const api = 'What this conversation would cost with API billing';
    if (!share || mode === 'usd') {
      const calibrating = !share && billing !== 'api' && mode !== 'usd';
      return { text: usd2(usd), title: calibrating ? `${api}. Share of your plan limit: still calibrating (needs a few percent of use in a window).` : api };
    }
    const pct = fmtPct3(share.pct);
    const title = `≈${pct} of your ${share.label} limit; ${usd2(usd)} at API prices. Estimated from your own replies since the window started.`;
    return { text: mode === 'pct' ? pct : `${pct} (${usd2(usd)})`, title };
  }

  return { mergeOrder, moveTo, nextSaved, countsAgainst, planShare, fmtPct3, usd2, costChip };
})();
if (typeof module !== 'undefined') module.exports = PLogic;
