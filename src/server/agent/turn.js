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
//
// Stdin: the turn is the first line (or all of stdin, when it ends without a line break). What
// follows it is live input, the same lines a bridge turn takes (../providers/cli.js):
// { type: 'user', text, priority? } is a message sent into the running turn, taken up before the
// model's next step (after the tool calls in progress; priority 'now' also cuts short what the
// model is writing), and { type: 'mode', mode } changes the permission mode. A message that comes
// after the reply ended starts the next reply in the same process. The process ends when the reply
// has ended and the input is closed, or nothing more came for a moment (see LINGER_MS). While a
// background command of the turn still runs (Bash with run_in_background) and the input is open,
// the process stays: the command's end is told to the model, which answers it with a new reply.

const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const path = require('path');
const sessions = require('./sessions');
const { createTools, specOf, MODES, MODE_NAME, QUESTION_DEF, AGENT_DEF, SEARCH_DEF, PLAN_DEF, IMAGE_TYPES } = require('./tools');
const { streamChat, webSearch, normalizeUsage, replyUsd } = require('./chat');
const { connectAll } = require('./mcpClient');
const { runBridge, readLines } = require('./bridge');
const attachments = require('../attachments');
const instructionSets = require('../instructions');

const MAX_STEPS = 200;
const SUB_STEPS = 100; // of one sub-agent
// After a reply, with the input still open: how long to wait for a message that was sent just as
// the reply ended. Prompter closes the input at the reply's end, but a process that reads a named
// pipe does not always see that (macOS 27, see runs.js closeLive), and nothing is lost by ending:
// a message that was not taken up goes back to the session's queue (runs.js finish, `unsent`).
const LINGER_MS = 300;

// Images in a request. A message's images (the user's attachments, an image a tool returned) are
// kept in the transcript by path and sent as image_url parts (data URLs), read from the files when
// the request is built. They are sent again with every request while they are among the newest
// MAX_LIVE_IMAGES of the conversation; older ones are left out, IMAGE_BATCH at a time so that the
// request's beginning (and with it the prompt cache) changes once per batch and not with every new
// image, and the model is told it can Read the file again. A compaction drops them all: the
// summary is text. An image whose file is gone is left out the same way.
const MAX_LIVE_IMAGES = 8, IMAGE_BATCH = 4;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

