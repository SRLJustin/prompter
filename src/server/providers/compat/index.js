'use strict';
// API providers: any service or local server that speaks OpenAI-compatible chat completions
// (OpenAI, DeepSeek, Ollama, OpenRouter, Venice, Groq, Mistral, xAI, Google AI Studio, LM Studio, and
// endpoints the user adds). These have no agent CLI of their own, so the agent is Prompter's
// built-in one (src/server/agent): one process per turn, with its own file and shell tools and
// its transcripts in <dataDir>/sessions/<providerId>.
//
// One implementation, one provider instance per preset below or per user-added endpoint. The API
// key is the user's own, typed into Settings > Providers (stored by ../config.js) or taken from an
// environment variable; it is sent only to that provider's base URL.

const fs = require('fs');
const os = require('os');
const path = require('path');
const sessions = require('../../agent/sessions');
const { MODES } = require('../../agent/tools');
const { listModels: fetchModels, streamChat, getJson, replyUsd } = require('../../agent/chat');
const { MAX_STEPS, folderRules, removeFolderRule } = require('../../agent/turn');
const { cleanTitle, TITLE_PROMPT } = require('../title');
const { exportMarkdown } = require('../exportMarkdown');
const { cleanEnv, bridgeInputLine, bridgeModeLine, bridgeRetractLine } = require('../cli');
const { checkBaseUrl } = require('../config');
const instructionSets = require('../../instructions');

const MODEL_RE = /^[A-Za-z0-9][\w.:\/@+-]{0,199}$/;
const EFFORTS = ['low', 'medium', 'high'];
const NOT_CHAT = /embed|whisper|tts|dall-e|moderation|transcri|image|audio|realtime|rerank|speech|babbage|davinci|guard|sora|veo|imagen|aqa/i;
const MODELS_TTL_MS = 5 * 60 * 1000;
const BALANCE_TTL_MS = 60 * 1000;

