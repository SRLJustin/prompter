'use strict';
// A chat turn of the Gemini CLI over the Agent Client Protocol (`gemini --acp`), driven by
// ../../agent/bridge.js. Written from the CLI's source (packages/cli/src/acp/, v0.72 and the 0.73
// nightlies) and @agentclientprotocol/sdk 0.16.1, without a CLI to run against: what is read from
// the source and what is a guess is said where it matters.
//
// What ACP gives over the old `gemini -o stream-json` turn:
//  - approvals: a tool call the approval mode does not allow is put to the user in the chat
//    (session/request_permission), where stream-json could only deny it;
//  - the permission mode can change while the turn runs (session/set_mode);
//  - thinking streams (agent_thought_chunk), edits come with their diff, token usage per model;
//  - messages sent into a running turn go in as the next prompt of the same session;
//  - Prompter's MCP servers go to the session itself (session/new mcpServers), no settings file.
// What it does not give: a shell command's output before it ends. Gemini runs tools without an
// output callback in ACP mode and never uses client terminals (acp/acpSession.ts).
//
// Session ids are the CLI's own (the chat recording's sessionId), so sessions.js reads them as
// before and `gemini --resume <id>` opens them in the terminal.

const { mapTool } = require('./tools');

const PROTOCOL_VERSION = 1;
// Prompter's permission mode ids -> ACP mode ids (acp/acpUtils.ts buildAvailableModes).
const MODE = { plan: 'plan', default: 'default', acceptEdits: 'autoEdit', bypassPermissions: 'yolo' };
const STOP_NOTE = {
  max_turn_requests: 'Gemini stopped: the turn reached its limit of model calls (or a loop was detected). Send another message to continue.',
  max_tokens: 'Gemini stopped: the context window is full.',
  refusal: 'Gemini refused to continue.',
};

const str = v => (typeof v === 'string' ? v : '');
const textOf = c => (c && c.type === 'text' ? str(c.text) : '');
const contentText = list => (Array.isArray(list) ? list : []).map(c => (c && c.type === 'content' ? textOf(c.content) : c && c.type === 'diff' ? `${c.oldText ? 'Edited' : 'Wrote'} ${str(c.path)}` : '')).filter(Boolean).join('\n');

/**
 * An ACP tool call -> the tool_use Prompter's chat renders. ACP has no tool name or raw arguments
 * here (Gemini leaves rawInput out), only a kind, a title (the tool's own description of the call),
 * locations and content, so the call is rebuilt from those.
 */
function toolUseOf(tc) {
  const kind = str(tc.kind), title = str(tc.title), loc = Array.isArray(tc.locations) && tc.locations[0] && str(tc.locations[0].path);
  const diff = (Array.isArray(tc.content) ? tc.content : []).find(c => c && c.type === 'diff');
  const mcp = tc._meta && tc._meta['gemini-cli'] && tc._meta['gemini-cli'].mcp;
  if (mcp && mcp.server_name && mcp.tool_name) return { name: `mcp__${mcp.server_name}__${mcp.tool_name}`, input: { description: title } };
  if (diff) {
    const created = !diff.oldText || (diff._meta && diff._meta.kind === 'add');
    return created ? { name: 'Write', input: { file_path: str(diff.path), content: str(diff.newText) } }
      : { name: 'Edit', input: { file_path: str(diff.path), old_string: str(diff.oldText), new_string: str(diff.newText) } };
  }
  switch (kind) {
    case 'execute': {
      // run_shell_command describes itself as "<command> [in <dir>] (<description>)".
      const m = /^([\s\S]*?)(?: \[in ([^\]]+)\])?(?: \(([^()]*)\))?$/.exec(title) || [];
      return { name: 'Bash', input: { command: (m[1] || title).trim(), ...(m[3] ? { description: m[3] } : {}) } };
    }
    case 'read': return { name: 'Read', input: { file_path: loc || title } };
    case 'edit': return { name: 'Edit', input: { file_path: loc || title, old_string: '', new_string: '' } };
    case 'delete': return { name: 'Bash', input: { command: `rm ${loc || title}`, description: title } };
    case 'move': return { name: 'Bash', input: { command: `mv ${title}`, description: title } };
    case 'search': return { name: 'Grep', input: { pattern: title, ...(loc ? { path: loc } : {}) } };
    case 'fetch': return /^https?:\/\//.test(title) ? { name: 'WebFetch', input: { url: title } } : { name: 'WebSearch', input: { query: title } };
    case 'think': return { name: 'Task', input: { description: title, prompt: title } };
    default: return { name: kind && kind !== 'other' ? kind : 'tool', input: { description: title } };
  }
}

