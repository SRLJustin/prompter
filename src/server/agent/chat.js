'use strict';
// Streaming client for OpenAI-compatible chat completions (POST <baseUrl>/chat/completions), the
// API that OpenAI, DeepSeek, Ollama, OpenRouter, Groq, Mistral, xAI, LM Studio and most other
// services and local servers speak. Uses Node's built-in fetch; no SDK.

const UA = 'Prompter';

function headers(apiKey, extra) {
  const h = { 'Content-Type': 'application/json', 'User-Agent': UA, ...(extra || {}) };
  if (apiKey) h.Authorization = `Bearer ${apiKey}`;
  return h;
}

/** The service's own error text from a failed response body. */
function errorText(status, body) {
  let msg = '';
  try { const j = JSON.parse(body); msg = (j.error && (j.error.message || j.error)) || j.message || j.detail || ''; if (typeof msg !== 'string') msg = JSON.stringify(msg); } catch { msg = String(body || '').slice(0, 500); }
  return `${status}${msg ? ': ' + msg.trim() : ''}`;
}

/**
 * One streamed completion. Calls onDelta({ kind: 'text'|'thinking', text }) as content arrives and
 * resolves with { content, reasoning, toolCalls: [{ id, name, arguments }], usage, finish, model }.
 * Throws an Error whose `status` is the HTTP status (0 = could not connect) on failure.
 */
