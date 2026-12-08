'use strict';
// Agents a session's agent started on its own, from its shell.
//
// An agent can hand work to another one with the built-in agent_run tool, and Prompter then knows
// whose chat the new one is. It can just as well run `claude -p "..."`, `codex exec ...` or
// `gemini -p ...` in its shell: the built-in tools may be off or unreachable, or the agent simply
// prefers the command line. Those sessions are ordinary sessions of their CLI and show up in the
// sidebar anyway, but as loose chats that look finished, with nothing saying who started them or
// that they are at work.
//
// This watches for them instead of relying on being told. Every few seconds the process table is
// looked at for agent CLIs of the providers that are on. Whose it is, is told two ways:
//   - by the environment: every chat turn is started with PROMPTER_RUN=<its run id>, which the
//     commands it runs inherit, also one put in the background whose shell has ended since (it
//     then hangs under init, not under the turn). Read from /proc, so Linux only;
//   - by descent: a process below a running turn, elsewhere and where a CLI clears the environment
//     of its commands.
// In both cases a CLI process directly below the turn with no shell in between is the turn's own
// (a CLI starting itself again for its own use), not an agent a command started. Its session is the one it names (--resume, --session-id), or
// the session of that provider that came into being in the process's folder when the process
// started. From then on the session is a subchat of the turn's session and counts as running
// until the process is gone. A process whose session cannot be told is left alone.
//
// Unix only (it reads the process table with ps); elsewhere nothing is watched.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'ash', 'pwsh']);
const TICK_MS = 3000;
const BIRTH_SLACK_MS = 5000; // a session file may be made a moment before ps says its process began

/** The process table: [{ pid, ppid, startedAt, argv }]. Empty on failure or on Windows. */
function listProcesses(now = Date.now()) {
  if (process.platform === 'win32') return Promise.resolve([]);
  return new Promise(resolve => {
    execFile('ps', ['-A', '-o', 'pid=,ppid=,etime=,args='], { maxBuffer: 16 * 1024 * 1024, timeout: 5000 }, (err, out) => {
      if (err || !out) return resolve([]);
      const procs = [];
      for (const line of out.split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.*)$/.exec(line);
        if (!m) continue;
        const secs = Number(m[3] || 0) * 86400 + Number(m[4] || 0) * 3600 + Number(m[5]) * 60 + Number(m[6]);
        procs.push({ pid: Number(m[1]), ppid: Number(m[2]), startedAt: now - secs * 1000, argv: m[7].trim().split(/\s+/) });
      }
      resolve(procs);
    });
  });
}
/** The chat turn a process was started under: PROMPTER_RUN in its environment (Linux), else null. */
function runOfPid(pid) {
  try { const m = /(?:^|\0)PROMPTER_RUN=([0-9a-f-]{8,64})(?:\0|$)/i.exec(fs.readFileSync(`/proc/${pid}/environ`, 'latin1')); return m ? m[1] : null; } catch { return null; }
}
/** A process's working folder (Linux), else null. */
function cwdOfPid(pid) { try { return fs.readlinkSync(`/proc/${pid}/cwd`); } catch { return null; } }

