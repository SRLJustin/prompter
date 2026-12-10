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

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { claudeControl } = require('./control');
const { authStatus } = require('./auth');
const { listSessionFiles, readRecords, eachRecord } = require('./transcripts');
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
// The index is kept on disk too (<data dir>/plan-index.json), so a start does not read a week
// of transcripts again (several seconds, hundreds of megabytes) before the app answers anything:
// only files that changed since are read. It holds message ids, times and costs, no content, and
// is dropped when the price data changes.
let indexFile = null, indexLoaded = false, indexTimer = null, indexPrices = null;
const pricesKey = table => crypto.createHash('sha1').update(JSON.stringify(table)).digest('hex');
function loadIndex(table) {
  if (indexLoaded || !indexFile) return;
  indexLoaded = true; indexPrices = pricesKey(table);
  try {
    const j = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    if (!j || j.v !== 1 || j.prices !== indexPrices) return;
    for (const [f, e] of Object.entries(j.files)) if (!fileIndex.has(f)) fileIndex.set(f, { mtimeMs: e[0], size: e[1], replies: e[2].map(r => ({ id: r[0], t: r[1], fam: r[2], usd: r[3] })) });
  } catch {}
}
function saveIndexSoon() {
  if (!indexFile || indexTimer) return;
  indexTimer = setTimeout(() => {
    indexTimer = null;
    const cut = Date.now() - 9 * 864e5, files = {}; // no plan window is longer than a week
    for (const [f, e] of fileIndex) if (e.mtimeMs >= cut) files[f] = [e.mtimeMs, e.size, e.replies.map(r => [r.id, r.t, r.fam, r.usd])];
    const tmp = indexFile + '.tmp';
    fs.writeFile(tmp, JSON.stringify({ v: 1, prices: indexPrices, files }), { mode: 0o600 }, err => { if (!err) fs.rename(tmp, indexFile, () => {}); });
  }, 3000);
  if (indexTimer.unref) indexTimer.unref();
}
let lastRead = false; // whether the last repliesOf call had to read its file
function repliesOf(file, table) {
  lastRead = false;
  let st; try { st = fs.statSync(file); } catch { fileIndex.delete(file); return []; }
  const hit = fileIndex.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.replies;
  lastRead = true;
  let recs; try { recs = readRecords(file); } catch { return []; }
  // A reply is written once per content block with the same usage: count each message id once.
  const seen = new Map();
  for (const r of recs) if (isReply(r)) seen.set(r.message.id, r);
  return indexReplies(file, st, seen, table);
}
const isReply = r => r.type === 'assistant' && r.message && r.message.id && r.message.usage && r.message.model !== '<synthetic>';
/** repliesOf without stopping the app for a long transcript: read in pieces, assistant lines only. */
async function repliesOfAsync(file, table) {
  let st; try { st = await fs.promises.stat(file); } catch { fileIndex.delete(file); return []; }
  const hit = fileIndex.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.replies;
  const seen = new Map();
  try { await eachRecord(file, r => { if (isReply(r)) seen.set(r.message.id, r); }, { want: '"assistant"' }); } catch { return []; }
  return indexReplies(file, st, seen, table);
}
function indexReplies(file, st, seen, table) {
  const replies = [];
  for (const r of seen.values()) {
    const c = replyCost(r.message.model, r.message.usage, table);
    const t = Date.parse(r.timestamp);
    if (c && t) replies.push({ id: r.message.id, t, fam: famOf(r.message.model), usd: c.usd });
  }
  fileIndex.set(file, { mtimeMs: st.mtimeMs, size: st.size, replies });
  saveIndexSoon();
  return replies;
}