async function streamChat({ baseUrl, apiKey, body, signal, onDelta = () => {}, extraHeaders = null, stream = true }) {
  let res;
  try { res = await fetch(`${baseUrl}/chat/completions`, { method: 'POST', headers: headers(apiKey, extraHeaders), body: JSON.stringify({ ...body, stream }), signal }); }
  catch (e) {
    if (e.name === 'AbortError') throw e;
    throw Object.assign(new Error(`Could not reach ${baseUrl}: ${(e.cause && e.cause.message) || e.message}`), { status: 0 });
  }
  if (!res.ok) throw Object.assign(new Error(errorText(res.status, await res.text().catch(() => ''))), { status: res.status });

  const out = { content: '', reasoning: '', toolCalls: [], usage: null, finish: null, model: null, tier: null, sources: [], rateLimit: rateLimitsOf(res.headers) };
  const source = (url, title) => { if (typeof url === 'string' && /^https?:\/\//.test(url) && out.sources.length < 30 && !out.sources.some(x => x.url === url)) out.sources.push({ url, title: typeof title === 'string' ? title.slice(0, 300) : '' }); };
  const byIndex = new Map();
  let lastIndex = 0;
  const handle = data => {
    let j; try { j = JSON.parse(data); } catch { return; }
    if (j.error) throw Object.assign(new Error(typeof j.error === 'string' ? j.error : j.error.message || JSON.stringify(j.error)), { status: 500 });
    if (j.model) out.model = j.model;
    if (j.usage) out.usage = j.usage;
    // The tier the request was really served on (OpenAI: "priority" may come back as "default"), for its price.
    if (typeof j.service_tier === 'string') out.tier = j.service_tier;
    // What a service's own web search read, where it says so beside the text (see SEARCH in
    // ../providers/compat): Venice's citations, a plain list of URLs, Groq's executed tools.
    for (const c of (j.venice_parameters && Array.isArray(j.venice_parameters.web_search_citations) ? j.venice_parameters.web_search_citations : [])) if (c) source(c.url, c.title);
    for (const c of Array.isArray(j.citations) ? j.citations : []) { if (typeof c === 'string') source(c); else if (c) source(c.url, c.title); }
    const ch = j.choices && j.choices[0];
    if (!ch) return;
    if (ch.finish_reason) out.finish = ch.finish_reason;
    const d = ch.delta || ch.message || {};
    for (const a of Array.isArray(d.annotations) ? d.annotations : []) if (a && a.type === 'url_citation' && a.url_citation) source(a.url_citation.url, a.url_citation.title);
    for (const st of Array.isArray(d.server_tool_calls) ? d.server_tool_calls : []) for (const c of (st && Array.isArray(st.calls) ? st.calls : [])) for (const x of (c && Array.isArray(c.sources) ? c.sources : [])) if (x) source(x.url, x.title);
    for (const t of Array.isArray(d.executed_tools) ? d.executed_tools : []) for (const r of (t && t.search_results && Array.isArray(t.search_results.results) ? t.search_results.results : [])) if (r) source(r.url, r.title);
    // The thinking text has no standard field: DeepSeek sends reasoning_content, OpenRouter and Ollama reasoning.
    const think = typeof d.reasoning_content === 'string' ? d.reasoning_content : typeof d.reasoning === 'string' ? d.reasoning : '';
    if (think) { out.reasoning += think; onDelta({ kind: 'thinking', text: think }); }
    if (typeof d.content === 'string' && d.content) { out.content += d.content; onDelta({ kind: 'text', text: d.content }); }
    // Content as parts (a search answer with its citations): the text parts, and the sources they name.
    else if (Array.isArray(d.content)) for (const part of d.content) {
      if (!part || typeof part !== 'object') continue;
      if (typeof part.text === 'string' && part.text) { out.content += part.text; onDelta({ kind: 'text', text: part.text }); }
      for (const c of Array.isArray(part.citations) ? part.citations : []) if (c) source(c.url, c.title);
    }
    for (const tc of d.tool_calls || []) {
      // Servers differ: some leave out `index` on later chunks (continue the last call), some
      // give every parallel call index 0 (a new id then means a new call).
      let i = Number.isInteger(tc.index) ? tc.index : (tc.id || !byIndex.size ? byIndex.size : lastIndex);
      let cur = byIndex.get(i);
      if (cur && tc.id && cur.id && tc.id !== cur.id) { i = Math.max(...byIndex.keys()) + 1; cur = null; }
      if (!cur) { cur = { id: '', name: '', arguments: '' }; byIndex.set(i, cur); }
      lastIndex = i;
      if (tc.id) cur.id = tc.id;
      if (tc.function && tc.function.name && !cur.name) cur.name = tc.function.name;
      if (tc.function && typeof tc.function.arguments === 'string') { cur.arguments += tc.function.arguments; if (tc.function.arguments) onDelta({ kind: 'tick', chars: tc.function.arguments.length }); }
      else if (tc.function && tc.function.arguments && typeof tc.function.arguments === 'object') cur.arguments = JSON.stringify(tc.function.arguments);
    }
  };

  // Server-sent events: `data: {...}` blocks, ended by `data: [DONE]`. A server that ignores
  // `stream` answers with one JSON object instead; that is handled too.
  const dec = new TextDecoder();
  let buf = '', raw = '', sawEvent = false;
  for await (const chunk of res.body) {
    const piece = dec.decode(chunk, { stream: true });
    if (!sawEvent && raw.length < 5e6) raw += piece;
    buf += piece;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      sawEvent = true;
      const data = line.slice(5).trim();
      if (data && data !== '[DONE]') handle(data);
    }
  }
  if (!sawEvent && raw.trim()) handle(raw.trim());
  out.toolCalls = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([i, t]) => ({ id: t.id || `call_${i}_${Date.now().toString(36)}`, name: t.name, arguments: t.arguments || '{}' })).filter(t => t.name);
  return out;
}

// Rate limits as OpenAI-compatible services report them in response headers:
// x-ratelimit-limit-requests / -tokens, x-ratelimit-remaining-*, x-ratelimit-reset-*. The reset
// is a duration ("1s", "6m0s", "2m59.56s": OpenAI, Groq) or a Unix time in milliseconds (Venice).
// Which period a limit covers is the service's business (OpenAI: per minute; Groq: requests per
// day, tokens per minute), so none is named here. Null when the response has no such headers.
function resetAt(v, now) {
  v = String(v == null ? '' : v).trim();
  if (!v) return null;
  if (/^\d+(\.\d+)?$/.test(v)) { const n = Number(v); return n > 1e11 ? Math.round(n) : n > 1e9 ? Math.round(n * 1000) : Math.round(now + n * 1000); }
  const unit = { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 };
  let ms = 0, any = false;
  for (const m of v.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)) { ms += Number(m[1]) * unit[m[2]]; any = true; }
  return any ? Math.round(now + ms) : null;
}
function rateLimitsOf(h, now = Date.now()) {
  if (!h || typeof h.get !== 'function') return null;
  const out = [], n = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  for (const kind of ['requests', 'tokens']) {
    const limit = n(h.get(`x-ratelimit-limit-${kind}`)), remaining = n(h.get(`x-ratelimit-remaining-${kind}`));
    if (!(limit > 0) || remaining == null) continue;
    out.push({ kind, limit, remaining: Math.max(0, remaining), resetsAt: resetAt(h.get(`x-ratelimit-reset-${kind}`), now) });
  }
  return out.length ? out : null;
}

