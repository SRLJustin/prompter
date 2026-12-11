'use strict';
// Wake-ups: a session asks to be sent a message later, so its agent can end the turn and carry on
// when there is something to do. Two kinds:
//   timer    after a delay ("check the deploy again in 10 minutes")
//   command  when a command the agent started here ends ("gh run watch 123 --exit-status"): the
//            message carries its exit code and the end of its output
//   terminal when a command an agent ran in the terminal pane (terminal_run) ends after the tool
//            returned: the tool reports the end (`finish`); the user watches it, so no check-ins
// Set through the built-in MCP server (mcp/wakeTools.js). When one fires, its message goes to the
// session like a message the user queued (routes.js: deliver), so it waits its turn if a reply is
// running. The UI lists what a session waits for and can cancel each (GET /api/wakes).
//
// Check-ins: a command wake-up does not leave the agent waiting blind until the command ends or
// times out. While it runs, the session gets a short check-in message every `checkInMs` (default
// one minute; the agent may ask for up to 30): how long it has run and its output since the last
// check-in. The agent looks, and either carries on waiting (ends its reply) or deals with what it
// finds (a stuck or mistaken wait, a failure that already shows) and cancels the wake-up. A
// check-in is only sent while the session is idle with nothing queued, so they never pile up.
//
// Saved to <dataDir>/wakes.json, so they survive quitting Prompter: on the next start timers are
// set again (one that came due meanwhile fires then), and a command is started again, which is
// why the tool asks for commands that only wait or check.

const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { stopProcess } = require('./proc');
const { cleanEnv } = require('./providers/cli');

const MAX_PER_SESSION = 10;
const MAX_OUTPUT = 16000;        // characters of output kept (the end of it)
const MIN_DELAY_MS = 5000;
const MAX_DELAY_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_TIMEOUT_MS = 24 * 3600 * 1000;
const HEADER = '[Prompter wake-up]';
const CHECK_IN_HEADER = '[Prompter check-in]';
const CHECK_IN_MS = 60 * 1000;
const MAX_CHECK_IN_MS = 30 * 60 * 1000;

/** The command line as the platform's shell runs it. */
function shellCommand(command, platform = process.platform) {
  if (platform === 'win32') return { file: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command] };
  return { file: '/bin/sh', args: ['-c', command] };
}