function createSession({ spec, rpc, emit, ask, signal }) {
  let sessionId = spec.sessionId || null, model = spec.model || null, replaying = false, mode = null, modes = [];
  let msg = null; // the assistant message being streamed: { text, thinking }
  let lastText = '';
  const shown = new Map(); // toolCallId -> tool_use shown (or held back: an edit waits for its diff)
  const waits = new Set(); // permission requests not answered yet: cancelled when the turn stops
  const queue = []; let inputDone = false, wake = null, prompting = false, cancelNow = false;
  const total = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 };
  const byModel = {};

  const assistant = content => emit({ type: 'assistant', message: { role: 'assistant', ...(model ? { model } : {}), content } });
  function flush() {
    if (!msg) return;
    const m = msg; msg = null;
    const content = [];
    if (m.thinking.trim()) content.push({ type: 'thinking', thinking: m.thinking.trim() });
    const text = m.text.split('\n').filter(l => !/^\[MODE_UPDATE\] /.test(l)).join('\n');
    if (text.trim()) { content.push({ type: 'text', text }); lastText = text; }
    if (content.length) assistant(content);
  }
  function chunk(kind, text, meta) {
    if (!msg) { msg = { text: '', thinking: '' }; emit({ type: 'delta', kind: 'start' }); }
    // A stream the CLI retried: what was written of this message is dropped (acp/acpSession.ts, #30165).
    if (meta && meta.reset && kind === 'text') { msg.text = ''; emit({ type: 'delta', kind: 'start' }); }
    if (kind === 'text') msg.text += text; else msg.thinking += text;
    emit({ type: 'delta', kind, text });
  }
  function showTool(tc) {
    const id = str(tc.toolCallId); if (!id || shown.has(id)) return shown.get(id);
    const use = toolUseOf(tc);
    // An edit that waits for no approval has no diff yet: it is shown with its result, diff included.
    if (use.name === 'Edit' && !use.input.old_string && !use.input.new_string && tc.status !== 'completed' && tc.status !== 'failed') { shown.set(id, null); return null; }
    flush();
    assistant([{ type: 'tool_use', id, name: use.name, input: use.input }]);
    shown.set(id, use);
    return use;
  }
  function toolDone(tc) {
    const id = str(tc.toolCallId); if (!id) return;
    if (!shown.get(id)) { shown.delete(id); showTool({ ...tc, status: 'completed' }); }
    const failed = tc.status === 'failed';
    emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: contentText(tc.content), is_error: failed }] } });
  }

  function onNotification(method, p) {
    if (method !== 'session/update' || !p || !p.update) return;
    if (replaying) return; // session/load replays the history first: it is already in the chat
    const u = p.update;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': { const t = textOf(u.content); if (t) chunk('text', t, u._meta); break; }
      case 'agent_thought_chunk': { const t = textOf(u.content); if (t) chunk('thinking', t, u._meta); break; }
      case 'tool_call':
        if (u.status === 'completed' || u.status === 'failed') { showTool(u); toolDone(u); } else showTool(u);
        break;
      case 'tool_call_update':
        if (u.status === 'completed' || u.status === 'failed') toolDone(u);
        else if (u.status === 'in_progress' && !shown.has(str(u.toolCallId))) showTool(u);
        break;
      case 'usage_update':
        break; // context fill of the last model call; the turn's totals come with its result
      default:
    }
  }

  async function onRequest(method, p) {
    if (method === 'session/request_permission') {
      const options = Array.isArray(p && p.options) ? p.options : [];
      const pick = kinds => (options.find(o => kinds.includes(o.kind)) || {}).optionId;
      const cancelled = { outcome: { outcome: 'cancelled' } };
      if (signal.aborted) return cancelled;
      const use = showTool({ ...(p.toolCall || {}), status: 'pending' }) || toolUseOf(p.toolCall || {});
      let done;
      const w = new Promise(res => { done = res; });
      waits.add(done);
      ask(use.name, use.input).then(d => done(d), () => done(null));
      const d = await w; waits.delete(done);
      if (!d || signal.aborted) return d === undefined || signal.aborted ? cancelled : { outcome: { outcome: 'selected', optionId: pick(['reject_once', 'reject_always']) || 'cancel' } };
      if (!d.allow) return { outcome: { outcome: 'selected', optionId: pick(['reject_once', 'reject_always']) || 'cancel' } };
      // "Always allow" in the card: for this session ("proceed_always"), never saved to the user's settings.
      const always = d.always && (options.find(o => o.optionId === 'proceed_always' || o.optionId === 'proceed_always_tool') || {}).optionId;
      return { outcome: { outcome: 'selected', optionId: always || pick(['allow_once']) || 'proceed_once' } };
    }
    // fs/* and terminal/* are not offered in initialize, so Gemini does not call them.
    const e = new Error(`Method not found: ${method}`); e.code = -32601; throw e;
  }

  async function setMode(id) {
    const want = Object.hasOwn(MODE, id) ? MODE[id] : null;
    if (!want || !sessionId || want === mode) return;
    if (modes.length && !modes.includes(want)) return;
    try { await rpc.request('session/set_mode', { sessionId, modeId: want }); mode = want; } catch {}
  }

  function noteUsage(r) {
    const u = r && r.usage;
    if (u) {
      const cached = Number(u.cachedReadTokens) || 0;
      total.input_tokens += Math.max(0, (Number(u.inputTokens) || 0) - cached);
      total.output_tokens += Number(u.outputTokens) || 0;
      total.cache_read_input_tokens += cached;
    }
    const mu = r && r._meta && r._meta.quota && r._meta.quota.model_usage;
    for (const x of Array.isArray(mu) ? mu : []) {
      if (!x || typeof x.model !== 'string') continue;
      const t = x.token_count || {}, b = byModel[x.model] || (byModel[x.model] = { inputTokens: 0, outputTokens: 0 });
      b.inputTokens += Number(t.input_tokens) || 0; b.outputTokens += Number(t.output_tokens) || 0;
      model = x.model;
    }
  }

  async function prompt(text) {
    prompting = true;
    const started = Date.now();
    try {
      const r = await rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      flush(); noteUsage(r);
      const stop = r && r.stopReason;
      const interrupted = stop === 'cancelled';
      const note = STOP_NOTE[stop];
      emit({ type: 'result', isError: false, ...(interrupted ? { subtype: 'interrupted' } : stop ? { subtype: stop } : {}), result: [lastText, note].filter(Boolean).join('\n\n'), durationMs: Date.now() - started, usage: { ...total }, ...(Object.keys(byModel).length ? { modelUsage: { ...byModel } } : {}), sessionId });
      return interrupted ? 130 : 0;
    } catch (e) {
      flush();
      // Errors carry the HTTP status as their code (acp/acpErrors.ts): 429 is a rate limit.
      emit({ type: 'result', isError: true, subtype: signal.aborted ? 'interrupted' : 'error', result: signal.aborted ? 'Interrupted' : String(e.message || e), durationMs: Date.now() - started, usage: { ...total }, sessionId });
      return signal.aborted ? 130 : 1;
    } finally { prompting = false; }
  }

  function cancel() {
    if (sessionId && prompting) try { rpc.notify('session/cancel', { sessionId }); } catch {}
    // Gemini waits for an open permission request even after a cancel: answer it.
    for (const done of waits) done(undefined);
  }

  async function run() {
    signal.addEventListener('abort', cancel, { once: true });
    const init = await rpc.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'prompter', title: 'Prompter', version: String(spec.clientVersion || '') } });
    if (init && Number(init.protocolVersion) !== PROTOCOL_VERSION) throw new Error(`Gemini CLI speaks ACP version ${init.protocolVersion}; Prompter speaks ${PROTOCOL_VERSION}. Update ${Number(init.protocolVersion) > PROTOCOL_VERSION ? 'Prompter' : 'the Gemini CLI'}.`);
    const servers = acpServers(spec.mcpServers);
    let s;
    try { s = await open(servers); }
    catch (e) {
      // No sign-in method chosen yet in the CLI's settings: with an API key in the environment it
      // can be chosen now (this writes security.auth.selectedType to ~/.gemini/settings.json, as
      // signing in in the CLI does). Otherwise the user has to sign in once in the terminal.
      if (e.code === -32000 && process.env.GEMINI_API_KEY) { await rpc.request('authenticate', { methodId: 'gemini-api-key' }); s = await open(servers); }
      else if (e.code === -32000) throw new Error(`${e.message} Sign in to the Gemini CLI once: open the terminal view (or run \`gemini\`) and pick a sign-in method, or set GEMINI_API_KEY.`);
      else throw e;
    }
    modes = s && s.modes && Array.isArray(s.modes.availableModes) ? s.modes.availableModes.map(m => m && m.id).filter(Boolean) : [];
    mode = s && s.modes ? s.modes.currentModeId : null;
    if (!spec.model && s && s.models && typeof s.models.currentModelId === 'string') model = s.models.currentModelId;
    emit({ type: 'init', sessionId, model: model || undefined, cwd: spec.cwd, permissionMode: spec.permissionMode || undefined });
    if (spec.permissionMode) {
      await setMode(spec.permissionMode);
      if (MODE[spec.permissionMode] !== mode && MODE[spec.permissionMode]) emit({ type: 'note', kind: 'hook', title: `Gemini runs in ${mode || 'its default'} mode`, text: modes.includes(MODE[spec.permissionMode]) ? 'The CLI did not switch modes (an untrusted folder keeps the default mode).' : `The CLI does not offer the ${MODE[spec.permissionMode]} mode here (plan mode can be turned off in its settings).` });
    }
    let code = await prompt(spec.text);
    // Messages sent into the turn: each is the session's next prompt, until stdin ends.
    // Stopped while waiting for input (runs.js ends an idle turn whose input it closed): done.
    signal.addEventListener('abort', () => { if (wake) wake(); }, { once: true });
    for (;;) {
      if (signal.aborted) return queue.length ? 130 : code;
      if (!queue.length) {
        if (inputDone) return code;
        await new Promise(res => { wake = res; });
        wake = null;
        continue;
      }
      const next = queue.shift();
      emit({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: next }] }, pushed: true });
      code = await prompt(next);
    }
  }
  async function open(servers) {
    if (sessionId) {
      replaying = true;
      try { return await rpc.request('session/load', { sessionId, cwd: spec.cwd, mcpServers: servers }); } finally { replaying = false; }
    }
    const r = await rpc.request('session/new', { cwd: spec.cwd, mcpServers: servers });
    sessionId = r && r.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('Gemini CLI started no session');
    return r;
  }

  return {
    run, onNotification, onRequest, setMode,
    id: () => sessionId,
    push(text, now) {
      queue.push(text);
      // "Send now": the running prompt is cancelled and the message goes in at once (a new prompt
      // of the session would abort it anyway).
      if (now && prompting && !cancelNow) { cancelNow = true; cancel(); setTimeout(() => { cancelNow = false; }, 1000); }
      if (wake) wake();
    },
    inputEnded() { inputDone = true; if (wake) wake(); },
  };
}

/** Prompter's MCP servers ({ name: { command, args, env } }) as ACP stdio servers. */
function acpServers(servers) {
  const out = [];
  for (const [name, s] of Object.entries(servers && typeof servers === 'object' ? servers : {})) {
    if (!s || typeof s.command !== 'string' || !s.command) continue;
    out.push({ name, command: s.command, args: (Array.isArray(s.args) ? s.args : []).map(String), env: Object.entries(s.env && typeof s.env === 'object' ? s.env : {}).filter(([, v]) => v != null).map(([k, v]) => ({ name: k, value: String(v) })) });
  }
  return out;
}

module.exports = { createSession, toolUseOf, acpServers, MODE };
