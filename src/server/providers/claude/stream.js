'use strict';
// Translates the CLI's `--output-format stream-json` lines into Prompter's UI events.
//
// UI events: init, delta {kind: start|text|thinking|usage|tick}, assistant, user (with `detail`:
// what the CLI knows about a tool result beyond its text), sub (a subagent's message or its tool
// results, with the Agent tool_use id it belongs to), divider, note (a hook that failed, an API
// retry), result, ratelimit.
// The parser also reports the session id, the slash command list and rate-limit info so the
// server can track them without knowing the CLI's format.

const { fromRateLimitEvent, snapshot } = require('./limits');

const hunksOf = h => (Array.isArray(h) ? h.filter(x => x && Array.isArray(x.lines)).map(x => ({ oldStart: x.oldStart, newStart: x.newStart, lines: x.lines })) : []);
/**
 * The part of a tool result the model does not get as text (`tool_use_result` in the stream,
 * `toolUseResult` in a transcript) that the UI shows: the patch an edit made, with its line
 * numbers; the files a shell command changed; how an agent's run went. Whole file contents and
 * what the result's text already says are left out.
 */
function toolDetail(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const out = {}, files = [];
  if (Array.isArray(r.structuredPatch) && typeof r.filePath === 'string') { const hunks = hunksOf(r.structuredPatch); if (hunks.length) files.push({ path: r.filePath, hunks }); }
  const bd = r.bashEditDiff;
  if (bd && typeof bd === 'object') {
    for (const f of Array.isArray(bd.files) ? bd.files : []) { const hunks = hunksOf(f && f.hunks); if (hunks.length && typeof f.filePath === 'string') files.push({ path: f.filePath, hunks }); }
    if (Number(bd.moreFiles) > 0) out.moreFiles = Number(bd.moreFiles);
  }
  if (files.length) out.files = files;
  if (r.type === 'create' || r.type === 'update') out.kind = r.type;
  if (r.userModified === true) out.userModified = true;
  if (r.interrupted === true) out.interrupted = true;
  if (typeof r.returnCodeInterpretation === 'string' && r.returnCodeInterpretation) out.exitNote = r.returnCodeInterpretation;
  if (typeof r.backgroundTaskId === 'string') out.backgroundTaskId = r.backgroundTaskId;
  if (typeof r.agentId === 'string') {
    const a = { id: r.agentId };
    for (const [k, v] of [['model', r.resolvedModel], ['tokens', r.totalTokens], ['tools', r.totalToolUseCount], ['durationMs', r.totalDurationMs], ['status', r.status]]) if (typeof v === 'string' || typeof v === 'number') a[k] = v;
    out.agent = a;
  }
  return Object.keys(out).length ? out : null;
}
const hasToolResult = m => Array.isArray(m && m.content) && m.content.some(b => b && b.type === 'tool_result');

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
      // A subagent's messages, and the results of its tool calls (its prompt is the Agent step's brief).
      if (ev.parent_tool_use_id) { if (ev.type === 'assistant' || hasToolResult(ev.message)) out.events.push({ type: 'sub', parent: ev.parent_tool_use_id, message: ev.message }); return out; }
      const detail = ev.type === 'user' ? toolDetail(ev.tool_use_result) : null;
      // Injected user messages (skill instructions, notices) are not the user's: flagged for the UI.
      out.events.push({ type: ev.type, message: ev.message, uuid: ev.uuid || null, ...(ev.isSynthetic || ev.isMeta ? { meta: true } : {}), ...(ev.sourceToolUseID ? { source: ev.sourceToolUseID } : {}), ...(detail ? { detail } : {}) });
    } else if (ev.type === 'system' && ev.subtype === 'compact_boundary') {
      out.events.push({ type: 'divider', text: 'Conversation compacted' });
    } else if (ev.type === 'system' && ev.subtype === 'hook_response' && ev.outcome && ev.outcome !== 'success') {
      const text = [ev.stderr, ev.stdout, ev.output].find(t => typeof t === 'string' && t.trim()) || '';
      out.events.push({ type: 'note', kind: 'hook', bad: true, title: `Hook ${ev.outcome}: ${ev.hook_name || ev.hook_event || 'hook'}`, text: text.trim().slice(0, 4000) });
    } else if (ev.type === 'system' && ev.subtype === 'api_retry') {
      out.events.push({ type: 'note', kind: 'retry', attempt: Number(ev.attempt) || 0, max: Number(ev.max_retries) || 0, text: typeof ev.error === 'string' ? ev.error : ev.error_status != null ? String(ev.error_status) : '' });
    } else if (ev.type === 'result') {
      out.events.push({ type: 'result', isError: ev.is_error, result: ev.result, cost: ev.total_cost_usd, durationMs: ev.duration_ms, subtype: ev.subtype, usage: ev.usage, modelUsage: ev.modelUsage });
    }
    return out;
  };
}

module.exports = { createTurnParser, toolDetail };
