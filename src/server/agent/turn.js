'use strict';
// One chat turn of the built-in agent, as its own process (like one `claude -p` run): it reads the
// turn as JSON on stdin, talks to an OpenAI-compatible API, runs tools and writes Prompter's UI
// events to stdout, one JSON object per line. The transcript is appended to as the turn goes, so a
// stopped or crashed turn keeps what it did.
//
// Started by the API providers (../providers/compat) as `prompter --agent-turn` in the desktop app,
// or `node turn.js` elsewhere. The API key arrives with the turn on stdin (never in the environment
// or the arguments, which commands the agent runs could read), and the folder that stdin file
// lives in is closed to the agent's tools. PROMPTER_AGENT_KEY is only a fallback, removed from the
// environment at once.

const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const path = require('path');
const sessions = require('./sessions');
const { createTools, MODES, MODE_NAME } = require('./tools');
const { streamChat, normalizeUsage, replyUsd } = require('./chat');
const { connectAll } = require('./mcpClient');
const { runBridge, readLines } = require('./bridge');
const instructionSets = require('../instructions');

const MAX_STEPS = 200;

// Compaction: the conversation so far is replaced by a summary the model writes of it, and the
// session carries on from that summary (a { t: 'compact' } record, ./sessions.js). Asked for with
// the message /compact (optionally followed by what to keep in mind), as agent CLIs have it, and
// done unasked at the start of a turn whose conversation has nearly filled the model's context.
// The request is the conversation as it was sent before (same instructions, same tools) with this
// as its last message, so it reads the service's prompt cache where one is still warm.
const COMPACT_RE = /^\/compact(?:\s+([\s\S]*))?$/;
const COMPACT_AT = 0.8; // of the context window
const COMPACT_PROMPT = `The conversation up to here is about to be replaced by a summary, to free context. Write that summary now; it is all you will have of the conversation afterwards. Do not call any tools, and write nothing but the summary.

Cover, in this order and as plain text:
1. What the user asked for and wants, in their own words where the wording matters, including standing instructions and preferences.
2. What was done: decisions and why, files read, created or changed (with paths, and the code or values that matter), commands run and what they showed.
3. Problems met and how they were solved; what was tried and did not work.
4. The state now: what is finished, what is in progress, what is still to do.
5. The next step, if the work was in the middle of something.

Be specific (names, paths, numbers, error texts) and leave out what no longer matters.`;

// `sys` is the session's instruction choice: { set, custom, append } (see runTurn). Without a
// custom prompt it is one of Prompter's instruction sets (../instructions), the default one unless
// the session chose another, with this run's folder, model and permission mode added.
function systemPrompt(spec, mode, sys = {}, canAsk = false) {
  if (sys.custom) return sys.custom + (sys.append ? '\n\n' + sys.append : '');
  const can = mode === 'plan' ? 'You can read and search but not change files or run commands.'
    : `You can read and search, change files ${mode === 'acceptEdits' ? 'inside the working folder' : 'anywhere'}${spec.noShell ? ', but not run shell commands' : mode === 'acceptEdits' ? ' with the file tools, and run shell commands (they start in the working folder)' : ' and run shell commands'}.`;
  const ask = canAsk && mode !== 'bypassPermissions' ? ' A call outside these limits is not refused outright: the user is asked and can allow or deny it. So make the call when the task needs it, instead of asking in text or telling the user to do it.' : '';
  const permissions = `${MODE_NAME[mode]}. ${can}${ask}`;
  const lines = [instructionSets.render(instructionSets.has(sys.set) ? sys.set : instructionSets.DEFAULT_SET, {
    cwd: spec.cwd, platform: `${process.platform} (${os.release()})`, provider: spec.providerName || spec.providerId, model: spec.model, permissions,
  })];
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    try {
      const text = fs.readFileSync(path.join(spec.cwd, name), 'utf8');
      if (text.trim()) { lines.push('', `Project instructions from ${name} in the working folder (follow them):`, '', text.length > 30000 ? text.slice(0, 30000) + '\n... (cut)' : text); break; }
    } catch {}
  }
  if (sys.append) lines.push('', sys.append);
  return lines.join('\n');
}

// MCP tools in the modes without full access: read-only ones in Read only; in Edit files also
// the rest (those that run commands too, as Bash does there) except the ones that drive the app
// window, which could switch the session's own mode.
function mcpAllowed(mcp, full, mode) {
  if (mode === 'bypassPermissions' || mcp.readOnly(full)) return true;
  if (mode === 'plan') return false;
  return !/^app_/.test(mcp.toolName(full) || '');
}