// What is left on the account, for the services that say so with an ordinary API key: where to
// ask (`urls`, from the base URL; the first that answers is used) and how to read the answer into
// [{ label, amount, currency }]. Chosen by a preset's `balance`, or for an endpoint the user added,
// by its host (balanceFor). Checked against each service's API reference (December 2026).
const num = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const originOf = base => { try { return new URL(base).origin; } catch { return ''; } };
const BALANCES = {
  venice: { urls: b => [b + '/api_keys/rate_limits'], read: j => [['USD', 'USD', 'USD'], ['DIEM', 'DIEM', 'DIEM'], ['BUNDLED_CREDITS', 'Credits', 'USD']].map(([k, label, currency]) => ({ label, amount: num(((j.data || {}).balances || {})[k]), currency })).filter(b => b.amount) },
  deepseek: { urls: b => [b + '/user/balance'], read: j => (Array.isArray(j.balance_infos) ? j.balance_infos : []).map(b => ({ label: 'Balance', amount: num(b.total_balance), currency: String(b.currency || 'USD') })) },
  // /credits (the account's credits) takes a management key only; with an ordinary key, /key says
  // what is left of that key's own limit (null: no limit, nothing to show).
  openrouter: { urls: b => [b + '/credits', b + '/key'], read: (j, url) => /\/key$/.test(url)
    ? [{ label: 'Key limit', amount: num((j.data || {}).limit_remaining), currency: 'USD' }]
    : [{ label: 'Credits', amount: num((j.data || {}).total_credits) == null ? null : num(j.data.total_credits) - (num(j.data.total_usage) || 0), currency: 'USD' }] },
  // Moonshot (Kimi): USD at api.moonshot.ai, CNY at api.moonshot.cn.
  moonshot: { urls: b => [originOf(b) + '/v1/users/me/balance'], read: (j, url) => [{ label: 'Balance', amount: num((j.data || {}).available_balance), currency: /\.cn\//.test(url) ? 'CNY' : 'USD' }] },
  // SiliconFlow: the reference names no currency; the .cn platform bills in CNY.
  siliconflow: { urls: b => [originOf(b) + '/v1/user/info'], read: (j, url) => [{ label: 'Balance', amount: num((j.data || {}).totalBalance), currency: /\.cn\//.test(url) ? 'CNY' : '' }] },
  // Novita: amounts in 1/10000 USD.
  novita: { urls: b => [originOf(b) + '/openapi/v1/billing/balance/detail'], read: j => [{ label: 'Balance', amount: num(j.availableBalance) == null ? null : num(j.availableBalance) / 10000, currency: 'USD' }] },
};
const BALANCE_HOSTS = [[/(^|\.)deepseek\.com$/, 'deepseek'], [/(^|\.)openrouter\.ai$/, 'openrouter'], [/(^|\.)venice\.ai$/, 'venice'], [/^api\.moonshot\.(ai|cn)$/, 'moonshot'], [/^api\.siliconflow\.(com|cn)$/, 'siliconflow'], [/^api\.novita\.ai$/, 'novita']];
// What an admin or management key reads that an ordinary API key can't: the account's balance,
// spend and spending limits. Optional, per preset (`admin`), from Settings > Providers; stored
// like the API key (config.js, slot 'admin'). Each reader gets the admin key, the ordinary key
// (or null) and the base URL, and returns limits: plan-like windows ({ label, percent, resetsAt })
// for a spending limit, balances ({ label, amount, currency }), and spend ({ spent: true, period }).
// Checked against each service's API reference (December 2026); where the reference leaves the
// unit or sign open, the reading here is noted.
const DAY = 86400e3;
const monthStart = (t = Date.now()) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };
const nextMonth = (t = Date.now()) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); };
/** A spending limit as a window: what is used of it, in percent. */
const limitWindow = (key, label, used, amount, resetsAt, startedAt) => ({ key, group: 'other', label, short: label.toLowerCase(), percent: Math.max(0, (used / amount) * 100), resetsAt: resetsAt || null, startedAt: startedAt || null, scopeModel: null, scopeMatch: null, active: false, severity: null });
const PERIOD = { minute: 'Per-minute', hour: 'Hourly', day: 'Daily', week: 'Weekly', month: 'Monthly', year: 'Yearly' };
const ADMIN = {
  // OpenAI: no balance in any API; the organization's costs (whole dollars as numbers, per UTC day)
  // and its monthly spend limit (cents), when one is set.
  openai: {
    label: 'Admin key', placeholder: 'sk-admin-...', url: 'https://platform.openai.com/settings/organization/admin-keys',
    help: 'Shows monthly spend and limit. Only reads costs.',
    async read(admin, _key, base) {
      const origin = originOf(base) || 'https://api.openai.com', from = monthStart();
      let usd = 0, page = null;
      for (let n = 0; n < 6; n++) {
        const q = new URLSearchParams({ start_time: String(Math.floor(from / 1000)), bucket_width: '1d', limit: '31' });
        if (page) q.set('page', page);
        const j = await getJson({ url: `${origin}/v1/organization/costs?${q}`, apiKey: admin });
        for (const b of Array.isArray(j.data) ? j.data : []) for (const r of Array.isArray(b.results) ? b.results : []) usd += num(r.amount && r.amount.value) || 0;
        if (!j.has_more || !j.next_page) break;
        page = j.next_page;
      }
      const out = [];
      let lim = null; try { lim = await getJson({ url: `${origin}/v1/organization/spend_limit`, apiKey: admin }); } catch {} // none set: an error
      const cap = lim && num(lim.threshold_amount) ? num(lim.threshold_amount) / 100 : null;
      if (cap) out.push(limitWindow('openai:month', 'Monthly limit', usd, cap, nextMonth(), from));
      out.push({ label: 'This month', spent: true, period: 'month', amount: Math.round(usd * 100) / 100, currency: 'USD', account: true });
      return out;
    },
  },
  // xAI: the team's prepaid balance, through the Management API. The team comes from the ordinary
  // key (/v1/api-key), else from the management key itself. Amounts are cents as strings; a purchase
  // counts negative, spend positive, so a negative total is credit left (read from the reference's
  // sign rules and example).
  xai: {
    label: 'Management key', placeholder: 'Management API key', url: 'https://console.x.ai/team/default/management-keys',
    help: 'Shows prepaid balance. Needs billing read access.',
    async read(admin, key, base, mgmt = 'https://management-api.x.ai') {
      let team = null;
      if (key) { try { team = (await getJson({ url: `${originOf(base) || 'https://api.x.ai'}/v1/api-key`, apiKey: key })).team_id || null; } catch {} }
      if (!team) { const v = await getJson({ url: `${mgmt}/auth/management-keys/validation`, apiKey: admin }); team = v.scope === 'SCOPE_TEAM' ? v.scopeId : v.teamId || null; }
      if (!team || !/^[\w-]{1,80}$/.test(team)) return [];
      const b = await getJson({ url: `${mgmt}/v1/billing/teams/${team}/prepaid/balance`, apiKey: admin });
      const cents = num(b && b.total && b.total.val);
      return cents == null ? [] : [{ label: 'Prepaid', amount: -cents / 100, currency: 'USD' }];
    },
  },
  // Mistral (Enterprise plans): spending limits with what is used of them, in whole currency units.
  // The reference names both x-api-key and Bearer for admin keys: x-api-key first.
  mistral: {
    label: 'Admin key', placeholder: 'Admin API key', url: 'https://admin.mistral.ai/',
    help: 'Shows spending limits. Enterprise plans only.',
    async read(admin, _key, base) {
      const url = `${originOf(base) || 'https://api.mistral.ai'}/v1/admin/spending-limits?page_size=50`;
      let j;
      try { j = await getJson({ url, apiKey: null, extraHeaders: { 'x-api-key': admin } }); }
      catch (e) { if (e.status !== 401 && e.status !== 403) throw e; j = await getJson({ url, apiKey: admin }); }
      const out = [];
      for (const l of Array.isArray(j.limits) ? j.limits : []) {
        const amount = num(l.amount), used = num(l.used);
        if (!amount || used == null) continue; // null: an exemption, no limit
        const scope = l.scope && l.scope !== 'org' ? ` (${String(l.scope).replace(/_/g, ' ')})` : '';
        out.push(limitWindow(`mistral:${l.id}`, `${PERIOD[l.period] || 'Spending'} limit${scope}`, used, amount, Date.parse(l.resets_at) || null, null));
        out[out.length - 1].currency = String(l.currency || '');
      }
      return out.slice(0, 4);
    },
  },
  // OpenRouter: the account's credits, which /credits gives a management key only.
  openrouter: {
    label: 'Management key', placeholder: 'Management API key', url: 'https://openrouter.ai/settings/management-keys',
    help: 'Shows account credits.',
    async read(admin, _key, base) {
      const j = await getJson({ url: `${base}/credits`, apiKey: admin, extraHeaders: { 'HTTP-Referer': 'https://github.com/roe69/prompter', 'X-Title': 'Prompter' } });
      return BALANCES.openrouter.read(j || {}, `${base}/credits`);
    },
  },
};

/** The BALANCES entry for a preset (its `balance`) or, failing that, for the endpoint's host. */
function balanceFor(def, base) {
  if (def.balance && BALANCES[def.balance]) return BALANCES[def.balance];
  let host = ''; try { host = new URL(base).hostname; } catch {}
  const hit = BALANCE_HOSTS.find(([re]) => re.test(host));
  return hit ? BALANCES[hit[1]] : null;
}

// Prices of services whose model list does not state them, in USD per million tokens, as a
// function of the model and the time of the reply. DeepSeek: its pricing page (December 2026);
// off-peak is half the peak price, peak being 01:00-04:00 and 06:00-10:00 UTC on weekdays (its
// Chinese public holidays, off-peak too, are not known here). Retired names bill as Flash.
const DEEPSEEK_PEAK = { 'deepseek-flash': [0.3, 0.006, 1.2], 'deepseek-v4-flash': [0.3, 0.006, 1.2], 'deepseek-v4-flash-vision-exp': [0.3, 0.006, 1.2], 'deepseek-v4-pro': [1.32, 0.044, 3.96] };
// The other tables: each from the vendor's own pricing page as read on 2026-12-08, [input, cached
// input, output] per million tokens (null: the page states none, so cached input counts as
// input). A model that is not listed stays unpriced; nothing here is from memory.
const price3 = a => (a ? { inputTokens: a[0], ...(a[1] != null ? { promptCacheReadTokens: a[1] } : {}), outputTokens: a[2] } : null);
// A model ID as the tables have it: lower case, without Google's "models/" and without a date at the end ("gpt-5.1-2025-11-13").
const priceKey = id => String(id).toLowerCase().replace(/^models\//, '').replace(/-\d{4}-\d{2}-\d{2}$/, '');
// OpenAI: https://developers.openai.com/api/docs/pricing ("Prices per 1M tokens", short context).
// [standard, fast, flex]: Fast (service_tier "priority", renamed Fast mode on 2026-07-30) and Flex
// have prices of their own, and a reply is priced by the tier its response names. Prompts over
// 272K tokens have long-context prices, which are not in this table: such a reply stays unpriced.
const OPENAI = {
  'gpt-6.3-astra': [[8, 0.4, 40], [16, 0.8, 80]], 'gpt-6.2-astra': [[8, 0.4, 40], [16, 0.8, 80]], 'gpt-6.2-sol': [[2, 0.1, 10], [4, 0.2, 20]],
  'gpt-6-astra': [[10, 1, 50], [20, 2, 100], [5, 0.5, 25]], 'gpt-6.1-sol': [[2, 0.1, 10], [4, 0.2, 20], [1, 0.05, 5]], 'gpt-6.1-terra': [[1, 0.05, 5], [2, 0.1, 10], [0.5, 0.025, 2.5]],
  'gpt-6-luna': [[0.1, 0.01, 0.5], [0.2, 0.02, 1], [0.05, 0.005, 0.25]], 'gpt-6-sol': [[2, 0.2, 10], [4, 0.4, 20], [1, 0.1, 5]],
  'gpt-5.6-sol': [[5, 0.5, 30], [10, 1, 60], [2.5, 0.25, 15]], 'gpt-5.6-terra': [[2, 0.2, 12], [4, 0.4, 24], [1, 0.1, 6]], 'gpt-5.6-luna': [[0.2, 0.02, 1.2], [0.4, 0.04, 2.4], [0.1, 0.01, 0.6]],
  'gpt-5.5': [[5, 0.5, 30], [12.5, 1.25, 75], [2.5, 0.25, 15]], 'gpt-5.5-pro': [[30, null, 180], null, [15, null, 90]],
  'gpt-5.4': [[2.5, 0.25, 15], [5, 0.5, 30], [1.25, 0.13, 7.5]], 'gpt-5.4-pro': [[30, null, 180], null, [15, null, 90]],
  'gpt-5.4-mini': [[0.75, 0.075, 4.5], [1.5, 0.15, 9], [0.375, 0.0375, 2.25]], 'gpt-5.4-nano': [[0.2, 0.02, 1.25], null, [0.1, 0.01, 0.625]],
  'gpt-5.2': [[1.75, 0.175, 14], [3.5, 0.35, 28], [0.875, 0.0875, 7]], 'gpt-5.2-pro': [[21, null, 168]],
  'gpt-5.1': [[1.25, 0.125, 10], [2.5, 0.25, 20], [0.625, 0.0625, 5]], 'gpt-5': [[1.25, 0.125, 10], [2.5, 0.25, 20], [0.625, 0.0625, 5]],
  'gpt-5-mini': [[0.25, 0.025, 2], [0.45, 0.045, 3.6], [0.125, 0.0125, 1]], 'gpt-5-nano': [[0.05, 0.005, 0.4], null, [0.025, 0.0025, 0.2]], 'gpt-5-pro': [[15, null, 120]],
  'gpt-5-search-api': [[1.25, 0.125, 10]],
  'gpt-4.1': [[2, 0.5, 8], [3.5, 0.875, 14]], 'gpt-4.1-mini': [[0.4, 0.1, 1.6], [0.7, 0.175, 2.8]], 'gpt-4o': [[2.5, 1.25, 10], [4.25, 2.125, 17]], 'gpt-4o-mini': [[0.15, 0.075, 0.6], [0.25, 0.125, 1]],
  'o3-pro': [[20, null, 80]], o3: [[2, 0.5, 8], [3.5, 0.875, 14], [1, 0.25, 4]],
};
// xAI: https://docs.grok.com/docs/models (where docs.x.ai now leads). [under 200k prompt tokens,
// from 200k on]: a request whose prompt reaches 200k is billed at the higher rate for all its tokens.
const XAI = {
  'grok-4.7': [[2, 0.5, 6], [4, 1, 12]], 'grok-4.6': [[2, 0.5, 6], [4, 1, 12]], 'grok-4.5': [[2, 0.3, 6], [4, 0.6, 12]], 'grok-4.3': [[1.25, 0.2, 2.5], [2.5, 0.4, 5]],
  'grok-4.20-0309-reasoning': [[1.25, 0.2, 2.5], [2.5, 0.4, 5]], 'grok-4.20-0309-non-reasoning': [[1.25, 0.2, 2.5], [2.5, 0.4, 5]], 'grok-4.20-multi-agent-0309': [[1.25, 0.2, 2.5], [2.5, 0.4, 5]],
};
// Mistral: https://docs.mistral.ai/models/mistral-large-4-0 (Mistral Large 4 and its alias). Its
// pricing page's tables could not be read, so its other models are not here.
const MISTRAL = { 'mistral-large-4-0': [0.7, 0.07, 2.1], 'mistral-large': [0.7, 0.07, 2.1] };
// Groq: https://console.groq.com/docs/models ("PRICE PER 1M TOKENS"); cached input is half price
// for the models its prompt-caching page names (https://console.groq.com/docs/prompt-caching).
const GROQ = { 'openai/gpt-oss-120b': [0.33, 0.165, 0.71], 'openai/gpt-oss-20b': [0.17, 0.085, 0.36], 'openai/gpt-oss-safeguard-20b': [0.17, 0.085, 0.36], 'qwen/qwen3.8-27b': [0.8, null, 4] };
// Google AI Studio: https://aistudio.google.com/docs/pricing (where ai.google.dev now leads),
// Standard tier, output including thinking tokens. The two Flash models double on 2027-01-01, as
// the page says. [standard, priority, flex]: only Gemini 4 Carbon's other tiers were read in full.
// The page's older models (3.1 Pro and Flash-Lite, 3 Flash, 2.5 Flash-Lite) could not be read word for word and are left out.
const GOOGLE = {
  'gemini-4-carbon': [[4, 0.2, 20], [7.2, 0.36, 36], [2, 0.1, 10]], 'gemini-4-argon': [[4, 0.2, 20]], 'gemini-4-neon': [[3, 0.15, 15]], 'gemini-4-hydrogen': [[1.5, 0.075, 7.5]],
  'gemini-3.5-flash-lite': [[0.3, 0.03, 2.5]],
};
const GOOGLE_FLASH = { 'gemini-3.8-flash': 1, 'gemini-3.6-flash': 1 }, GOOGLE_FLASH_2027 = Date.UTC(2027, 0, 1);
const tiered = t => (t ? { ...price3(t[0]), ...(t[1] ? { fast: price3(t[1]) } : {}), ...(t[2] ? { flex: price3(t[2]) } : {}) } : null);
const PRICES = {
  deepseek(id, at) {
    const p = DEEPSEEK_PEAK[String(id).toLowerCase()];
    if (!p) return null;
    const d = new Date(at || Date.now()), h = d.getUTCHours(), day = d.getUTCDay();
    const k = day >= 1 && day <= 5 && ((h >= 1 && h < 4) || (h >= 6 && h < 10)) ? 1 : 0.5;
    return { inputTokens: p[0] * k, promptCacheReadTokens: p[1] * k, outputTokens: p[2] * k };
  },
  openai(id) { const t = Object.hasOwn(OPENAI, priceKey(id)) ? OPENAI[priceKey(id)] : null; return t ? { ...tiered(t), maxInput: 272000 } : null; },
  xai(id) { const t = Object.hasOwn(XAI, priceKey(id)) ? XAI[priceKey(id)] : null; return t ? { ...price3(t[0]), long: { from: 200000, ...price3(t[1]) } } : null; },
  mistral: id => price3(Object.hasOwn(MISTRAL, priceKey(id)) ? MISTRAL[priceKey(id)] : null),
  groq: id => price3(Object.hasOwn(GROQ, priceKey(id)) ? GROQ[priceKey(id)] : null),
  google(id, at) {
    const k = priceKey(id);
    if (Object.hasOwn(GOOGLE_FLASH, k)) return price3((at || Date.now()) < GOOGLE_FLASH_2027 ? [0.75, 0.075, 3.75] : [1.5, 0.15, 7.5]);
    return tiered(Object.hasOwn(GOOGLE, k) ? GOOGLE[k] : null);
  },
};
/**
 * Prices the user typed for an endpoint (the settings field `prices`), USD per million tokens:
 * "input / output" or "input / cached input / output" for every model, and "model=..." for one,
 * separated by commas. Returns id => price | null; null when nothing in it reads as a price.
 */
function typedPrices(text) {
  const by = new Map(); let all = null;
  for (const part of String(text || '').split(',')) {
    const m = /^\s*(?:([^=\s]+)\s*=)?\s*([\d.]+)\s*\/\s*([\d.]+)(?:\s*\/\s*([\d.]+))?\s*$/.exec(part);
    if (!m) continue;
    const n = [m[2], m[3], m[4]].filter(x => x != null).map(Number);
    if (n.some(x => !Number.isFinite(x) || x < 0)) continue;
    const p = price3(n.length === 3 ? n : [n[0], null, n[1]]);
    if (m[1]) by.set(m[1].toLowerCase(), p); else all = p;
  }
  return by.size || all ? id => by.get(String(id).toLowerCase()) || all : null;
}

// A service's own web search, callable with the user's key, behind the agent's WebSearch tool
// (agent/chat.js webSearch does the request). By host, so an endpoint the user added for the same
// service has it too. From each service's documentation as read on 2026-12-08:
//   openrouter  the "web" plugin on any model (plugins: [{ id: "web" }]); sources as annotations.
//   venice      venice_parameters.enable_web_search on any model; sources in venice_parameters.web_search_citations.
//   openai      chat completions search only with the search model gpt-5-search-api, which always searches.
//   deepseek    the server tool deepseek_web_search, which its guide gives for deepseek-flash.
//   groq        the browser_search tool of the gpt-oss models (its compound models were retired).
//   xai         the web_search tool, on its Responses API (POST /v1/responses) only.
//   mistral     the web_search tool, on its Conversations API (POST /v1/conversations) only.
//   google      grounding with Google Search, on the native generateContent API only (same key).
// None: Ollama (its search API needs an ollama.com account key, not the local server) and LM Studio.
const SEARCH_HOSTS = [
  [/(^|\.)openrouter\.ai$/, () => ({ kind: 'openrouter' })], [/(^|\.)venice\.ai$/, () => ({ kind: 'venice' })],
  [/^api\.openai\.com$/, () => ({ kind: 'openai', model: 'gpt-5-search-api' })], [/^api\.deepseek\.com$/, () => ({ kind: 'deepseek', model: 'deepseek-flash' })],
  [/^api\.groq\.com$/, m => ({ kind: 'groq', model: /^openai\/gpt-oss-(20b|120b)$/.test(m) ? m : 'openai/gpt-oss-20b' })],
  [/^api\.x\.ai$/, () => ({ kind: 'xai' })], [/^api\.mistral\.ai$/, () => ({ kind: 'mistral' })], [/^generativelanguage\.googleapis\.com$/, m => ({ kind: 'google', model: String(m).replace(/^models\//, '') })],
];
/** How `model` at `base` searches the web: { kind, model }, or null where the service has no search. */
function searchFor(base, model) {
  let u = null; try { u = new URL(base); } catch {}
  const hit = u && u.protocol === 'https:' && SEARCH_HOSTS.find(([re]) => re.test(u.hostname));
  return hit ? { model, ...hit[1](String(model)) } : null;
}
// Services whose replies carry rate-limit headers (agent/chat.js rateLimitsOf), with the period
// each limit covers where the service's documentation names it (2026-12-08). Another endpoint
// that turns out to send them has them shown too (see the capability).
const LIMIT_HEADERS = { openai: {}, groq: { requests: 'day', tokens: 'minute' }, venice: { tokens: 'minute' } };
// Services with a faster tier on chat completions (service_tier "priority"), at prices of its own
// in the table: a model has Fast mode when its price entry has `fast`.
const FAST_TIER = { openai: 'priority', google: 'priority' };
// Request fields Prompter sets itself: "Extra request fields" may not replace them.
const OWN_FIELDS = ['model', 'messages', 'tools', 'stream', 'stream_options', 'n'];
/** Extra request fields from the Advanced options: a JSON object (or its text), without OWN_FIELDS. Throws for the user. */
function checkRequestFields(v) {
  if (v == null || v === '') return null;
  let o = v;
  if (typeof v === 'string') { if (v.length > 20000) throw new Error('extra request fields: too long'); try { o = JSON.parse(v); } catch (e) { throw new Error(`extra request fields: not valid JSON (${e.message})`); } }
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('extra request fields must be a JSON object, like {"temperature": 0.2}');
  for (const k of OWN_FIELDS) if (Object.hasOwn(o, k)) throw new Error(`extra request fields: "${k}" is set by Prompter and can't be replaced`);
  if (JSON.stringify(o).length > 20000) throw new Error('extra request fields: too long');
  return Object.keys(o).length ? o : null;
}

const PERMISSION_MODES = [
  { id: 'plan', label: 'Read only', tiny: 'Read only', description: 'Reads and searches; asks before anything else' },
  { id: 'acceptEdits', label: 'Edit files', tiny: 'Edit files', description: 'Edits in the session folder, runs commands; asks for more' },
  { id: 'bypassPermissions', label: 'Full access', tiny: 'Full access', description: 'Runs commands and edits files anywhere, unasked', danger: true },
];

/**
 * @typedef {Object} Preset
 * @property {string} id
 * @property {string} name
 * @property {string} baseUrl
 * @property {string} [keyEnv]      Environment variable used when no key is stored.
 * @property {boolean} [keyless]    Works without a key (local servers).
 * @property {string} [keyUrl]      Where the user gets a key.
 * @property {string[]} [models]    Shown when the endpoint's own model list can't be read.
 * @property {boolean} [effort]     Models take `reasoning_effort`.
 * @property {boolean} [echoReasoning]  Wants the thinking text back during a tool loop.
 * @property {string} [balance]      Its account balance can be read: a key of BALANCES.
 * @property {string} [prices]       Its prices are not in its model list: a key of PRICES.
 * @property {number} [cacheMinutes] How long the service keeps a prompt cached after its last use, where
 *   it says so. Idle sessions are compacted just before that (../../autocompact.js). The user can
 *   set it for any endpoint (settings field cacheMinutes), which also covers the services that
 *   cache but name no time.
 * @property {boolean} [listPrices]   Its model list states each model's prices (chat.js pricingOf).
 * @property {string} [effortNote]    Without `effort`: why (shown as the capability's reason).
 * @property {string} description
 */
/** @type {Preset[]} */
// `effort`: each service's reference names `reasoning_effort` for chat completions (read
// 2026-12-08), except xAI's, which names it for its models without naming the endpoint; a model
// that refuses the field gets the request again without it (agent/turn.js).
const PRESETS = [
  { id: 'openai', admin: 'openai', name: 'OpenAI API', vendor: 'OpenAI', baseUrl: 'https://api.openai.com/v1', keyEnv: 'OPENAI_API_KEY', keyUrl: 'https://platform.openai.com/api-keys', models: ['gpt-5.1', 'gpt-5', 'gpt-5-mini', 'gpt-4.1', 'o4-mini'], effort: true, prices: 'openai',
    // Prompt caching guide (December 2026): cached prefixes are typically kept for around 30
    // minutes (the default "24h" retention), and GPT-5.6 and later default to a 30-minute lifetime.
    cacheMinutes: 30, description: 'GPT models, billed per token. For a ChatGPT plan, use Codex CLI.' },
  { id: 'deepseek', name: 'DeepSeek', vendor: 'DeepSeek', baseUrl: 'https://api.deepseek.com', keyEnv: 'DEEPSEEK_API_KEY', keyUrl: 'https://platform.deepseek.com/api_keys', models: ['deepseek-chat', 'deepseek-reasoner'], effort: true, echoReasoning: true, balance: 'deepseek', prices: 'deepseek', description: 'DeepSeek models.' },
  { id: 'ollama', name: 'Ollama', vendor: 'Ollama', baseUrl: 'http://localhost:11434/v1', keyless: true, models: [], effort: true, description: 'Local models via Ollama. Pick one that supports tools.' },
  { id: 'openrouter', admin: 'openrouter', name: 'OpenRouter', vendor: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY', keyUrl: 'https://openrouter.ai/keys', models: [], effort: true, balance: 'openrouter', listPrices: true, description: 'Hundreds of models, one key.' },
  { id: 'venice', name: 'Venice', vendor: 'Venice.ai', baseUrl: 'https://api.venice.ai/api/v1', keyEnv: 'VENICE_API_KEY', keyUrl: 'https://venice.ai/settings/api', models: [], effort: true, balance: 'venice', listPrices: true, description: 'Open and uncensored models. Keeps no prompts.' },
  { id: 'google', name: 'Google AI Studio', vendor: 'Google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', keyEnv: 'GEMINI_API_KEY', keyUrl: 'https://aistudio.google.com/apikey', models: ['gemini-2.5-pro', 'gemini-2.5-flash'], effort: true, prices: 'google', description: 'Gemini models, billed per token. For a Google account, use Gemini CLI.' },
  { id: 'xai', admin: 'xai', name: 'xAI', vendor: 'xAI', baseUrl: 'https://api.x.ai/v1', keyEnv: 'XAI_API_KEY', keyUrl: 'https://console.x.ai', models: [], effort: true, prices: 'xai', description: 'Grok models.' },
  { id: 'mistral', admin: 'mistral', name: 'Mistral', vendor: 'Mistral AI', baseUrl: 'https://api.mistral.ai/v1', keyEnv: 'MISTRAL_API_KEY', keyUrl: 'https://console.mistral.ai/api-keys', models: ['mistral-large-latest', 'codestral-latest', 'devstral-medium-latest'], effort: true, prices: 'mistral', description: 'Mistral and Codestral models.' },
  { id: 'groq', name: 'Groq', vendor: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', keyEnv: 'GROQ_API_KEY', keyUrl: 'https://console.groq.com/keys', models: [], effort: true, prices: 'groq', description: 'Fast open models.' },
  { id: 'lmstudio', name: 'LM Studio', vendor: 'LM Studio', baseUrl: 'http://localhost:1234/v1', keyless: true, models: [], effortNote: "LM Studio's chat completions list no reasoning effort field.", description: 'Local models via LM Studio.' },
];

const family = id => {
  const s = String(id).toLowerCase();
  if (s.includes('/')) return s.split('/')[0];
  const m = s.match(/^[a-z]+/);
  return m ? m[0] : 'other';
};
// How a service is asked to cache the prompt, where it has to be asked (agent/turn.js adds the
// fields, and drops them again if the endpoint refuses them). By host, so an endpoint the user
// added for the same service gets it too. Checked against each service's guide (December 2026):
//   key      OpenAI caches by itself; `prompt_cache_key` keeps a session's requests on the same cache.
//   control  Anthropic models take `cache_control` breakpoints on content parts; OpenRouter passes
//            them on (and to no other vendor's models, which cache by themselves or not at all).
function cacheStyle(base, model) {
  let host = ''; try { host = new URL(base).hostname; } catch {}
  if (host === 'api.openai.com') return 'key';
  if (/(^|\.)openrouter\.ai$/.test(host) && /^anthropic\//i.test(String(model))) return 'control';
  return null;
}
/** The folder-wide "Always allow" rules of the built-in agent: <dataDir>/agent-permissions.json (agent/turn.js). */
const rulesFile = dataDir => path.join(dataDir, 'agent-permissions.json');
const realFolder = cwd => { try { return typeof cwd === 'string' && path.isAbsolute(cwd) ? fs.realpathSync(cwd) : null; } catch { return null; } };

const modelEntry = (m, i, pricing = null) => ({ id: m.id, label: m.name || m.id, aliases: [], family: family(m.id), version: m.created || 0, order: i, contextWindow: m.contextWindow || null, pricing });

/**
 * @param {Preset & { custom?: boolean }} def
 * @param {Object} ctx
 * @param {string} ctx.dataDir
 * @param {() => object} ctx.config                       This provider's settings (../config.js).
 * @param {{ get: () => string|null, storage: () => string|null }} ctx.key  The stored API key.
 * @param {() => { command:string, args:string[] }} ctx.agentCommand  How to start src/server/agent/turn.js.
 * @returns {import('../index').Provider}
 */
function createCompat(def, ctx) {
  const dir = sessions.sessionsDir(ctx.dataDir, def.id);
  const trashDir = path.join(ctx.dataDir, 'trash', def.id);
  const cfg = () => ctx.config() || {};
  const baseUrl = () => { try { return checkBaseUrl(cfg().baseUrl || def.baseUrl); } catch { return def.baseUrl; } };
  const keyEnv = () => String(cfg().keyEnv || def.keyEnv || '').trim();
  function apiKey() {
    const stored = ctx.key.get();
    if (stored) return { key: stored, source: ctx.key.storage() === 'keychain' ? 'keychain' : 'file' };
    const env = keyEnv();
    if (env && /^[A-Za-z_][A-Za-z0-9_]*$/.test(env) && process.env[env]) return { key: process.env[env], source: 'env:' + env };
    return { key: null, source: null };
  }
  // The prompt cache's lifetime in ms: the user's setting, else what the service documents, else unknown (null).
  const cacheTtlMs = () => { const m = Number(cfg().cacheMinutes != null && cfg().cacheMinutes !== '' ? cfg().cacheMinutes : def.cacheMinutes); return m > 0 ? m * 60e3 : null; };
  // sessionMeta with what only the provider knows: `cacheTtlMs`, for sessions whose requests are
  // cached at all (the last reply read from the cache, or the service names a lifetime).
  const metaOf = h => { const m = sessions.sessionMeta(h), ttl = cacheTtlMs(); return ttl ? { ...m, cacheTtlMs: ttl } : m; };
  const extraHeaders = () => (def.id === 'openrouter' ? { 'HTTP-Referer': 'https://github.com/roe69/prompter', 'X-Title': 'Prompter' } : null);

  const titleTries = new Map(); // sessionId -> generated-name attempts by this Prompter
  let modelCache = null; // { at, key, live: [{ id, ... }], error }
  let balanceCache = null; // { at, key, value }
  async function liveModels(force) {
    const k = baseUrl() + '|' + (apiKey().source || '');
    if (modelCache && !force && modelCache.key === k && Date.now() - modelCache.at < MODELS_TTL_MS) return modelCache;
    let live = [], error = null;
    if (apiKey().key || def.keyless || def.custom) {
      try { live = (await fetchModels({ baseUrl: baseUrl(), apiKey: apiKey().key, extraHeaders: extraHeaders() })).filter(m => !NOT_CHAT.test(m.id)); }
      catch (e) { error = e.message; }
    } else error = 'no API key';
    modelCache = { at: Date.now(), key: k, live, error };
    return modelCache;
  }
  // A model's prices at the time `at`: from the service's model list, else the preset's table.
  // Null when neither has them (and until the list was read once).
  function priceFor(id, at) {
    if (!modelCache) liveModels(false).catch(() => {});
    const live = modelCache && modelCache.live.find(m => m.id === id);
    const typed = typedPrices(cfg().prices);
    return (live && live.pricing) || (def.prices && PRICES[def.prices] ? PRICES[def.prices](id, at) : null) || (typed ? typed(id) : null);
  }
  // Whether replies of this provider were seen to carry rate-limit headers (createTurnParser).
  let sawLimits = false;
  const limitPeriods = () => (Object.hasOwn(LIMIT_HEADERS, def.id) ? LIMIT_HEADERS[def.id] : {});
  /** The limits of a reply's headers ({ kind, limit, remaining, resetsAt }) as windows: what is used, in percent. */
  function limitWindows(list) {
    const out = [];
    for (const l of Array.isArray(list) ? list : []) {
      if (!l || (l.kind !== 'requests' && l.kind !== 'tokens') || !(l.limit > 0) || !(l.remaining >= 0)) continue;
      const per = limitPeriods()[l.kind], name = l.kind === 'requests' ? 'Requests' : 'Tokens', label = per ? `${name} per ${per}` : name;
      // `rate`: a request-rate limit that is soon whole again, shown beside balance and spend, not instead of them.
      out.push({ ...limitWindow(`${def.id}:${l.kind}`, label, l.limit - l.remaining, l.limit, Number(l.resetsAt) > 0 ? Number(l.resetsAt) : null, null), rate: true });
    }
    return out;
  }
  async function listModels({ recheck } = {}) {
    const c = await liveModels(!!recheck);
    const seen = new Set(), models = [];
    const add = (m, i) => { if (!seen.has(m.id) && MODEL_RE.test(m.id)) { seen.add(m.id); models.push(modelEntry(m, i, m.pricing || priceFor(m.id, Date.now()))); } };
    c.live.forEach(add);
    if (!c.live.length) (def.models || []).forEach((id, i) => add({ id }, i));
    (Array.isArray(cfg().models) ? cfg().models : []).forEach((id, i) => add({ id: String(id) }, i));
    // And every model a session here got a reply from: one the service does not list (typed in
    // as "Other model ID") is typed once, and is in the list from then on.
    try { sessions.listSessions(dir, 500).forEach((s, i) => { if (s.model) add({ id: String(s.model) }, i); }); } catch {}
    // Grouped by family, newest first inside one (by the service's own "created" time when it gives one).
    models.sort((a, b) => a.family.localeCompare(b.family) || (b.version - a.version) || (a.order - b.order));
    const settingsModel = cfg().defaultModel && MODEL_RE.test(cfg().defaultModel) ? cfg().defaultModel : null;
    const first = settingsModel || (def.models || []).find(id => seen.has(id)) || (models[0] && models[0].id) || null;
    return { models, settingsModel, defaultModel: first ? { resolvedModel: first, displayName: first } : null, error: c.error, live: c.live.length > 0 };
  }

  const provider = {
    id: def.id, displayName: def.name, assistantName: def.name, cliName: null, kind: 'api', custom: !!def.custom,
    vendor: def.vendor || def.name, description: def.description || 'An OpenAI-compatible endpoint you added.',
    keyUrl: def.keyUrl || null, keyless: !!def.keyless,
    capabilities: {
      // Costs where prices are known: a preset's table, a model list that states them (also an
      // added endpoint's, once it was read), or prices the user typed (the Prices setting).
      terminal: false, models: true, modelProbe: false, get costs() { return !!def.prices || !!def.listPrices || !!(modelCache && modelCache.live.some(m => m.pricing)) || !!typedPrices(cfg().prices); }, contextUsage: true,
      // Rate limits where replies carry the headers: the services known to send them, and any other once one did.
      get rateLimits() { return Object.hasOwn(LIMIT_HEADERS, def.id) || sawLimits; }, planLimits: false,
      instructions: false, customInstructions: true, instructionSets: true, capturedPrompts: false, settingsFile: false, auth: false, apiKey: true, advancedFlags: false,
      effort: !!def.effort || !!def.custom, fastMode: Object.hasOwn(FAST_TIER, def.id), permissionModes: true, folderTrust: false,
      rename: true, trash: true, restore: true, fork: true, export: true, mcp: true, permissionPrompts: true, compact: true,
      thinkingSummaries: true, subagentText: true, promptSuggestions: true, agentMessages: true,
    },
    // Why a capability is not there (docs/PROVIDERS.md, "Provider parity"). Some depend on the
    // preset or on what the endpoint turned out to state, so the map is made when it is read.
    get missing() {
      const why = {
        terminal: 'No CLI to open: the agent is Prompter\'s own and works in the chat.',
        modelProbe: 'Nothing to probe: the service\'s model list is what the key can use, and a model that fails is marked.',
        costs: 'The endpoint states no prices. Type them in its Prices setting.',
        rateLimits: 'The service sends no rate-limit headers with its replies.',
        planLimits: 'Billed per token: there is no plan with windows. Balance and spend are in the usage menu.',
        instructions: 'Has `customInstructions` and `instructionSets` instead: this is the picker with a CLI\'s captured prompts.',
        capturedPrompts: 'There is no CLI whose own prompt could be captured.',
        settingsFile: 'No settings file: its settings are all in Settings, Providers.',
        auth: 'Works with an API key: there is no account to sign in to.',
        advancedFlags: 'No CLI, so no flags. Advanced options has its run options instead (`runOptions`).',
        effort: def.effortNote || 'Its chat completions take no reasoning effort.',
        fastMode: 'The service documents no faster tier anybody can turn on for chat completions.',
        folderTrust: 'Nothing to trust up front: the agent is bounded by the session folder and its permission mode.',
      };
      return Object.fromEntries(Object.entries(why).filter(([k]) => !provider.capabilities[k]));
    },
    // Options of the Advanced window its turns take (agent/turn.js): environment variables for the
    // commands it runs, fallback models, a spend cap, a step limit, extra request fields.
    runOptions: ['env', 'fallbackModel', 'maxBudgetUsd', 'maxSteps', 'requestFields'],
    permissionModes: PERMISSION_MODES, defaultPermissionMode: 'acceptEdits', efforts: def.effort || def.custom ? EFFORTS : [],
    /** The folder's "Always allow" rules of the built-in agent, and taking one back (GET / POST /api/rules). */
    permissionRules: cwd => { const folder = realFolder(cwd); return folder ? folderRules(rulesFile(ctx.dataDir), folder) : []; },
    removePermissionRule: (cwd, rule) => { const folder = realFolder(cwd); return !!folder && removeFolderRule(rulesFile(ctx.dataDir), folder, rule); },
    settingsFields: [
      { key: 'baseUrl', label: 'Base URL', type: 'text', placeholder: def.baseUrl, help: 'Up to, not including, /chat/completions.' },
      { key: 'apiKey', label: 'API key', type: 'secret', placeholder: def.keyless ? 'Not needed' : 'Paste a key', help: def.keyUrl ? `Get one at ${def.keyUrl}` : '' },
      ...(def.admin && ADMIN[def.admin] ? [{ key: 'adminKey', label: ADMIN[def.admin].label, type: 'adminSecret', placeholder: ADMIN[def.admin].placeholder, help: ADMIN[def.admin].help, url: ADMIN[def.admin].url }] : []),
      { key: 'keyEnv', label: 'Or read the key from', type: 'text', placeholder: def.keyEnv || 'ENVIRONMENT_VARIABLE', help: 'Environment variable, used when no key is saved.' },
      { key: 'defaultModel', label: 'Default model', type: 'model' },
      { key: 'models', label: 'Extra model IDs', type: 'list', placeholder: 'one per line', help: 'Models the endpoint doesn\'t list.' },
      { key: 'cacheMinutes', label: 'Cache lifetime', type: 'text', placeholder: def.cacheMinutes ? `${def.cacheMinutes} minutes` : 'minutes', help: 'Idle chats are compacted just before it ends.' },
      { key: 'prices', label: 'Prices', type: 'text', placeholder: 'input / cached / output', help: 'USD per million tokens, for models without a known price. One model: id=1/0.1/4, comma separated.' },
    ],

    /** For an API there is nothing to install: "installed" means it can be used (a key, or none needed). */
    async detect() {
      const k = apiKey();
      if (!k.key && !def.keyless && !def.custom) return { installed: false, error: `Add your ${def.name} API key in Settings > Providers.` };
      return { installed: true, path: baseUrl(), version: null };
    },
    /** Settings > Providers: can the endpoint be reached with this key, and how many models it lists. */
    async status(force) {
      const k = apiKey();
      const c = await liveModels(!!force);
      return { ok: !c.error, error: c.error === 'no API key' ? 'No API key yet' : c.error, models: c.live.length, baseUrl: baseUrl(), key: k.source, keyStored: !!ctx.key.get() };
    },
    /** What is left on the account: { limits: [{ label, amount, currency }], at }, or null when the service does not say. */
    async usage(force) {
      const how = balanceFor(def, baseUrl()), k = apiKey();
      const admin = def.admin && ADMIN[def.admin] && ctx.key && typeof ctx.key.admin === 'function' ? ctx.key.admin() : null;
      if ((!how || !k.key) && !admin) return null;
      const ck = `${baseUrl()}|${k.source}|${admin ? 'admin' : ''}`;
      if (balanceCache && !force && balanceCache.key === ck && Date.now() - balanceCache.at < BALANCE_TTL_MS) return balanceCache.value;
      const limits = [];
      // With an admin key: what it reads (a failure leaves the ordinary key's figures).
      if (admin) { try { limits.push(...(await ADMIN[def.admin].read(admin, k.key || null, baseUrl())).filter(w => w && (w.amount != null || w.percent != null))); } catch {} }
      // With the ordinary key: the balance it can see, unless the admin key gave one already.
      if (how && k.key && !limits.some(w => w.percent == null && !w.spent)) {
        try {
          for (const url of how.urls(baseUrl())) {
            let j; try { j = await getJson({ url, apiKey: k.key, extraHeaders: extraHeaders() }); } catch { continue; } // refused (wrong kind of key) or not there: the next one
            const got = how.read(j || {}, url).filter(b => b.amount != null);
            if (got.length) { limits.push(...got); break; }
          }
        } catch {}
      }
      const value = limits.length ? { limits, at: Date.now() } : null;
      balanceCache = { at: Date.now(), key: ck, value };
      return value;
    },
    paths() { return { configDir: dir }; },

    // ---- sessions
    isValidSessionId: id => sessions.ID_RE.test(String(id || '')),
    listSessions: limit => { const ttl = cacheTtlMs(); return sessions.listSessions(dir, limit).map(m => (ttl ? { ...m, cacheTtlMs: ttl } : m)); },
    findSession: id => sessions.findSession(dir, id),
    sessionMeta: h => metaOf(h),
    transcript(h) { return { meta: metaOf(h), messages: sessions.transcript(sessions.readRecords(h)), cost: sessions.sessionCost(h, priceFor, replyUsd) }; },
    sessionCost: h => sessions.sessionCost(h, priceFor, replyUsd),
    // Context use, from the transcript alone (no request): see sessions.contextUsage for what is
    // counted and what is estimated. A session from before windows were recorded gets today's.
    sessionUsage(h) {
      const context = sessions.contextUsage(h);
      const live = context.model && modelCache && modelCache.live.find(m => m.id === context.model);
      if (/window assumed/.test(context.note) && live && live.contextWindow > 0) {
        context.maxTokens = live.contextWindow; context.percentage = Math.round(context.totalTokens / live.contextWindow * 100);
        context.categories.find(c => c.kind === 'free').tokens = Math.max(0, live.contextWindow - context.totalTokens);
        context.note = context.note.replace('; window assumed', '');
      }
      return { data: { context, usage: null } };
    },
    renameSession(h, id, title) { sessions.append(h, { t: 'title', title }); },
    // A short name from the session's own model once its first answer is in: one small request.
    async autoTitle(h, id, { name } = {}) {
      const src = sessions.untitled(h);
      const tries = titleTries.get(id) || 0;
      if (!src || !src.model || tries >= 2) return;
      titleTries.set(id, tries + 1);
      const local = name ? await name(src.prompt).catch(() => null) : null;
      if (local) { if (sessions.untitled(h)) sessions.append(h, { t: 'aititle', title: local }); return; }
      const k = apiKey();
      if (!k.key && !def.keyless && !def.custom) return;
      const ask = `First message:\n${src.prompt.slice(0, 1000)}` + (src.reply ? `\n\nStart of the answer:\n${src.reply.slice(0, 500)}` : '');
      const r = await streamChat({ baseUrl: baseUrl(), apiKey: k.key, extraHeaders: extraHeaders(), signal: AbortSignal.timeout(60000),
        body: { model: src.model, messages: [{ role: 'system', content: TITLE_PROMPT }, { role: 'user', content: ask }] } });
      const title = cleanTitle(r.content);
      if (title && sessions.untitled(h)) sessions.append(h, { t: 'aititle', title });
    },
    trashSession: h => sessions.trash(h, trashDir),
    restoreSession: (id, from, to) => sessions.restore(from, to, trashDir, dir),
    forkSession: (h, o) => sessions.fork(dir, h, o),
    sessionFile: h => h,
    exportSession(h, format) {
      if (format === 'jsonl') return { text: fs.readFileSync(h, 'utf8'), type: 'application/x-ndjson', ext: 'jsonl' };
      return { text: exportMarkdown(sessions.transcript(sessions.readRecords(h)), sessions.sessionMeta(h)), type: 'text/markdown', ext: 'md' };
    },

    // ---- chat turns
    async buildTurn(opts, extras = {}) {
      const k = apiKey();
      if (!k.key && !def.keyless && !def.custom) throw new Error(`No API key for ${def.name}. Add one in Settings > Providers.`);
      const sess = opts.sessionId ? sessions.findSession(dir, opts.sessionId) : null;
      if (opts.sessionId && !sess) throw new Error('session not found');
      // The folder bounds what the agent may change, so there is no falling back to the home folder.
      const cwd = opts.cwd || (sess && sessions.sessionMeta(sess).cwd);
      if (!cwd) throw new Error('choose a folder for the session');
      let model = opts.model || cfg().defaultModel;
      if (!model) { const l = await listModels(); model = l.defaultModel && l.defaultModel.resolvedModel; }
      if (!model) throw new Error(`Pick a model for ${def.name} (none is set, and the endpoint lists none).`);
      if (!MODEL_RE.test(String(model))) throw new Error('bad model id');
      if (opts.effort != null && opts.effort !== '' && !EFFORTS.includes(opts.effort)) throw new Error('bad effort');
      if (opts.permissionMode != null && opts.permissionMode !== '' && !MODES.includes(opts.permissionMode)) throw new Error(`permission mode must be one of ${MODES.join(', ')}`);
      const mode = opts.permissionMode || (MODES.includes(cfg().permissionMode) ? cfg().permissionMode : 'acceptEdits');
      const text = v => (typeof v === 'string' && v.trim() ? v.slice(0, 200000) : null);
      await liveModels(false); // the model's context window and prices, for this turn
      const live = modelCache && modelCache.live.find(m => m.id === model);
      const windowOf = id => { const m = modelCache && modelCache.live.find(x => x.id === id); return (m && m.contextWindow) || null; };
      // Advanced options (runOptions). Fallback models: tried in order when the model is not to be had.
      const fallbacks = [...new Set(String(opts.fallbackModel || '').split(',').map(x => x.trim()).filter(Boolean))].filter(id => id !== model);
      if (fallbacks.length > 5 || fallbacks.some(id => !MODEL_RE.test(id))) throw new Error('fallback models: up to five model IDs');
      let maxBudgetUsd = null;
      if (opts.maxBudgetUsd != null && opts.maxBudgetUsd !== '') { maxBudgetUsd = Number(opts.maxBudgetUsd); if (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0) throw new Error('the spend cap must be a positive number'); }
      let maxSteps = null;
      if (opts.maxSteps != null && opts.maxSteps !== '') { maxSteps = Number(opts.maxSteps); if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > MAX_STEPS) throw new Error(`max steps must be a whole number from 1 to ${MAX_STEPS}`); }
      const requestFields = checkRequestFields(opts.requestFields);
      const pricing = priceFor(model, Date.now());
      // Fast mode: the service's faster tier, for a model that has a price on it.
      const tier = opts.fast === true && Object.hasOwn(FAST_TIER, def.id) && pricing && pricing.fast ? FAST_TIER[def.id] : null;
      const search = searchFor(baseUrl(), model);
      const spec = {
        text: opts.text, sessionId: opts.sessionId || null, cwd, sessionsDir: dir, denyDirs: [ctx.dataDir],
        // Prompter's data dir stays closed to the agent's file tools, except the attachments the
        // session's own messages name (found under dataDir by the turn), and the turn keeps the
        // folder's "Always allow" rules there.
        dataDir: ctx.dataDir, rulesFile: rulesFile(ctx.dataDir),
        apiKey: k.key || null,
        providerId: def.id, providerName: def.name, baseUrl: baseUrl(), model, permissionMode: mode,
        effort: provider.capabilities.effort && opts.effort ? opts.effort : null,
        // set = one of Prompter's instruction sets; custom = the user's own system prompt; fresh =
        // back to the default set. Kept by the session.
        instructions: opts.instructions && opts.instructions.mode === 'set' && instructionSets.has(opts.instructions.id) ? { mode: 'set', id: opts.instructions.id }
          : opts.instructions && opts.instructions.mode === 'custom' && text(opts.instructions.text) ? { mode: 'custom', text: text(opts.instructions.text) } : opts.instructions && opts.instructions.mode === 'fresh' ? { mode: 'fresh' } : null,
        appendSystemPrompt: text(opts.appendSystemPrompt),
        mcpServers: extras.mcpServers || null, noShell: !!extras.noShell,
        // The built-in server's approve tool: what the mode refuses is asked in the chat (agent/turn.js).
        approveTool: extras.mcpServers && typeof extras.permissionPromptTool === 'string' && /^mcp__[\w-]+__[\w-]+$/.test(extras.permissionPromptTool) ? extras.permissionPromptTool : null,
        addDirs: Array.isArray(extras.addDirs) ? extras.addDirs.filter(d => typeof d === 'string' && path.isAbsolute(d)) : [],
        contextWindow: (live && live.contextWindow) || null, ...(extras.compactAtTokens > 0 ? { compactAtTokens: Math.round(extras.compactAtTokens) } : {}), pricing, echoReasoning: !!def.echoReasoning, extraHeaders: extraHeaders(),
        fallbacks: fallbacks.map(id => ({ model: id, pricing: priceFor(id, Date.now()), contextWindow: windowOf(id) })),
        ...(maxBudgetUsd ? { maxBudgetUsd } : {}), ...(maxSteps ? { maxSteps } : {}), ...(requestFields ? { requestFields } : {}), ...(tier ? { tier } : {}),
        // Variables for the commands the agent runs (checked by ../runOptions.js), never for the turn's own process.
        ...(opts.env && typeof opts.env === 'object' ? { env: opts.env } : {}),
        // The service's own web search, where it has one (the WebSearch tool), with the price of the model that searches.
        ...(search ? { search: { ...search, pricing: search.model === model ? pricing : priceFor(search.model, Date.now()) } } : {}),
        // Prompter's settings Thinking text and Subagents: false hides the thinking, or a sub-agent's work.
        thinking: opts.thinkingSummaries !== false, subagentText: opts.subagentText !== false,
        // false: the model list says it takes no images. Otherwise they are sent, and left out if refused.
        vision: live && live.vision === false ? false : null,
        cache: cacheStyle(baseUrl(), model),
        // A suggested next message after the reply (one small request, only on a warm prompt cache),
        // unless the user turned suggestions off. Not before a chat's second reply, as with the CLIs.
        suggest: opts.promptSuggestions !== false && !!opts.sessionId,
      };
      const cmd = ctx.agentCommand();
      // The turn is the first line on stdin, which then stays open: messages sent into the running
      // turn and changes of the permission mode follow as lines (agent/turn.js).
      const first = JSON.stringify(spec) + '\n';
      return {
        command: { file: cmd.command, args: cmd.args.slice() },
        // The key travels on stdin; a key that came from the environment is not passed on to the
        // process (and so not to the commands it runs).
        env: cleanEnv({}, name => name === keyEnv()),
        cwd: spec.cwd, input: first,
        liveInput: { first, line: bridgeInputLine, mode: bridgeModeLine, retract: bridgeRetractLine, suggest: spec.suggest },
        displayArgs: ['POST', `${spec.baseUrl}/chat/completions`, `model=${model}`, `mode=${mode}`, ...(spec.effort ? [`effort=${spec.effort}`] : []), ...(tier ? [`service_tier=${tier}`] : [])],
      };
    },
    // For a turn picked up after a restart of Prompter (runs.js recover).
    liveInputLine: bridgeInputLine, liveModeLine: bridgeModeLine, liveRetractLine: bridgeRetractLine,
    // The turn process already writes UI events, one JSON object per line.
    createTurnParser() {
      return line => {
        let ev; try { ev = JSON.parse(line); } catch { return { events: [] }; }
        if (!ev || typeof ev.type !== 'string') return { events: [] };
        // The limits a reply's headers stated ({ type: 'ratelimits', limits }): windows, stored per provider by runs.js.
        if (ev.type === 'ratelimits') { const windows = limitWindows(ev.limits); if (windows.length) sawLimits = true; return { events: [], ...(windows.length ? { rateLimit: { windows, source: 'headers' } } : {}) }; }
        return { events: [ev], ...(ev.type === 'init' && ev.sessionId ? { sessionId: ev.sessionId } : {}) };
      };
    },

    // ---- catalog, models
    async catalog() { return { models: [], permissionModes: MODES, permissionMode: MODES.includes(cfg().permissionMode) ? cfg().permissionMode : 'acceptEdits', efforts: provider.efforts, commands: [], version: null }; },
    listModels,
    isValidModel: id => MODEL_RE.test(String(id || '')),
    onConfigChanged() { modelCache = null; balanceCache = null; },
  };
  return provider;
}

module.exports = { createCompat, PRESETS, PERMISSION_MODES, MODEL_RE, BALANCES, ADMIN, PRICES, balanceFor, cacheStyle, rulesFile, searchFor, typedPrices, checkRequestFields };