const base = a => path.basename(String(a || '')).replace(/\.(exe|js|cjs|mjs)$/i, '').toLowerCase();
/** The provider whose CLI this command line runs (the CLI itself, or node/bun running it), or null. */
function cliOf(argv, providers) {
  const heads = [base(argv[0])];
  if (/^(node|nodejs|bun|deno)$/.test(heads[0])) { const script = argv.slice(1).find(a => !a.startsWith('-')); if (script) heads.push(base(script)); }
  return providers.find(p => p.cliName && heads.includes(String(p.cliName).toLowerCase())) || null;
}
/** The session a command line names, or null: --resume <id>, -r <id>, --session-id <id> (also with =). */
function sessionArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    const m = /^(?:--resume|--session-id|-r)(?:=(.+))?$/.exec(argv[i]);
    if (!m) continue;
    const v = m[1] || argv[i + 1];
    if (v && /^[0-9a-f]{8}-[0-9a-f-]{20,40}$/i.test(v)) return v;
  }
  return null;
}
/** What the agent was asked, as far as the command line says: the text after -p / --print / exec. */
function promptArg(argv) {
  const i = argv.findIndex(a => a === '-p' || a === '--print' || a === 'exec' || a === '--prompt');
  const rest = i >= 0 ? argv.slice(i + 1).filter(a => !a.startsWith('-')) : [];
  return rest.join(' ').replace(/^["']|["']$/g, '').slice(0, 200);
}

/**
 * @param {Object} o
 * @param {() => Array<{ runId:string, pid:number, sessionId:string|null }>} o.turns   Chat turns running now.
 * @param {() => Object[]} o.providers                                   Providers that are on.
 * @param {(child:string, parent:string, info:{ provider:string, prompt:string, at:number }) => void} o.note  Records a subchat.
 */
function createShellAgents({ turns, providers, note, file = null, listProcs = listProcesses, cwdOf = cwdOfPid, runOf = runOfPid, birthOf = h => { try { return typeof h === 'string' ? fs.statSync(h).birthtimeMs || null : null; } catch { return null; } }, tickMs = TICK_MS }) {
  const tracked = new Map(); // pid -> { parent, provider, cwd, startedAt, known:Set, sessionId, prompt }
  const sessionOfRun = new Map(); // run id -> session id, kept after the turn ended: what it started may still be at work
  const checked = new Set();      // pids looked at and found to be nobody's
  let timer = null, ticking = false;

  // What is tracked is kept on disk: after a restart of Prompter these agents are still at work,
  // and their chats must count as busy from the first moment (nothing may resume their session
  // or write into it), also when the turn that started them has ended since.
  let saved = '';
  function persist() {
    if (!file) return;
    const out = JSON.stringify({ runs: [...sessionOfRun].slice(-200), agents: [...tracked.entries()].filter(([, t]) => t.sessionId).map(([pid, t]) => ({ pid, parent: t.parent, provider: t.provider, cwd: t.cwd, startedAt: t.startedAt, sessionId: t.sessionId, prompt: t.prompt })) });
    if (out === saved) return;
    saved = out;
    try { fs.writeFileSync(file + '.tmp', out); fs.renameSync(file + '.tmp', file); } catch {}
  }
  if (file) {
    try {
      const was = JSON.parse(fs.readFileSync(file, 'utf8'));
      // Which chat each turn belonged to: an agent of a turn that has ended is still found by it.
      for (const r of was.runs || []) if (Array.isArray(r) && r[0] && r[1]) sessionOfRun.set(String(r[0]), String(r[1]));
      for (const a of was.agents || []) {
        if (!a || !Number.isInteger(a.pid) || !a.sessionId) continue;
        try { process.kill(a.pid, 0); } catch (e) { if (e.code !== 'EPERM') continue; }
        // restored: its pid may belong to something else by now; the first look at the process table tells.
        tracked.set(a.pid, { parent: a.parent, provider: a.provider, cwd: a.cwd || null, startedAt: a.startedAt, known: new Set(), sessionId: a.sessionId, named: null, prompt: a.prompt || '', restored: true });
      }
    } catch {}
  }

  function sessionFor(t, p) {
    let list = []; try { list = p.listSessions(400) || []; } catch { return null; }
    const claimed = new Set([...tracked.values()].map(x => x.sessionId).filter(Boolean));
    let best = null;
    for (const s of list) {
      if (!s || !s.id || claimed.has(s.id) || s.id === t.parent) continue;
      if (t.cwd && s.cwd && path.resolve(s.cwd) !== path.resolve(t.cwd)) continue;
      let h = null; try { h = p.findSession(s.id); } catch {}
      const born = birthOf(h);
      // Made when the process started (by its file's age), or not there yet when it was first seen.
      const fresh = born != null ? born >= t.startedAt - BIRTH_SLACK_MS : !t.known.has(s.id);
      if (!fresh) continue;
      const d = Math.abs((born != null ? born : s.mtime || 0) - t.startedAt);
      if (!best || d < best.d) best = { id: s.id, d };
    }
    return best ? best.id : null;
  }

  async function tick() {
    if (ticking) return;
    const running = turns().filter(r => r && r.pid && r.sessionId);
    for (const r of running) if (r.runId) sessionOfRun.set(r.runId, r.sessionId);
    for (const k of [...sessionOfRun.keys()].slice(0, Math.max(0, sessionOfRun.size - 500))) sessionOfRun.delete(k);
    if (!sessionOfRun.size && !tracked.size) return;
    ticking = true;
    try {
      const procs = await listProcs();
      if (!procs.length) return;
      const byPid = new Map(procs.map(p => [p.pid, p]));
      for (const [pid, t] of [...tracked]) {
        const p = byPid.get(pid);
        // ps gives the start to the second, and to less for a process that is days old.
        if (!p || (t.restored && Math.abs(p.startedAt - t.startedAt) > (Date.now() - t.startedAt > 86400e3 ? 120e3 : 10e3))) tracked.delete(pid);
        else t.restored = false;
      }
      for (const pid of [...checked]) if (!byPid.has(pid)) checked.delete(pid);
      const provs = providers().filter(p => p.cliName && typeof p.listSessions === 'function');
      const turnPids = new Map(running.map(r => [r.pid, r]));
      for (const p of provs.length ? procs : []) {
        if (tracked.has(p.pid) || checked.has(p.pid) || turnPids.has(p.pid)) continue;
        const prov = cliOf(p.argv, provs);
        if (!prov) continue;
        // Up the tree: the running turn it hangs under, if any, and whether a shell is in between.
        let above = null, viaShell = false;
        for (let q = byPid.get(p.ppid), n = 0; q && n < 64; q = byPid.get(q.ppid), n++) {
          if (turnPids.has(q.pid)) { above = turnPids.get(q.pid); break; }
          if (SHELLS.has(base(q.argv[0]).replace(/^-/, ''))) viaShell = true;
        }
        const run = runOf(p.pid);
        let parent = null;
        if (run && sessionOfRun.has(run)) { if (!(above && above.runId === run && !viaShell)) parent = sessionOfRun.get(run); }
        else if (above && viaShell) parent = above.sessionId;
        // A process whose command line is not final yet (a wrapper about to exec) is looked at again.
        if (!parent) { if (Date.now() - p.startedAt > 10000) checked.add(p.pid); continue; }
        let known = new Set(); try { known = new Set((prov.listSessions(400) || []).map(s => s.id)); } catch {}
        const named = sessionArg(p.argv);
        if (named) known.delete(named);
        tracked.set(p.pid, { parent, provider: prov.id, cwd: cwdOf(p.pid), startedAt: p.startedAt, known, sessionId: null, named, prompt: promptArg(p.argv) });
      }
      for (const t of tracked.values()) {
        if (t.sessionId) continue;
        const p = provs.find(x => x.id === t.provider); if (!p) continue;
        let id = null;
        // A session the command names that was there before the process began is a chat of its
        // own being continued (a test copy of Prompter the turn started resumes the user's chats):
        // it counts as at work, but it is nobody's subchat and stays where it is in the list.
        let own = false;
        if (t.named) { try { const h = p.findSession(t.named); if (h) { id = t.named; const born = birthOf(h); own = born != null && born < t.startedAt - BIRTH_SLACK_MS; } } catch {} }
        else id = sessionFor(t, p);
        if (!id || id === t.parent) continue;
        t.sessionId = id;
        if (!own) try { note(id, t.parent, { provider: t.provider, prompt: t.prompt, at: t.startedAt }); } catch {}
      }
    } finally { ticking = false; persist(); }
  }

  return {
    tick,
    /** The pid of the shell-started agent at work in this session, or null. */
    running(sessionId) { for (const [pid, t] of tracked) if (t.sessionId === sessionId) return pid; return null; },
    list: () => [...tracked.entries()].map(([pid, t]) => ({ pid, parent: t.parent, provider: t.provider, sessionId: t.sessionId })),
    start() { if (!timer && process.platform !== 'win32') { timer = setInterval(() => { tick().catch(() => {}); }, tickMs); if (timer.unref) timer.unref(); } },
    close() { clearInterval(timer); timer = null; tracked.clear(); checked.clear(); },
  };
}

module.exports = { createShellAgents, listProcesses, cliOf, sessionArg, promptArg };
