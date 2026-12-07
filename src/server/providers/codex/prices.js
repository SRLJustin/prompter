'use strict';
// API-equivalent prices of the models the Codex CLI runs, for the cost display. The CLI itself
// knows no prices (its catalog, codex-rs/models-manager/models.json, has none), and what the
// app-server could say (account/usage/read with a threadId: ThreadUsage.estimatedUsageUsdMicros)
// is a call to OpenAI's backend per session that only a ChatGPT sign-in may make, so the figure
// is worked out here from the token counts in the rollout, as the Claude provider does from its
// transcripts. A ChatGPT plan is not billed by these: it is what the same use costs on the API.
//
// USD per million tokens: [input, cached input, output]. Standard tier, prompts up to 272k tokens.
// Read from OpenAI's pricing page (developers.openai.com/api/docs/pricing) on 2026-12-08, through
// a page summary: check a figure against the page before relying on it. A model that is not
// listed is left unpriced (shown as such), never guessed.
const PRICES = {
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
};
// The same page: the Fast tier (the CLI's service tier "priority") is about twice Standard.
const FAST = 2;

/** { inputTokens, promptCacheReadTokens, outputTokens } per million for a model id, or null. */
function priceFor(model) {
  const id = String(model || '').toLowerCase();
  // A dated snapshot ("gpt-5.5-2026-04-23") is priced as its model.
  const p = PRICES[id] || PRICES[id.replace(/-\d{4}-\d{2}-\d{2}$/, '')];
  return p ? { inputTokens: p[0], promptCacheReadTokens: p[1], outputTokens: p[2] } : null;
}

/**
 * What one call (or a sum of calls) costs: `u` is { input, cached, output } with `input`
 * including the cached part, as the CLI counts it. Null for a model without a price.
 */
function costOf(model, u, fast) {
  const p = priceFor(model);
  if (!p || !u) return null;
  const cached = Math.min(Number(u.cached) || 0, Number(u.input) || 0), fresh = Math.max(0, (Number(u.input) || 0) - cached), out = Number(u.output) || 0;
  return (fresh * p.inputTokens + cached * p.promptCacheReadTokens + out * p.outputTokens) / 1e6 * (fast ? FAST : 1);
}

/** For the model picker: prices per million, with the Fast tier's when the model has one. */
function pricing(model, hasFast) {
  const p = priceFor(model);
  if (!p) return null;
  return { ...p, ...(hasFast ? { fast: { inputTokens: p.inputTokens * FAST, promptCacheReadTokens: p.promptCacheReadTokens * FAST, outputTokens: p.outputTokens * FAST } } : {}) };
}

module.exports = { PRICES, FAST, priceFor, costOf, pricing };
