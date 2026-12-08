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
// What it does not give (acp/acpSession.ts, main branch, December 2026):
//  - a shell command's output before it ends, and a sub-agent's activity: every tool is run as
//    `invocation.execute({ abortSignal })`, without the `updateOutput` callback both report through;
//  - client terminals: the only client capability the CLI reads is `fs` (acpSessionManager.ts:
//    `if (this.clientCapabilities?.fs)`), so offering `terminal` changes nothing;
//  - a plan: there is no `plan` session update. The todo list is a tool (write_todos) whose ACP
//    update carries a title ("Set 3 todo(s)") and no content (toToolCallContent returns null for
//    its { todos } display), and a sub-agent's result is dropped the same way;
//  - compaction on request, and the limits of the account (_meta.quota holds token counts only).
// What ACP leaves out of a tool call is in the session file the CLI writes as it goes (the call's
// name, arguments and result: chatRecordingService.recordToolCalls, an appendFileSync right after
// the `completed` update), and the tool's name is the start of its call id (core/turn.ts:
// `callId = \`${name}__${rawCallId}\``). The bridge reads both: the todo list, results the terminal
// UI would not print (a file read, a sub-agent's answer), and sub-agents' steps from their own
// session files (chats/<session id>/<agent>.jsonl), which is the part that is a guess: that
// folder is where chatRecordingService.ts puts a sub-agent's log, but that a sub-agent run from
// ACP records there, under this session's id, was not seen running.
//
// Session ids are the CLI's own (the chat recording's sessionId), so sessions.js reads them as
// before and `gemini --resume <id>` opens them in the terminal.

const fs = require('fs');
const path = require('path');
const { mapTool } = require('./tools');
const { findToolCall, fileOf, parseSession, toMessages, contextWindowOf } = require('./sessions');
const { priceFor } = require('./costs');
const { imagesIn } = require('../../attachments');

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
/** The tool's name: the start of the call id the CLI makes (core/turn.ts), '' when it has another shape. */
const toolNameOf = id => (/^([A-Za-z][\w.-]*?)__/.exec(str(id)) || [])[1] || '';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const contentText = list => (Array.isArray(list) ? list : []).map(c => (c && c.type === 'content' ? textOf(c.content) : c && c.type === 'diff' ? `${c.oldText ? 'Edited' : 'Wrote'} ${str(c.path)}` : '')).filter(Boolean).join('\n');

/**
 * An ACP tool call -> the tool_use Prompter's chat renders. ACP has no tool name or raw arguments
 * here (Gemini leaves rawInput out), only a kind, a title (the tool's own description of the call),
 * locations and content, so the call is rebuilt from those.
 */
function toolUseOf(tc) {
  const kind = str(tc.kind), title = str(tc.title), name = toolNameOf(tc.toolCallId), loc = Array.isArray(tc.locations) && tc.locations[0] && str(tc.locations[0].path);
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
    // Sub-agents (Kind.Agent) come as `think` (acpUtils.ts toAcpToolKind); the tool's name is the agent's.
    case 'think': return { name: 'Task', input: { description: title, prompt: title, ...(name ? { subagent_type: name } : {}) } };
    default: return { name: name || (kind && kind !== 'other' ? kind : 'tool'), input: { description: title } };
  }
}

