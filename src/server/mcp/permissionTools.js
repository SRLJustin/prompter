'use strict';
// The MCP tool behind permission prompts in chat turns (docs/MCP.md, "Permission prompts").
//
// A chat turn has no terminal to ask in. Whoever runs the turn calls this tool whenever the user
// has to decide about a tool call: a CLI that takes a permission prompt tool (Claude Code:
// `--permission-prompt-tool mcp__prompter__approve`), a bridge for each approval request of its
// CLI (Codex, Gemini), the built-in agent for what its mode refuses. Arguments { tool_name, input,
// tool_use_id, scope? }; the answer is one text content holding JSON, { behavior: "allow",
// updatedInput, updatedPermissions? } or { behavior: "deny", message }.
// The tool shows the request in the turn's chat (runs.js: ask) and waits for the user's answer.
//
// "Always allow" means what the caller can keep: with scope "session" (or "folder") the caller
// remembers the answer itself, for that long; without a scope the CLI writes the rule to its own
// settings for the folder (the provider names the file: `permissionRuleFile`).
//
// Only a grant bound to a chat turn can call it (grant.runId, set by routes.js for that turn), and
// it only ever asks in that turn. The CLI keeps the tool out of the model's own tool list.

const { ToolError } = require('./protocol');

const TOOL_NAME = 'approve';
const MAX_STRING = 20000; // per string shown in the card; the CLI gets the input back unchanged

// Tools that run a command line: the rule is a prefix of the command.
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
// Commands whose first word says nothing about what runs: only the exact command line is offered.
const WRAPPERS = new Set(['sudo', 'su', 'doas', 'env', 'sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'pwsh', 'powershell', 'cmd', 'eval', 'exec', 'xargs', 'nohup', 'time', 'timeout', 'watch', 'ssh',
  'python', 'python3', 'py', 'node', 'deno', 'bun', 'ruby', 'perl', 'php', 'iex', 'invoke-expression', 'start-process', 'cd', 'pushd']);
// Commands that are a family of subcommands: the rule keeps the subcommand ("git status:*").
const WITH_SUBCOMMAND = new Set(['git', 'gh', 'npm', 'pnpm', 'yarn', 'npx', 'cargo', 'go', 'docker', 'kubectl', 'dotnet', 'pip', 'pip3', 'apt', 'apt-get', 'brew', 'winget', 'systemctl']);

/**
 * The permission rule "Always allow" adds for one call, or null when none is offered (file
 * tools: their rules are path patterns, and the Accept edits mode covers them).
 * `scope`: who keeps the answer (see above). A caller that keeps it for the session can do so for
 * a tool as a whole, so file changes reported as one patch (Codex CLI's apply_patch) get a rule too.
 * @returns {{ toolName:string, ruleContent?:string }|null}
 */
function ruleFor(tool, input, scope = null) {
  const inp = input && typeof input === 'object' ? input : {};
  if (tool === 'apply_patch') return scope === 'session' ? { toolName: tool } : null;
  if (SHELL_TOOLS.has(tool)) {
    const cmd = typeof inp.command === 'string' ? inp.command.trim() : '';
    if (!cmd || cmd.length > 500 || /[\r\n\0]/.test(cmd)) return null;
    const words = cmd.split(/\s+/);
    const head = words[0];
    const plain = /^[A-Za-z0-9_][\w.+-]*$/.test(head) && !WRAPPERS.has(head.toLowerCase().replace(/\.exe$/, ''));
    // "*" is a wildcard in a rule, so a command containing one has no exact rule.
    if (!plain) return cmd.includes('*') ? null : { toolName: tool, ruleContent: cmd };
    if (WITH_SUBCOMMAND.has(head.toLowerCase()) && words[1] && /^[a-z][a-z0-9-]*$/.test(words[1])) return { toolName: tool, ruleContent: `${head} ${words[1]}:*` };
    return { toolName: tool, ruleContent: `${head}:*` };
  }
  if (tool === 'WebFetch') {
    try { const u = new URL(String(inp.url)); return /^https?:$/.test(u.protocol) && u.hostname ? { toolName: tool, ruleContent: `domain:${u.hostname}` } : null; } catch { return null; }
  }
  if (tool === 'WebSearch' || /^mcp__[\w-]+__[\w-]+$/.test(tool)) return { toolName: tool };
  return null;
}
const ruleText = r => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName);

// The input as the card shows it: long strings cut, so one prompt can't flood the event log.
function clip(v, depth = 0) {
  if (typeof v === 'string') return v.length > MAX_STRING ? `${v.slice(0, MAX_STRING)}\n... (${v.length - MAX_STRING} more characters)` : v;
  if (!v || typeof v !== 'object' || depth > 4) return v;
  if (Array.isArray(v)) return v.slice(0, 200).map(x => clip(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v).slice(0, 200)) out[k] = clip(x, depth + 1);
  return out;
}

