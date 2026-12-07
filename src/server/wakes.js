'use strict';
// Wake-ups: a session asks to be sent a message later, so its agent can end the turn and carry on
// when there is something to do. Two kinds:
//   timer    after a delay ("check the deploy again in 10 minutes")
//   command  when a command the agent started here ends ("gh run watch 123 --exit-status"): the
//            message carries its exit code and the end of its output
// Set through the built-in MCP server (mcp/wakeTools.js). When one fires, its message goes to the
// session like a message the user queued (routes.js: deliver), so it waits its turn if a reply is
// running. The UI lists what a session waits for and can cancel each (GET /api/wakes).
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

/** The command line as the platform's shell runs it. */
function shellCommand(command, platform = process.platform) {
  if (platform === 'win32') return { file: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command] };
  return { file: '/bin/sh', args: ['-c', command] };
}

/** The message a session gets when a wake-up fires. Its first line is how the UI recognises it. */
function wakeMessage(w, result) {
  const lines = [HEADER, `Reason: ${w.reason}`];
  if (w.kind === 'timer') lines.push(`The ${describeDelay(w.due - w.at)} you asked to wait ${w.late ? 'ended while Prompter was closed' : 'is over'}.`);
  else {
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
function createWakes({ file = null, deliver, changed = () => {}, resolveSession = s => s, spawn: spawnFn = spawn, now = Date.now }) {
  const items = new Map(); // id -> wake
  const live = new Map();  // id -> { timer?, proc?, killTimer? }

  function save() {
    if (!file) return;
    try { fs.writeFileSync(file + '.tmp', JSON.stringify({ wakes: [...items.values()] }), { mode: 0o600 }); fs.renameSync(file + '.tmp', file); } catch {}
  }
  const sessionOf = w => w.sessionId || (w.sessionId = resolveSession(null, w.runId) || null);
  const view = w => ({ id: w.id, kind: w.kind, reason: w.reason, sessionId: sessionOf(w), at: w.at, ...(w.kind === 'timer' ? { due: w.due } : { command: w.command, startedAt: w.startedAt || w.at, timeoutAt: (w.startedAt || w.at) + w.timeoutMs }) });

  function done(w, result) {
    if (!items.delete(w.id)) return;
    const l = live.get(w.id); live.delete(w.id);
    if (l) { clearTimeout(l.timer); clearTimeout(l.killTimer); }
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
    const w = { ...base(o), kind: 'command', command, timeoutMs };
    items.set(w.id, w); save(); runCommand(w);
    changed({ sessionId: w.sessionId, id: w.id });
    return view(w);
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
    if (l) { clearTimeout(l.timer); clearTimeout(l.killTimer); if (l.proc) { l.proc.removeAllListeners('close'); stopProcess(l.proc); } }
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
    return c ? { kind: 'command', reason: c.reason, startedAt: c.startedAt, timeoutAt: c.timeoutAt } : null;
  };

  /** Startup: bring back what was waiting when Prompter last quit. */
  function restore() {
    if (!file) return;
    let saved = []; try { saved = JSON.parse(fs.readFileSync(file, 'utf8')).wakes || []; } catch { return; }
    for (const w of saved) {
      if (!w || typeof w.id !== 'string' || items.has(w.id) || !w.sessionId) continue; // without a session there is nobody to wake
      if (w.kind === 'timer' && Number.isFinite(w.due)) { items.set(w.id, w); if (w.due < now()) w.late = true; armTimer(w); }
      else if (w.kind === 'command' && typeof w.command === 'string') { items.set(w.id, w); runCommand(w, true); }
    }
    save();
  }
  /** Quit: stop the commands (they are started again next time), keep everything on disk. */
  function close() {
    for (const l of live.values()) { clearTimeout(l.timer); clearTimeout(l.killTimer); if (l.proc) { l.proc.removeAllListeners('close'); l.proc.removeAllListeners('error'); stopProcess(l.proc); } }
    live.clear();
  }

  return { addTimer, addCommand, cancel, list, count, next, size: () => items.size, restore, close };
}

module.exports = { createWakes, wakeMessage, shellCommand, HEADER, MAX_PER_SESSION };
