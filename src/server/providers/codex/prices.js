'use strict';
// API-equivalent prices of the models the Codex CLI runs, for the cost display. The CLI itself
// knows no prices (its catalog, codex-rs/models-manager/models.json, has none), and what the
// app-server could say (account/usage/read with a threadId: ThreadUsage.estimatedUsageUsdMicros)
// is a call to OpenAI's backend per session that only a ChatGPT sign-in may make, so the figure
// is worked out here from the token counts in the rollout, as the Claude provider does from its
// transcripts. A ChatGPT plan is not billed by these: it is what the same use costs on the API.
//
// USD per million tokens: [input, cached input, output]. Standard tier, prompts up to 272k tokens.
// From OpenAI's pricing page, https://developers.openai.com/api/docs/pricing, read on 2026-12-08
// (gpt-6.3-astra on 2026-12-12).
// The page is read through a tool that hands back its text: every Standard figure below was read
// in two separate passes that day and agreed; the Fast and long-context figures in one pass (two
// reads of the same copy). Check a figure against the page before relying on it. A model that is
// not listed is left unpriced (shown as such), never guessed.
const PRICES = {
  'gpt-6.3-astra': [8, 0.4, 40],
  'gpt-6.2-astra': [8, 0.4, 40],
  'gpt-6.2-sol': [2, 0.1, 10],
  'gpt-6.1-sol': [2, 0.1, 10],
  'gpt-6.1-terra': [1, 0.05, 5],
  'gpt-6-astra': [10, 1, 50],
  'gpt-6-sol': [2, 0.2, 10],
  'gpt-6-luna': [0.1, 0.01, 0.5],
  'gpt-5.6-sol': [5, 0.5, 30],
  'gpt-5.6-terra': [2, 0.2, 12],
  'gpt-5.6-luna': [0.2, 0.02, 1.2],
  'gpt-5.5': [5, 0.5, 30],
  'gpt-5.4': [2.5, 0.25, 15],
  'gpt-5.4-mini': [0.75, 0.075, 4.5],
  'gpt-5.4-nano': [0.2, 0.02, 1.25],
  'gpt-5.3-codex': [1.75, 0.175, 14],
  'gpt-5.2': [1.75, 0.175, 14],
  'gpt-5.1': [1.25, 0.125, 10],
  'gpt-5': [1.25, 0.125, 10],
  'gpt-5-mini': [0.25, 0.025, 2],
  'gpt-5-nano': [0.05, 0.005, 0.4],
  // The page has no cached-input price for the pro models (a dash): cached input at the input price.
  'gpt-5.5-pro': [30, 30, 180],
  'gpt-5.4-pro': [30, 30, 180],
  'gpt-5.2-pro': [21, 21, 168],
  'gpt-5-pro': [15, 15, 120],
};
// The Fast tier (the CLI's service tier "priority"; the page: "Priority processing was renamed
// Fast mode on July 30, 2026"). Twice Standard for every model the page lists it for, except:
const FAST = 2;
const FAST_PRICES = { 'gpt-5.5': [12.5, 1.25, 75], 'gpt-5-mini': [0.45, 0.045, 3.6] };
// A request with more than 272k input tokens ("Long context: >272K input tokens") costs twice the
// input and cached input and 1.5 times the output, for the models the page gives long-context
// prices for. With Fast the page shows them for the GPT-6 and GPT-5.6 models only.
const LONG_ABOVE = 272000, LONG = [2, 2, 1.5];
const HAS_LONG = /^gpt-(6|5\.6)(\.|-)|^gpt-5\.[45](-pro)?$/;
const HAS_FAST_LONG = /^gpt-(6|5\.6)(\.|-)/;

const baseId = model => { const id = String(model || '').toLowerCase(); return Object.hasOwn(PRICES, id) ? id : id.replace(/-\d{4}-\d{2}-\d{2}$/, ''); };

/**
 * { inputTokens, promptCacheReadTokens, outputTokens } per million for a model id, or null.
 * `o.fast`: the Fast tier's; `o.inputTokens`: the size of the one request, for the long-context price.
 */
function priceFor(model, o = {}) {
  // A dated snapshot ("gpt-5.5-2026-04-23") is priced as its model.
  const id = baseId(model);
  let p = Object.hasOwn(PRICES, id) ? PRICES[id] : null;
  if (!p) return null;
  if (o.fast) p = FAST_PRICES[id] || p.map(x => x * FAST);
  if (Number(o.inputTokens) > LONG_ABOVE && (o.fast ? HAS_FAST_LONG : HAS_LONG).test(id)) p = p.map((x, i) => x * LONG[i]);
  return { inputTokens: p[0], promptCacheReadTokens: p[1], outputTokens: p[2] };
}

/**
 * What one call costs: `u` is { input, cached, output } with `input` including the cached part,
 * as the CLI counts it. Null for a model without a price. A sum of calls is priced as one request
 * of that size, so pass calls one at a time where the long-context price matters.
 */
function costOf(model, u, fast) {
  if (!u) return null;
  const p = priceFor(model, { fast: !!fast, inputTokens: Number(u.input) || 0 });
  if (!p) return null;
  const cached = Math.min(Number(u.cached) || 0, Number(u.input) || 0), fresh = Math.max(0, (Number(u.input) || 0) - cached), out = Number(u.output) || 0;
  return (fresh * p.inputTokens + cached * p.promptCacheReadTokens + out * p.outputTokens) / 1e6;
}

/** For the model picker: prices per million, with the Fast tier's when the model has one. */
function pricing(model, hasFast) {
  const p = priceFor(model);
  if (!p) return null;
  // The prices of a long request, in the shape Claude Code's price list has them (longPrompt).
  const long = priceFor(model, { inputTokens: LONG_ABOVE + 1 });
  return { ...p, ...(long.inputTokens !== p.inputTokens ? { longPrompt: { abovePromptTokens: LONG_ABOVE, ...long } } : {}), ...(hasFast ? { fast: priceFor(model, { fast: true }) } : {}) };
}

/** The Standard price list by model id, for estimates in the lifetime stats (Provider.priceTable). */
function priceTable() {
  return Object.fromEntries(Object.entries(PRICES).map(([id, p]) => [id, { inputTokens: p[0], promptCacheReadTokens: p[1], outputTokens: p[2] }]));
}

module.exports = { PRICES, FAST, FAST_PRICES, LONG_ABOVE, priceFor, costOf, pricing, priceTable };