/** API-priced cost of local replies since startMs, by model family (main + subagent transcripts). */
function spendSince(startMs) {
  const it = spendSteps(startMs);
  let r = it.next();
  while (!r.done) r = it.next();
  return r.value;
}
/** The same without stopping the app: files are looked at and read without blocking (a start with many changed files, or several long chats at work, must not stall it). */
async function spendSinceAsync(startMs) {
  const table = priceTable(), byFam = {}, fsp = fs.promises;
  loadIndex(table);
  let total = 0, replies = 0;
  const files = [];
  for (const f of listSessionFiles()) {
    let st; try { st = await fsp.stat(f); } catch { continue; }
    if (st.mtimeMs < startMs) continue;
    files.push(f);
    const sub = path.join(path.dirname(f), path.basename(f, '.jsonl'), 'subagents');
    try { for (const x of await fsp.readdir(sub)) if (x.endsWith('.jsonl')) files.push(path.join(sub, x)); } catch {}
  }
  const ids = new Set();
  for (const f of files) {
    for (const r of await repliesOfAsync(f, table)) {
      if (r.t < startMs || ids.has(r.id)) continue;
      ids.add(r.id);
      byFam[r.fam] = (byFam[r.fam] || 0) + r.usd; total += r.usd; replies++;
    }
  }
  return { total, byFam, replies };
}
function* spendSteps(startMs) {
  const table = priceTable(), byFam = {};
  loadIndex(table);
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
    if (lastRead) yield;
  }
  return { total, byFam, replies };
}

function calibrate(limits) {
  const bySpan = new Map();
  for (const l of limits) if (l.startedAt && !bySpan.has(l.startedAt)) bySpan.set(l.startedAt, spendSince(l.startedAt));
  return applySpend(limits, bySpan);
}
async function calibrateAsync(limits) {
  const bySpan = new Map();
  for (const l of limits) if (l.startedAt && !bySpan.has(l.startedAt)) bySpan.set(l.startedAt, await spendSinceAsync(l.startedAt));
  return applySpend(limits, bySpan);
}
function applySpend(limits, bySpan) {
  for (const l of limits) {
    l.spentUsd = null; l.usdPerPercent = null;
    if (!l.startedAt) continue;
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
  let gen = 0; // bumped by reset(), so a load started for the old account can't land afterwards
  if (store.file) indexFile = path.join(path.dirname(store.file), 'plan-index.json');

  async function load() {
    const mine = gen;
    const [auth, ctl] = await Promise.all([authStatus(), claudeControl({ requests: [{ subtype: 'get_usage' }] })]);
    const a = auth && auth.json;
    const usage = (ctl && ctl.get_usage && !ctl.get_usage.error) ? ctl.get_usage : {};
    const limits = await calibrateAsync(fromGetUsage(usage.rate_limits));
    const data = {
      billing: billingMode(a),
      subscriptionType: (a && a.subscriptionType) || usage.subscription_type || null,
      limits, at: Date.now(),
    };
    if (mine !== gen) return data;
    if (limits.length) { store.state.planLimits = data; store.save(); }
    // A failed or timed-out control request shouldn't blank the sidebar: keep the last good answer.
    else if (data.billing === 'subscription' && store.state.planLimits) return { ...store.state.planLimits, stale: true };
    return data;
  }

  /** Plan windows with calibration. Cached 2 minutes; the last good answer is kept in state.json. */
  async function plan(force) {
    if (!force && cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
    if (cache.pending) return cache.pending;
    const mine = gen, pending = load();
    cache.pending = pending;
    try {
      const data = await pending;
      if (mine === gen) cache = { at: Date.now(), data, pending: null };
      return data;
    } catch {
      if (mine === gen) cache.pending = null;
      return store.state.planLimits || { billing: 'unknown', limits: [], at: null };
    }
  }

  /** The account changed (sign in / out): forget the old account's windows. */
  function reset() {
    gen++;
    cache = { at: 0, data: null, pending: null };
    delete store.state.planLimits;
    store.state.rateLimit = null; // the windows the last reply reported, also the old account's
    if (store.state.rateLimits && typeof store.state.rateLimits === 'object') delete store.state.rateLimits.claude;
    if (store.state.usage && typeof store.state.usage === 'object') delete store.state.usage.claude;
    store.save();
  }

  return { plan, reset };
}

module.exports = { createPlan, billingMode, spendSince, spendSinceAsync, calibrate, famOf, MIN_PERCENT };
