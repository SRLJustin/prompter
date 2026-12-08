'use strict';
// API-equivalent cost of Gemini CLI replies, from the token counts the CLI writes with each of the
// model's messages (chatRecordingTypes.ts TokensSummary: input = promptTokenCount, which includes
// the cached part; output = candidatesTokenCount; cached; thoughts; tool = toolUsePromptTokenCount).
//
// Prices: USD per million tokens, paid tier, Standard, text input. Read on 2026-12-08 from
// https://aistudio.google.com/docs/pricing (ai.google.dev/gemini-api/docs/pricing redirects there),
// and read again that day in a second, separate pass: every figure below, the >200k tier and the
// 2027 Flash prices agreed (the page is read through a tool that hands back its text; it shows no
// "last updated" date). The page also has Batch, Flex and Priority prices; the CLI asks for none of them.
// Only models that page lists are priced; gemini-2.5-pro, gemini-2.5-flash, gemini-3.5-flash,
// gemini-3-pro-preview and the Gemma models were not on it that day (Gemma: "not available" on the
// paid tier), so their replies are counted as unpriced rather than guessed. Output prices include
// thinking tokens. `long` are the prices of a request whose prompt is above 200k tokens; `next` the
// prices from the day in `from` on (the page announces the Flash models' 2027 prices).
// A signed-in Google account pays a plan, not these: like the other CLIs' figures this is what the
// same tokens would cost on the API.

const { dayOf } = require('../../stats');

const FLASH_2027 = { from: '2027-01-01', in: 1.5, out: 7.5, cache: 0.15 };
const PRICES = {
  'gemini-4-carbon': { in: 4, out: 20, cache: 0.2 },
  'gemini-4-argon': { in: 4, out: 20, cache: 0.2 }, // deprecated: requests go to Carbon
  'gemini-4-neon': { in: 3, out: 15, cache: 0.15 },
  'gemini-4-hydrogen': { in: 1.5, out: 7.5, cache: 0.075 },
  'gemini-3.8-flash': { in: 0.75, out: 3.75, cache: 0.075, next: FLASH_2027 },
  'gemini-3.6-flash': { in: 0.75, out: 3.75, cache: 0.075, next: FLASH_2027 },
  'gemini-3.5-flash-lite': { in: 0.3, out: 2.5, cache: 0.03 },
  'gemini-3.1-pro-preview': { in: 2, out: 12, cache: 0.2, long: { above: 200000, in: 4, out: 18, cache: 0.4 } },
  'gemini-3.1-flash-lite': { in: 0.25, out: 1.5, cache: 0.025 },
  'gemini-3-flash-preview': { in: 0.5, out: 3, cache: 0.05 },
  'gemini-2.5-flash-lite': { in: 0.1, out: 0.4, cache: 0.01 },
};
// The same model under another id (packages/core/src/config/models.ts).
const SAME = { 'gemini-3.1-pro-preview-customtools': 'gemini-3.1-pro-preview' };

const n = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

/** The prices of `model` for a request of `promptTokens` made at `at` (ms), or null when unknown. */
function priceFor(model, { at = Date.now(), promptTokens = 0 } = {}) {
  const id = String(model || '').replace(/^models\//, '');
  let p = Object.hasOwn(PRICES, id) ? PRICES[id] : Object.hasOwn(SAME, id) ? PRICES[SAME[id]] : null;
  if (!p) return null;
  if (p.next && at >= Date.parse(p.next.from + 'T00:00:00Z')) p = { ...p, ...p.next };
  if (p.long && promptTokens > p.long.above) p = { ...p, ...p.long };
  return { in: p.in, out: p.out, cache: p.cache };
}

/**
 * One reply's cost. `t`: { input, output, cached, thoughts?, tool? } as the CLI records them.
 * @returns {{ usd:number, inp:number, out:number, cr:number, cw:number } | null}  null: no price known.
 */
function replyCost(model, t, at) {
  if (!t || typeof t !== 'object') return null;
  const cr = Math.min(n(t.cached), n(t.input)), inp = n(t.input) - cr + n(t.tool), out = n(t.output) + n(t.thoughts);
  const p = priceFor(model, { at: at || Date.now(), promptTokens: n(t.input) });
  if (!p) return null;
  return { usd: (inp * p.in + out * p.out + cr * p.cache) / 1e6, inp, out, cr, cw: 0 };
}

const blank = priced => ({ usd: 0, replies: 0, inp: 0, out: 0, cr: 0, cw: 0, priced });
function addRecords(messages, into, bucket) {
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== 'object' || m.type !== 'gemini' || !m.tokens || typeof m.tokens !== 'object') continue;
    const model = typeof m.model === 'string' && m.model ? m.model : 'gemini';
    const at = Date.parse(m.timestamp), c = replyCost(model, m.tokens, at);
    const t = m.tokens, cr = Math.min(n(t.cached), n(t.input));
    const fig = c || { usd: 0, inp: n(t.input) - cr + n(t.tool), out: n(t.output) + n(t.thoughts), cr, cw: 0 }; // tokens are counted with or without a price
    const dk = at ? dayOf(at) : '?', day = into.byDay[dk] || (into.byDay[dk] = {});
    for (const b of [into.byModel[model] || (into.byModel[model] = blank(!!c)), day[model] || (day[model] = blank(!!c))]) {
      b.replies++; b.usd += fig.usd; b.inp += fig.inp; b.out += fig.out; b.cr += fig.cr;
    }
    if (!c) { into.unpriced.add(model); continue; }
    into.total += c.usd; into[bucket] += c.usd;
    if (bucket === 'main' && typeof m.id === 'string') into.perReply[m.id] = c.usd;
  }
}

/**
 * A session's cost in the shape of providers/claude/costs.js.
 * @param {object[]} messages    The session's message records.
 * @param {object[][]} [subs]    The message records of each of its sub-agent sessions.
 */
function sessionCost(messages, subs = []) {
  const into = { total: 0, main: 0, subagents: 0, byModel: {}, byDay: {}, unpriced: new Set(), perReply: {} };
  addRecords(messages, into, 'main');
  for (const s of subs) addRecords(s, into, 'subagents');
  return { total: into.total, main: into.main, subagents: into.subagents, subagentFiles: subs.length, byModel: into.byModel, byDay: into.byDay, unpriced: [...into.unpriced], perReply: into.perReply };
}

/**
 * Today's prices of `model` as a model's `pricing` in the UI: per million tokens, with the prices
 * of a long request as `longPrompt` (the shape Claude Code's price list has them). Null: unknown.
 */
function pricing(model) {
  const id = String(model || '').replace(/^models\//, ''), raw = Object.hasOwn(PRICES, id) ? PRICES[id] : Object.hasOwn(SAME, id) ? PRICES[SAME[id]] : null;
  const p = priceFor(model);
  if (!p || !raw) return null;
  const shape = x => ({ inputTokens: x.in, outputTokens: x.out, promptCacheReadTokens: x.cache });
  const above = raw.long && raw.long.above, long = above ? priceFor(model, { promptTokens: above + 1 }) : null;
  return { ...shape(p), ...(long ? { longPrompt: { abovePromptTokens: above, ...shape(long) } } : {}) };
}

/** Today's price list by model id, for estimates in the lifetime stats (Provider.priceTable). */
function priceTable() {
  const out = {};
  for (const id of [...Object.keys(PRICES), ...Object.keys(SAME)]) { const p = priceFor(id); if (p) out[id] = { inputTokens: p.in, outputTokens: p.out, promptCacheReadTokens: p.cache }; }
  return out;
}

module.exports = { PRICES, priceFor, pricing, replyCost, sessionCost, priceTable };
