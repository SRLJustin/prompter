'use strict';
// MCP tools that let a session's agent wake itself up later (src/server/wakes.js): after a delay,
// or when a command it starts in the background ends. The agent sets one, ends its turn, and gets
// a message in the same session when it fires. The user sees what a session waits for above the
// message box and can cancel it.
//
// Only a session's own agent can use them (a grant tied to a session or a chat turn), and only for
// its own session. wake_when_done runs a command line unattended, like the terminal tools do.

const { ToolError } = require('./protocol');

/**
 * @param {Object} deps
 * @param {() => ({ addTimer:Function, addCommand:Function, cancel:Function, list:Function }|null)} deps.wakes
 *        Set once the router exists (src/server/routes.js: route.wakes).
 */
function createWakeTools({ wakes }) {
  // The caller's session: known for a resumed session, else found through its chat turn.
  function who(ctx) {
    const g = (ctx && ctx.grant) || {};
    const w = wakes();
    if (!w) throw new ToolError('Wake-ups are not available.');
    if (g.app || (!g.sessionId && !g.turn)) throw new ToolError('Wake-ups only work for the agent of a Prompter chat session.');
    return { w, g, target: { sessionId: g.sessionId || null, runId: g.turn || null, cwd: g.cwd || null } };
  }
  const text = (args, k, max, required) => {
    const v = args[k];
    if (v == null || v === '') { if (required) throw new ToolError(`${k} is required`); return ''; }
    if (typeof v !== 'string' || v.length > max || v.includes('\0')) throw new ToolError(`${k} must be text of at most ${max} characters`);
    return v;
  };
  const when = ms => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const line = v => (v.kind === 'timer' ? `${v.id}  timer, due ${when(v.due)}: ${v.reason}` : v.kind === 'terminal' ? `${v.id}  terminal ${v.termId}, running since ${when(v.startedAt)}: ${v.reason}\n    ${v.command}` : `${v.id}  command (stopped at ${when(v.timeoutAt)} if still running): ${v.reason}\n    ${v.command}`);
  // Listed only for a caller that has a session to wake.
  const visible = ctx => { const g = (ctx && ctx.grant) || {}; return !g.app && !!(g.sessionId || g.turn); };
  const AFTER = 'Then end your turn: do not wait, sleep or poll yourself. Tell the user what you are waiting for.';

  return [
    {
      name: 'wake_after',
      visible,
      description: `Wake this session up after a delay: when the time is over you get a message here and can carry on. Use it to come back to something later (check a deploy in 10 minutes, retry after a rate limit, remind the user) instead of sleeping in a command. ${AFTER} To wait for something that has an end you can observe (a CI run, a build, a download), prefer wake_when_done.`,
      inputSchema: {
        type: 'object',
        properties: {
          seconds: { type: 'number', description: 'How long to wait, 5 seconds to 7 days.' },
          reason: { type: 'string', description: 'A few words on what you are waiting for, shown to the user: "Deploy to staging to finish".' },
          prompt: { type: 'string', description: 'A note to yourself, given back when you are woken: what to check and what to do next. You keep this conversation, so it can be short.' },
        },
        required: ['seconds', 'reason'], additionalProperties: false,
      },
      annotations: { title: 'Wake this session after a delay' },
      async run(args, ctx) {
        const { w, target } = who(ctx);
        let v;
        try { v = w.addTimer({ ...target, seconds: args.seconds, reason: text(args, 'reason', 200, true), prompt: text(args, 'prompt', 20000) }); } catch (e) { throw new ToolError(e.message); }
        return `Set (${v.id}): this session is woken at ${when(v.due)}. ${AFTER}`;
      },
    },
    {
      name: 'wake_when_done',
      visible,
      description: `Start a command in the background that waits for something, and wake this session up when it ends: you get a message here with its exit code and the end of its output. Use it to wait for a GitHub Actions run ("gh run watch 123456 --exit-status"), a pull request's checks ("gh pr checks 12 --watch"), a build or test run that takes long, or any condition you can poll in a loop ("until curl -sf https://host/health; do sleep 15; done"). ${AFTER} The command runs unattended in the session folder with no terminal and no input, it is stopped after timeout_minutes, and it is started again if Prompter restarts meanwhile, so it must be safe to repeat: something that waits or checks, not something that changes things. While it runs you get a check-in every minute (check_in_minutes) with how long it has run and its new output: look at it and deal with anything wrong at once (a wait for the wrong thing, a failure that already shows, something that should have finished by now) instead of letting the timeout run out. Make the command print progress or fail fast where it can, so a check-in has something to show.`,
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The command line, run by sh (PowerShell on Windows) in the session folder.' },
          reason: { type: 'string', description: 'A few words on what you are waiting for, shown to the user: "CI run 123456 on main".' },
          prompt: { type: 'string', description: 'A note to yourself, given back when you are woken: what to do with the result.' },
          check_in_minutes: { type: 'number', description: 'How often you are checked in on while it runs (default 1). Only space them out for a wait that is known to be long and quiet, at most 30.' },
          timeout_minutes: { type: 'number', description: 'Stop the command and wake up anyway after this long. Set it close to how long the wait should really take, about twice that: 10 to 20 for another chat\'s reply or a build of a few minutes, 30 for a CI run of 15. When it passes you are woken, can look and wait again, so never pad it to hours for something that takes minutes. Default 60, at most 1440.' },
        },
        required: ['command', 'reason'], additionalProperties: false,
      },
      annotations: { title: 'Wake this session when a command ends', openWorldHint: true },
      async run(args, ctx) {
        const { w, target } = who(ctx);
        let v;
        try { v = w.addCommand({ ...target, command: text(args, 'command', 4000, true), reason: text(args, 'reason', 200, true), prompt: text(args, 'prompt', 20000), timeoutMinutes: args.timeout_minutes, checkInMinutes: args.check_in_minutes }); } catch (e) { throw new ToolError(e.message); }
        return `Started (${v.id}): this session is woken when the command ends, or at ${when(v.timeoutAt)} if it is still running then, and checked in on every ${Math.round((v.checkInMs || 60000) / 60000)} min meanwhile. ${AFTER}`;
      },
    },
    {
      name: 'wake_list',
      visible,
      description: 'List what this session is waiting for: the wake-ups set with wake_after and wake_when_done that have not fired yet.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: 'List wake-ups', readOnlyHint: true },
      async run(args, ctx) {
        const { w, target } = who(ctx);
        const list = w.list(target);
        return list.length ? list.map(line).join('\n') : 'This session is not waiting for anything.';
      },
    },
    {
      name: 'wake_cancel',
      visible,
      description: 'Cancel one of this session\'s wake-ups by its id (from wake_list or the tool that set it). A command it was waiting for is stopped.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      annotations: { title: 'Cancel a wake-up' },
      async run(args, ctx) {
        const { w, target } = who(ctx);
        return w.cancel(text(args, 'id', 64, true), target) ? 'Cancelled.' : 'No such wake-up in this session (it may have fired already).';
      },
    },
  ];
}

module.exports = { createWakeTools };
