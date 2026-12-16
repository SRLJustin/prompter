---
name: chat-turns
description: How a chat turn runs and what the window shows of it - "the reply is stuck", "stuck on waiting for", "waiting for a background task", "the chat hangs", "the status line", "queued message", "send now", "running agents", "the turn ended", "session lost its reply", subagents, wake-ups, compaction, detached turns that outlive the app. Where the code is, how to read a live turn's log, what the CLI's stream really contains.
argument-hint: "[symptom, or a run id]"
---

# chat-turns

- Codex "already has an active writer" on thread/resume: `src/server/providers/codex/daemon.js` connects over `codex app-server proxy` (WebSocket over stdio). Check thread/read status before joining and thread/resume status before sending. Never remove the lock.

One CLI process per turn, detached, its output tailed from files; the window replays those events.

## Diagnose a live chat first
1. `node .claude/tools/atlas.js runs`: every running turn, whether its process lives, whether the reply
   ended, and the background tasks the CLI still reports.
2. `node .claude/tools/atlas.js run <id> 60`: the last events, condensed.
3. A reply that "waits for a background task" is right as long as that task runs: check the thing itself
   (`pstree -ap <pid>`, the CI run, the command's output file named in its tool result) before reading code.

## Where things live
- Before a turn: `startTurn` (`routes.js`) awaits `syncNote` -> `git.syncUpstream(cwd)` (service.js; ff or clean
  merge only, 3-min throttle per repo, 5 s wait; repos still fetching go on and are reported next turn via `lateSync`; typing in the composer starts it early, `warmSync` in `app.js` -> `POST /api/sync/warm` -> `warmSync` in `routes.js`, whose result `syncNote` takes) and prepends a `<prompter-sync>` block to the message; the window
  shows it as a line (`SYNC_RE`/`syncLine` in `app.js`, text from `PSync.summary` in `helpers.js`, which parses the block's lines: change their wording in both), the send response and `queue.drain` return it as `sync`.
  A `blocked`/`conflict` repo leads the block under a "Before the request below" instruction, with the files in the way (`inTheWay`, from git's stderr).
  Every session name taken from a first prompt goes through `stripSync` (`providers/title.js`), or the sidebar shows "<prompter-sync> ...".
- `src/server/runs.js`: start, tail, live input (the pipe that keeps the CLI alive; `settleLive` closes it at a
  `result` with nothing pending and no background task; after a task's end only when no reply follows, `bgGraceMs`), permission asks, `finish`, `recover`
  after an app restart. Logs: `<data dir>/runs/<run id>.{json,in,out,err,fifo}`, removed when the turn ends.
  Never grep `runs/*` with a glob: reading the `.fifo` blocks (and can take the turn's input); name `.out` files.
- `src/server/providers/claude/stream.js`: CLI stream-json lines to UI events (its header lists them).
  `src/server/providers/claude/args.js` and `src/server/providers/claude/index.js`: the command line, `buildTurn`.
- `src/server/queue.js` (messages typed while a reply runs), `src/server/wakes.js` (wake-ups),
  `src/server/autocompact.js`, `src/server/shellAgents.js` (agent CLIs a command started).
- `src/web/app.js`: `attachRun` holds the switch over every event type; sections "waiting on background work",
  "running agents", "queued messages", "taking a queued message back", "prompt history (Up/Down)" (`queueKey`; Up in an empty
  box is the newest queued message's Edit button, `unqueue`), "wake-ups" (`atlas sections <text>` gives the lines).
  In a recalled prompt the arrows move through its lines first (`queueKey`: the key acts, then a caret at the text's very start or end steps the history).
  "jumping to your messages": `jumpUser`/`jumpSync`, the `#jump` buttons in `#msgs`, Alt+Up/Down; `JUMP_Y` is the `scroll-margin-top` of `.msg.user`.
- The status line under a reply: `renderWork` (label from `setWork`/`workLabel`, timer, tokens). A command that
  sleeps first counts down there: `noteSleep`/`sleepLeft` (`S.sleeps`), parsed by `PWait.sleepSeconds` in
  `src/web/helpers.js` (tested in `test/helpers.test.js`); `waitingText` does the same for a background sleep.
- The chip for a GitHub run a wait is for (waiting line and wake-up rows): section "the GitHub run a wait is for" in
  `app.js` (`runChip`, `S.ghRuns`); the command is read by `PWait.ghRun`, the run by `/api/git/session-run`
  (`sessionRun` in `src/server/git/service.js`). Only background commands and wake-ups get one.
  Entries are keyed by the command's ref, not by time: "the newest run" is pinned (`e.pin`) while it goes on and let go
  by `runEntry(.., live)` when a new call comes after it ended; sets go through `currentRuns` (`parse.js`, newest per workflow).
- Unread in the sidebar is `isUnread` in `app.js`: the session's `mtime` against `CFG.lastSeen`. A compaction's writes
  are hidden from it by `quiet` on the list item (`quietStart`/`quietEnd` in `routes.js`, kept in `store.state.quiet`).
  The same `quiet` takes a compacted chat out of the sidebar's Active group until its next reply, as if marked inactive (`isActive` in `app.js`).
- `src/server/turnScope.js`: on Linux each turn starts through `systemd-run --user --scope` (unit `prompter-turn-<run id>`, same pid), so
  systemd-oomd ends the turn that uses the memory, not Prompter's scope with every chat in it. "Prompter crashed": read
  `<data dir>/crash.log` (`electron/crashLog.js`: page gone, window hung, helper died, "the previous run did not quit" with its last memory), then `journalctl --user | grep -i oomd`, then `df -h /tmp` (a tmpfs /tmp is RAM, charged to the cgroup that wrote it).
- Tests: `test/claude.test.js`, `test/queue.test.js`, `test/wakes.test.js`, `test/autocompact.test.js`,
  `test/shell-agents.test.js`, `test/permissions.test.js`. Nothing tests `src/web/app.js`.

## What the CLI stream contains (read from real logs; check a log again before relying on more)
- `result` ends a reply, not the process: with live input the CLI stays until its input pipe closes.
- A background command starts as an assistant `tool_use` with `run_in_background: true`, followed by system
  `background_tasks_changed` (the full list of running tasks) and `task_started` (`tool_use_id`, `is_backgrounded`).
- It ends as system `task_updated` (`patch.status`, no tool id), `task_notification` (`status`, `tool_use_id`) and
  `background_tasks_changed`; then a new `init` and the next reply. A user message holding
  `<task-notification>` comes only sometimes (as a replayed message): never key on it.
- A command put in the background later has no flagged `tool_use`: only `task_updated` with
  `patch.is_backgrounded`.
- System `model_refusal_fallback` (`fallback_model`, `api_refusal_category`, `retracted_message_uuids`): the API's
  safeguards stopped a reply. A tool call cut off by it arrives with input `__unparsedToolInput` and fails as
  unparsable JSON; the CLI then answers again with the fallback model for the rest of the session. Shown as a note.
- A workflow (the `Workflow` tool) is one task: `task_started` with `task_type: local_workflow`, `workflow_name` and the
  script in `prompt`; `task_progress` (no `task_type`) carries either `workflow_progress` (the whole list each time:
  `workflow_phase` {index, title} and `workflow_agent` {index, label, phaseIndex, state start|progress|done, tokens,
  toolCalls, durationMs, lastToolSummary}) or `workflow_agent_tool_calls` ([{index, toolCalls}]); the ending
  `task_notification` has the final list. Its `tool_use` has no `run_in_background`, so it is never in `S.bg`.
  Window: `S.wf`, `noteWorkflow`, `wfDraw` (step in the reply and the open row), `wfMeta` (name, phases from the script).
- A task notice (Monitor event, task ended) that starts a reply while the CLI idles often comes with NO replayed user
  line: only the transcript has it (`origin.kind: task-notification`, written ~1-3 s before the `init`). `missedNotices`
  (`runs.js`) reads it at each live `init` through the provider's `noticesSince` (`recentNotices` in `transcripts.js`)
  and sends it as a pushed user event; `run.noticeIds` drops a later repeat by uuid.
- `keep_alive` lines arrive while the CLI idles; `stream_event` lines are the token stream.
- A message written to the input pipe (measured, CLI 2.1.335): with no priority it is taken up at the next
  step, inside the same reply; with `priority: 'now'` the reply is cut (an empty `result`) and a new one starts.
  Both wait for a tool call in progress, however long; neither touches background tasks. Exception: a
  pending permission prompt or question (the approve tool) is cancelled at once (`notifications/cancelled`,
  tool result "Permission prompt was aborted."); `protocol.js` turns that into a closed card. After a `result`
  with background tasks still running it is taken up at once (`init` within 0.1 s; the replayed user message
  only after the model's first output, which can take many seconds).

## Traps
- Auto-compaction skips subchats (`skip` in `createAutoCompact`, fed by `parentOfSession` in `routes.js`): an
  agent_run delegate is done once it answers; compacting it spent the provider's quota and kept the machine awake.
- An agent row keys on its Agent call id; a Claude agent continued with SendMessage may name that call instead.
  `agentKey` maps it back through `S.agentIds` (agent id from the Agent result's `agentId:` line), else no feed/model.
- Between a reply's `result` and the turn's `end` (suggestion wait `suggestWaitMs`, then the CLI exiting: 1 to 5 s) the
  window is not busy: `settle`/`unsettle` in `app.js` (`S.settling`). A send then asks `POST /api/run/<id>/settle`
  (`endSuggestWait`) and dispatches at `end` (`endSettling`); a reply that goes on (`endWaiting`, `bgtasks`) unsettles.
- A `permission` event (sent at once over MCP) nearly always reaches the window before the `assistant` line with
  its tool_use (file poll, `POLL_MS` 80; the CLI calls approve ~6 ms after writing it): `placeCard` parks the card
  at the reply's end (`S.cardWait`) and `placeWaiting` moves it beside its row when that is drawn and restores
  "Waiting for your answer". A question never takes the replay stand-in (latest call of any name): that put it far up.
  Calls that have ended (`dataset.done`) never take a card: a second question took the first one's row.
  The card's call is found by the event's `toolUseId` first (Claude only), else guessed; `surfaceCards` at
  `replayed` moves a still-waiting card that is not in the last message to the chat's end.
- "A restart killed my background tasks": check first whether the turn's pipe was closed. `<data dir>/runs/<id>.json`
  without `holder` (and no `prompter-keep-<id>` process) = closed. A CLI whose input has ended stops background
  agents, workflows and commands 10 minutes after a reply (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`, default 600000;
  the chat turn's env sets 0 in `providers/claude/index.js`); the next resume then reports them as "stopped ... didn't
  finish before the previous session ended". A restart itself keeps keeper and pipe (`recover`).
- After the last background task ends the CLI sends `background_tasks_changed []`, then `init` and a reply to the
  result, which may start new background work: the pipe must stay open over that gap.
- A task that ends while a reply is written is answered only after that reply's `result` (nothing runs at it):
  `L.owed` in `trackLive` gives that result the same `bgGraceMs` wait, or the turn is ended under the follow-up reply.
- A turn that is gone from `atlas runs`: `journalctl --user -o short-precise | grep prompter-turn-` has each turn's
  start (with its command line) and end; the session's transcript (`~/.claude/projects/<cwd>/<sid>.jsonl`) has the rest.
- The window gets a run's events twice over its life: live, and replayed from the start when the chat is opened
  again (`S.replaying`). A handler must give the same state both ways and must not render during a replay.
- A chat opened while its turn runs has the transcript drawn first, so the replay's tool calls are already
  `seen` (`PLogic.blockKey` in `src/web/helpers.js`): whatever a tool call does to run state must happen before the `seen` check in `addMessage`.
- State kept per run in the window (`S.bg`, `S.sleeps`, `S.tasks`) is reset in `attachRun` and on `end`: add new state to both.
- Never stop a run on a timer because a pushed message was not taken up, nor because a run cannot take a push
  (`canPush` false: no live pipe after a restart, another provider): stopping ends every background agent and
  command. Send now and Send faster then keep it queued (`kept`); only Stop, Esc and Stop and send stop
  (`/api/queue/<sid>/now`, mode `stop`).
- The queue goes out when the reply ends, not when the turn does: `settleLive` calls the idle hook while
  background tasks run, and `sendWhileWaiting` (`routes.js`) pushes the next queued message into that turn.
- `/api/send` answers only after `syncNote`: `send()` in `app.js` shows the bubble (`.msg.user.sending`) and clears the box at
  once, guards with `S.dispatching` (a second Enter would start a second new session), and puts the text back if refused.
  `dispatch(text, { early, sid })` swaps that bubble for the real one; another chat opened meanwhile gets nothing drawn.
- A queued message left in an idle session is retried by `retryQueued` (`routes.js`, every 15 s): `queue.drain` starts one turn at a time per session, drops a refused message and goes on to the next, and keeps a 409 one. Not a session whose reply was stopped (`held`, until its next turn).
- A pushed message is matched by its uuid, then its text (`trackLive`; the CLI repeats both unchanged, measured 2.1.335; the window's `S.pushing` by text only): one left in `L.pending` keeps the turn from settling and the whole queue behind it.
- The CLI trims a pushed message it repeats: queued text is trimmed in `queue.js` (`clean`) and `push()`, or a trailing space leaves it "Sending" forever.
- A click on a queue button redraws the row under the pointer (Send now becomes Stop and send): `queueAct` ignores the second click of a double click (`e.detail > 1`, `S.queueSentAt`).
- Server changes need an app restart, and the restart re-reads every live run's log (`recover`): parsing must
  be repeatable.

## Verify
`npm run check && npm test`. For what the window shows, install the build (AGENTS.md) when no other chat is at
work, and say so when that was not possible.

## Keep this current
If you had to search for something this skill should have told you, or found a line here wrong, fix this file
before the turn ends. Keep it a playbook: paths, steps, traps. No history, and delete what a new line replaces.