/** The message a session gets when a wake-up fires. Its first line is how the UI recognises it. */
function wakeMessage(w, result) {
  const lines = [HEADER, `Reason: ${w.reason}`];
  if (w.kind === 'timer') lines.push(`The ${describeDelay(w.due - w.at)} you asked to wait ${w.late ? 'ended while Prompter was closed' : 'is over'}.`);
  else if (w.kind === 'terminal') {
    lines.push(result.lost ? 'The command you ran in the terminal was stopped: Prompter quit before it ended.' : result.code == null ? `The command you ran in the terminal (${w.termId}) ended: the shell is back at its prompt.` : `The command you ran in the terminal (${w.termId}) ended with exit code ${result.code}.`);
    lines.push('', 'Command:', '```', w.command, '```');
    const out = String(result.output || '').trim();
    if (!result.lost) lines.push('', out ? `Output${result.cut ? ' (the end of it)' : ''}:` : 'It printed nothing.');
    if (out) lines.push('```', out, '```');
  } else {
    lines.push(`The command you asked to wait for ${result.timedOut ? `did not end within ${describeDelay(w.timeoutMs)} and was stopped` : result.error ? 'could not be run' : `ended with exit code ${result.code}`}${result.restarted ? ' (it was started again after Prompter restarted)' : ''}.`);
    lines.push('', 'Command:', '```', w.command, '```');
    if (result.error) lines.push('', `Error: ${result.error}`);
    const out = String(result.output || '').trim();
    lines.push('', out ? `Output${result.cut ? ' (the end of it)' : ''}:` : 'It printed nothing.');
    if (out) lines.push('```', out, '```');
  }
  if (w.prompt) lines.push('', w.prompt);
  return lines.join('\n');
}
/** A check-in while a command still runs: how long, and what it printed since the last one. */
function checkInMessage(w, { elapsedMs, output = '', cut = false, next }) {
  const lines = [CHECK_IN_HEADER, `Reason: ${w.reason}`, `Still running after ${describeDelay(elapsedMs)}; it gives up ${describeDelay(Math.max(0, w.timeoutMs - elapsedMs))} from now.`, '', 'Command:', '```', w.command, '```'];
  const out = String(output || '').trim();
  lines.push('', out ? `Output since the last check-in${cut ? ' (the end of it)' : ''}:` : 'No new output since the last check-in.');
  if (out) lines.push('```', out, '```');
  lines.push('', `Check that this is going as it should, as for anything you are running: if it is stuck, waiting for the wrong thing or already failed, deal with it and cancel this wait (wake_cancel ${w.id}). If it is fine, say so in a line and end your reply; the next check-in is in ${describeDelay(next)}.`);
  return lines.join('\n');
}
function describeDelay(ms) {
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s} seconds`;
  if (s < 5400) return `${Math.round(s / 60)} minutes`;
  return `${Math.round(s / 360) / 10} hours`;
}

/**
 * @param {Object} o
 * @param {string|null} o.file                       wakes.json, or null to keep them in memory only.
 * @param {(w:Object, text:string) => Promise<void>|void} o.deliver  Send the message to the wake-up's session.
 * @param {(ev:Object) => void} [o.changed]         Something was added, fired or cancelled (for the UI).
 * @param {(sessionId:string|null, runId:string|null) => string|null} [o.resolveSession]  The session a turn became.
 * @param {Function} [o.spawn] @param {() => number} [o.now]
 */
function createWakes({ file = null, deliver, changed = () => {}, resolveSession = s => s, spawn: spawnFn = spawn, now = Date.now, canCheckIn = () => true, checkInMs = CHECK_IN_MS }) {
  const items = new Map(); // id -> wake
  const live = new Map();  // id -> { timer?, proc?, killTimer? }

  function save() {
    if (!file) return;
    try { fs.writeFileSync(file + '.tmp', JSON.stringify({ wakes: [...items.values()] }), { mode: 0o600 }); fs.renameSync(file + '.tmp', file); } catch {}
  }
  const sessionOf = w => w.sessionId || (w.sessionId = resolveSession(null, w.runId) || null);
  const view = w => ({ id: w.id, kind: w.kind, reason: w.reason, sessionId: sessionOf(w), at: w.at, ...(w.kind === 'timer' ? { due: w.due } : w.kind === 'terminal' ? { command: w.command, termId: w.termId, startedAt: w.at } : { command: w.command, startedAt: w.startedAt || w.at, timeoutAt: (w.startedAt || w.at) + w.timeoutMs, checkInMs: w.checkInMs || checkInMs, checkIns: w.checkIns || 0 }) });

  function done(w, result) {
    if (!items.delete(w.id)) return;
    const l = live.get(w.id); live.delete(w.id);
    if (l) { clearTimeout(l.timer); clearTimeout(l.killTimer); clearInterval(l.checkTimer); }
    save();
    const sid = sessionOf(w);
    changed({ sessionId: sid, id: w.id, fired: true });
    Promise.resolve().then(() => deliver({ ...w, sessionId: sid }, wakeMessage(w, result || {}))).catch(() => {});
  }

  function armTimer(w) {
    const wait = Math.max(0, w.due - now());
    // setTimeout takes at most ~24.8 days; delays are capped well below that.
    live.set(w.id, { timer: setTimeout(() => done(w), wait) });
    if (live.get(w.id).timer.unref) live.get(w.id).timer.unref();
  }
  function runCommand(w, restarted = false) {
    w.startedAt = now();
    let out = '', cut = false, finished = false;
    const add = d => { out += d.toString('utf8'); if (out.length > MAX_OUTPUT * 2) { out = out.slice(-MAX_OUTPUT); cut = true; } };
    const finish = r => { if (finished) return; finished = true; if (out.length > MAX_OUTPUT) { out = out.slice(-MAX_OUTPUT); cut = true; } done(w, { output: out, cut, restarted, ...r }); };
    const c = shellCommand(w.command);
    let proc;
    try { proc = spawnFn(c.file, c.args, { cwd: w.cwd || undefined, env: cleanEnv({ TERM: 'dumb', NO_COLOR: '1', CI: '1' }), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); }
    catch (e) { setImmediate(() => finish({ error: e.message })); live.set(w.id, {}); return; }
    const l = { proc };
    live.set(w.id, l);
    proc.stdout.on('data', add); proc.stderr.on('data', add);
    proc.on('error', e => finish({ error: e.message }));
    proc.on('close', (code, signal) => finish(l.timedOut ? { timedOut: true } : { code: code == null ? `none (signal ${signal})` : code }));
    l.killTimer = setTimeout(() => { l.timedOut = true; stopProcess(proc); setTimeout(() => stopProcess(proc, 'SIGKILL'), 3000).unref(); }, w.timeoutMs);
    if (l.killTimer.unref) l.killTimer.unref();
    // Check-ins, with the output since the previous one.
    let seen = 0;
    const every = w.checkInMs || checkInMs;
    l.checkTimer = setInterval(() => {
      if (finished || !items.has(w.id)) return;
      const sid = sessionOf(w);
      if (!sid || !canCheckIn(sid)) return; // busy: the next tick tries again
      const fresh = out.length < seen ? out : out.slice(seen); // the buffer was trimmed: send what is there
      seen = out.length;
      const tail = fresh.length > 4000;
      w.checkIns = (w.checkIns || 0) + 1; w.lastCheckIn = now();
      changed({ sessionId: sid, id: w.id, checkIn: true });
      Promise.resolve().then(() => deliver({ ...w, sessionId: sid, checkIn: true }, checkInMessage(w, { elapsedMs: now() - w.startedAt, output: tail ? fresh.slice(-4000) : fresh, cut: tail, next: every }))).catch(() => {});
    }, every);
    if (l.checkTimer.unref) l.checkTimer.unref();
  }

  function base({ sessionId = null, runId = null, cwd = null, reason, prompt = '', body = null }) {
    reason = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!reason) throw new Error('reason is required: a few words on what you are waiting for');
    if (!sessionId && !runId) throw new Error('wake-ups only work inside a Prompter session');
    const sid = sessionId || resolveSession(null, runId);
    if ([...items.values()].filter(x => (sessionOf(x) || x.runId) === (sid || runId)).length >= MAX_PER_SESSION) throw new Error(`this session already waits for ${MAX_PER_SESSION} things; cancel one first (wake_list, wake_cancel)`);
    return { id: crypto.randomUUID(), sessionId: sid || null, runId: runId || null, cwd, reason, prompt: String(prompt || '').trim().slice(0, 20000), body: body && typeof body === 'object' ? body : null, at: now() };
  }
  /** Wake the session after `seconds`. */
  function addTimer(o) {
    const ms = Math.round(Number(o.seconds) * 1000);
    if (!(ms >= MIN_DELAY_MS && ms <= MAX_DELAY_MS)) throw new Error(`seconds must be between ${MIN_DELAY_MS / 1000} and ${MAX_DELAY_MS / 1000} (7 days)`);
    const w = { ...base(o), kind: 'timer', due: now() + ms };
    items.set(w.id, w); save(); armTimer(w);
    changed({ sessionId: w.sessionId, id: w.id });
    return view(w);
  }
  /** Run `command` now and wake the session when it ends (or after `timeoutMinutes`). */
  function addCommand(o) {
    const command = String(o.command || '').trim();
    if (!command || command.length > 4000 || command.includes('\0')) throw new Error('command must be a command line of at most 4000 characters');
    const timeoutMs = o.timeoutMinutes == null ? DEFAULT_TIMEOUT_MS : Math.round(Number(o.timeoutMinutes) * 60000);
    if (!(timeoutMs >= 10000 && timeoutMs <= MAX_TIMEOUT_MS)) throw new Error('timeout_minutes must be between 1 and 1440 (24 hours)');
    const checkMs = o.checkInMinutes == null ? checkInMs : Math.round(Number(o.checkInMinutes) * 60000);
    if (!(checkMs >= Math.min(checkInMs, 60000) && checkMs <= MAX_CHECK_IN_MS)) throw new Error('check_in_minutes must be between 1 and 30');
    const w = { ...base(o), kind: 'command', command, timeoutMs, checkInMs: checkMs };
    items.set(w.id, w); save(); runCommand(w);
    changed({ sessionId: w.sessionId, id: w.id });
    return view(w);
  }
  /**
   * A command running in a terminal-pane tab: the session is woken when the caller reports its end
   * through the returned `finish({ code, output, cut })`. `stop` ends the command (cancel).
   */
  function addTerminal(o) {
    const command = String(o.command || '').trim().slice(0, 8000);
    if (!command || !o.termId) throw new Error('a terminal wake-up needs the command and its terminal');
    const w = { ...base(o), kind: 'terminal', command, termId: String(o.termId) };
    items.set(w.id, w); live.set(w.id, { stop: typeof o.stop === 'function' ? o.stop : null }); save();
    changed({ sessionId: w.sessionId, id: w.id });
    return { ...view(w), finish: result => done(w, result || {}) };
  }
  // Is this wake-up `who`'s: a session id, or { sessionId, runId } of the turn that asks.
  const owns = (w, who) => {
    const sid = typeof who === 'string' ? who : (who && (who.sessionId || resolveSession(null, who.runId))) || null;
    return sid ? sessionOf(w) === sid : !!(who && who.runId && w.runId === who.runId);
  };
  /** Cancel one. `who` given: only if it is theirs. */
  function cancel(id, who = undefined) {
    const w = items.get(String(id));
    if (!w || (who !== undefined && !owns(w, who))) return false;
    items.delete(w.id);
    const l = live.get(w.id); live.delete(w.id);
    if (l) { clearTimeout(l.timer); clearTimeout(l.killTimer); clearInterval(l.checkTimer); if (l.proc) { l.proc.removeAllListeners('close'); stopProcess(l.proc); } if (l.stop) { try { l.stop(); } catch {} } }
    save();
    changed({ sessionId: sessionOf(w), id: w.id, cancelled: true });
    return true;
  }
  const list = who => [...items.values()].filter(w => owns(w, who)).map(view);
  const count = sessionId => { let n = 0; for (const w of items.values()) if (sessionOf(w) === sessionId) n++; return n; };
  // For the sidebar: the timer due soonest, else the command waited on longest.
  const next = sessionId => {
    const mine = [...items.values()].filter(w => sessionOf(w) === sessionId).map(view);
    const t = mine.filter(w => w.kind === 'timer').sort((a, b) => a.due - b.due)[0];
    if (t) return { kind: 'timer', reason: t.reason, due: t.due };
    const c = mine.sort((a, b) => a.startedAt - b.startedAt)[0];
    return c ? { kind: c.kind, reason: c.reason, startedAt: c.startedAt, timeoutAt: c.timeoutAt || null } : null;
  };

  /** Startup: bring back what was waiting when Prompter last quit. */
  function restore() {
    if (!file) return;
    let saved = []; try { saved = JSON.parse(fs.readFileSync(file, 'utf8')).wakes || []; } catch { return; }
    for (const w of saved) {
      if (!w || typeof w.id !== 'string' || items.has(w.id) || !w.sessionId) continue; // without a session there is nobody to wake
      if (w.kind === 'timer' && Number.isFinite(w.due)) { items.set(w.id, w); if (w.due < now()) w.late = true; armTimer(w); }
      else if (w.kind === 'command' && typeof w.command === 'string') { items.set(w.id, w); runCommand(w, true); }
      // Its terminal died with the app that ran it: say so.
      else if (w.kind === 'terminal' && typeof w.command === 'string') { items.set(w.id, w); setImmediate(() => done(w, { lost: true })); }
    }
    save();
  }
  /** Quit: stop the commands (they are started again next time), keep everything on disk. */
  function close() {
    for (const l of live.values()) { clearTimeout(l.timer); clearTimeout(l.killTimer); clearInterval(l.checkTimer); if (l.proc) { l.proc.removeAllListeners('close'); l.proc.removeAllListeners('error'); stopProcess(l.proc); } }
    live.clear();
  }

  return { addTimer, addCommand, addTerminal, cancel, list, count, next, size: () => items.size, restore, close };
}

module.exports = { createWakes, wakeMessage, checkInMessage, shellCommand, HEADER, CHECK_IN_HEADER, MAX_PER_SESSION };