/** Model ids the endpoint offers (GET <baseUrl>/models). */
// A model's prices when the service's model list states them, in USD per million tokens under
// the names the CLI's own price table uses: Venice (model_spec.pricing, per million) and
// OpenRouter (pricing, per token, as strings). Null when the list has none.
function pricingOf(m) {
  const num = v => { const n = v == null || v === '' ? NaN : Number(v && typeof v === 'object' ? v.usd : v); return Number.isFinite(n) && n >= 0 ? n : null; };
  const vp = m.model_spec && m.model_spec.pricing;
  if (vp && num(vp.input) != null && num(vp.output) != null) return { inputTokens: num(vp.input), outputTokens: num(vp.output), promptCacheReadTokens: num(vp.cache_input), promptCacheWriteTokens: num(vp.cache_write) };
  const op = m.pricing, perM = v => (num(v) == null ? null : num(v) * 1e6);
  if (op && typeof op === 'object' && num(op.prompt) != null && num(op.completion) != null) return { inputTokens: perM(op.prompt), outputTokens: perM(op.completion), promptCacheReadTokens: perM(op.input_cache_read), promptCacheWriteTokens: perM(op.input_cache_write) };
  return null;
}
/**
 * What one reply cost in USD: its token counts (normalizeUsage) at `price`. Null without either.
 * Cached input, read or written, that the service has no price for counts as plain input.
 */
function replyUsd(usage, price, tier = null) {
  // A tier with prices of its own (OpenAI: priority = fast, flex), when the reply was served on it.
  const own = tier === 'priority' || tier === 'fast' ? 'fast' : tier === 'flex' ? 'flex' : null;
  if (price && own && price[own]) price = { maxInput: price.maxInput, ...price[own] };
  if (!usage || !price || !(price.inputTokens >= 0) || !(price.outputTokens >= 0)) return null;
  // A long prompt has prices of its own for all its tokens (`long`), or ones not known here (`maxInput`).
  const prompt = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
  if (price.maxInput > 0 && prompt > price.maxInput) return null;
  if (price.long && price.long.from > 0 && prompt >= price.long.from && price.long.inputTokens >= 0 && price.long.outputTokens >= 0) price = price.long;
  const read = price.promptCacheReadTokens != null ? price.promptCacheReadTokens : price.inputTokens;
  const write = price.promptCacheWriteTokens != null ? price.promptCacheWriteTokens : price.inputTokens;
  return ((usage.input_tokens || 0) * price.inputTokens + (usage.cache_read_input_tokens || 0) * read + (usage.cache_creation_input_tokens || 0) * write + (usage.output_tokens || 0) * price.outputTokens) / 1e6;
}

