'use strict';
// The Codex plan for GET /api/plan: how the account is billed, its plan, and its usage windows
// with "$ per 1%" worked out from the user's own history, as the Claude provider gives them
// (../claude/plan.js).
//
// Two requests to a short-lived app-server, neither a model call (source: app-server-protocol v2
// account.rs): account/read { refreshToken } -> { account: { type: "chatgpt", email, planType }
// | { type: "apiKey" } | ... | null, requiresOpenaiAuth }, and account/rateLimits/read (./limits.js).
// A ChatGPT sign-in is billed by the plan's windows; an API key (or a cloud provider) per token.
// The email is not kept or passed on.
//
// Calibration: a window says only a percentage. The API-priced cost (./prices.js) of every model
// call in the rollouts since the window started, divided by that percentage, is what 1% of it is
// worth. Use outside this machine's rollouts (ChatGPT, another computer, the cloud) is not
// counted, so the figure errs high, which is the safe direction for a warning.

const fs = require('fs');
const sessions = require('./sessions');
const limits = require('./limits');

const CACHE_MS = 2 * 60e3;
const MIN_PERCENT = 3; // whole percents: below a few, rounding swamps the ratio

// Per rollout: its priced calls, read again only when the file changes.
const fileIndex = new Map(); // file -> { mtimeMs, size, calls: [{ t, model, usd }] }
function callsOf(file) {
  let st; try { st = fs.statSync(file); } catch { fileIndex.delete(file); return []; }
  const hit = fileIndex.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.calls;
  const calls = [];
  try { sessions.usageOf(sessions.readRecords(file), (r, usd, model) => { const t = Date.parse(r.timestamp); if (usd != null && t) calls.push({ t, model: String(model || '').toLowerCase(), usd }); }); } catch {}
  fileIndex.set(file, { mtimeMs: st.mtimeMs, size: st.size, calls });
  return calls;
}
/** API-priced cost of the calls since `startMs`: all of them, or (scope) those of models whose id contains it. */
function spendSince(startMs, scope) {
  let usd = 0, replies = 0;
  for (const f of sessions.listSessionFiles()) {
    let m = 0; try { m = fs.statSync(f.file).mtimeMs; } catch { continue; }
    if (m < startMs) continue;
    for (const c of callsOf(f.file)) if (c.t >= startMs && (!scope || c.model.includes(scope))) { usd += c.usd; replies++; }
  }
  return { usd, replies };
}
function calibrate(windows) {
  for (const w of windows) {
    w.spentUsd = null; w.usdPerPercent = null;
    if (w.percent == null || !w.startedAt) continue;
    const sp = spendSince(w.startedAt, w.scopeMatch);
    w.spentUsd = sp.usd; w.replies = sp.replies;
    w.usdPerPercent = w.percent >= MIN_PERCENT && sp.usd > 0 ? sp.usd / w.percent : null;
  }
  return windows;
}

/** account/read's `account` -> { billing, subscriptionType }. */
function billingOf(account) {
  if (!account || typeof account !== 'object') return { billing: 'unknown', subscriptionType: null };
  if (account.type === 'chatgpt') return { billing: 'subscription', subscriptionType: typeof account.planType === 'string' && account.planType !== 'unknown' ? account.planType : null };
  return { billing: 'api', subscriptionType: null };
}

/**
 * @param {{ appServer: (fn:Function, o?:Object) => Promise<any>, store: { state:Object, save:() => void } }} o
 */
function createPlan({ appServer, store }) {
  let cache = { at: 0, data: null, pending: null }, gen = 0;
  const kept = () => { const s = store && store.state && store.state.codex; return s && s.plan && Array.isArray(s.plan.limits) ? s.plan : null; };

  async function load() {
    const mine = gen;
    let r = null;
    try {
      r = await appServer(async rpc => {
        const account = await rpc.request('account/read', { refreshToken: false }).catch(() => null);
        const rl = await rpc.request('account/rateLimits/read').catch(() => null);
        return { account, rl };
      }, { timeoutMs: 15000 });
    } catch {}
    const who = billingOf(r && r.account && r.account.account);
    let windows = r && r.rl ? limits.limitsOf(r.rl.rateLimits, r.rl.rateLimitsByLimitId, Date.now()) : [];
    // An older CLI, or one that does not answer: the newest figures a rollout holds.
    if (!windows.length) { try { const f = limits.fromRollouts(sessions.listSessionFiles); if (f) windows = f.limits; } catch {} }
    const data = { ...who, limits: calibrate(windows), at: Date.now() };
    if (mine !== gen) return data;
    if (windows.length && store && store.state) { (store.state.codex || (store.state.codex = {})).plan = data; if (store.save) store.save(); }
    else if (who.billing !== 'api' && kept()) return { ...kept(), stale: true }; // a failed read does not blank the sidebar
    return data;
  }

  /** Cached 2 minutes; the last good answer is kept in Prompter's state. Makes no model call. */
  async function plan(force) {
    if (!force && cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
    if (cache.pending) return cache.pending;
    const mine = gen, pending = load();
    cache.pending = pending;
    try { const data = await pending; if (mine === gen) cache = { at: Date.now(), data, pending: null }; return data; }
    catch { if (mine === gen) cache.pending = null; return kept() || { billing: 'unknown', subscriptionType: null, limits: [], at: null }; }
  }
  /** Signed in or out: the old account's windows are forgotten. */
  function reset() { gen++; cache = { at: 0, data: null, pending: null }; if (store && store.state && store.state.codex) delete store.state.codex.plan; }

  return { plan, reset };
}

module.exports = { createPlan, billingOf, calibrate, spendSince, MIN_PERCENT };
