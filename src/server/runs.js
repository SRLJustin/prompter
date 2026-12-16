'use strict';
// Chat turns: one CLI process per turn, its events replayed to every SSE client.
//
// Turns outlive Prompter. Each CLI runs detached, reading its prompt from a file and writing its
// output to files in <dataDir>/runs, which Prompter tails. Quitting Prompter leaves the turn
// running; on the next start recover() picks every run up again (still running, or finished
// while Prompter was closed) and replays its output, so the UI reconnects as if nothing happened.
// Without a dataDir (tests), runs use pipes and end with Prompter like before.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { stopProcess } = require('./proc');
const { inScope } = require('./turnScope');
const { createTaskTails } = require('./taskOutput');
const { setRateLimit } = require('./limitsStore');
const { createTitles } = require('./titles');

const RUN_ID_RE = /^[0-9a-f-]{36}$/;
const POLL_MS = 80;
const KEEP_MS = 10 * 60 * 1000;
// What the model is told when a permission prompt is denied without the user's own reason.
const DENIED = {
  user: 'The user denied this action.',
  stop: 'Denied: the user stopped the turn before answering the permission prompt.',
  end: 'Denied: the turn ended before the user answered the permission prompt.',
  quit: 'Denied: Prompter was closed before the user answered the permission prompt.',
  lost: 'Denied: the connection to Prompter was lost before the user answered the permission prompt.',
  cancelled: 'The agent stopped waiting for an answer.',
};

// Every turn's process is told which turn it is (PROMPTER_RUN, not a secret): what it starts
// inherits that, so an agent CLI a command of the turn started can be traced back to the chat it
// belongs to (./shellAgents.js), also when it was put in the background.
const runEnv = (env, runId) => ({ ...(env || process.env), PROMPTER_RUN: runId });
function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
// A recovered run's pid may have been reused by an unrelated process since. On Linux, compare
// the process's start time with when the run started; elsewhere trust the pid.
function sameProcess(pid, startedAt) {
  if (process.platform !== 'linux' || !startedAt) return true;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const startTicks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    const btime = Number((fs.readFileSync('/proc/stat', 'utf8').match(/^btime (\d+)/m) || [])[1]);
    if (!startTicks || !btime) return true;
    const startedMs = (btime + startTicks / 100) * 1000;
    return Math.abs(startedMs - startedAt) < 120000;
  } catch { return true; }
}
function killPid(pid, signal) {
  if (!pid) return;
  if (process.platform === 'win32') {
    const k = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    k.on('error', () => {});
    return;
  }
  // Detached runs lead their own process group: signal the group, so tools the CLI started stop too.
  try { process.kill(-pid, signal); } catch { try { process.kill(pid, signal); } catch {} }
}

/**
 * @param {{ store: object, activeBySession: Map<string,string>, dataDir?: string, providerFor?: (id: string) => object, namer?: () => (((prompt: string) => Promise<string|null>) | null) }} deps
 */