// Whether a model takes images, where the model list says (OpenRouter: architecture.input_modalities); else null.
function visionOf(m) {
  const mods = m.architecture && Array.isArray(m.architecture.input_modalities) ? m.architecture.input_modalities : null;
  return mods ? mods.includes('image') : null;
}
async function listModels({ baseUrl, apiKey, timeoutMs = 8000, extraHeaders = null }) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    let res;
    try { res = await fetch(`${baseUrl}/models`, { headers: headers(apiKey, extraHeaders), signal: ctl.signal }); }
    catch (e) { throw Object.assign(new Error(e.name === 'AbortError' ? `${baseUrl} did not answer` : `Could not reach ${baseUrl}: ${(e.cause && e.cause.message) || e.message}`), { status: 0 }); }
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(errorText(res.status, text)), { status: res.status });
    let j; try { j = JSON.parse(text); } catch { throw new Error('the endpoint did not answer with JSON'); }
    const list = Array.isArray(j) ? j : Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : [];
    return list.map(m => (typeof m === 'string' ? { id: m } : { id: m.id || m.name || m.model, contextWindow: m.context_length || m.context_window || null, created: m.created || null, name: m.name && m.name !== m.id ? m.name : null, pricing: pricingOf(m), vision: visionOf(m) })).filter(m => typeof m.id === 'string' && m.id);
  } finally { clearTimeout(timer); }
}

/** GET <url> with the key, as JSON. For the few account endpoints a service has beside chat (its balance). */
async function getJson({ url, apiKey, timeoutMs = 8000, extraHeaders = null }) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: headers(apiKey, extraHeaders), signal: ctl.signal });
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(errorText(res.status, text)), { status: res.status });
    return JSON.parse(text);
  } finally { clearTimeout(timer); }
}

/** POST `body` as JSON and read the answer as JSON. Throws like streamChat (`status`). */
async function postJson({ url, apiKey, body, signal, extraHeaders = null }) {
  let res;
  try { res = await fetch(url, { method: 'POST', headers: headers(apiKey, extraHeaders), body: JSON.stringify(body), signal }); }
  catch (e) { if (e.name === 'AbortError') throw e; throw Object.assign(new Error(`Could not reach ${url}: ${(e.cause && e.cause.message) || e.message}`), { status: 0 }); }
  const text = await res.text();
  if (!res.ok) throw Object.assign(new Error(errorText(res.status, text)), { status: res.status });
  try { return JSON.parse(text); } catch { throw Object.assign(new Error('the service did not answer with JSON'), { status: 500 }); }
}

/**
 * One web search by the service itself, with the user's key (which service has what: SEARCH_HOSTS
 * in ../providers/compat). Most take it as a chat completion with one more field; xAI and Mistral
 * have it on another endpoint of the same API, Google on its native one. One request, not
 * streamed: the sources come with the whole answer. Resolves with { text, sources: [{ url, title }],
 * usage, model }, `usage` as chat completions report it. Throws like streamChat.
 */
