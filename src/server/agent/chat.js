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
    return list.map(m => (typeof m === 'string' ? { id: m } : { id: m.id || m.name || m.model, contextWindow: m.context_length || m.context_window || null, created: m.created || null, name: m.name && m.name !== m.id ? m.name : null })).filter(m => typeof m.id === 'string' && m.id);
  } finally { clearTimeout(timer); }
}

/** Token counts in the shape the UI uses (Anthropic's field names). */
function normalizeUsage(u) {
  if (!u) return null;
  const cached = (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || u.prompt_cache_hit_tokens || 0;
  return { input_tokens: Math.max(0, (u.prompt_tokens || 0) - cached), cache_read_input_tokens: cached, output_tokens: u.completion_tokens || 0 };
}

module.exports = { streamChat, listModels, normalizeUsage, errorText };
