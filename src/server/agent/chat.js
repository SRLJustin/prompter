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
async function streamChat({ baseUrl, apiKey, body, signal, onDelta = () => {}, extraHeaders = null }) {
  let res;
  try { res = await fetch(`${baseUrl}/chat/completions`, { method: 'POST', headers: headers(apiKey, extraHeaders), body: JSON.stringify({ ...body, stream: true }), signal }); }
  catch (e) {
    if (e.name === 'AbortError') throw e;
    throw Object.assign(new Error(`Could not reach ${baseUrl}: ${(e.cause && e.cause.message) || e.message}`), { status: 0 });
  }
  if (!res.ok) throw Object.assign(new Error(errorText(res.status, await res.text().catch(() => ''))), { status: res.status });

  const out = { content: '', reasoning: '', toolCalls: [], usage: null, finish: null, model: null };
  const byIndex = new Map();
  let lastIndex = 0;
  const handle = data => {
    let j; try { j = JSON.parse(data); } catch { return; }
    if (j.error) throw Object.assign(new Error(typeof j.error === 'string' ? j.error : j.error.message || JSON.stringify(j.error)), { status: 500 });
    if (j.model) out.model = j.model;
    if (j.usage) out.usage = j.usage;
    const ch = j.choices && j.choices[0];
    if (!ch) return;
    if (ch.finish_reason) out.finish = ch.finish_reason;
    const d = ch.delta || ch.message || {};
    // The thinking text has no standard field: DeepSeek sends reasoning_content, OpenRouter and Ollama reasoning.
    const think = typeof d.reasoning_content === 'string' ? d.reasoning_content : typeof d.reasoning === 'string' ? d.reasoning : '';
    if (think) { out.reasoning += think; onDelta({ kind: 'thinking', text: think }); }
    if (typeof d.content === 'string' && d.content) { out.content += d.content; onDelta({ kind: 'text', text: d.content }); }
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
function replyUsd(usage, price) {
  if (!usage || !price || !(price.inputTokens >= 0) || !(price.outputTokens >= 0)) return null;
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

module.exports = { streamChat, listModels, getJson, normalizeUsage, errorText, pricingOf, replyUsd };