// "Always allow" answers of a session ({ t: 'allow', rule } records): calls the user is not asked
// about again there. A rule is the approve tool's (../mcp/permissionTools.js): { toolName } for a
// whole tool, or with ruleContent for a command line, "git status:*" (that prefix) or the exact
// line. A prefix only covers a plain command: with shell syntax in it, more could run than it names.
const validRule = r => !!r && typeof r === 'object' && typeof r.toolName === 'string' && !!r.toolName && (r.ruleContent == null || typeof r.ruleContent === 'string');
function allowedByRule(rules, name, args) {
  const cmd = args && typeof args.command === 'string' ? args.command.trim() : '';
  return rules.some(r => {
    if (r.toolName !== name) return false;
    if (r.ruleContent == null) return true;
    if (!cmd) return false;
    if (!r.ruleContent.endsWith(':*')) return cmd === r.ruleContent;
    const head = r.ruleContent.slice(0, -2);
    return !/[;&|`$<>(){}\\\r\n]/.test(cmd) && (cmd === head || cmd.startsWith(head + ' '));
  });
}

// Keep the request inside the model's context: the oldest tool outputs are replaced by a stub.
function fitContext(messages, budgetChars) {
  const size = m => (typeof m.content === 'string' ? m.content.length : 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);
  let total = messages.reduce((n, m) => n + size(m), 0);
  for (let i = 0; i < messages.length - 6 && total > budgetChars; i++) {
    const m = messages[i];
    if (m.role !== 'tool' || typeof m.content !== 'string' || m.content.length < 400) continue;
    total -= m.content.length - 60;
    messages[i] = { ...m, content: '[earlier tool output dropped to save context]' };
  }
  return messages;
}

async function runTurn(spec, { apiKey, emit, signal }) {
  const started = Date.now();
  const mode = MODES.includes(spec.permissionMode) ? spec.permissionMode : 'acceptEdits';
  const dir = spec.sessionsDir;
  const sessionId = spec.sessionId || sessions.create(dir, { provider: spec.providerId, cwd: spec.cwd });
  const file = sessions.fileFor(dir, sessionId);
  if (spec.sessionId && !fs.existsSync(file)) throw new Error('session not found');
  emit({ type: 'init', sessionId, model: spec.model, cwd: spec.cwd, permissionMode: mode });

  const recs = sessions.readRecords(file);
  const history = sessions.apiMessages(recs);
  // Instructions belong to the session: a choice sent with a turn (custom prompt, extra
  // instructions, or back to the default) is recorded and used until another one is sent.
  let sys = [...recs].reverse().find(r => r.t === 'system') || {};
  const custom = spec.instructions && spec.instructions.mode === 'custom' && typeof spec.instructions.text === 'string' && spec.instructions.text.trim() ? spec.instructions.text.trim() : null;
  if (spec.instructions || spec.appendSystemPrompt) {
    const set = !custom && spec.instructions && spec.instructions.mode === 'set' && instructionSets.has(spec.instructions.id) ? spec.instructions.id : null;
    sys = { t: 'system', set, custom, append: spec.appendSystemPrompt || null };
    sessions.append(file, sys);
  }
  const compactCmd = COMPACT_RE.exec(spec.text.trim());
  const userRec = compactCmd ? null : sessions.msgRecord({ role: 'user', content: spec.text });
  if (userRec) sessions.append(file, userRec);
  const tools = createTools({ cwd: spec.cwd, mode, addDirs: spec.addDirs || [], signal, deny: spec.denyDirs || [], shell: !spec.noShell });
  const mcp = await connectAll(spec.mcpServers);
  // Prompter's approve tool, when this turn has one: a call the mode refuses is put to the user
  // in the chat instead. It is the turn's own channel, never a tool for the model.
  const approve = typeof spec.approveTool === 'string' && mcp.has(spec.approveTool) ? spec.approveTool : null;
  const rules = recs.filter(r => r.t === 'allow' && validRule(r.rule)).map(r => r.rule);
  // { allow, message } from the user, or null when there was nobody to ask (no approve tool, or
  // the connection to Prompter is gone): the refusal then stands as it is.
  async function askUser(name, args) {
    if (!approve) return null;
    if (allowedByRule(rules, name, args)) return { allow: true };
    const r = await mcp.run(approve, { tool_name: name, input: args, scope: 'session' });
    let d = null; try { d = JSON.parse(r.text); } catch {}
    if (r.isError || !d || typeof d !== 'object') return null;
    if (d.behavior !== 'allow') return { allow: false, message: typeof d.message === 'string' && d.message ? d.message : 'The user denied this action.' };
    const rule = d.updatedPermissions && d.updatedPermissions[0] && d.updatedPermissions[0].rules && d.updatedPermissions[0].rules[0];
    if (validRule(rule)) { rules.push(rule); sessions.append(file, { t: 'allow', rule }); }
    return { allow: true };
  }
  // One tool call under the session's mode; what the mode refuses goes to the user first. A shell
  // command's output goes to the chat as it comes (a 'tooloutput' event with what is new: Prompter
  // keeps the tail, ../taskOutput.js), before its result.
  async function callTool(name, args, id) {
    if (name !== approve && tools.has(name)) {
      const onOutput = id ? append => emit({ type: 'tooloutput', tool: id, append }) : null;
      const res = await tools.run(name, args, { onOutput });
      if (!res.askable) return res;
      const d = await askUser(name, args);
      return !d ? res : d.allow ? tools.run(name, args, { approved: true, onOutput }) : { text: d.message, isError: true };
    }
    if (name !== approve && mcp.has(name)) {
      if (mcpAllowed(mcp, name, mode)) return mcp.run(name, args);
      const d = await askUser(name, args);
      if (d) return d.allow ? mcp.run(name, args) : { text: d.message, isError: true };
      return { text: `${name} needs the "${MODE_NAME[mcpAllowed(mcp, name, 'acceptEdits') ? 'acceptEdits' : 'bypassPermissions']}" permission mode; this session is in "${MODE_NAME[mode]}". Tell the user what you wanted to do.`, isError: true };
    }
    return { text: `There is no tool called ${name}.`, isError: true };
  }
  const system = { role: 'system', content: systemPrompt(spec, mode, sys, !!approve) };
  const total = { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
  // What the endpoint turned out not to support, found by its 400 answers and left out afterwards.
  const without = { usage: false, tools: false, effort: !spec.effort };
  const budget = Math.round((spec.contextWindow > 0 ? spec.contextWindow : 120000) * 3.2 * 0.85);
  let last = '', notes = [];
  /** One model call for `msgs`, without the optional fields the endpoint turns out not to take. */
  async function request(msgs, onDelta) {
    for (;;) {
      const specs = without.tools ? [] : [...tools.specs(), ...mcp.specs().filter(s => s.function.name !== approve)];
      const body = { model: spec.model, messages: fitContext(msgs, budget) };
      if (specs.length) body.tools = specs;
      if (!without.usage) body.stream_options = { include_usage: true };
      if (!without.effort) body.reasoning_effort = spec.effort;
      try { return await streamChat({ baseUrl: spec.baseUrl, apiKey, body, signal, extraHeaders: spec.extraHeaders, onDelta }); }
      catch (e) {
        // Not every server takes every optional field: drop the one it objects to and retry.
        const msg = String(e.message || '');
        if (e.status !== 400 && e.status !== 422 && !(e.status === 404 && /tool/i.test(msg))) throw e;
        if (!without.usage && /stream_options|include_usage/i.test(msg)) { without.usage = true; continue; }
        if (!without.effort && /reasoning_effort|reasoning effort/i.test(msg)) { without.effort = true; notes.push(`${spec.model} does not take a reasoning effort; it was left out.`); continue; }
        if (!without.tools && specs.length && /tools?\b|function call/i.test(msg) && /not support|unsupported|not allowed|unknown|unrecognized/i.test(msg)) { without.tools = true; notes.push(`${spec.model} does not support tools here, so it can only chat: it cannot read or change files.`); continue; }
        if (!without.usage) { without.usage = true; continue; }
        throw e;
      }
    }
  }
  /** Replaces `prior` (the conversation as sent so far) by the model's summary of it; returns the record. */
  async function compact(prior, { auto = false, extra = '' } = {}) {
    const ask = { role: 'user', content: COMPACT_PROMPT + (extra ? `\n\nAlso keep in mind: ${extra}` : '') };
    // Only the counter moves while the summary is written: it is shown once it is whole.
    const r = await request([system, ...prior, ask], d => emit({ type: 'delta', kind: 'tick', chars: d.kind === 'tick' ? d.chars : (d.text || '').length }));
    const usage = normalizeUsage(r.usage);
    if (usage) for (const k of Object.keys(total)) total[k] += usage[k] || 0;
    const summary = String(r.content || '').trim();
    if (!summary) throw new Error('The model wrote no summary, so the conversation was left as it is.');
    const cost = r.usage && typeof r.usage.cost === 'number' && r.usage.cost >= 0 ? r.usage.cost : replyUsd(usage, spec.pricing);
    const rec = { t: 'compact', uuid: crypto.randomUUID(), ts: Date.now(), summary, ...(auto ? { auto: true } : {}), model: r.model || spec.model, ...(usage ? { usage } : {}), ...(cost != null ? { cost } : {}) };
    sessions.append(file, rec);
    for (const ev of sessions.compactMessages(rec)) emit(ev);
    return rec;
  }

  try {
    if (compactCmd) {
      if (!history.length) throw new Error('There is nothing to compact yet.');
      await compact(history, { extra: (compactCmd[1] || '').trim() });
      emit({ type: 'result', isError: false, result: 'Conversation compacted', durationMs: Date.now() - started, usage: total, sessionId });
      return 0;
    }
    // The conversation has nearly filled the context: compact it first. What the last reply read
    // and wrote is the measure (after a compaction there is no such reply yet).
    let prior = history;
    const lastRec = [...recs].reverse().find(r => (r.t === 'msg' && r.m && r.m.role === 'assistant' && r.usage) || sessions.isCompact(r));
    const used = lastRec && lastRec.t === 'msg' ? (lastRec.usage.input_tokens || 0) + (lastRec.usage.cache_read_input_tokens || 0) + (lastRec.usage.output_tokens || 0) : 0;
    if (spec.contextWindow > 0 && used >= spec.contextWindow * COMPACT_AT && history.length) {
      try { prior = [sessions.summaryMessage((await compact(history, { auto: true })).summary)]; }
      catch (e) { if (e.name === 'AbortError' || signal.aborted) throw e; } // not compacted: old tool output is dropped instead (fitContext)
    }
    const messages = [system, ...prior, userRec.m];
    for (let step = 0; step < (spec.maxSteps || MAX_STEPS); step++) {
      if (signal.aborted) throw Object.assign(new Error('Interrupted'), { name: 'AbortError' });
      emit({ type: 'delta', kind: 'start' });
      const r = await request(messages, d => emit(d.kind === 'tick' ? { type: 'delta', kind: 'tick', chars: d.chars } : { type: 'delta', kind: d.kind, text: d.text }));
      const usage = normalizeUsage(r.usage);
      if (usage && usage.output_tokens > 0) emit({ type: 'delta', kind: 'usage', output: usage.output_tokens }); // exact, for the live counter
      if (usage) for (const k of Object.keys(total)) total[k] += usage[k] || 0;
      const m = { role: 'assistant', content: r.content || null };
      if (r.toolCalls.length) m.tool_calls = r.toolCalls.map(t => ({ id: t.id, type: 'function', function: { name: t.name, arguments: t.arguments } }));
      // What the reply cost, kept with it (prices change): the service's own figure when it sends
      // one (OpenRouter), else the token counts at the model's prices as they were for this turn.
      const cost = r.usage && typeof r.usage.cost === 'number' && r.usage.cost >= 0 ? r.usage.cost : replyUsd(usage, spec.pricing);
      const rec = sessions.msgRecord(r.reasoning ? { ...m, reasoning: r.reasoning } : m, { model: r.model || spec.model, ...(usage ? { usage } : {}), ...(cost != null ? { cost } : {}) });
      sessions.append(file, rec);
      // Some services want the thinking text back while a tool loop is still going (never later).
      messages.push(spec.echoReasoning && r.reasoning && r.toolCalls.length ? { ...m, reasoning_content: r.reasoning } : m);
      emit({ ...sessions.displayMessage(rec), ts: undefined });
      if (r.content) last = r.content;
      if (!r.toolCalls.length) break;

      // Tool calls run one after another, in the order given, except agents of other providers
      // (agent_run): several asked for in one reply work at the same time, which is the point of
      // asking for several. Their answers are still recorded in the order of the calls.
      const parsed = tc => { let args = null; try { args = JSON.parse(tc.arguments || '{}'); } catch {} return args !== null && typeof args === 'object' ? args : null; };
      const side = r.toolCalls.filter(tc => /^mcp__[\w-]+__agent_run$/.test(tc.name) && parsed(tc));
      const ahead = new Map();
      if (side.length > 1 && !signal.aborted) for (const tc of side) ahead.set(tc.id, callTool(tc.name, parsed(tc)).catch(e => ({ text: String((e && e.message) || e), isError: true })));
      for (const tc of r.toolCalls) {
        let res;
        if (ahead.has(tc.id)) res = await ahead.get(tc.id);
        else if (signal.aborted) res = { text: 'Interrupted before this ran.', isError: true };
        else {
          const args = parsed(tc);
          if (!args) res = { text: 'The arguments were not valid JSON. Call the tool again with a JSON object.', isError: true };
          else res = await callTool(tc.name, args, tc.id);
        }
        const trec = sessions.msgRecord({ role: 'tool', tool_call_id: tc.id, content: res.text }, res.isError ? { err: true } : {});
        sessions.append(file, trec);
        messages.push(trec.m);
        emit({ ...sessions.displayMessage(trec), ts: undefined });
      }
      if (step === (spec.maxSteps || MAX_STEPS) - 1) notes.push('Stopped after the maximum number of steps for one turn. Send another message to continue.');
    }
    emit({ type: 'result', isError: false, result: [last, ...notes].filter(Boolean).join('\n\n'), notes, durationMs: Date.now() - started, usage: total, sessionId });
    return 0;
  } catch (e) {
    const aborted = e.name === 'AbortError' || signal.aborted;
    emit({ type: 'result', isError: true, subtype: aborted ? 'interrupted' : 'error', result: aborted ? 'Interrupted' : explain(e, spec), durationMs: Date.now() - started, usage: total, sessionId });
    return aborted ? 130 : 1;
  } finally { mcp.close(); }
}

// API errors, with what to do about the common ones.
function explain(e, spec) {
  const msg = String(e.message || e);
  const who = spec.providerName || spec.providerId;
  if (e.status === 0) return `${msg}. ${/localhost|127\.0\.0\.1/.test(spec.baseUrl) ? `Is ${who} running?` : 'Check the connection and the base URL in Settings > Providers.'}`;
  if (e.status === 401 || e.status === 403) return `${who} refused the API key (${msg}). Check it in Settings > Providers.`;
  if (e.status === 404) return `${who}: ${msg}. Check the model ID "${spec.model}" and the base URL in Settings > Providers.`;
  if (e.status === 429) return `${who}: rate limit or quota reached (${msg}).`;
  return `${who}: ${msg}`;
}

/**
 * Process entry: the turn as JSON on stdin, UI events as JSON lines on stdout.
 * @param {{ input?: NodeJS.ReadableStream, exit?: (code:number) => void }} [o]  Overridden by the desktop shell.
 * @returns {{ abort: () => void }}
 */
function main({ input: stdin = process.stdin, exit = code => process.exit(code) } = {}) {
  const apiKey = process.env.PROMPTER_AGENT_KEY || '';
  delete process.env.PROMPTER_AGENT_KEY;
  delete process.env.ELECTRON_RUN_AS_NODE;
  const emit = ev => { try { fs.writeSync(1, JSON.stringify(ev) + '\n'); } catch {} };
  const ctl = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => ctl.abort());
  // The turn is the first line (or all of stdin). A bridge turn (an agent CLI driven over
  // JSON-RPC: ./bridge.js) keeps reading stdin after it, for live input.
  let input = '', started = false;
  stdin.setEncoding('utf8');
  const onData = d => {
    input += d;
    const nl = input.indexOf('\n');
    if (nl < 0 || started) return;
    let head = null; try { head = JSON.parse(input.slice(0, nl)); } catch {}
    if (!head || typeof head.bridge !== 'string') return; // not a bridge turn: wait for the end
    started = true; stdin.removeListener('data', onData); stdin.removeListener('end', onEnd);
    const rest = input.slice(nl + 1);
    stdin.pause();
    const lines = (async function* () { if (rest) stdin.unshift(rest); yield* readLines(stdin); })();
    runBridge(head, { emit, lines, signal: ctl.signal })
      .catch(e => { emit({ type: 'result', isError: true, result: String((e && e.message) || e) }); return 1; })
      .then(code => exit(code));
  };
  const onEnd = async () => {
    if (started) return;
    let code = 1;
    try {
      const spec = JSON.parse(input);
      const key = typeof spec.apiKey === 'string' && spec.apiKey ? spec.apiKey : apiKey;
      delete spec.apiKey;
      for (const k of ['text', 'cwd', 'baseUrl', 'model', 'providerId', 'sessionsDir']) if (typeof spec[k] !== 'string' || !spec[k]) throw new Error(`bad turn: ${k} missing`);
      code = await runTurn(spec, { apiKey: key, emit, signal: ctl.signal });
    } catch (e) { emit({ type: 'result', isError: true, result: String((e && e.message) || e) }); }
    exit(code);
  };
  stdin.on('data', onData);
  stdin.on('end', onEnd);
  return { abort: () => ctl.abort() };
}

if (require.main === module) main();

module.exports = { main, runTurn, systemPrompt, fitContext, allowedByRule, COMPACT_RE, COMPACT_PROMPT, COMPACT_AT };