function createSession({ spec, rpc, emit, ask, signal }) {
  let sessionId = spec.sessionId || null, model = spec.model || null, replaying = false, mode = null, modes = [];
  let msg = null; // the assistant message being streamed: { text, thinking }
  let lastText = '';
  let canImage = false;     // initialize's promptCapabilities.image
  let ctx = null;           // the last usage_update: { used, size }
  let thoughts = 0;         // thinking tokens of the turn (the result's usage.thoughtTokens)
  let sessionFile = null;   // the CLI's own log of this session, once it exists
  let chain = Promise.resolve(); // updates are handled one after the other, in the order they came
  const shown = new Map(); // toolCallId -> tool_use shown (or held back: an edit waits for its diff)
  const waits = new Set(); // permission requests not answered yet: cancelled when the turn stops
  const queue = []; let inputDone = false, wake = null, prompting = false, cancelNow = false;
  const total = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 };
  const byModel = {};
  // Prompter's settings (index.js buildTurn): Thinking text off shows no thoughts (the CLI
  // streams them whatever is asked: defaultModelConfigs.ts sets includeThoughts for every chat
  // model, and ACP has no switch); Subagents off keeps a sub-agent's steps but not what it writes.
  const showThinking = spec.thinking !== false, subText = spec.subagentText !== false;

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
    // The todo list has only a title until it is done ("Set 3 todo(s)"): it is shown then, with its items.
    if (toolNameOf(id) === 'write_todos' && tc.status !== 'completed' && tc.status !== 'failed') { shown.set(id, null); return null; }
    flush();
    assistant([{ type: 'tool_use', id, name: use.name, input: use.input }]);
    shown.set(id, use);
    return use;
  }
  /** The call as the CLI recorded it (see the header), waited for briefly: it is written right after the update. */
  async function recorded(callId) {
    for (let i = 0; i < 6 && !signal.aborted; i++) {
      try { if (!sessionFile) sessionFile = fileOf(sessionId); } catch {}
      if (!sessionFile) return null; // no log to read (it exists from the session's first message on)
      const r = findToolCall(sessionFile, callId);
      if (r) return r;
      await sleep(40);
    }
    return null;
  }
  async function toolDone(tc) {
    const id = str(tc.toolCallId); if (!id) return;
    const failed = tc.status === 'failed', name = toolNameOf(id), held = !shown.get(id);
    let text = contentText(tc.content);
    if (sub && sub.id === id) await endSub();
    // The todo list, and a result ACP left empty: taken from the session file.
    const rec = (held && name === 'write_todos') || (!text && !failed) ? await recorded(id) : null;
    if (held) {
      shown.delete(id);
      if (name === 'write_todos' && rec) { const use = mapTool('write_todos', rec.args); flush(); assistant([{ type: 'tool_use', id, name: use.name, input: use.input }]); shown.set(id, use); }
      else showTool({ ...tc, status: 'completed' });
    }
    if (!text && rec) text = rec.result;
    emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: failed }] } });
  }

  // A running sub-agent: its steps are read from the log the CLI keeps of it, since ACP reports
  // none. Tools run one at a time over ACP (`for (const tReq of toolCallRequests) await
  // this.runTool`), so a sub-agent log written while this call runs is this call's.
  let sub = null; // { id, since, seen: Map<file, bytes read>, timer }
  function startSub(id) {
    if (sub) return;
    sub = { id, since: Date.now() - 2000, seen: new Map(), timer: setInterval(() => { try { readSub(); } catch {} }, 400) };
    if (sub.timer.unref) sub.timer.unref();
  }
  function readSub() {
    if (!sub) return;
    if (!sessionFile) sessionFile = fileOf(sessionId);
    if (!sessionFile) return;
    const dir = path.join(path.dirname(sessionFile), sessionId);
    let names = []; try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue;
      const file = path.join(dir, n);
      let st; try { st = fs.statSync(file); } catch { continue; }
      const from = sub.seen.get(file) || 0;
      if (st.mtimeMs < sub.since || st.size <= from || st.size - from > 16 * 1024 * 1024) continue;
      const buf = Buffer.alloc(st.size - from), fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, buf, 0, buf.length, from); } finally { fs.closeSync(fd); }
      const end = buf.lastIndexOf(10); if (end < 0) continue; // only whole lines
      sub.seen.set(file, from + end + 1);
      const s = parseSession('{"sessionId":"x","projectHash":""}\n' + buf.toString('utf8', 0, end));
      for (const m of s ? toMessages(s.messages.filter(r => r.type === 'gemini')) : []) {
        let message = m.message;
        if (Array.isArray(message.content) && (!subText || !showThinking)) {
          const content = message.content.filter(b => b && !(b.type === 'thinking' && (!subText || !showThinking)) && !(b.type === 'text' && !subText));
          if (!content.length) continue;
          message = { ...message, content };
        }
        emit({ type: 'sub', parent: sub.id, message });
      }
    }
  }
  async function endSub() {
    clearInterval(sub.timer);
    try { readSub(); } catch {}
    sub = null;
  }

  // An update may have to wait for the session file (toolDone), and the ones after it for it.
  function onNotification(method, p) {
    if (method !== 'session/update' || !p || !p.update) return;
    const was = replaying;
    chain = chain.then(() => handle(p.update, was)).catch(() => {});
  }
  async function handle(u, replayed) {
    // The commands this session takes (acpSession.ts sendAvailableCommands: name and description),
    // sent right after session/new and session/load answer.
    if (u.sessionUpdate === 'available_commands_update') {
      const commands = (Array.isArray(u.availableCommands) ? u.availableCommands : []).filter(c => c && typeof c.name === 'string' && c.name.trim()).slice(0, 200)
        .map(c => ({ name: c.name.trim(), description: str(c.description), argumentHint: str(c.input && c.input.hint) }));
      if (commands.length) emit({ type: 'commands', commands });
      return;
    }
    if (replayed) return; // session/load replays the history first: it is already in the chat
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': { const t = textOf(u.content); if (t) chunk('text', t, u._meta); break; }
      case 'agent_thought_chunk': { const t = textOf(u.content); if (t) { if (showThinking) chunk('thinking', t, u._meta); else emit({ type: 'delta', kind: 'tick', chars: t.length }); } break; }
      case 'tool_call':
        if (u.status === 'completed' || u.status === 'failed') { showTool(u); await toolDone(u); } else { showTool(u); if (u.kind === 'think' && u.status === 'in_progress') startSub(str(u.toolCallId)); }
        break;
      case 'tool_call_update':
        if (u.status === 'completed' || u.status === 'failed') await toolDone(u);
        else if (u.status === 'in_progress' && !shown.has(str(u.toolCallId))) showTool(u);
        break;
      case 'usage_update':
        // After each call to the model: what it read and wrote, and the model's window
        // (`used: turnInputTokens + turnOutputTokens, size: tokenLimit(model)`). The window goes
        // out with the result (modelUsage.contextWindow), and the size picks the price tier.
        if (Number(u.size) > 0) ctx = { used: Number(u.used) || 0, size: Number(u.size) };
        break;
      default:
    }
  }

  async function onRequest(method, p) {
    if (method === 'session/request_permission') {
      const options = Array.isArray(p && p.options) ? p.options : [];
      const pick = kinds => (options.find(o => kinds.includes(o.kind)) || {}).optionId;
      const cancelled = { outcome: { outcome: 'cancelled' } };
      await chain; // the tool_call update sent just before it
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
      total.output_tokens += (Number(u.outputTokens) || 0) + (Number(u.thoughtTokens) || 0); // thinking is output the API counts apart
      thoughts += Number(u.thoughtTokens) || 0;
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

  /**
   * Per model: tokens, the context window, and the turn's cost at API prices (costs.js) when every
   * model of it has a price. ACP splits only input and output by model; the cached part and the
   * thinking are the turn's, so they are put on its last model (a turn nearly always has one).
   */
  function usageOut() {
    const names = Object.keys(byModel), mu = {};
    let cost = 0, priced = names.length > 0;
    for (const m of names) {
      const b = byModel[m], last = m === names[names.length - 1];
      const cached = last ? Math.min(total.cache_read_input_tokens, b.inputTokens) : 0, out = b.outputTokens + (last ? thoughts : 0);
      mu[m] = { inputTokens: b.inputTokens, outputTokens: out, ...(cached ? { cacheReadInputTokens: cached } : {}), contextWindow: (last && ctx && ctx.size) || contextWindowOf(m) };
      // The price tier goes by the size of one request: the last one's is known (usage_update).
      const p = priceFor(m, { promptTokens: ctx ? ctx.used : 0 });
      if (!p) priced = false; else cost += ((b.inputTokens - cached) * p.in + out * p.out + cached * p.cache) / 1e6;
    }
    return { ...(names.length ? { modelUsage: mu } : {}), ...(priced ? { cost } : {}) };
  }
  /** The message as ACP content: its text, then the images it attaches (acpSession.ts turns them into inlineData). */
  function blocks(text) {
    const out = [{ type: 'text', text }];
    if (!canImage || !spec.dataDir) return out;
    let size = 0;
    for (const im of imagesIn(spec.dataDir, text)) {
      let data; try { data = fs.readFileSync(im.path).toString('base64'); } catch { continue; }
      if ((size += data.length) > 40 * 1024 * 1024) break; // one JSON line: kept well under what a pipe reader takes
      out.push({ type: 'image', mimeType: im.type, data });
    }
    return out;
  }

  async function prompt(text) {
    prompting = true;
    lastText = ''; // a prompt that says nothing (a command without output) must not repeat the last answer
    const started = Date.now();
    try {
      const r = await rpc.request('session/prompt', { sessionId, prompt: blocks(text) });
      await chain;
      if (sub) await endSub(); // a sub-agent whose call never reported its end (stopped)
      flush(); noteUsage(r);
      const stop = r && r.stopReason;
      const interrupted = stop === 'cancelled';
      const note = STOP_NOTE[stop];
      emit({ type: 'result', isError: false, ...(interrupted ? { subtype: 'interrupted' } : stop ? { subtype: stop } : {}), result: [lastText, note].filter(Boolean).join('\n\n'), durationMs: Date.now() - started, usage: { ...total }, ...usageOut(), sessionId });
      return interrupted ? 130 : 0;
    } catch (e) {
      await chain;
      if (sub) await endSub();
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
    canImage = !!(init && init.agentCapabilities && init.agentCapabilities.promptCapabilities && init.agentCapabilities.promptCapabilities.image === true);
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
    // The models this account can pick (acpUtils.ts buildAvailableModels): the provider remembers them for its picker.
    if (s && s.models && Array.isArray(s.models.availableModels) && s.models.availableModels.length) emit({ type: 'models', models: s.models.availableModels.slice(0, 100).map(m => ({ modelId: str(m && m.modelId), name: str(m && m.name), description: str(m && m.description) })) });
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
      const next = queue.shift().text;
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
    /** Take back a message that still waits for its prompt. */
    retract(id) { const i = queue.findIndex(q => q.id === id); if (i >= 0) queue.splice(i, 1); return i >= 0; },
    push(text, now, id) {
      queue.push({ text, id });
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

module.exports = { createSession, toolUseOf, toolNameOf, acpServers, MODE };
