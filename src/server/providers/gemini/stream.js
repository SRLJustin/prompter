'use strict';
// Translates `gemini --output-format stream-json` lines into Prompter's UI events.
//
// Event schema (packages/core/src/output/types.ts, v0.71), one JSON object per line:
//   init        { session_id, model }
//   message     { role: 'user' | 'assistant', content, delta? }   assistant text arrives as deltas
//   tool_use    { tool_name, tool_id, parameters }
//   tool_result { tool_id, status: 'success' | 'error', output?, error?: { type, message } }
//   error       { severity: 'warning' | 'error', message }
//   result      { status: 'success' | 'error', error?: { type, message }, stats? }
//
// The stream has no "message complete" event, so a streamed assistant message is closed by
// whatever comes next (a tool call, a non-delta event, the result). Thoughts are not streamed.
// Anything else, including the plain-text lines the CLI may print to stdout, is ignored.

const { mapTool } = require('./tools');

const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);

function createTurnParser() {
  let model = null;
  let open = false, buf = '';   // the assistant message being streamed
  let lastText = '';            // last complete assistant text: the turn's result
  let warning = null;           // last non-fatal `error` event
  let done = false;             // a result was emitted; a turn has exactly one

  const assistant = content => ({ type: 'assistant', message: { role: 'assistant', ...(model ? { model } : {}), content } });
  function flush(events) {
    if (!open) return;
    open = false;
    if (buf) { events.push(assistant([{ type: 'text', text: buf }])); lastText = buf; }
    buf = '';
  }

  function handle(ev, out) {
    const { events } = out;
    if (ev.type === 'init') {
      if (typeof ev.model === 'string') model = ev.model;
      if (typeof ev.session_id !== 'string' || !ev.session_id) return;
      out.sessionId = ev.session_id;
      events.push({ type: 'init', sessionId: ev.session_id, model: model || undefined });
    } else if (ev.type === 'message') {
      if (ev.role !== 'assistant') { flush(events); return; } // the echo of the user's own prompt
      const text = typeof ev.content === 'string' ? ev.content : '';
      if (ev.delta) {
        if (!open) { open = true; buf = ''; events.push({ type: 'delta', kind: 'start' }); }
        if (text) { buf += text; events.push({ type: 'delta', kind: 'text', text }); }
      } else {
        flush(events);
        if (text) { events.push(assistant([{ type: 'text', text }])); lastText = text; }
      }
    } else if (ev.type === 'tool_use') {
      flush(events);
      const t = mapTool(ev.tool_name, ev.parameters);
      events.push(assistant([{ type: 'tool_use', id: String(ev.tool_id || ''), name: t.name, input: t.input }]));
    } else if (ev.type === 'tool_result') {
      flush(events);
      const isError = ev.status === 'error';
      // `output` is only present when the tool's display result is plain text (a file diff, for
      // one, is an object and is left out), so an empty result is normal.
      const text = (isError && ev.error && typeof ev.error.message === 'string' ? ev.error.message : null) ?? (typeof ev.output === 'string' ? ev.output : '');
      events.push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: String(ev.tool_id || ''), content: text, is_error: isError }] } });
    } else if (ev.type === 'error') {
      flush(events);
      const message = typeof ev.message === 'string' && ev.message ? ev.message : 'Gemini CLI reported an error';
      // Warnings ("Loop detected, stopping execution") are followed by the real result, so they
      // only become its text if it fails; an error ends the turn here, and a result line that
      // still follows it is dropped so the UI gets one result.
      if (ev.severity === 'warning') { warning = message; return; }
      if (done) return;
      done = true;
      events.push({ type: 'result', isError: true, result: message, subtype: 'error' });
    } else if (ev.type === 'result') {
      flush(events);
      if (done) return;
      done = true;
      const isError = ev.status !== 'success';
      const s = ev.stats && typeof ev.stats === 'object' ? ev.stats : null;
      const errText = ev.error && typeof ev.error.message === 'string' ? ev.error.message : null;
      events.push({
        type: 'result', isError, subtype: typeof ev.status === 'string' ? ev.status : undefined,
        result: isError ? (errText || warning || lastText || 'The run failed') : lastText,
        // stats.input_tokens is the whole prompt; `input` is the part that was not served from
        // the cache and `cached` the part that was, which is how the UI's fields are split.
        usage: s ? { input_tokens: s.input != null ? num(s.input) : Math.max(0, num(s.input_tokens) - num(s.cached)), output_tokens: num(s.output_tokens), cache_read_input_tokens: num(s.cached) } : undefined,
        durationMs: s && s.duration_ms != null ? num(s.duration_ms) : undefined,
      });
    }
  }

  return function parseLine(line) {
    const out = { events: [] };
    try {
      const ev = JSON.parse(line);
      if (ev && typeof ev === 'object' && !Array.isArray(ev)) handle(ev, out);
    } catch {}
    return out;
  };
}

module.exports = { createTurnParser };