// A message the user wrote for one sub-agent, as the window wraps it (src/web/app.js messageTask;
// the same text goes to a CLI whose main agent passes it on with a tool). Here the turn itself
// hands it to that agent while it runs: its next user message (see runAgent).
const AGENT_MSG_RE = /^Message from me for the agent "([^\n]*)" \(agent id ([^)\n]+)\):\n\n([\s\S]*)\n\nPass this on to that agent now with SendMessage \(to: "[^"\n]*"\), word for word\.[^\n]*$/;
// Errors that say the model is not to be had right now (busy, overloaded, gone): the next fallback model is tried.
const modelUnavailable = e => [429, 498, 500, 502, 503, 529].includes(e.status) || ((e.status === 404 || e.status === 400) && /model/i.test(String(e.message)) && /not found|does not exist|doesn't exist|unavailable|not available|overloaded|no access|deprecated|decommissioned|retired|capacity/i.test(String(e.message)));

const SUB_PROMPT = 'You are a sub-agent: another agent handed you the task in the next message and will get your last message as the result, nothing else. Work by yourself until the task is done; you cannot ask questions. End with one message that reports what was asked for, with the paths, names and facts the other agent needs.';
// The suggested next message (the `suggestion` event; Tab in the message box takes it): asked for
// after a reply, as one more message of the same conversation so that it is read from the cache.
const SUGGEST_PROMPT = '[Not from the user] Suggest the message the user is most likely to send next, written as the user would type it: 2 to 12 words, the natural next step after what was just done (for example "run the tests" or "yes, go ahead"). Answer with that message only, without quotes or explanation, and with nothing at all if no next step is obvious. Do not call tools.';
const WARM_MAX_UNCACHED = 10000; // as the CLI: no suggestion when the last request was not mostly read from the cache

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
  const ask = (canAsk && mode !== 'bypassPermissions' ? ' A call outside these limits is not refused outright: the user is asked and can allow or deny it. So make the call when the task needs it, instead of asking in text or telling the user to do it.' : '')
    + (canAsk && mode === 'plan' ? ' For work that changes files, first work out a plan and present it with ExitPlanMode (if you have that tool): once the user approves it, the session switches to "Edit files" and you carry it out.' : '');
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

// "Always allow" answers: calls the user is not asked about again. A rule is the approve tool's
// (../mcp/permissionTools.js): { toolName } for a whole tool, or with ruleContent for a command
// line, "git status:*" (that prefix) or the exact line, or for WebFetch "domain:<host>". A prefix
// only covers a plain command: with shell syntax in it, more could run than it names. A rule for
// the whole shell is not one (the approve tool never offers it; a file edited by hand could).
// Kept per folder in <dataDir>/agent-permissions.json when the turn has that file (spec.rulesFile):
//   { "version": 1, "folders": { "<the session folder's real path>": [{ toolName, ruleContent? }] } }
// which every API provider's sessions in that folder read; remove an entry there to be asked
// again. Without the file (and in sessions from before it) a rule is a { t: 'allow', rule } record
// of the session.
const SHELL_TOOLS = new Set(['Bash']);
const validRule = r => !!r && typeof r === 'object' && typeof r.toolName === 'string' && !!r.toolName && (r.ruleContent == null || typeof r.ruleContent === 'string') && !(SHELL_TOOLS.has(r.toolName) && !r.ruleContent);
function allowedByRule(rules, name, args) {
  const cmd = args && typeof args.command === 'string' ? args.command.trim() : '';
  return rules.some(r => {
    if (r.toolName !== name) return false;
    if (r.ruleContent == null) return !SHELL_TOOLS.has(name);
    if (name === 'WebFetch') { try { return r.ruleContent === `domain:${new URL(String(args && args.url)).hostname}`; } catch { return false; } }
    if (!cmd) return false;
    if (!r.ruleContent.endsWith(':*')) return cmd === r.ruleContent;
    const head = r.ruleContent.slice(0, -2);
    return !/[;&|`$<>(){}\\\r\n]/.test(cmd) && (cmd === head || cmd.startsWith(head + ' '));
  });
}
const realOf = p => { try { return fs.realpathSync(p); } catch { return null; } };
const isInside = (child, parent) => { const rel = path.relative(parent, child); return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel); };
function folderRules(file, folder) {
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); const l = j && j.folders && Object.hasOwn(j.folders, folder) ? j.folders[folder] : null; return Array.isArray(l) ? l.filter(validRule).map(r => ({ toolName: r.toolName, ...(r.ruleContent != null ? { ruleContent: r.ruleContent } : {}) })) : []; }
  catch { return []; }
}
/** Adds one rule for a folder. The file is read again first: other turns write it too. */
function addFolderRule(file, folder, rule) {
  let j = null; try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  if (!j || typeof j !== 'object' || Array.isArray(j)) j = {};
  if (!j.folders || typeof j.folders !== 'object' || Array.isArray(j.folders)) j.folders = {};
  j.version = 1;
  const list = Array.isArray(j.folders[folder]) ? j.folders[folder] : (j.folders[folder] = []);
  if (list.some(r => r && r.toolName === rule.toolName && (r.ruleContent == null ? null : r.ruleContent) === (rule.ruleContent == null ? null : rule.ruleContent))) return;
  list.push({ toolName: rule.toolName, ...(rule.ruleContent != null ? { ruleContent: rule.ruleContent } : {}) });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(tmp, JSON.stringify(j, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Takes one rule of a folder back (the user is asked again). False when it was not there. */
function removeFolderRule(file, folder, rule) {
  let j = null; try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const list = j && j.folders && Object.hasOwn(j.folders, folder) && Array.isArray(j.folders[folder]) ? j.folders[folder] : null;
  if (!list || !rule || typeof rule.toolName !== 'string') return false;
  const same = r => r && r.toolName === rule.toolName && (r.ruleContent == null ? null : r.ruleContent) === (rule.ruleContent == null ? null : rule.ruleContent);
  if (!list.some(same)) return false;
  j.folders[folder] = list.filter(r => !same(r));
  if (!j.folders[folder].length) delete j.folders[folder];
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(j, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return true;
}

/**
 * The files of Prompter's attachments folder a message names in its <attachments> block (the
 * composer writes one "[label-N]: <path>" line each). Only these are opened to the agent's file
 * tools: the folder is inside Prompter's data dir, which stays closed, other chats' attachments
 * included. Real paths, so a link in the folder leads nowhere else.
 */
function attachedFiles(dataDir, text) {
  const out = [], root = dataDir ? realOf(attachments.root(dataDir)) : null;
  const block = root && /<attachments>\n([\s\S]*?)<\/attachments>/.exec(typeof text === 'string' ? text : '');
  if (!block) return out;
  for (const line of block[1].split('\n')) {
    const m = /^\[[a-z]+-\d+\]: (.+)$/.exec(line.trim());
    const real = m && path.isAbsolute(m[1].trim()) ? realOf(m[1].trim()) : null;
    if (real && isInside(real, root)) out.push(real);
  }
  return out;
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

// Live input: the lines after the turn on stdin, read as they come. take() gives the messages not
// taken up yet; next(ms) waits for one (false: the input ended, or none came in that time).
function createInbox(lines, signal) {
  const queue = [], wakers = new Set();
  let ended = !lines;
  const api = {
    onNow: null, onMode: null,
    /** onRetract(id, ok): a message was asked back; ok when it still waited here (or with a sub-agent: unroute) and is gone. */
    onRetract: null, unroute: null,
    /** route(text): true when the message was handed on elsewhere (to a running sub-agent) and is not the turn's to take up. */
    route: null,
    get pending() { return queue.length; }, get ended() { return ended; },
    take: () => queue.splice(0),
    /** A message that is not the user's (a background command ended): taken up like one sent in. */
    inject(item) { queue.push(item); wake(); },
    /** Resolves when a message came, the input ended, the turn was stopped or `ms` passed. */
    changed(ms = 0) {
      if (queue.length || ended || signal.aborted) return Promise.resolve();
      return new Promise(resolve => {
        let timer = null;
        const done = () => { wakers.delete(done); clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
        wakers.add(done); signal.addEventListener('abort', done, { once: true });
        if (ms > 0) timer = setTimeout(done, ms);
      });
    },
    async next(ms = 0) { await api.changed(ms); return queue.length > 0 && !signal.aborted; },
  };
  const wake = () => { for (const w of [...wakers]) w(); };
  if (lines) (async () => {
    try {
      for await (const line of lines) {
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m && m.type === 'user' && typeof m.text === 'string' && m.text.trim()) { if (api.route && api.route(m.text, m.id)) continue; queue.push({ text: m.text, pushed: true, id: m.id }); if (m.priority === 'now' && api.onNow) api.onNow(); wake(); }
        else if (m && m.type === 'mode' && typeof m.mode === 'string' && api.onMode) api.onMode(m.mode);
        else if (m && m.type === 'retract' && typeof m.id === 'string') {
          const i = queue.findIndex(q => q.pushed && q.id === m.id);
          if (i >= 0) queue.splice(i, 1);
          if (api.onRetract) api.onRetract(m.id, i >= 0 || !!(api.unroute && api.unroute(m.id)));
        }
      }
    } catch {}
    ended = true; wake();
  })();
  return api;
}

const abortError = () => Object.assign(new Error('Interrupted'), { name: 'AbortError' });

/**
 * @param {Object} spec  The turn, as ../providers/compat builds it.
 * @param {Object} o
 * @param {string} o.apiKey
 * @param {(ev:Object) => void} o.emit       Writes one UI event.
 * @param {AbortSignal} o.signal             Stop.
 * @param {AsyncIterable<string>} [o.lines]  Live input (see the top of this file); none: one reply.
 * @returns {Promise<number>} The exit code.
 */
async function runTurn(spec, { apiKey, emit, signal, lines = null }) {
  let mode = MODES.includes(spec.permissionMode) ? spec.permissionMode : 'acceptEdits';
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
  const tools = createTools({ cwd: spec.cwd, mode, addDirs: spec.addDirs || [], signal, deny: spec.denyDirs || [], shell: !spec.noShell, env: spec.env || null });
  // Prompter's settings: Thinking text (Hide: the thinking is neither shown nor kept) and Subagents (Result only).
  const showThinking = spec.thinking !== false, showSubs = spec.subagentText !== false;
  const fallbacks = (Array.isArray(spec.fallbacks) ? spec.fallbacks : []).filter(f => f && typeof f.model === 'string' && f.model);
  const search = spec.search && typeof spec.search === 'object' && typeof spec.search.kind === 'string' && typeof spec.search.model === 'string' ? spec.search : null;
  // Attachments the session's messages name are open to the file tools; nothing else of the data dir is.
  const attRoot = spec.dataDir ? realOf(attachments.root(spec.dataDir)) : null;
  const openAttachments = text => { for (const f of attachedFiles(spec.dataDir, text)) tools.allowFile(f); };
  for (const r of recs) if (r.t === 'msg' && r.m && r.m.role === 'user') openAttachments(sessions.textOf(r.m.content));
  /** The record of a message from the user, with the images it attaches. */
  function userRecord(text) {
    openAttachments(text);
    const images = (attRoot ? attachments.imagesIn(spec.dataDir, text) : []).map(i => ({ ...i, path: realOf(i.path) })).filter(i => i.path && isInside(i.path, attRoot));
    return sessions.msgRecord({ role: 'user', content: text }, images.length ? { images } : {});
  }
  const mcp = await connectAll(spec.mcpServers);
  // Prompter's approve tool, when this turn has one: a call the mode refuses is put to the user
  // in the chat instead. It is the turn's own channel, never a tool for the model.
  const approve = typeof spec.approveTool === 'string' && mcp.has(spec.approveTool) ? spec.approveTool : null;
  const folder = realOf(spec.cwd) || path.resolve(spec.cwd);
  const rulesFile = typeof spec.rulesFile === 'string' && path.isAbsolute(spec.rulesFile) ? spec.rulesFile : null;
  const rules = [...recs.filter(r => r.t === 'allow' && validRule(r.rule)).map(r => r.rule), ...(rulesFile ? folderRules(rulesFile, folder) : [])];
  // { allow, message } from the user, or null when there was nobody to ask (no approve tool, or
  // the connection to Prompter is gone): the refusal then stands as it is.
  async function askUser(name, args) {
    if (!approve) return null;
    if (allowedByRule(rules, name, args)) return { allow: true };
    const r = await mcp.run(approve, { tool_name: name, input: args, scope: rulesFile ? 'folder' : 'session' });
    let d = null; try { d = JSON.parse(r.text); } catch {}
    if (r.isError || !d || typeof d !== 'object') return null;
    if (d.behavior !== 'allow') return { allow: false, message: typeof d.message === 'string' && d.message ? d.message : 'The user denied this action.' };
    // "Always allow": the rule the approve tool made for this very call, kept for the folder
    // (where the destination is the caller's business: `scope`), else for the session.
    const rule = d.updatedPermissions && d.updatedPermissions[0] && d.updatedPermissions[0].rules && d.updatedPermissions[0].rules[0];
    if (validRule(rule)) {
      rules.push(rule);
      let kept = false;
      if (rulesFile) { try { addFolderRule(rulesFile, folder, rule); kept = true; } catch {} }
      if (!kept) sessions.append(file, { t: 'allow', rule });
    }
    return { allow: true };
  }
  // The user is asked a question (the same card as Claude Code's AskUserQuestion, through the
  // approve tool, which hands the answers back in the allowed input).
  async function askQuestion(args) {
    const qs = Array.isArray(args.questions) ? args.questions : null;
    const ok = qs && qs.length >= 1 && qs.length <= 4 && qs.every(q => q && typeof q === 'object' && typeof q.question === 'string' && q.question.trim() && Array.isArray(q.options) && q.options.length >= 2 && q.options.length <= 8 && q.options.every(o => o && typeof o.label === 'string' && o.label.trim()));
    if (!ok) return { text: 'questions must be one to four of { question, header, options: [{ label, description }], multiSelect }, each with at least two options.', isError: true };
    const r = await mcp.run(approve, { tool_name: QUESTION_DEF.name, input: { questions: qs } });
    let d = null; try { d = JSON.parse(r.text); } catch {}
    if (r.isError || !d || typeof d !== 'object') return { text: 'The question could not be put to the user. Ask it in plain text instead.', isError: true };
    if (d.behavior !== 'allow') return { text: typeof d.message === 'string' && d.message ? d.message : 'The user did not answer.', isError: true };
    const answers = d.updatedInput && d.updatedInput.answers && typeof d.updatedInput.answers === 'object' ? Object.entries(d.updatedInput.answers).filter(([, a]) => typeof a === 'string') : [];
    if (!answers.length) return { text: 'The answer did not arrive. Ask again in plain text.', isError: true };
    return { text: `The user answered: ${answers.map(([q, a]) => `"${q}" = "${a}"`).join('; ')}. Carry on with these answers.`, isError: false };
  }
  // The plan before the work (Read only): the user sees it as a card and approves or rejects it,
  // as with Claude Code's ExitPlanMode. Approved, the turn goes on in Edit files (the window moves
  // the chat's mode along when it sees the approval).
  async function exitPlan(args) {
    const plan = typeof args.plan === 'string' ? args.plan.trim() : '';
    if (!plan) return { text: 'plan is required: the plan, in Markdown.', isError: true };
    if (mode !== 'plan') return { text: `This session is in "${MODE_NAME[mode]}" mode, so the plan needs no approval: carry it out.`, isError: false };
    const r = await mcp.run(approve, { tool_name: PLAN_DEF.name, input: { plan: plan.slice(0, 50000) } });
    let d = null; try { d = JSON.parse(r.text); } catch {}
    if (r.isError || !d || typeof d !== 'object') return { text: 'The plan could not be put to the user. Present it in plain text instead.', isError: true };
    if (d.behavior !== 'allow') return { text: `The user did not approve the plan${typeof d.message === 'string' && d.message ? `: ${d.message}` : '.'} Stay in "${MODE_NAME.plan}": revise the plan or ask what they want changed.`, isError: true };
    setMode('acceptEdits');
    return { text: `The user approved the plan. The session is now in "${MODE_NAME.acceptEdits}" mode: carry the plan out.`, isError: false };
  }
  // The service's own web search (spec.search). It sends the query out, so, like WebFetch, Read
  // only and an agent another agent started ask first. A model call: its cost is recorded.
  async function searchWeb(args) {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query || query.length > 2000) return { text: 'query is required (a string of up to 2000 characters).', isError: true };
    if ((mode === 'plan' || spec.noShell) && mode !== 'bypassPermissions') {
      const d = await askUser(SEARCH_DEF.name, args);
      if (!d) return { text: `Searching the web needs the user's permission in this session (${spec.noShell ? 'an agent another agent started' : `"${MODE_NAME.plan}" mode`}). Say what you wanted to look up.`, isError: true };
      if (!d.allow) return { text: d.message, isError: true };
    }
    const domains = k => (Array.isArray(args[k]) ? args[k].filter(x => typeof x === 'string' && /^[A-Za-z0-9.-]{1,200}$/.test(x)).slice(0, 20) : []);
    try {
      const r = await webSearch({ kind: search.kind, baseUrl: spec.baseUrl, apiKey, model: search.model, query, allowed: domains('allowed_domains'), blocked: domains('blocked_domains'), signal, extraHeaders: spec.extraHeaders });
      sessions.append(file, { t: 'aux', kind: 'search', uuid: crypto.randomUUID(), ts: Date.now(), ...account(r, { model: search.model, pricing: search.pricing || null }) });
      const text = String(r.text || '').trim(), src = Array.isArray(r.sources) ? r.sources : [];
      if (!text && !src.length) return { text: 'The search came back empty.', isError: true };
      const out = `${text}${src.length ? `\n\nSources:\n${src.map(x => `- ${x.title && x.title !== x.url ? `${x.title}: ` : ''}${x.url}`).join('\n')}` : ''}`;
      return { text: out.length > 60000 ? out.slice(0, 60000) + '\n... (cut)' : out, isError: false };
    } catch (e) {
      if (e.name === 'AbortError' || signal.aborted) return { text: 'Interrupted.', isError: true };
      return { text: `The search failed: ${explain(e, spec)}`, isError: true };
    }
  }
  // One tool call under the session's mode; what the mode refuses goes to the user first. A shell
  // command's output goes to the chat as it comes (a 'tooloutput' event with what is new: Prompter
  // keeps the tail, ../taskOutput.js), before its result. `sub`: the call is a sub-agent's, which
  // has the same tools and limits but can start no agents and ask no questions.
  async function callTool(name, args, id, sub = false) {
    if (name === QUESTION_DEF.name && approve && !sub) return askQuestion(args);
    if (name === AGENT_DEF.name && !sub) return runAgent(args, id);
    if (name === PLAN_DEF.name && approve && !sub) return exitPlan(args);
    if (name === SEARCH_DEF.name && search) return searchWeb(args);
    if (name !== approve && tools.has(name)) {
      const onOutput = id ? append => emit({ type: 'tooloutput', tool: id, append }) : null;
      // A command left running in the background is the turn's to look after, not a sub-agent's.
      const res = await tools.run(name, args, { onOutput, background: !sub });
      if (!res.askable) return res;
      const d = await askUser(name, args);
      return !d ? res : d.allow ? tools.run(name, args, { approved: true, onOutput, background: !sub }) : { text: d.message, isError: true };
    }
    if (name !== approve && mcp.has(name)) {
      if (mcpAllowed(mcp, name, mode)) return mcp.run(name, args);
      const d = await askUser(name, args);
      if (d) return d.allow ? mcp.run(name, args) : { text: d.message, isError: true };
      return { text: `${name} needs the "${MODE_NAME[mcpAllowed(mcp, name, 'acceptEdits') ? 'acceptEdits' : 'bypassPermissions']}" permission mode; this session is in "${MODE_NAME[mode]}". Tell the user what you wanted to do.`, isError: true };
    }
    return { text: `There is no tool called ${name}.`, isError: true };
  }
  /** A tool result as its record and the message to send: with the images it returned, by path. */
  async function toolRecord(tc, res) {
    const images = res.image ? [res.image] : [];
    // An MCP tool's images (a screenshot) come as data: kept as files beside the user's attachments.
    for (const i of spec.dataDir && Array.isArray(res.imageData) ? res.imageData.slice(0, 4) : []) {
      const ext = Object.keys(IMAGE_TYPES).find(e => IMAGE_TYPES[e] === i.type);
      if (!ext || i.data.length > MAX_IMAGE_BYTES * 1.4) continue;
      try { const saved = await attachments.save(spec.dataDir, { name: `tool-image${ext}`, type: i.type, bytes: Buffer.from(i.data, 'base64') }); const real = realOf(saved.path); if (real && tools.allowFile(real)) images.push({ path: real, type: i.type }); } catch {}
    }
    const rec = sessions.msgRecord({ role: 'tool', tool_call_id: tc.id, content: res.text }, { ...(res.isError ? { err: true } : {}), ...(images.length ? { images } : {}) });
    return { rec, m: sessions.withImages(rec.m, images) };
  }
  const parsed = tc => { let args = null; try { args = JSON.parse(tc.arguments || '{}'); } catch {} return args !== null && typeof args === 'object' && !Array.isArray(args) ? args : null; };
  const BAD_ARGS = { text: 'The arguments were not valid JSON. Call the tool again with a JSON object.', isError: true };

  const system = { role: 'system', content: systemPrompt(spec, mode, sys, !!approve) };
  // What the endpoint turned out not to support, found by its 400 answers and left out afterwards.
  // Images also when the model list says so, or an earlier turn found out (a `cap` record).
  const without = { usage: false, tools: false, effort: !spec.effort, cache: !spec.cache, order: false, tier: !spec.tier,
    images: spec.vision === false || recs.some(r => r.t === 'cap' && r.model === spec.model && r.images === false) };
  const budget = () => Math.round((spec.contextWindow > 0 ? spec.contextWindow : 120000) * 3.2 * 0.85);
  // The tools offered: the agent's own, a question for the user when there is somebody to ask,
  // sub-agents (not for a sub-agent), and the MCP servers'. The same list in the same order in
  // every request of a session, as is the system prompt: a service's prompt cache reads a prefix.
  const toolSpecs = sub => [...tools.specs(), ...(search ? [specOf(SEARCH_DEF)] : []), ...(sub ? [] : [...(approve ? [specOf(QUESTION_DEF), specOf(PLAN_DEF)] : []), ...(spec.noAgents ? [] : [specOf(AGENT_DEF)])]), ...mcp.specs().filter(s => s.function.name !== approve)];
  // What this turn sends besides the messages, for the context display (sessions.contextUsage).
  const ctx = { t: 'ctx', model: spec.model, contextWindow: spec.contextWindow > 0 ? spec.contextWindow : null, system: system.content.length, tools: JSON.stringify(toolSpecs(false)).length };
  const lastCtx = [...recs].reverse().find(r => r.t === 'ctx');
  if (!lastCtx || ['model', 'contextWindow', 'system', 'tools'].some(k => lastCtx[k] !== ctx[k])) sessions.append(file, ctx);

  // One reply's figures (a turn has several when messages come in after a reply ended).
  const newRound = () => ({ started: Date.now(), total: { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 }, cost: null, models: {}, last: '', notes: [] });
  let round = newRound();
  /**
   * Counts one model call into the reply's totals: { usage, cost, model } for its record.
   * `who`: the call went to another model than the turn's (the one that searches the web), at its prices.
   */
  function account(r, who = null) {
    const picked = who ? who.model : spec.model, window = who ? 0 : spec.contextWindow;
    const usage = normalizeUsage(r.usage), model = r.model || picked;
    // The tier it was served on, as the service says; one that does not say served what was asked for.
    const tier = who ? null : r.tier || (without.tier ? null : spec.tier);
    // What the reply cost, kept with it (prices change): the service's own figure when it sends
    // one (OpenRouter), else the token counts at the model's prices as they were for this turn.
    const cost = r.usage && typeof r.usage.cost === 'number' && r.usage.cost >= 0 ? r.usage.cost : replyUsd(usage, who ? who.pricing : spec.pricing, tier);
    if (usage) {
      for (const k of Object.keys(usage)) round.total[k] = (round.total[k] || 0) + (usage[k] || 0);
      // By the model the user picked (the service may name a dated variant): its window is what the picker shows.
      const mu = round.models[picked] || (round.models[picked] = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0, ...(window > 0 ? { contextWindow: window } : {}) });
      mu.inputTokens += usage.input_tokens || 0; mu.outputTokens += usage.output_tokens || 0; mu.cacheReadInputTokens += usage.cache_read_input_tokens || 0; mu.cacheCreationInputTokens += usage.cache_creation_input_tokens || 0; mu.costUSD += cost || 0;
    }
    if (cost != null) round.cost = (round.cost || 0) + cost;
    return { model, ...(usage ? { usage } : {}), ...(cost != null ? { cost } : {}) };
  }
  const resultExtra = () => ({ durationMs: Date.now() - round.started, usage: { ...round.total }, sessionId, ...(round.cost != null ? { cost: round.cost } : {}), ...(Object.keys(round.models).length ? { modelUsage: round.models } : {}) });

  const dataUrls = new Map(); // image path -> data URL, or null when the file can't be sent
  function dataUrl(img) {
    if (!dataUrls.has(img.path)) {
      let url = null;
      try { const st = fs.statSync(img.path); if (st.isFile() && st.size && st.size <= MAX_IMAGE_BYTES) url = `data:${img.type};base64,${fs.readFileSync(img.path).toString('base64')}`; } catch {}
      dataUrls.set(img.path, url);
    }
    return dataUrls.get(img.path);
  }
  /**
   * The messages as they go over the wire: images added (see MAX_LIVE_IMAGES). A user message's
   * become image_url parts of it. A tool result is text in this API, so a tool's image follows
   * the results of its step in a message of the user's role, which every server with vision takes.
   */
  function wire(msgs) {
    const refs = msgs.flatMap(m => m[sessions.IMAGES] || []);
    const drop = without.images ? refs.length : refs.length <= MAX_LIVE_IMAGES ? 0 : Math.ceil((refs.length - MAX_LIVE_IMAGES) / IMAGE_BATCH) * IMAGE_BATCH;
    const old = new Set(refs.slice(0, drop));
    const out = [];
    let held = [], sent = 0;
    const flush = () => { if (held.length) { out.push({ role: 'user', content: held }); held = []; } };
    for (const m of msgs) {
      if (m.role !== 'tool') flush();
      const imgs = m[sessions.IMAGES];
      if (!imgs) { out.push(m); continue; }
      const parts = [], notes = [];
      for (const i of imgs) {
        const url = old.has(i) ? null : dataUrl(i);
        if (url) { if (m.role === 'tool') parts.push({ type: 'text', text: `Image ${i.path}, from the tool result above:` }); parts.push({ type: 'image_url', image_url: { url } }); sent++; }
        else notes.push(without.images ? `(${i.path}: this model cannot be shown images.)` : old.has(i) ? `(${i.path}: the image is no longer attached to save context. Read the file to see it again.)` : `(${i.path}: the image file is gone.)`);
      }
      const text = [typeof m.content === 'string' ? m.content : '', ...notes].filter(Boolean).join('\n');
      if (m.role === 'tool') { held.push(...parts); out.push({ ...m, content: text }); }
      else out.push({ ...m, content: parts.length ? [{ type: 'text', text }, ...parts] : text });
    }
    flush();
    // A server that wants the model to speak between a tool result and the user (found by its 400).
    if (without.order) for (let i = out.length - 1; i > 0; i--) if (out[i].role === 'user' && out[i - 1].role === 'tool') out.splice(i, 0, { role: 'assistant', content: '(continuing)' });
    // Anthropic models (through OpenRouter) cache up to a marked content part: the instructions
    // (with the tools before them) and the conversation's end, which the next request reads.
    if (!without.cache && spec.cache === 'control') {
      const mark = i => {
        const m = out[i], c = m && m.content;
        const partsOf = typeof c === 'string' ? (c ? [{ type: 'text', text: c }] : []) : Array.isArray(c) ? c.slice() : [];
        if (!partsOf.length) return;
        partsOf[partsOf.length - 1] = { ...partsOf[partsOf.length - 1], cache_control: { type: 'ephemeral' } };
        out[i] = { ...m, content: partsOf };
      };
      mark(0);
      for (let i = out.length - 1; i > 0; i--) if (out[i].role === 'user' || out[i].role === 'tool') { mark(i); break; }
    }
    return { messages: out, images: sent };
  }
  function noImages() {
    without.images = true;
    round.notes.push(`${spec.model} does not take images here, so they were left out.`);
    sessions.append(file, { t: 'cap', model: spec.model, images: false });
  }
  // The limits the last reply's headers stated (chat.js rateLimitsOf): told to Prompter once per reply.
  let limits = null, limitsTold = '';
  const tellLimits = () => { const s = limits ? JSON.stringify(limits) : ''; if (s && s !== limitsTold) { limitsTold = s; emit({ type: 'ratelimits', limits }); } };
  /** One model call for `msgs`, without the optional fields the endpoint turns out not to take. */
  async function request(msgs, onDelta, { sub = false, sig = signal } = {}) {
    for (;;) {
      const specs = without.tools ? [] : toolSpecs(sub);
      const w = wire(fitContext(msgs, budget()));
      // The user's extra request fields first (Advanced options): what the turn sets itself wins.
      const body = { ...(spec.requestFields && typeof spec.requestFields === 'object' ? spec.requestFields : {}), model: spec.model, messages: w.messages };
      delete body.tools; delete body.stream; delete body.stream_options; delete body.n;
      if (specs.length) body.tools = specs;
      if (!without.usage) body.stream_options = { include_usage: true };
      if (!without.effort) body.reasoning_effort = spec.effort;
      // Fast mode: the service's faster tier, at its own prices (see account).
      if (!without.tier) body.service_tier = spec.tier;
      // OpenAI caches by itself; the key keeps a session's requests on the same cache.
      if (!without.cache && spec.cache === 'key') body.prompt_cache_key = sessionId;
      try { const r = await streamChat({ baseUrl: spec.baseUrl, apiKey, body, signal: sig, extraHeaders: spec.extraHeaders, onDelta }); if (r.rateLimit) limits = r.rateLimit; return r; }
      catch (e) {
        const msg = String(e.message || '');
        // The model is not to be had: the reply goes on with the next fallback model (Advanced
        // options), for the rest of the turn.
        if (fallbacks.length && modelUnavailable(e) && !sig.aborted) {
          const fb = fallbacks.shift(), was = spec.model;
          spec.model = fb.model; spec.pricing = fb.pricing || null; spec.contextWindow = fb.contextWindow > 0 ? fb.contextWindow : null;
          without.tier = true; // a tier is a model's: none was priced for this one
          round.notes.push(`${was} was not available (${msg.slice(0, 200)}), so this reply went on with ${fb.model}.`);
          emit({ type: 'init', sessionId, model: spec.model, cwd: spec.cwd, permissionMode: mode });
          continue;
        }
        // Not every server takes every optional field: drop the one it objects to and retry.
        if (e.status !== 400 && e.status !== 422 && !(e.status === 404 && /tool/i.test(msg))) throw e;
        if (!without.tier && /service_tier|service tier/i.test(msg)) { without.tier = true; round.notes.push(`${spec.model} has no fast tier here; the reply ran at the standard one.`); continue; }
        if (w.images && !without.images && /image|vision|multi-?modal|modalit|unknown variant|content.{0,60}(string|array|list)|(string|array|list).{0,60}content/i.test(msg)) { noImages(); continue; }
        if (!without.usage && /stream_options|include_usage/i.test(msg)) { without.usage = true; continue; }
        if (!without.effort && /reasoning_effort|reasoning effort/i.test(msg)) { without.effort = true; round.notes.push(`${spec.model} does not take a reasoning effort; it was left out.`); continue; }
        if (!without.cache && /cache_control|prompt_cache_key/i.test(msg)) { without.cache = true; continue; }
        if (!without.order && /role/i.test(msg) && /user/i.test(msg) && /tool/i.test(msg) && w.messages.some((m, i) => i > 0 && m.role === 'user' && w.messages[i - 1].role === 'tool')) { without.order = true; continue; }
        if (!without.tools && specs.length && /tools?\b|function call/i.test(msg) && /not support|unsupported|not allowed|unknown|unrecognized/i.test(msg)) { without.tools = true; round.notes.push(`${spec.model} does not support tools here, so it can only chat: it cannot read or change files.`); continue; }
        // An error that names nothing: the optional parts go one at a time.
        if (!without.usage) { without.usage = true; continue; }
        if (!without.cache) { without.cache = true; continue; }
        if (w.images && !without.images) { noImages(); continue; }
        throw e;
      }
    }
  }

  const messages = [system, ...history];
  // What the last reply had in context, the measure for compacting unasked (after a compaction
  // there is no such reply yet).
  const lastRec = [...recs].reverse().find(r => (r.t === 'msg' && r.m && r.m.role === 'assistant' && r.usage) || sessions.isCompact(r));
  let lastUsage = lastRec && lastRec.t === 'msg' ? lastRec.usage : null;
  let lastUsed = lastUsage ? sessions.usedTokens(lastUsage) : 0;

  /** Replaces the conversation so far by the model's summary of it; returns the record. */
  async function compact({ auto = false, extra = '' } = {}) {
    const ask = { role: 'user', content: COMPACT_PROMPT + (extra ? `\n\nAlso keep in mind: ${extra}` : '') };
    // Only the counter moves while the summary is written: it is shown once it is whole.
    const r = await request([...messages, ask], d => emit({ type: 'delta', kind: 'tick', chars: d.kind === 'tick' ? d.chars : (d.text || '').length }));
    const a = account(r);
    const summary = String(r.content || '').trim();
    if (!summary) throw new Error('The model wrote no summary, so the conversation was left as it is.');
    const rec = { t: 'compact', uuid: crypto.randomUUID(), ts: Date.now(), summary, ...(auto ? { auto: true } : {}), ...a };
    sessions.append(file, rec);
    for (const ev of sessions.compactMessages(rec)) emit(ev);
    messages.splice(1, messages.length, sessions.summaryMessage(summary));
    lastUsed = 0; lastUsage = null;
    return rec;
  }
  // The conversation has nearly filled the context: compact it, at the start of a reply and
  // between the steps of a long one. Not compacted (the request failed): old tool output is
  // dropped instead (fitContext), and it is not tried again before the next reply measures anew.
  // Where that is: the size the user set (spec.compactAtTokens), but never past COMPACT_AT of the
  // model's window, since the summary request and its answer have to fit as well.
  const compactSize = () => { const full = spec.contextWindow > 0 ? spec.contextWindow * COMPACT_AT : 0, own = spec.compactAtTokens > 0 ? spec.compactAtTokens : 0; return own && full ? Math.min(own, full) : own || full; };
  async function compactIfFull() {
    const at = compactSize();
    if (!at || lastUsed < at || messages.length < 2) return;
    try { await compact({ auto: true }); }
    catch (e) { if (e.name === 'AbortError' || signal.aborted) throw e; lastUsed = 0; }
  }
  /**
   * Takes messages up into the conversation: the turn's own, ones sent into it while it ran
   * (`pushed`), and notices that a background command ended (`notice`); the chat is told about
   * the last two. "/compact" from the user compacts at that point. Returns whether there is now
   * something for the model to answer.
   */
  async function takeUp(items) {
    let answer = false;
    for (const { text, pushed = false, notice = false } of items) {
      const cmd = notice ? null : COMPACT_RE.exec(text.trim());
      if (cmd) {
        if (pushed) emit({ type: 'user', message: { role: 'user', content: text }, pushed: true });
        if (messages.length < 2) { if (pushed) continue; throw new Error('There is nothing to compact yet.'); }
        await compact({ extra: (cmd[1] || '').trim() });
        continue;
      }
      await compactIfFull();
      // A message for a sub-agent that is not running (any more) comes to the session's agent
      // instead, said so; the chat is told it was taken up in the words it was sent in.
      const am = notice ? null : AGENT_MSG_RE.exec(text.trim());
      const rec = userRecord(am ? `Message for the sub-agent "${am[1]}", which is not running any more, so it comes to you:\n\n${am[3]}` : text);
      sessions.append(file, rec);
      if (pushed || notice) emit({ ...sessions.displayMessage(rec), ts: undefined, ...(am ? { message: { role: 'user', content: text } } : {}), ...(pushed ? { pushed: true } : {}) });
      if (rec.images && without.images && !round.notes.some(n => /does not take images/.test(n))) round.notes.push(`${spec.model} does not take images here, so they were left out.`);
      messages.push(sessions.withImages(rec.m, rec.images));
      answer = true;
    }
    return answer;
  }

  // A sub-agent (the Agent tool): a conversation of its own, with this turn's tools, mode and
  // "always allow" rules, so it can do nothing the turn itself could not, and what it does that
  // the mode refuses is put to the user the same way. Its messages go to the chat as `sub` events
  // and to the transcript as `sub` records (shown inside the Agent step, counted in the costs,
  // never sent back); the parent gets its last message. Never throws.
  async function runAgent(args, parent) {
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (!prompt) return { text: 'prompt is required: the whole task for the agent.', isError: true };
    const msgs = [{ role: 'system', content: `${system.content}\n\n${SUB_PROMPT}` }, { role: 'user', content: prompt }];
    // With "Subagents: Result only" its messages are neither shown nor kept; what its calls cost still is.
    const put = (rec, m) => {
      msgs.push(m);
      if (!showSubs) { if (rec.usage) sessions.append(file, { t: 'aux', kind: 'sub', parent, uuid: rec.uuid, ts: rec.ts, model: rec.model, usage: rec.usage, ...(rec.cost != null ? { cost: rec.cost } : {}) }); return; }
      const r = { ...rec, t: 'sub', parent }; sessions.append(file, r); emit(sessions.subMessage(r));
    };
    // The agent as one of the chat's tasks (its row above the message box), and by that id the
    // one a message from the user can be for (inbox.route): its next user message, after the
    // step in progress.
    const id = `agent_${++agentSeq}`, me = { title: String(args.description || prompt).split('\n')[0].slice(0, 200), queue: [] };
    let text = '', steps = 0, tokens = 0;
    const task = (status, extra = {}) => emit({ type: 'task', id, status, tool: parent, kind: 'local_agent', agent: 'Agent', tools: steps, ...(tokens ? { tokens } : {}), ...extra });
    agents.set(id, me);
    task('started', { description: me.title });
    const run = async () => {
      for (let step = 0; step < SUB_STEPS; step++) {
        if (signal.aborted) throw abortError();
        if (overBudget()) return { text: `${text}\n\n(The agent was stopped: the spend cap of this reply was reached.)`.trim(), isError: false };
        for (const q of me.queue.splice(0)) {
          emit({ type: 'user', message: { role: 'user', content: q.sent }, pushed: true });
          put(sessions.msgRecord({ role: 'user', content: q.text }), { role: 'user', content: `A message from the user, sent to you while you work:\n\n${q.text}` });
        }
        const r = await request(msgs, () => {}, { sub: true });
        const m = { role: 'assistant', content: r.content || null };
        if (r.toolCalls.length) m.tool_calls = r.toolCalls.map(t => ({ id: t.id, type: 'function', function: { name: t.name, arguments: t.arguments } }));
        const a = account(r);
        if (a.usage) tokens += sessions.usedTokens(a.usage);
        put(sessions.msgRecord(r.reasoning && showThinking ? { ...m, reasoning: r.reasoning } : m, a), spec.echoReasoning && r.reasoning && r.toolCalls.length ? { ...m, reasoning_content: r.reasoning } : m);
        if (r.content) text = r.content;
        if (!r.toolCalls.length) { if (me.queue.length) continue; return { text: text || '(the agent ended without an answer)', isError: !text }; }
        for (const tc of r.toolCalls) {
          const a2 = parsed(tc);
          steps++; task('progress', { description: tc.name });
          const res = signal.aborted ? { text: 'Interrupted before this ran.', isError: true } : !a2 ? BAD_ARGS : await callTool(tc.name, a2, tc.id, true);
          const t = await toolRecord(tc, res);
          put(t.rec, t.m);
        }
      }
      return { text: `${text}\n\n(The agent was stopped after ${SUB_STEPS} steps.)`.trim(), isError: false };
    };
    let out;
    try { out = await run(); }
    catch (e) {
      const stopped = e.name === 'AbortError' || signal.aborted;
      out = { text: stopped ? 'Interrupted.' : `The agent failed: ${explain(e, spec)}${text ? `\n\nIts last message:\n${text}` : ''}`, isError: true, stopped };
    }
    agents.delete(id);
    task(out.stopped ? 'stopped' : out.isError ? 'failed' : 'completed');
    // A message that came too late for it goes to the session's agent (takeUp says so).
    for (const q of me.queue.splice(0)) inbox.inject({ text: q.sent, pushed: true });
    return { text: out.text, isError: out.isError };
  }
  const agents = new Map(); // task id -> { title, queue } of the sub-agents running now
  let agentSeq = 0;
  // The spend cap of a reply (Advanced options): reached once what the reply's calls cost adds up to it.
  const overBudget = () => spec.maxBudgetUsd > 0 && round.cost != null && round.cost >= spec.maxBudgetUsd;

  // The suggested next message, after a reply that was read from a warm cache, while the input
  // is open (Prompter waits a moment for it, runs.js settleLive). Given up when a message comes in
  // or the input ends first. A model call like any other: its cost is recorded (an `aux` record).
  async function suggest() {
    const u = lastUsage;
    if (!spec.suggest || inbox.ended || inbox.pending || signal.aborted || !u || !(u.cache_read_input_tokens > 0) || (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0) > WARM_MAX_UNCACHED) return;
    const ctl = new AbortController();
    let done = false;
    inbox.changed().then(() => { if (!done) ctl.abort(); });
    try {
      const r = await request([...messages, { role: 'user', content: SUGGEST_PROMPT }], () => {}, { sig: ctl.signal });
      sessions.append(file, { t: 'aux', kind: 'suggest', uuid: crypto.randomUUID(), ts: Date.now(), ...account(r) });
      const text = String(r.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
      if (text && !r.toolCalls.length && text.length <= 120 && !text.includes('\n') && !ctl.signal.aborted) emit({ type: 'suggestion', text });
    } catch {} finally { done = true; }
  }

  /** One reply: takes `texts` up, runs the model and its tools until it has nothing more to do, emits the result. Returns the exit code. */
  async function reply(items) {
    round = newRound();
    const max = Number.isInteger(spec.maxSteps) && spec.maxSteps > 0 ? Math.min(spec.maxSteps, MAX_STEPS) : MAX_STEPS;
    try {
      if (!(await takeUp(items))) {
        emit({ type: 'result', isError: false, result: 'Conversation compacted', ...resultExtra() });
        return 0;
      }
      for (let step = 0; step < max; step++) {
        if (signal.aborted) throw abortError();
        if (step > 0) {
          // Messages sent into the running turn: the next user messages, after the tool results.
          if (inbox.pending) await takeUp(inbox.take());
          await compactIfFull();
          // The spend cap: the reply ends here, with what it has done so far. Without a price there is nothing to add up.
          if (overBudget()) { round.notes.push(`Stopped: this reply reached its spend cap of $${spec.maxBudgetUsd} (it cost $${round.cost.toFixed(2)}). Send another message to continue.`); break; }
          if (spec.maxBudgetUsd > 0 && round.cost == null && !round.notes.some(n => /spend cap/.test(n))) round.notes.push(`No price is known for ${spec.model}, so the spend cap does not apply.`);
        }
        emit({ type: 'delta', kind: 'start' });
        // "Send now" cuts short what the model is writing (never a tool call that runs).
        const stepCtl = new AbortController(), stop = () => stepCtl.abort();
        signal.addEventListener('abort', stop, { once: true });
        let partial = '', cut = false, r = null;
        inbox.onNow = () => { cut = true; stepCtl.abort(); };
        // Thinking text set to Hide: only the counter moves while the model thinks.
        try { r = await request(messages, d => { if (d.kind === 'text') partial += d.text; emit(d.kind === 'tick' ? { type: 'delta', kind: 'tick', chars: d.chars } : d.kind === 'thinking' && !showThinking ? { type: 'delta', kind: 'tick', chars: d.text.length } : { type: 'delta', kind: d.kind, text: d.text }); }, { sig: stepCtl.signal }); }
        catch (e) { if (!cut || signal.aborted) throw e; }
        finally { inbox.onNow = null; signal.removeEventListener('abort', stop); }
        if (!r) {
          // Cut short: what it had written so far stays, as its message, and the user's comes next.
          if (partial.trim()) {
            const rec = sessions.msgRecord({ role: 'assistant', content: partial }, { model: spec.model, cut: true });
            sessions.append(file, rec); messages.push(rec.m); round.last = partial;
            emit({ ...sessions.displayMessage(rec), ts: undefined });
          }
          continue;
        }
        const a = account(r);
        if (a.usage && a.usage.output_tokens > 0) emit({ type: 'delta', kind: 'usage', output: a.usage.output_tokens }); // exact, for the live counter
        if (a.usage) { lastUsage = a.usage; lastUsed = sessions.usedTokens(a.usage); }
        const m = { role: 'assistant', content: r.content || null };
        if (r.toolCalls.length) m.tool_calls = r.toolCalls.map(t => ({ id: t.id, type: 'function', function: { name: t.name, arguments: t.arguments } }));
        const rec = sessions.msgRecord(r.reasoning && showThinking ? { ...m, reasoning: r.reasoning } : m, a);
        sessions.append(file, rec);
        // Some services want the thinking text back while a tool loop is still going (never later).
        messages.push(spec.echoReasoning && r.reasoning && r.toolCalls.length ? { ...m, reasoning_content: r.reasoning } : m);
        emit({ ...sessions.displayMessage(rec), ts: undefined });
        if (r.content) round.last = r.content;
        if (!r.toolCalls.length) { if (inbox.pending) continue; break; }

        // Tool calls run one after another, in the order given, except agents (sub-agents, and
        // agents of other providers: agent_run): several asked for in one reply work at the same
        // time, which is the point of asking for several. Their answers are still recorded in the
        // order of the calls.
        const side = r.toolCalls.filter(tc => (/^mcp__[\w-]+__agent_run$/.test(tc.name) || tc.name === AGENT_DEF.name) && parsed(tc));
        const ahead = new Map();
        if (side.length > 1 && !signal.aborted) for (const tc of side) ahead.set(tc.id, callTool(tc.name, parsed(tc), tc.id).catch(e => ({ text: String((e && e.message) || e), isError: true })));
        for (const tc of r.toolCalls) {
          let res;
          if (ahead.has(tc.id)) res = await ahead.get(tc.id);
          else if (signal.aborted) res = { text: 'Interrupted before this ran.', isError: true };
          else {
            const args = parsed(tc);
            res = !args ? BAD_ARGS : await callTool(tc.name, args, tc.id);
          }
          const t = await toolRecord(tc, res);
          sessions.append(file, t.rec);
          messages.push(t.m);
          emit({ ...sessions.displayMessage(t.rec), ts: undefined, ...(res.background ? { detail: { backgroundTaskId: res.background.id } } : {}) });
          if (res.background) taskStarted(res.background, tc.id);
        }
        if (step === max - 1) round.notes.push(`Stopped after ${max} steps, the most for one reply${spec.maxSteps ? ' (Advanced options)' : ''}. Send another message to continue.`);
      }
      tellLimits();
      emit({ type: 'result', isError: false, result: [round.last, ...round.notes].filter(Boolean).join('\n\n'), notes: round.notes, ...resultExtra() });
      return 0;
    } catch (e) {
      const aborted = e.name === 'AbortError' || signal.aborted;
      tellLimits();
      emit({ type: 'result', isError: true, subtype: aborted ? 'interrupted' : 'error', result: aborted ? 'Interrupted' : explain(e, spec), ...resultExtra() });
      return aborted ? 130 : 1;
    }
  }

  const inbox = createInbox(lines, signal);
  // Background commands, as the chat's tasks: `task` events for the start and the end (with the
  // step they belong to) and `bgtasks` with how many run, which keeps Prompter from closing the
  // input while one does. The end is told to the model in the words Claude Code uses, which the
  // chat shows as one quiet line.
  const taskTool = new Map(), early = [];
  const taskEnded = t => {
    if (!taskTool.has(t.id)) { early.push(t); return; } // ended before its start was told: in order, then
    const status = t.done.killed ? 'killed' : t.done.code === 0 ? 'completed' : 'failed', tool = taskTool.get(t.id);
    emit({ type: 'task', id: t.id, status, tool, kind: 'local_bash' });
    emit({ type: 'bgtasks', count: tools.running() });
    if (t.done.killed) return; // stopped by the model itself, or with the turn
    const how = t.done.code != null ? `exit code ${t.done.code}` : `signal ${t.done.sig}`;
    inbox.inject({ notice: true, text: `<task-notification>\n<task-id>${t.id}</task-id>\n<tool-use-id>${tool}</tool-use-id>\n<status>${status}</status>\n<summary>Background command "${t.command.split('\n')[0].slice(0, 200)}" ended with ${how}.</summary>\n</task-notification>\nThe end of its output:\n${t.tail.slice(-4000).trim() || '(none)'}` });
  };
  function taskStarted(bg, tool) {
    taskTool.set(bg.id, tool);
    emit({ type: 'task', id: bg.id, status: 'started', tool, kind: 'local_bash', description: bg.command.split('\n')[0].slice(0, 200) });
    emit({ type: 'bgtasks', count: tools.running() });
    for (const t of early.splice(0)) taskEnded(t);
  }
  tools.onTaskEnd = taskEnded;
  // The permission mode changed while the turn runs: later calls are judged by the new one, and
  // the instructions say so from the next request on.
  function setMode(m) { if (!MODES.includes(m) || m === mode) return; mode = tools.setMode(m); system.content = systemPrompt(spec, mode, sys, !!approve); }
  inbox.onMode = setMode;
  // A message for a sub-agent that is running goes to it, not to the session's agent.
  inbox.route = (text, id) => { const m = AGENT_MSG_RE.exec(String(text).trim()), a = m && agents.get(m[2]); if (!a) return false; a.queue.push({ sent: text, text: m[3], id }); return true; };
  inbox.unroute = id => { for (const a of agents.values()) { const i = a.queue.findIndex(q => q.id === id); if (i >= 0) { a.queue.splice(i, 1); return true; } } return false; };
  inbox.onRetract = (id, ok) => emit({ type: 'retracted', id, ok });
  try {
    let items = [{ text: spec.text }], code;
    for (;;) {
      code = await reply(items);
      if (code !== 0 || signal.aborted) break;
      if (!inbox.pending) await suggest();
      // A message that came in as the reply ended, or comes while the input stays open, starts the
      // next reply, as does the end of a background command, which is waited for as long as the
      // input is open (without live input the turn ends here, and its commands with it).
      if (!(await inbox.next(tools.running() ? 0 : LINGER_MS))) break;
      items = inbox.take();
      emit({ type: 'init', sessionId, model: spec.model, cwd: spec.cwd, permissionMode: mode }); // a new reply of the same process, as the CLIs announce it
    }
    return code;
  } finally { tools.killAll(); mcp.close(); }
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
 * Process entry: the turn as JSON on stdin (its first line, or all of it), UI events as JSON lines
 * on stdout. The lines after the turn are live input.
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
  const fail = e => { emit({ type: 'result', isError: true, result: String((e && e.message) || e) }); return 1; };
  /** The agent's own turn: `spec` with the key in it (taken out at once); `lines` is its live input, if any. */
  const turn = async (spec, lines) => {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('bad turn');
    const key = typeof spec.apiKey === 'string' && spec.apiKey ? spec.apiKey : apiKey;
    delete spec.apiKey;
    for (const k of ['text', 'cwd', 'baseUrl', 'model', 'providerId', 'sessionsDir']) if (typeof spec[k] !== 'string' || !spec[k]) throw new Error(`bad turn: ${k} missing`);
    return runTurn(spec, { apiKey: key, emit, signal: ctl.signal, lines });
  };
  // The turn is the first line. A bridge turn (an agent CLI driven over JSON-RPC: ./bridge.js) says
  // so with `bridge`; anything else is the built-in agent's. Both keep reading stdin after it, for
  // live input. A turn without a line break (all of stdin, as it was before live input) runs at
  // the end of the input.
  let input = '', started = false;
  stdin.setEncoding('utf8');
  const onData = d => {
    input += d;
    const nl = input.indexOf('\n');
    if (nl < 0 || started) return;
    let head = null; try { head = JSON.parse(input.slice(0, nl)); } catch {}
    if (!head || typeof head !== 'object') return; // not one line of JSON: wait for the end
    started = true; stdin.removeListener('data', onData); stdin.removeListener('end', onEnd);
    const rest = input.slice(nl + 1);
    input = ''; // the key is in it
    stdin.pause();
    const lines = (async function* () { if (rest) stdin.unshift(rest); yield* readLines(stdin); })();
    (typeof head.bridge === 'string' ? runBridge(head, { emit, lines, signal: ctl.signal }) : turn(head, lines)).catch(fail).then(code => exit(code));
  };
  const onEnd = () => {
    if (started) return;
    started = true;
    (async () => turn(JSON.parse(input), null))().catch(fail).then(code => exit(code));
  };
  stdin.on('data', onData);
  stdin.on('end', onEnd);
  return { abort: () => ctl.abort() };
}

if (require.main === module) main();

module.exports = { main, runTurn, systemPrompt, fitContext, allowedByRule, attachedFiles, folderRules, addFolderRule, removeFolderRule, createInbox, MAX_STEPS, AGENT_MSG_RE, COMPACT_RE, COMPACT_PROMPT, COMPACT_AT, MAX_LIVE_IMAGES, IMAGE_BATCH };