async function webSearch({ kind, baseUrl, apiKey, model, query, allowed = [], blocked = [], signal, extraHeaders = null }) {
  const limits = [allowed.length ? `Use only results from: ${allowed.join(', ')}.` : '', blocked.length ? `Use no results from: ${blocked.join(', ')}.` : ''].filter(Boolean).join(' ');
  const ask = `Search the web for the following and answer with what you find, naming your sources.${limits ? ' ' + limits : ''}\n\n${query}`;
  const origin = new URL(baseUrl).origin, sources = [];
  const source = (url, title) => { if (typeof url === 'string' && /^https?:\/\//.test(url) && sources.length < 30 && !sources.some(x => x.url === url)) sources.push({ url, title: typeof title === 'string' ? title.slice(0, 300) : '' }); };
  if (kind === 'xai') {
    const j = await postJson({ url: `${baseUrl}/responses`, apiKey, signal, body: { model, input: [{ role: 'user', content: ask }], tools: [{ type: 'web_search' }] } });
    let text = '';
    for (const o of Array.isArray(j.output) ? j.output : []) for (const c of (o && o.type === 'message' && Array.isArray(o.content) ? o.content : [])) {
      if (c && typeof c.text === 'string') text += c.text;
      for (const a of (c && Array.isArray(c.annotations) ? c.annotations : [])) if (a && a.type === 'url_citation') source(a.url, a.title);
    }
    for (const c of Array.isArray(j.citations) ? j.citations : []) source(typeof c === 'string' ? c : c && c.url, c && c.title);
    const u = j.usage || {};
    return { text, sources, model: j.model || model, usage: { prompt_tokens: u.input_tokens || 0, completion_tokens: u.output_tokens || 0, prompt_tokens_details: { cached_tokens: (u.input_tokens_details || {}).cached_tokens || 0 } } };
  }
  if (kind === 'mistral') {
    const j = await postJson({ url: `${origin}/v1/conversations`, apiKey, signal, body: { model, inputs: ask, tools: [{ type: 'web_search' }] } });
    let text = '';
    for (const o of Array.isArray(j.outputs) ? j.outputs : []) {
      if (!o || o.type !== 'message.output') continue;
      if (typeof o.content === 'string') text += o.content;
      for (const c of Array.isArray(o.content) ? o.content : []) { if (c && c.type === 'text' && typeof c.text === 'string') text += c.text; else if (c && c.type === 'tool_reference') source(c.url, c.title); }
    }
    return { text, sources, model, usage: j.usage || null };
  }
  if (kind === 'google') {
    const j = await postJson({ url: `${origin}/v1beta/models/${encodeURIComponent(model)}:generateContent`, apiKey: null, extraHeaders: { 'x-goog-api-key': apiKey || '' }, signal, body: { contents: [{ role: 'user', parts: [{ text: ask }] }], tools: [{ google_search: {} }] } });
    const cand = (Array.isArray(j.candidates) && j.candidates[0]) || {};
    const text = ((cand.content && Array.isArray(cand.content.parts)) ? cand.content.parts : []).filter(x => x && typeof x.text === 'string' && !x.thought).map(x => x.text).join('');
    for (const g of (cand.groundingMetadata && Array.isArray(cand.groundingMetadata.groundingChunks) ? cand.groundingMetadata.groundingChunks : [])) if (g && g.web) source(g.web.uri, g.web.title);
    const u = j.usageMetadata || {};
    return { text, sources, model, usage: { prompt_tokens: (u.promptTokenCount || 0) + (u.toolUsePromptTokenCount || 0), completion_tokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0), prompt_tokens_details: { cached_tokens: u.cachedContentTokenCount || 0 } } };
  }
  const extra = {
    openrouter: { plugins: [{ id: 'web', ...(allowed.length ? { include_domains: allowed } : {}), ...(blocked.length ? { exclude_domains: blocked } : {}) }] },
    venice: { venice_parameters: { enable_web_search: 'on', enable_web_citations: true } },
    deepseek: { tools: [{ type: 'deepseek_web_search' }] },
    groq: { tools: [{ type: 'browser_search' }], tool_choice: 'required', reasoning_effort: 'low' },
    openai: {}, // the search model always searches
  };
  if (!Object.hasOwn(extra, kind)) throw Object.assign(new Error('this service has no web search'), { status: 400 });
  const r = await streamChat({ baseUrl, apiKey, signal, extraHeaders, stream: false, body: { model, messages: [{ role: 'user', content: ask }], ...extra[kind] } });
  return { text: r.content, sources: r.sources, usage: r.usage, model: r.model || model };
}

/**
 * Token counts in the shape the UI uses (Anthropic's field names). Cached input is part of
 * prompt_tokens in this API: what was read from the cache (prompt_tokens_details.cached_tokens;
 * DeepSeek: prompt_cache_hit_tokens) and, where the service bills writing to it apart and says how
 * much that was (OpenRouter for Anthropic models: prompt_tokens_details.cache_write_tokens; some
 * gateways pass Anthropic's own cache_creation_input_tokens), what was written. The written count
 * is only in the result when there is one.
 */
function normalizeUsage(u) {
  if (!u) return null;
  const d = u.prompt_tokens_details || {}, n = v => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  const cached = n(d.cached_tokens) || n(u.prompt_cache_hit_tokens) || n(u.cache_read_input_tokens);
  const written = n(d.cache_write_tokens) || n(u.cache_creation_input_tokens);
  return { input_tokens: Math.max(0, (u.prompt_tokens || 0) - cached - written), cache_read_input_tokens: cached, output_tokens: u.completion_tokens || 0, ...(written ? { cache_creation_input_tokens: written } : {}) };
}

module.exports = { streamChat, listModels, getJson, postJson, webSearch, normalizeUsage, errorText, pricingOf, replyUsd, rateLimitsOf, resetAt };
