'use strict';
// Translates the CLI's `--output-format stream-json` lines into Prompter's UI events.
//
// UI events: init, delta {kind: start|text|thinking|usage|tick}, assistant, user, sub (a subagent's message,
// with the Agent tool_use id it belongs to), result, ratelimit.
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
        // Tool input being written: nothing to show, but it counts toward the live token counter.
        else if (se.delta.type === 'input_json_delta' && se.delta.partial_json) out.events.push({ type: 'delta', kind: 'tick', chars: se.delta.partial_json.length });
      }
      // The API's own count of this message's output tokens so far (exact).
      else if (se.type === 'message_delta' && se.usage && se.usage.output_tokens > 0) out.events.push({ type: 'delta', kind: 'usage', output: se.usage.output_tokens });
    } else if (ev.type === 'rate_limit_event' && ev.rate_limit_info) {
      // Normalized here: this event's utilization is a 0..1 fraction, get_usage's is 0..100.
      out.rateLimit = snapshot(fromRateLimitEvent(ev.rate_limit_info), 'rate_limit_event');
    } else if (ev.type === 'assistant' || ev.type === 'user') {
      if (ev.parent_tool_use_id) { if (ev.type === 'assistant') out.events.push({ type: 'sub', parent: ev.parent_tool_use_id, message: ev.message }); return out; }
      // Injected user messages (skill instructions, notices) are not the user's: flagged for the UI.
      out.events.push({ type: ev.type, message: ev.message, uuid: ev.uuid || null, ...(ev.isSynthetic || ev.isMeta ? { meta: true } : {}), ...(ev.sourceToolUseID ? { source: ev.sourceToolUseID } : {}) });
    } else if (ev.type === 'result') {
      out.events.push({ type: 'result', isError: ev.is_error, result: ev.result, cost: ev.total_cost_usd, durationMs: ev.duration_ms, subtype: ev.subtype, usage: ev.usage, modelUsage: ev.modelUsage });
    }
    return out;
  };
}

module.exports = { createTurnParser };
