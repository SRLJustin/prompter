'use strict';
// Plan usage and "% of your limit" calibration (GET /api/plan).
//
// The CLI reports subscription limits only as whole percentages (get_usage, no model call),
// never their size in dollars or tokens. To turn a reply's API-equivalent cost into "~X% of
// your limit", each window is calibrated from the user's own history: API-priced cost of every
// local reply since the window started, divided by the window's current percent. Model-scoped
// windows (e.g. weekly Fable) count only that model family, because the limit is not
// proportional to list price across models (measured ~15-20x apart on one account).
// Usage outside this machine's transcripts (claude.ai chat, other computers) isn't counted, so
// the estimate errs high, which is the safe direction for a warning.

const fs = require('fs');
const path = require('path');
const { claudeControl } = require('./control');
const { authStatus } = require('./auth');
const { listSessionFiles, readRecords } = require('./transcripts');
const { replyCost } = require('./costs');
const { priceTable } = require('./globalConfig');
const { fromGetUsage } = require('./limits');

const CACHE_MS = 2 * 60e3;
// Percent is whole numbers, so below a few percent the rounding error swamps the ratio.
const MIN_PERCENT = 3;

const famOf = id => (String(id || '').match(/^claude-([a-z]+)-/) || [])[1] || '';

/**
 * Billing mode from `claude auth status`. Only "claude.ai" logins on Anthropic's own API are
 * subscription-limited; API keys, Console logins and cloud providers (Bedrock, Vertex...) bill
 * per token. The exact strings for non-claude.ai logins vary, so match on "not claude.ai".
 */
function billingMode(auth) {
  if (!auth) return 'unknown';
  if (auth.apiProvider && auth.apiProvider !== 'firstParty') return 'api';
  if (auth.authMethod !== 'claude.ai') return 'api';
  return 'subscription';
}

// Per-transcript reply costs, re-read only when the file changes: { mtimeMs, replies: [{ t, fam, usd }] }.
const fileIndex = new Map();
function repliesOf(file, table) {
  let st; try { st = fs.statSync(file); } catch { fileIndex.delete(file); return []; }
  const hit = fileIndex.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.replies;
  let recs; try { recs = readRecords(file); } catch { return []; }
  // A reply is written once per content block with the same usage: count each message id once.
  const seen = new Map();
  for (const r of recs) if (r.type === 'assistant' && r.message && r.message.id && r.message.usage && r.message.model !== '<synthetic>') seen.set(r.message.id, r);
  const replies = [];
  for (const r of seen.values()) {
    const c = replyCost(r.message.model, r.message.usage, table);
    const t = Date.parse(r.timestamp);
    if (c && t) replies.push({ id: r.message.id, t, fam: famOf(r.message.model), usd: c.usd });
  }
  fileIndex.set(file, { mtimeMs: st.mtimeMs, size: st.size, replies });
  return replies;
}

/** API-priced cost of local replies since startMs, by model family (main + subagent transcripts). */
function spendSince(startMs) {
  const table = priceTable(), byFam = {};
  let total = 0, replies = 0;
  const files = [];
  for (const f of listSessionFiles()) {
    let st; try { st = fs.statSync(f); } catch { continue; }
    if (st.mtimeMs < startMs) continue;
    files.push(f);
    const sub = path.join(path.dirname(f), path.basename(f, '.jsonl'), 'subagents');
    try { for (const x of fs.readdirSync(sub)) if (x.endsWith('.jsonl')) files.push(path.join(sub, x)); } catch {}
  }
  // Forked/branched sessions copy earlier replies into a new transcript; count each reply once.
  const ids = new Set();
  for (const f of files) {
    for (const r of repliesOf(f, table)) {
      if (r.t < startMs || ids.has(r.id)) continue;
      ids.add(r.id);
      byFam[r.fam] = (byFam[r.fam] || 0) + r.usd; total += r.usd; replies++;
    }
  }
  return { total, byFam, replies };
}

function calibrate(limits) {
  const bySpan = new Map();
  for (const l of limits) {
    l.spentUsd = null; l.usdPerPercent = null;
    if (!l.startedAt) continue;
    if (!bySpan.has(l.startedAt)) bySpan.set(l.startedAt, spendSince(l.startedAt));
    const sp = bySpan.get(l.startedAt);
    l.spentUsd = l.scopeMatch ? (sp.byFam[l.scopeMatch] || 0) : sp.total;
    l.replies = sp.replies;
    l.usdPerPercent = l.percent >= MIN_PERCENT && l.spentUsd > 0 ? l.spentUsd / l.percent : null;
  }
  return limits;
}

/** @param {{ state: object, save: () => void }} store */
function createPlan(store) {
  let cache = { at: 0, data: null, pending: null };

  async function load() {
    const [auth, ctl] = await Promise.all([authStatus(), claudeControl({ requests: [{ subtype: 'get_usage' }] })]);
    const a = auth && auth.json;
    const usage = (ctl && ctl.get_usage && !ctl.get_usage.error) ? ctl.get_usage : {};
    const limits = calibrate(fromGetUsage(usage.rate_limits));
    const data = {
      billing: billingMode(a),
      subscriptionType: (a && a.subscriptionType) || usage.subscription_type || null,
      limits, at: Date.now(),
    };
    if (limits.length) { store.state.planLimits = data; store.save(); }
    // A failed or timed-out control request shouldn't blank the sidebar: keep the last good answer.
    else if (data.billing === 'subscription' && store.state.planLimits) return { ...store.state.planLimits, stale: true };
    return data;
  }

  /** Plan windows with calibration. Cached 2 minutes; the last good answer is kept in state.json. */
  async function plan(force) {
    if (!force && cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
    if (cache.pending) return cache.pending;
    cache.pending = load();
    try {
      const data = await cache.pending;
      cache = { at: Date.now(), data, pending: null };
      return data;
    } catch {
      cache.pending = null;
      return store.state.planLimits || { billing: 'unknown', limits: [], at: null };
    }
  }

  return { plan };
}

module.exports = { createPlan, billingMode, spendSince, calibrate, famOf, MIN_PERCENT };