function createRuns({ store, activeBySession, dataDir = null, providerFor = null, gitEnv = null, autoAllowMs = 0, bgGraceMs = 15000, eofExitMs = 5000, suggestWaitMs = 4000, retractMs = 8000, taskOutputFile = null, taskPollMs = 700, namer = null }) {
  // Agents commit under Prompter's commit checks (src/server/commitGuard): git finds its hooks through the environment.
  const withGit = env => (gitEnv ? gitEnv(env) : env);
  const runs = new Map();
  // The slash commands each provider's CLI last said it runs in a chat turn (a turn's first
  // events), by provider id: { names, commands } (`commands`: the entries that came with a description).
  const lastCommands = new Map();
  function noteCommands(providerId, list) {
    const names = [], commands = [];
    for (const c of Array.isArray(list) ? list.slice(0, 500) : []) {
      const name = typeof c === 'string' ? c : c && typeof c.name === 'string' ? c.name : null;
      if (!name || !/^[\w:.-]{1,80}$/.test(name) || names.includes(name)) continue;
      names.push(name);
      if (c && typeof c === 'object') commands.push({ name, description: String(c.description || '').slice(0, 300), argumentHint: String(c.argumentHint || '').slice(0, 100) });
    }
    lastCommands.set(providerId, { names, commands });
  }
  const titles = createTitles(store);
  // Called when a turn ends, before 'end' goes out: (info) -> Promise<{ runId, text } | null>.
  // Queued messages use it to start the session's next turn; the 'end' event carries that run as
  // `next` so a UI watching the session can follow it (src/server/queue.js).
  let endHook = null;
  // Called when a reply has ended and its turn only waits for background work: ({ runId, sessionId }).
  let idleHook = null, lateHook = null;
  // Called when a reply ends (each 'result', also in a live turn that goes on): ({ runId, sessionId,
  // cwd, events, outBg }) with the events of that reply only (routes.js: runWatch).
  let replyHook = null;
  // Whether a reply that has ended may keep its input open a moment for the CLI's suggested next
  // message: ({ runId, sessionId }) -> boolean. False when a message is already queued for the
  // session, which should go out at once rather than wait (routes.js).
  let suggestHook = null;
  const dir = dataDir ? path.join(dataDir, 'runs') : null;
  const files = runId => ({ meta: path.join(dir, `${runId}.json`), input: path.join(dir, `${runId}.in`), out: path.join(dir, `${runId}.out`), err: path.join(dir, `${runId}.err`), fifo: path.join(dir, `${runId}.fifo`) });

  function broadcast(run, ev) {
    // When it happened (`at`), so a page that opens the run later can show how long things have
    // been going on. A message carries its own time; a run picked up from its files after a
    // restart has no better time for the rest than that of the event before.
    // The caller's object is left as it is.
    if (ev.type !== 'delta') { run.lastAt = (ev.ts && Date.parse(ev.ts)) || (run.replaying ? run.lastAt || run.startedAt : Date.now()); ev = { ...ev, at: run.lastAt }; }
    run.events.push(ev);
    send(run, ev);
  }
  // To the run's windows only: what is not kept with the run's events (a running command's output so far).
  function send(run, ev) {
    const data = `data: ${JSON.stringify(ev)}\n\n`;
    for (const res of run.clients) res.write(data);
  }
  function saveMeta(run) {
    if (!dir) return;
    const m = { runId: run.id, sessionId: run.sessionId, cwd: run.cwd, provider: run.provider, pid: run.pid, startedAt: run.startedAt, stopped: !!run.stopped, interrupted: !!run.interrupted, ...(run.live && run.live.holder && !run.live.closed ? { holder: run.live.holder } : {}) };
    try { fs.writeFileSync(files(run.id).meta + '.tmp', JSON.stringify(m)); fs.renameSync(files(run.id).meta + '.tmp', files(run.id).meta); } catch {}
  }

  // What the run's shell commands print while they run (./taskOutput.js): from the provider's
  // taskOutputFile(sessionId, taskId), for providers whose CLI writes it to a file.
  const tails = createTaskTails({
    pollMs: taskPollMs,
    send,
    locate(run, taskId) {
      if (!run.sessionId) return null;
      if (taskOutputFile) return taskOutputFile(run, taskId);
      const p = providerFor && providerFor(run.provider);
      try { return p && p.taskOutputFile ? p.taskOutputFile(run.sessionId, taskId) : null; } catch { return null; }
    },
  });

  // A new session is named as soon as it has an id, from its first message, when the on-device
  // model is on: about a tenth of a second, instead of waiting for the first reply to end. The
  // name is Prompter's (titles.early) until the provider records it at the end of the turn.
  function earlyTitle(run) {
    const text = run.firstText, sid = run.sessionId;
    run.firstText = null;
    if (!text || !sid || !namer || (store.state.prefs && store.state.prefs.autoTitle === false)) return;
    let fn = null; try { fn = namer(); } catch {}
    if (!fn) return;
    Promise.resolve(fn(text)).then(t => { if (t && titles.early(sid, t) && !run.done) broadcast(run, { type: 'title', title: t, sessionId: sid }); }).catch(() => {});
  }

  function newRun(runId, o) {
    const run = { id: runId, proc: null, pid: o.pid || null, events: [], clients: new Set(), done: false, sessionId: o.sessionId || null, cwd: o.cwd, provider: o.provider, startedAt: o.startedAt || Date.now(), stopped: !!o.stopped, interrupted: !!o.interrupted, buf: '', stderr: '', parse: o.parse };
    runs.set(runId, run);
    if (run.sessionId) activeBySession.set(run.sessionId, runId);
    return run;
  }

  // One chunk of the CLI's stdout: complete lines become UI events.
  function feed(run, chunk) {
    run.buf += chunk;
    let i;
    while ((i = run.buf.indexOf('\n')) >= 0) {
      const line = run.buf.slice(0, i); run.buf = run.buf.slice(i + 1);
      if (!line.trim()) continue;
      const r = run.parse(line);
      if (r.sessionId && !run.sessionId) {
        run.sessionId = r.sessionId; activeBySession.set(r.sessionId, run.id); saveMeta(run);
        if (run.onSession && !run.replaying) { try { run.onSession(r.sessionId); } catch {} }
        if (!run.replaying) earlyTitle(run);
      }
      if (r.commands) noteCommands(run.provider, r.commands);
      if (r.rateLimit && !run.replaying) {
        // Each provider's figures by themselves: one provider's reply never replaces another's.
        const info = setRateLimit(store, run.provider, r.rateLimit);
        if (info) broadcast(run, { type: 'ratelimit', provider: run.provider, info });
      }
      for (const ev of r.events) {
        // A task notice shown already (from the transcript, or repeated before): once only.
        if (ev.type === 'user' && ev.pushed && ev.uuid) { const seen = run.noticeIds || (run.noticeIds = new Set()); if (seen.has(ev.uuid)) continue; seen.add(ev.uuid); }
        if (ev.type === 'init' && !run.replaying) for (const n of missedNotices(run)) broadcast(run, n);
        // A running command's output: to the windows, not kept with the run's events (./taskOutput.js).
        if (ev.type === 'tooloutput') { tails.onOutput(run, ev); continue; }
        // The turn's answer to taking a sent-in message back (retract).
        if (ev.type === 'retracted') { if (!run.replaying) onRetracted(run, ev); continue; }
        // Whether the turn has nothing left to do as far as its output says (see endIfIdle).
        if (ev.type === 'result') run.outIdle = true;
        else if (ev.type === 'init' || ev.type === 'assistant' || ev.type === 'delta' || (ev.type === 'user' && ev.pushed)) run.outIdle = false;
        if (ev.type === 'bgtasks') run.outBg = ev.count;
        if (ev.type === 'init' && ev.permissionMode && !run.modeSet) run.permissionMode = ev.permissionMode;
        if (ev.type === 'result' && ev.modelUsage) noteModelLimits(ev.modelUsage);
        if (ev.type === 'result' && run.interrupted) ev.interrupted = true; // stopped on purpose, not a failure
        broadcast(run, ev);
        tails.onEvent(run, ev);
        trackLive(run, ev);
        if (ev.type === 'result' && !run.replaying) {
          const evs = run.events.slice(run.replyFrom || 0);
          run.replyFrom = run.events.length;
          if (replyHook && run.sessionId) { const info = { runId: run.id, sessionId: run.sessionId, cwd: run.cwd, events: evs, outBg: run.outBg || 0 }; setImmediate(() => { try { replyHook(info); } catch {} }); }
        }
      }
    }
  }
  // A reply the CLI starts by itself for a task notice (a Monitor's event, a task that ended)
  // does not always repeat the notice in its stream, and the window then shows an old one. Those
  // written to the transcript in the last two minutes and not seen yet are sent as if repeated.
  function missedNotices(run) {
    const p = run.sessionId && providerFor && providerFor(run.provider);
    if (!p || !p.noticesSince) return [];
    let list = []; try { list = p.noticesSince(run.sessionId, Math.max(run.startedAt, Date.now() - 120000)) || []; } catch {}
    const seen = run.noticeIds || (run.noticeIds = new Set()), out = [];
    for (const n of list) if (!seen.has(n.uuid)) { seen.add(n.uuid); out.push({ type: 'user', message: { role: 'user', content: n.text }, uuid: n.uuid, ts: n.ts, pushed: true }); }
    return out;
  }
  // ---- live input: messages sent into a running turn
  // A turn whose provider can take them (spec.liveInput) gets its input over a pipe that stays
  // open. The CLI then lives until the pipe closes, so it is closed here once the turn has
  // nothing left to do: its reply ended (a result), no message sent in is still to be taken up,
  // and no background task is running. Closing too early is not harmless: nothing can be sent
  // into the turn any more, and a CLI whose input has ended stops the background tasks (agents,
  // workflows, commands) that still run some time after a reply (a provider that knows a switch
  // against that sets it in its turn's environment).
  // The last background task ending is not the end: the CLI wakes the agent with its result
  // (an init, then a reply that may start more background work). So the pipe is closed at a
  // result with nothing running, and after a task's end only when no reply follows (bgGraceMs).
  // The same wait follows a result when a task ended during that reply.
  function trackLive(run, ev) {
    const L = run.live; if (!L || L.closed) return;
    if (ev.type !== 'bgtasks') L.act = (L.act || 0) + 1;
    let owed = false;
    // A task that ends while a reply is still being written: the CLI holds its result back and
    // answers it after that reply's result, so that result is not the end either (`owed`).
    if (ev.type === 'bgtasks') { if (!L.idle && ev.count < (L.bg || 0)) L.owed = true; L.bg = ev.count; }
    else if (ev.type === 'init') { L.idle = false; L.suggestDone = false; clearTimeout(L.timer); }
    else if (ev.type === 'result') { L.idle = true; L.suggestDone = L.suggestDone || !!ev.isError; owed = !!L.owed; L.owed = false; } // no suggestion after a failed reply
    else if (ev.type === 'suggestion') L.suggestDone = true;
    else if (ev.type === 'user' && ev.pushed) {
      const c = ev.message && ev.message.content, said = typeof c === 'string' ? c : Array.isArray(c) ? c.map(b => (b && b.type === 'text' ? b.text : '')).join('') : '';
      // By the id it went in with (the CLI repeats it), else by its text: a message left in
      // `pending` keeps the turn from ever settling, and the session's queue behind it.
      const byId = ev.uuid && L.sent.find(s => s.id === ev.uuid), text = byId ? byId.text : said;
      const i = L.pending.indexOf(text); if (i >= 0) L.pending.splice(i, 1);
      const j = L.sent.findIndex(s => s.text === text); if (j >= 0) { const s = L.sent.splice(j, 1)[0]; if (s.done) s.done(false); }
      L.idle = false; L.suggestDone = false; clearTimeout(L.timer);
    } else if (ev.type === 'assistant' || ev.type === 'delta') {
      L.idle = false;
      if (ev.type === 'assistant' && ev.message && ev.message.usage) L.lastUsage = ev.message.usage;
    } else return;
    settleLive(run, ev.type === 'bgtasks' || owed);
  }
  // The CLI skips the suggestion when the reply's last request was not mostly read from the prompt
  // cache (over 10k tokens sent or written to it uncached): nothing to wait for then.
  const coldCache = u => !!u && (Number(u.input_tokens) || 0) + (Number(u.output_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0) > 10000;
  // Not while a recovered run's output is read again from the start: only its last state counts.
  // `grace`: a background task just ended (or ended during the reply that just did); the reply
  // to its result has yet to start.
  function settleLive(run, grace) {
    const L = run.live; if (!L || L.closed || run.replaying || !L.idle || L.pending.length) return;
    if (!L.bg) {
      // The CLI writes its suggested next message about a second after the reply, and only while
      // its input is open: wait for it (or suggestWaitMs) before closing. Not when a message is
      // queued for the session: that goes out now (endSuggestWait).
      if (!grace && L.suggest && !L.suggestDone && !coldCache(L.lastUsage)) {
        let ok = true;
        if (suggestHook && run.sessionId) { try { ok = suggestHook({ runId: run.id, sessionId: run.sessionId }) !== false; } catch {} }
        if (ok) {
          clearTimeout(L.timer); L.timer = setTimeout(() => { L.suggestDone = true; settleLive(run); }, suggestWaitMs); if (L.timer.unref) L.timer.unref();
          return;
        }
      }
      if (!grace) return closeLive(run);
      clearTimeout(L.timer); L.timer = setTimeout(() => settleLive(run), bgGraceMs); if (L.timer.unref) L.timer.unref();
      return;
    }
    // Only background work goes on: the session's agent is free, a queued message can go in.
    if (idleHook && run.sessionId) { try { idleHook({ runId: run.id, sessionId: run.sessionId }); } catch {} }
  }
  // A recovered turn (Prompter restarted, e.g. for an update) whose input was already closed by
  // the Prompter before: its reply had ended, and a CLI still there is one that never saw its input
  // close (macOS 27, see closeLive). Nothing can reach it any more, so it is ended like closeLive's
  // would have been; before this, such a chat stayed "running in the background" until Stop.
  function endIfIdle(run) {
    if (run.live || !run.samePid || !run.outIdle || run.outBg > 0 || run.done) return;
    const t = setTimeout(() => {
      if (run.done || run.finishing || !pidAlive(run.pid) || !run.outIdle || run.outBg > 0) return;
      run.endedIdle = true; killPid(run.pid, 'SIGTERM');
    }, eofExitMs);
    if (t.unref) t.unref();
  }
  function closeLive(run) {
    const L = run.live; if (!L || L.closed) return;
    L.closed = true; clearTimeout(L.timer);
    try { L.stdin.end(); } catch {}
    // The keeper holds the pipe's other writing end (see openLive): the CLI sees the end of its
    // input only once that is gone too.
    if (L.holder) {
      killPid(L.holder, 'SIGKILL'); saveMeta(run);
      // On macOS 27 a program that reads a named pipe through kqueue (Node, Bun: the agent CLIs)
      // is never told that its last writer closed it, so the CLI sat idle after its reply and the
      // chat looked busy ("running in the background") until Stop. The turn has nothing left to
      // do here (reply ended, nothing sent in waits, no background task), so a CLI still there
      // after a short while is ended, and the turn counts as having ended normally.
      L.exitTimer = setTimeout(() => {
        if (run.done || run.finishing || !pidAlive(run.pid)) return;
        run.endedIdle = true; killPid(run.pid, 'SIGTERM');
      }, eofExitMs);
      if (L.exitTimer.unref) L.exitTimer.unref();
    }
  }
  // ---- an input pipe that outlives Prompter
  // A pipe from this process would close when Prompter quits or restarts: the turn carries on,
  // but nothing can be sent into it any more, so a message for its chat could only go out by
  // stopping it, background agents and all. So the input is a named pipe in the runs folder, and
  // a small keeper process holds a writing end for as long as the CLI lives. Prompter writes
  // through its own end; the next Prompter opens the pipe again (recover). Not on Windows, which
  // has no such pipes: there the turn's input is a plain pipe, as before.
  const KEEPER = 'while kill -0 "$1" 2>/dev/null; do sleep 5; done';
  function makeFifo(file) {
    if (process.platform === 'win32') return false;
    try { fs.unlinkSync(file); } catch {}
    try { return spawnSync('mkfifo', ['-m', '600', file], { stdio: 'ignore' }).status === 0; } catch { return false; }
  }
  /** The keeper of a run's pipe, when that process still is one (its pid may have been reused). */
  function keeperAlive(pid, runId) {
    if (!pid || !pidAlive(pid)) return false;
    try { return String(spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout || '').includes(runId); } catch { return false; }
  }
  function liveStream(run, fd) {
    const stdin = fs.createWriteStream(null, { fd });
    stdin.on('error', () => { if (run.live) run.live.closed = true; });
    return stdin;
  }
  /** Whether a message can be sent into this run now. */
  /** Whether a message sent into this run is still waiting to be taken up. */
  function unsent(runId, text) { const run = runs.get(runId); return !!(run && !run.done && run.live && run.live.pending.includes(String(text))); }
  function canPush(runId) { const run = runs.get(runId); return !!(run && !run.done && !run.stopped && run.live && !run.live.closed); }
  /** Whether the session's running reply may still bring its provider's own suggested next message (settleLive waits for it). */
  function suggestDue(sessionId) {
    const run = runs.get(activeBySession.get(sessionId)), L = run && !run.done && run.live;
    return !!(L && !L.closed && L.suggest && !L.suggestDone && !coldCache(L.lastUsage));
  }
  /** A message was queued for the run's session: stop waiting for the suggestion, so the turn ends and the queue sends it. */
  function endSuggestWait(runId) {
    const run = runs.get(runId), L = run && run.live;
    if (!L || L.closed || L.suggestDone || !L.idle) return false;
    L.suggestDone = true; clearTimeout(L.timer); settleLive(run);
    return true;
  }
  /** Whether the run's reply has ended and it only waits for its background tasks. */
  function waiting(runId) { const L = canPush(runId) && runs.get(runId).live; return !!(L && L.idle && !L.pending.length && L.bg > 0); }
  /**
   * Send a message into a running turn. `now`: what the agent is writing is cut short; otherwise
   * it is taken up at the agent's next step. Either way a tool call in progress ends first, and
   * a reply that only waits for background work takes it at once. False when the run cannot take it.
   */
  function push(runId, text, now) {
    if (!canPush(runId)) return false;
    text = String(text).trim(); // as the CLI repeats it when it takes it up: matched by that text
    const run = runs.get(runId), L = run.live;
    const id = crypto.randomUUID();
    try { L.stdin.write(L.line(text, now ? 'now' : undefined, id)); } catch { closeLive(run); return false; }
    // `idle`, `act`: what the turn was at, to go back to when the message is taken back untouched.
    L.sent.push({ id, text: String(text), idle: L.idle, act: L.act || 0, done: null });
    L.pending.push(String(text)); L.idle = false;
    // Until the CLI takes it up (a user event with `pushed`) the message is on its way.
    broadcast(run, { type: 'pushing', text: String(text), now: !!now });
    return true;
  }
  /**
   * Take back a message sent into a running turn, while the agent has not taken it up. Resolves
   * true when it is out of the turn and will not be read; false when it was taken up meanwhile,
   * the turn cannot take messages back, or it gave no answer in time (retractMs). A message
   * the turn lets go of after that goes to lateHook, so it is not lost.
   */
  function retract(runId, text) {
    const run = runs.get(runId), L = run && !run.done && run.live;
    if (!L || L.closed || !L.retractLine) return Promise.resolve(false);
    const s = L.sent.slice().reverse().find(x => x.text === String(text) && !x.done);
    if (!s) return Promise.resolve(false);
    return new Promise(resolve => {
      const t = setTimeout(() => s.done && s.done(false), retractMs); if (t.unref) t.unref();
      s.done = ok => { clearTimeout(t); s.done = null; s.late = !ok; resolve(ok); };
      try { L.stdin.write(L.retractLine(s.id)); } catch { s.done(false); s.late = false; }
    });
  }
  function onRetracted(run, ev) {
    const L = run.live, i = L ? L.sent.findIndex(s => s.id === ev.id) : -1;
    if (i < 0) return;
    const s = L.sent[i];
    if (!ev.ok) { if (s.done) s.done(false); s.late = false; return; }
    L.sent.splice(i, 1);
    const p = L.pending.indexOf(s.text); if (p >= 0) L.pending.splice(p, 1);
    broadcast(run, { type: 'unpushed', text: s.text });
    if (s.done) s.done(true);
    else if (s.late && lateHook && run.sessionId) { try { lateHook({ runId: run.id, sessionId: run.sessionId, text: s.text }); } catch {} }
    // Nothing happened in the turn since: it is where it was (a reply that had ended may close).
    if ((L.act || 0) === s.act && s.idle) { L.idle = true; settleLive(run); }
  }
  // The CLI reports each model's real context window and output limit with every result; the
  // model picker shows them (store.state.modelLimits, by model id).
  function noteModelLimits(usage) {
    let changed = false;
    const lim = store.state.modelLimits = store.state.modelLimits || {};
    for (const [model, u] of Object.entries(usage || {})) {
      const id = String(model).replace(/\[1m\]$/i, '[1m]'); // a 1M run is kept apart from the standard window
      if (!u || !(u.contextWindow > 0)) continue;
      const cur = lim[id] || {};
      const next = { contextWindow: Math.max(u.contextWindow, cur.contextWindow || 0), maxOutputTokens: u.maxOutputTokens || cur.maxOutputTokens || null, at: Date.now() };
      if (cur.contextWindow !== next.contextWindow || cur.maxOutputTokens !== next.maxOutputTokens) { lim[id] = next; changed = true; }
    }
    if (changed && store.save) store.save();
  }

  // ---- permission prompts (the built-in MCP server's approve tool: mcp/permissionTools.js)
  // A prompt is a 'permission' event in the turn's log and its answer a 'permission_result', so a
  // window attaching later replays both: a card still waiting, or its outcome.
  /**
   * Ask the user about one tool call of a running turn. Resolves with { allow, always, message }
   * when the user answers, the turn stops or ends, Prompter quits, or `signal` aborts (the CLI's
   * connection is gone). `rule` is the text of the rule "Always allow" would add, or null.
   * kind 'question': the call is the agent asking the user something (AskUserQuestion); the card
   * collects answers instead of a yes or no, and the result carries them: { ..., answers }.
   * `toolUseId`: the id of the call, when the CLI gives it; the window puts the card at that call.
   *
   * In the "Bypass permissions" mode the CLI still asks about the few calls its own safety checks
   * hold back. The user chose not to be asked, so such a prompt is allowed by itself: at once, with
   * nothing to answer (the chat only notes that it was), or, when `autoAllowMs` is set, after that
   * long (the event's `autoAt` says when), which leaves time to deny it or to hold it (hold()).
   * Questions always wait for an answer. The promise's `waiting` is false when it was settled at once.
   */
  function ask(runId, { tool, input, rule = null, kind = null, scope = null, toolUseId = null }, signal = null) {
    const run = runs.get(runId);
    if (!run || run.done || run.finishing) return Promise.resolve({ allow: false, always: false, message: DENIED.end });
    const id = crypto.randomUUID();
    const p = new Promise(resolve => {
      const a = { resolve, rule, kind, timer: null };
      (run.asks = run.asks || new Map()).set(id, a);
      // "Allow all this turn" was picked on an earlier prompt: allowed at once, like Bypass with no wait.
      if (run.allowTurn && kind !== 'question') {
        broadcast(run, { type: 'permission', id, tool, input, rule, ...(scope ? { scope } : {}) });
        settle(run, id, { allow: true, turn: true });
        return;
      }
      const auto = run.permissionMode === 'bypassPermissions' && kind !== 'question';
      if (auto && autoAllowMs > 0) a.timer = setTimeout(() => settle(run, id, { allow: true, auto: true }), autoAllowMs);
      broadcast(run, { type: 'permission', id, tool, input, rule, ...(kind ? { kind } : {}), ...(scope ? { scope } : {}), ...(toolUseId ? { toolUseId } : {}), ...(auto && autoAllowMs > 0 ? { autoAt: Date.now() + autoAllowMs } : {}) });
      if (auto && !(autoAllowMs > 0)) { settle(run, id, { allow: true, auto: true }); return; }
      if (signal) {
        const why = () => (signal.reason === 'cancelled' ? DENIED.cancelled : DENIED.lost);
        if (signal.aborted) settle(run, id, { allow: false, message: why() });
        else signal.addEventListener('abort', () => settle(run, id, { allow: false, message: why() }), { once: true });
      }
    });
    // False when it was answered at once (Bypass, "Allow all this turn"): nobody needs telling.
    p.waiting = run.asks.has(id);
    return p;
  }
  function settle(run, id, d) {
    const a = run.asks && run.asks.get(id);
    if (!a) return false;
    run.asks.delete(id); clearTimeout(a.timer);
    const out = { allow: !!d.allow, always: !!(d.allow && d.always && a.rule), message: d.allow ? null : String(d.message || DENIED.user) };
    if (a.kind === 'question') { out.answers = out.allow && d.answers && typeof d.answers === 'object' ? d.answers : null; out.skipped = !out.allow && !d.message; }
    broadcast(run, { type: 'permission_result', id, behavior: out.allow ? 'allow' : 'deny', ...(out.always ? { always: true } : {}), ...(d.allow && d.auto ? { auto: true } : {}), ...(d.allow && d.turn ? { turn: true } : {}), ...(out.message ? { message: out.message } : {}), ...(out.answers ? { answers: out.answers } : {}), ...(out.skipped ? { skipped: true } : {}) });
    a.resolve(out);
    // "Allow all this turn": the other prompts waiting now go through too, and later ones by themselves.
    if (out.allow && d.turn && a.kind !== 'question' && !run.allowTurn) {
      run.allowTurn = true;
      for (const [k, o] of [...run.asks]) if (o.kind !== 'question') settle(run, k, { allow: true, turn: true });
    }
    return true;
  }
  function denyAll(run, message) { for (const id of run.asks ? [...run.asks.keys()] : []) settle(run, id, { allow: false, message }); }
  /** The user's answer to a pending prompt of a running turn. False when there is no such prompt. */
  function answer(runId, id, d) { const run = runs.get(runId); return !!run && !run.done && settle(run, String(id), d); }
  /** Keep a prompt that would be allowed by itself waiting for the user's answer instead. */
  function hold(runId, id) {
    const run = runs.get(runId), a = run && !run.done && run.asks && run.asks.get(String(id));
    if (!a) return false;
    if (a.timer) { clearTimeout(a.timer); a.timer = null; broadcast(run, { type: 'permission_hold', id: String(id) }); }
    return true;
  }
  /**
   * The user changed the permission mode while the turn runs. The CLI keeps the mode it started
   * with, but its prompts come here: from now on they are answered as the new mode says, and in
   * "Bypass permissions" the ones already waiting are allowed. Questions keep waiting.
   */
  function setMode(runId, mode) {
    const run = runs.get(runId);
    if (!run || run.done || run.finishing) return false;
    run.permissionMode = String(mode || ''); run.modeSet = true;
    // The CLI itself switches too where it can take that on its input (spec.liveInput.mode),
    // so it stops asking at all instead of each prompt being answered here.
    const L = run.live;
    if (L && !L.closed && L.modeLine && run.permissionMode) { try { L.stdin.write(L.modeLine(run.permissionMode)); } catch {} }
    if (run.permissionMode === 'bypassPermissions') for (const [id, a] of run.asks ? [...run.asks] : []) if (a.kind !== 'question') settle(run, id, { allow: true, auto: true });
    return true;
  }
  /** How many prompts of a run wait for an answer. */
  function asking(runId) { const run = runs.get(runId); return run && run.asks ? run.asks.size : 0; }

  async function finish(run, code) {
    if (run.finishing) return;
    run.finishing = true;
    denyAll(run, DENIED.end);
    if (run.timer) { clearInterval(run.timer); run.timer = null; }
    tails.forget(run);
    if (run.cleanup) { try { run.cleanup(); } catch {} run.cleanup = null; }
    if (run.live) { clearTimeout(run.live.timer); clearTimeout(run.live.exitTimer); }
    if (run.live && run.live.holder && !run.live.closed) { run.live.closed = true; try { run.live.stdin.destroy(); } catch {} killPid(run.live.holder, 'SIGKILL'); }
    if (code !== 0 && run.stderr.trim() && !run.interrupted) broadcast(run, { type: 'error', text: run.stderr.trim().slice(-4000) });
    if (run.sessionId && activeBySession.get(run.sessionId) === run.id) activeBySession.delete(run.sessionId);
    let next = null;
    // Messages sent into the turn that it never took up (it ended, or was stopped, first): the
    // caller puts them back in the queue, so they are not lost.
    const unsent = run.live ? run.live.pending.splice(0) : [];
    if (run.live) for (const s of run.live.sent.splice(0)) if (s.done) s.done(false);
    if (endHook && run.sessionId) { try { next = await endHook({ runId: run.id, sessionId: run.sessionId, cwd: run.cwd, code, stopped: !!run.stopped, unsent }); } catch {} }
    broadcast(run, { type: 'end', code, sessionId: run.sessionId, ...(run.interrupted ? { interrupted: true } : {}), ...(next ? { next } : {}) });
    run.done = true; run.code = code;
    // A session nobody named gets a short name from its provider (autoTitle); the sidebar picks
    // it up on its next refresh. Not while a queued turn is about to write to the session. It costs
    // a small model request, so it can be turned off (Settings, prefs.autoTitle).
    if (run.sessionId && !next && providerFor && !(store.state.prefs && store.state.prefs.autoTitle === false)) {
      try {
        const p = providerFor(run.provider), h = p && p.autoTitle && p.findSession(run.sessionId);
        // A provider with no name record of its own returns the name: Prompter keeps it (./titles.js).
        const sid = run.sessionId;
        // With the on-device model on, it writes the name (namer: (prompt) -> name or null) and the
        // provider only records it; a provider asks its own model when that gave nothing.
        // A name given when the session started (earlyTitle) is the one recorded.
        const early = titles.get(sid), fixed = early && early.early ? early.title : null;
        const name = fixed ? async () => fixed : namer ? namer() : null;
        const own = typeof p.renameSession !== 'function';
        if (h) Promise.resolve(p.autoTitle(h, sid, name ? { name } : {})).then(t => { if (!own) titles.dropEarly(sid); else if (typeof t === 'string') titles.generated(sid, t); }).catch(() => {});
      } catch {}
    }
    for (const w of run.waiters || []) w({ events: run.events, sessionId: run.sessionId, code });
    run.waiters = null;
    for (const res of run.clients) res.end();
    run.clients.clear();
    if (dir) for (const f of Object.values(files(run.id))) fs.unlink(f, () => {});
    setTimeout(() => runs.delete(run.id), KEEP_MS).unref();
  }

  // Follow a file-backed run: read new output every POLL_MS; when the process is gone, read the
  // rest and finish. `child` is set when this Prompter started it (exit code known).
  function tail(run, child) {
    const f = files(run.id);
    let off = 0, eoff = 0, exited = child ? null : undefined, exitCode = null;
    const readNew = () => {
      try {
        const fd = fs.openSync(f.out, 'r');
        try {
          const size = fs.fstatSync(fd).size;
          if (size > off) { const b = Buffer.alloc(size - off); fs.readSync(fd, b, 0, b.length, off); off = size; feed(run, b.toString('utf8')); }
        } finally { fs.closeSync(fd); }
      } catch {}
      try {
        const st = fs.statSync(f.err);
        if (st.size > eoff) {
          const fd = fs.openSync(f.err, 'r');
          try { const n = Math.min(st.size - eoff, 64000); const b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, st.size - n); eoff = st.size; run.stderr = (run.stderr + b.toString('utf8')).slice(-20000); } finally { fs.closeSync(fd); }
        }
      } catch {}
    };
    if (child) child.on('exit', code => { exited = true; exitCode = code; });
    const tick = () => {
      readNew();
      const gone = child ? exited === true : !(pidAlive(run.pid) && run.samePid !== false);
      if (gone) { readNew(); run.replaying = false; finish(run, run.endedIdle ? 0 : child ? exitCode : (run.stopped ? 130 : 0)); }
    };
    run.replaying = !child;
    readNew(); run.replaying = false; settleLive(run);
    if (!child) endIfIdle(run);
    run.timer = setInterval(tick, POLL_MS);
  }

  /** @param {import('./providers').Provider} provider @param {import('./providers').TurnSpec} spec */
  function start(provider, { sessionId, cwd, noPin = false, firstText = null }, spec) {
    const runId = crypto.randomUUID();
    let cleaned = false;
    const cleanup = () => { if (!cleaned && spec.cleanup) { cleaned = true; try { spec.cleanup(); } catch {} } };
    const parse = provider.createTurnParser();
    if (!dir) return startPiped(provider, runId, { sessionId, cwd, noPin, firstText }, spec, parse, cleanup);
    const f = files(runId);
    let child, wfd = null, holder = null;
    const fds = [];
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(f.input, spec.input == null ? '' : String(spec.input), { mode: 0o600 });
      fds.push(fs.openSync(f.input, 'r'), fs.openSync(f.out, 'w', 0o600), fs.openSync(f.err, 'w', 0o600));
      // Live input: a pipe in place of the input file (see trackLive), a named one where there are
      // such (see makeFifo). Opened for reading and writing first, so that neither that nor the
      // reading end's open waits for the other side. Output still goes to files.
      if (spec.liveInput && makeFifo(f.fifo)) { wfd = fs.openSync(f.fifo, 'r+'); fds.push(fs.openSync(f.fifo, 'r')); }
      // In a cgroup of its own where there are such, so a memory kill ends this turn and not Prompter (./turnScope.js).
      const cmd = inScope(spec.command.file, spec.command.args, runId);
      child = spawn(cmd.file, cmd.args, { cwd: spec.cwd, env: withGit(runEnv(spec.env, runId)), stdio: spec.liveInput ? [wfd == null ? 'pipe' : fds[3], fds[1], fds[2]] : fds, detached: true, windowsHide: true, windowsVerbatimArguments: !!spec.command.verbatim });
      if (wfd != null) {
        const k = spawn('/bin/sh', ['-c', KEEPER, `prompter-keep-${runId}`, String(child.pid)], { stdio: ['ignore', wfd, 'ignore'], detached: true });
        k.on('error', () => {}); k.unref(); holder = k.pid || null;
      }
    } catch (e) { cleanup(); if (wfd != null) { try { fs.closeSync(wfd); } catch {} } for (const x of Object.values(f)) fs.unlink(x, () => {}); throw e; }
    finally { for (const fd of fds) { try { fs.closeSync(fd); } catch {} } }
    child.unref();
    const run = newRun(runId, { sessionId, cwd, provider: provider.id, pid: child.pid, parse });
    run.proc = child; run.cleanup = cleanup; run.onSession = spec.onSession || null; run.resumedSession = !!sessionId || noPin; run.firstText = sessionId ? null : firstText;
    child.on('error', err => broadcast(run, { type: 'error', text: String(err) }));
    if (spec.liveInput && (wfd != null || child.stdin)) {
      run.live = { stdin: null, holder, line: spec.liveInput.line, modeLine: spec.liveInput.mode || null, retractLine: spec.liveInput.retract || null, sent: [], pending: [], bg: 0, idle: false, closed: false, suggest: !!spec.liveInput.suggest && !!sessionId }; // the CLI suggests nothing before a chat's second reply
      if (wfd != null) run.live.stdin = liveStream(run, wfd);
      else { run.live.stdin = child.stdin; child.stdin.on('error', () => { run.live.closed = true; }); }
      // The turn's first line: its message, or (liveInput.first) something else that starts it, such as a bridge turn's spec (agent/bridge.js).
      run.live.stdin.write(spec.liveInput.first != null ? String(spec.liveInput.first) : spec.liveInput.line(spec.input == null ? '' : String(spec.input)));
    }
    saveMeta(run);
    tail(run, child);
    return runId;
  }

  function startPiped(provider, runId, { sessionId, cwd, noPin, firstText = null }, spec, parse, cleanup) {
    let proc;
    try { proc = spawn(spec.command.file, spec.command.args, { cwd: spec.cwd, env: withGit(runEnv(spec.env, runId)), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: !!spec.command.verbatim }); }
    catch (e) { cleanup(); throw e; }
    const run = newRun(runId, { sessionId, cwd, provider: provider.id, parse });
    run.proc = proc; run.cleanup = cleanup; run.onSession = spec.onSession || null; run.resumedSession = !!sessionId || noPin; run.firstText = sessionId ? null : firstText;
    proc.stdout.on('data', chunk => feed(run, chunk.toString('utf8')));
    proc.stderr.on('data', c => { run.stderr = (run.stderr + c.toString('utf8')).slice(-20000); });
    proc.on('error', err => broadcast(run, { type: 'error', text: String(err) }));
    proc.on('close', code => finish(run, code));
    proc.stdin.on('error', () => {});
    proc.stdin.end(spec.input);
    return runId;
  }

  /** Pick up runs a previous Prompter started: still running ones are followed, finished ones replayed and closed. */
  function recover() {
    if (!dir || !providerFor) return [];
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return []; }
    const found = [];
    for (const n of names) {
      const m = n.match(/^(.+)\.json$/);
      if (!m || !RUN_ID_RE.test(m[1]) || runs.has(m[1])) continue;
      let meta; try { meta = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { continue; }
      const provider = providerFor(meta.provider);
      if (!provider || !provider.createTurnParser) continue;
      const run = newRun(m[1], { ...meta, parse: provider.createTurnParser() });
      run.samePid = pidAlive(meta.pid) ? sameProcess(meta.pid, meta.startedAt) : false;
      run.resumedSession = true; // never re-pin
      // Its input pipe is still there when its keeper is: messages can be sent into it again.
      if (run.samePid && provider.liveInputLine && keeperAlive(meta.holder, run.id)) {
        try { run.live = { stdin: null, holder: meta.holder, line: provider.liveInputLine, modeLine: provider.liveModeLine || null, retractLine: provider.liveRetractLine || null, sent: [], pending: [], bg: 0, idle: false, closed: false }; run.live.stdin = liveStream(run, fs.openSync(files(run.id).fifo, 'r+')); }
        catch { run.live = null; }
      }
      tail(run, null);
      found.push(run.id);
    }
    // Leftovers without metadata (a crash between writes) are of no use.
    for (const n of names) { const m = n.match(/^(.+)\.(in|out|err|fifo|json\.tmp)$/); if (m && RUN_ID_RE.test(m[1]) && !names.includes(m[1] + '.json')) fs.unlink(path.join(dir, n), () => {}); }
    return found;
  }

  function attach(runId, req, res) {
    const run = runs.get(runId);
    if (!run) return false;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    for (const ev of run.events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    if (run.done) { res.end(); return true; }
    for (const ev of tails.snapshot(run)) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'replayed', startedAt: run.startedAt })}\n\n`);
    run.clients.add(res);
    req.on('close', () => run.clients.delete(res));
    return true;
  }

  function stop(runId) {
    const run = runs.get(runId);
    if (!run || run.done) return;
    run.stopped = true; run.interrupted = true; saveMeta(run);
    denyAll(run, DENIED.stop);
    if (run.proc && !dir) stopProcess(run.proc, 'SIGINT');
    else killPid(run.pid, 'SIGINT');
    // A process that ignores the interrupt (stuck in a tool) must not keep the session busy.
    setTimeout(() => { if (!run.done) { if (run.proc && !dir) stopProcess(run.proc); else killPid(run.pid, 'SIGKILL'); } }, 8000).unref();
  }

  // Quitting Prompter: piped runs (no dataDir) end with it; detached ones keep running and are
  // recovered next time. Only the polling stops. Nobody is left to answer a permission prompt.
  function detachAll() {
    for (const run of runs.values()) {
      if (run.done) continue;
      denyAll(run, DENIED.quit);
      if (run.timer) { clearInterval(run.timer); run.timer = null; }
      if (!dir && run.proc) stopProcess(run.proc);
    }
  }
  function stopAll() { for (const run of runs.values()) if (!run.done) { if (run.proc && !dir) stopProcess(run.proc); else killPid(run.pid, 'SIGTERM'); } }

  /** Resolves when the run has ended: { events, sessionId, code }. Null for an unknown run. */
  function wait(runId) {
    const run = runs.get(runId);
    if (!run) return null;
    if (run.done) return Promise.resolve({ events: run.events, sessionId: run.sessionId, code: run.code });
    return new Promise(resolve => { (run.waiters = run.waiters || []).push(resolve); });
  }

  /** The running turn of a session, if any: its run id. */
  function forSession(sessionId) { const id = activeBySession.get(sessionId); return id && runs.has(id) && !runs.get(id).done ? id : null; }
  /** Let the next end continue the queue even though this turn is being stopped ("Send now"). */
  function resumeAfterStop(runId) { const run = runs.get(runId); if (run) { run.stopped = false; saveMeta(run); } }

  /** The session a run belongs to, once known. */
  const sessionOf = runId => { const r = runs.get(runId); return (r && r.sessionId) || null; };
  return { sessionOf, start, attach, stop, stopAll, canPush, push, retract, onLateRetract: fn => { lateHook = fn; }, unsent, waiting, endSuggestWait, suggestDue, onIdle: fn => { idleHook = fn; }, onReply: fn => { replyHook = fn; }, onSuggestWait: fn => { suggestHook = fn; },
    /** The turns running now: [{ runId, pid, sessionId }]. */
    active: () => [...runs.values()].filter(r => !r.done && r.pid).map(r => ({ runId: r.id, pid: r.pid, sessionId: r.sessionId || null })), detachAll, recover, forSession, resumeAfterStop, wait, ask, answer, hold, setMode, asking, onEnd: fn => { endHook = fn; },
    /** What a provider's CLI last listed as its chat-turn commands: { names, commands }. */
    commands: providerId => lastCommands.get(providerId) || { names: [], commands: [] } };
}

module.exports = { createRuns };
