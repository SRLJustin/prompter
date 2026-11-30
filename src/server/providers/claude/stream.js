'use strict';
// Translates the CLI's `--output-format stream-json` lines into Prompter's UI events.
//
// UI events: init, delta {kind: start|text|thinking}, assistant, user, result, ratelimit.
// The parser also reports the session id, the slash command list and rate-limit info so the
// server can track them without knowing the CLI's format.

const { fromRateLimitEvent, snapshot } = require('./limits');

function createTurnParser() {
  return function parseLine(line) {
    const out = { events: [] };
    let ev; try { ev = JSON.parse(line); } catch { return out; }
    if (ev.session_id) out.sessionId = ev.session_id;
    if (ev.type === 'system' && ev.subtype === 'init') {
      if (Array.isArray(ev.slash_commands)) out.commands = ev.slash_commands;
      out.events.push({ type: 'init', sessionId: ev.session_id, model: ev.model, cwd: ev.cwd, permissionMode: ev.permissionMode, fastMode: ev.fast_mode_state, fastDisabled: ev.fast_mode_disabled_reason || null, outputStyle: ev.output_style });
    } else if (ev.type === 'stream_event') {
      if (ev.parent_tool_use_id) return out;
      const se = ev.event || {};
      if (se.type === 'message_start') out.events.push({ type: 'delta', kind: 'start', id: se.message && se.message.id });
      else if (se.type === 'content_block_delta' && se.delta) {
        if (se.delta.type === 'text_delta') out.events.push({ type: 'delta', kind: 'text', text: se.delta.text });
        else if (se.delta.type === 'thinking_delta') out.events.push({ type: 'delta', kind: 'thinking', text: se.delta.thinking });
      }
    } else if (ev.type === 'rate_limit_event' && ev.rate_limit_info) {
      // Normalized here: this event's utilization is a 0..1 fraction, get_usage's is 0..100.
      out.rateLimit = snapshot(fromRateLimitEvent(ev.rate_limit_info), 'rate_limit_event');
    } else if (ev.type === 'assistant' || ev.type === 'user') {
      if (ev.parent_tool_use_id) return out;
      out.events.push({ type: ev.type, message: ev.message, uuid: ev.uuid || null });
    } else if (ev.type === 'result') {
      out.events.push({ type: 'result', isError: ev.is_error, result: ev.result, cost: ev.total_cost_usd, durationMs: ev.duration_ms, subtype: ev.subtype, usage: ev.usage, modelUsage: ev.modelUsage });
    }
    return out;
  };
}

module.exports = { createTurnParser };