// The agent asking the user something (the AskUserQuestion tool). A chat turn has nobody to
// show the question to, so it is sent here like any permission prompt, and the caller takes the user's
// answers back as `answers` in the allowed input: { "<question text>": "<label>" } (several labels
// of a multi-select question joined with ", "; the user's own text when they typed one).
const QUESTION_TOOL = 'AskUserQuestion';
function questionsOf(tool, input) {
  if (tool !== QUESTION_TOOL || !Array.isArray(input.questions) || !input.questions.length || input.questions.length > 20) return null;
  return input.questions.every(q => q && typeof q === 'object' && typeof q.question === 'string' && q.question.trim()) ? input.questions : null;
}
/** The CLI's answer for a question card: the answers when every question has one, else a denial that says why. */
function questionResult(input, questions, d) {
  const n = questions.length > 1 ? 'questions' : 'question';
  if (!d.allow) {
    const said = /^The user denied this action and said: ([\s\S]*)$/.exec(d.message || '');
    const message = said ? `The user did not pick an answer to your ${n} and said instead: ${said[1]}`
      : d.skipped || !d.message ? `The user skipped your ${n} without answering. Do not ask again with this tool: carry on with your best judgment and say what you assumed, or ask in plain text.`
        : d.message; // the turn stopped, Prompter quit, the connection was lost
    return { behavior: 'deny', message };
  }
  const answers = {};
  for (const q of questions) {
    const a = d.answers && Object.hasOwn(d.answers, q.question) ? d.answers[q.question] : null;
    if (typeof a === 'string' && a.trim()) answers[q.question] = a.trim();
  }
  if (Object.keys(answers).length !== new Set(questions.map(q => q.question)).size) return { behavior: 'deny', message: `The user's answer to your ${n} did not arrive complete. Ask again in plain text.` };
  return { behavior: 'allow', updatedInput: { ...input, answers } };
}

/**
 * @param {Object} deps
 * @param {() => ({ ask:(runId:string, req:Object, signal?:AbortSignal) => Promise<{ allow:boolean, always:boolean, message:string|null }> }|null)} deps.permissions
 *        The chat runs (src/server/runs.js).
 * @param {{ emit:(ev:Object) => number }} deps.ui   UI events: tells the window a prompt is waiting.
 */
function createPermissionTools({ permissions, ui }) {
  return [{
    name: TOOL_NAME,
    description: "Prompter's permission prompt handler: the agent CLI calls it to ask the user whether one tool call may run. Not a tool for the model to call; it only works for the chat turn it was started for.",
    inputSchema: {
      type: 'object',
      properties: {
        tool_name: { type: 'string', description: 'The tool that wants to run.' },
        input: { type: 'object', description: 'Its input.' },
        tool_use_id: { type: 'string' },
        scope: { type: 'string', description: '"session", "folder" or "provider": the caller keeps an "Always allow" answer itself, for its session, for the folder, or as a rule of its own CLI, instead of the CLI writing a rule to the folder\'s settings.' },
        rule: { type: 'string', description: 'With a scope: what "Always allow" will cover, in the caller\'s own words (a command prefix).' },
        always: { type: 'boolean', description: 'With a scope: false when the caller cannot keep an "Always allow" answer, so it is not offered.' },
      },
      required: ['tool_name', 'input'],
    },
    annotations: { title: 'Ask the user for permission' },
    // Listed only for the turn that may call it, and never queued behind (or ahead of) other calls.
    visible: ctx => !!(ctx && ctx.grant && ctx.grant.runId),
    detached: true,
    async run(args, ctx) {
      const grant = (ctx && ctx.grant) || {};
      const runs = permissions();
      if (!grant.runId || !runs) throw new ToolError('approve only answers permission prompts of the chat turn it was started for');
      const tool = args.tool_name;
      if (typeof tool !== 'string' || !tool || tool.length > 200 || /[\0-\x1f]/.test(tool)) throw new ToolError('tool_name must be a tool name');
      const input = args.input && typeof args.input === 'object' && !Array.isArray(args.input) ? args.input : {};
      const questions = questionsOf(tool, input);
      const scope = args.scope === 'session' || args.scope === 'folder' || args.scope === 'provider' ? args.scope : null;
      // A caller that keeps the answer itself may word what it will keep (a CLI's own rule for
      // the command), or say that it can keep nothing (always: false): then no "Always allow".
      const own = scope && typeof args.rule === 'string' ? args.rule.replace(/[\0-\x1f\x7f]+/g, ' ').trim().slice(0, 300) : '';
      const rule = questions || (scope && args.always === false) ? null : own ? { toolName: tool, ruleContent: own, own: true } : ruleFor(tool, input, scope);
      const note = pending => ui.emit({ type: 'permission', runId: grant.runId, sessionId: grant.sessionId || null, tool: tool.slice(0, 80), pending, ...(questions ? { kind: 'question' } : {}) });
      const asked = runs.ask(grant.runId, { tool, input: clip(input), rule: rule ? (rule.own ? rule.ruleContent : ruleText(rule)) : null, kind: questions ? 'question' : null, scope, toolUseId: typeof args.tool_use_id === 'string' && /^[\w.:-]{1,200}$/.test(args.tool_use_id) ? args.tool_use_id : null }, ctx.signal);
      // Allowed at once (Bypass, "Allow all this turn"): no toast for a prompt nobody can answer.
      const waits = asked.waiting !== false;
      if (waits) note(true);
      const d = await asked;
      if (waits) note(false);
      if (questions) return JSON.stringify(questionResult(input, questions, d));
      if (!d.allow) return JSON.stringify({ behavior: 'deny', message: d.message || 'The user denied this action.' });
      return JSON.stringify({
        behavior: 'allow', updatedInput: input,
        // For a CLI that keeps its own rules: one in its local settings of the folder, so it stops asking for matching calls there.
        ...(d.always && rule ? { updatedPermissions: [{ type: 'addRules', rules: [{ toolName: rule.toolName, ...(rule.ruleContent ? { ruleContent: rule.ruleContent } : {}) }], behavior: 'allow', destination: 'localSettings' }] } : {}),
      });
    },
  }];
}

module.exports = { createPermissionTools, ruleFor, ruleText, questionsOf, questionResult, TOOL_NAME };
