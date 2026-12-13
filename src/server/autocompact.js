'use strict';
// Compacts an idle session shortly before its prompt cache expires.
//
// While the cache is warm, a turn reads the conversation at the cached price. Once it has expired,
// the next turn sends all of it again at the full price, however long the user was away.
// Compacting is itself a turn: run just before the expiry it reads the conversation cheaply one
// last time and leaves a summary, so whenever the session is taken up again there is little to
// send. The cost is detail: after it the agent has the summary, not the conversation.
//
// So it only happens where it pays and can be done right:
//   - the provider can compact a session when sent `/compact` (capability `compact`: Claude Code's
//     own command, Codex CLI's thread/compact/start, the built-in agent's summary for the API
//     providers; Gemini CLI has no way to be asked outside its terminal UI),
//   - the session's last turn ran in Prompter (the compaction must run with that turn's model and
//     options, or it would miss the cache it is there to use),
//   - the cache lifetime is known (`cacheTtlMs` in the provider's sessionMeta: read from the
//     transcript, documented by the service, or set by the user) and longer than the lead time (a
//     five-minute cache would be compacted the moment each reply ends),
//   - the conversation is large enough for a cold resume to cost something,
//   - nothing runs or waits in the session, and it was not compacted since its last turn,
//   - it is not a subchat (`skip`): an agent another chat started with agent_run has given its
//     answer and is done. Compacting it would spend the provider's quota on a chat nobody reads,
//     and keep the machine awake for it.
// The lead time is a random 2 to 5 minutes, drawn once per reply, so sessions that went idle
// together are not all compacted in the same moment.
//
// The sessions still to compact are saved to <dataDir>/autocompact.json (when given), with the
// turns in progress: quitting Prompter, or restarting it for an update, inside a session's warm
// hour used to forget the session, so it was never compacted and (the desktop shell keeps the
// machine awake for the sessions watched here) nothing kept the machine up for it either.

const fs = require('fs');

const LEAD_MIN_MS = 2 * 60e3, LEAD_MAX_MS = 5 * 60e3;
const MIN_TOKENS = 40000;   // below this a cold resume is cheap, and the detail is worth more
const MIN_LEFT_MS = 15e3;   // too close to the expiry to still get the request out in time
const TICK_MS = 20e3;

/**
 * Whether to compact now. Pure: `lead` is the lead time drawn for this reply.
 * @param {{ lastApiAt?:number, cacheTtlMs?:number, contextTokens?:number }|null} meta
 * @returns {'wait'|'now'|'never'}  never: nothing to gain for this reply any more (or ever).
 */
function decide(meta, lead, now) {
  if (!meta || !meta.lastApiAt || !meta.cacheTtlMs) return 'never';
  if (meta.cacheTtlMs <= LEAD_MAX_MS) return 'never';
  if (!(meta.contextTokens >= MIN_TOKENS)) return 'never';
  const left = meta.lastApiAt + meta.cacheTtlMs - now;
  if (left <= MIN_LEFT_MS) return 'never';
  return left <= lead ? 'now' : 'wait';
}

/**
 * @param {Object} o
 * @param {() => boolean} o.enabled                          The user's setting.
 * @param {(providerId:string) => Object|null} o.provider     An enabled provider, or null.
 * @param {(sessionId:string) => boolean} o.busy              Running, open in a terminal, or with messages queued.
 * @param {(provider:Object, body:Object) => Promise<{ runId:string }>} o.start  Starts a turn.
 * @param {(ev:Object) => void} [o.started]                   Told about a compaction that was started.
 */
function createAutoCompact({ enabled, provider, busy, start, started = () => {}, skip = () => false, now = Date.now, random = Math.random, tickMs = TICK_MS, file = null }) {
  const byRun = new Map();     // runId -> { providerId, opts, cwd, auto }
  const sessions = new Map();  // sessionId -> { providerId, opts, cwd, done, at, lead }
  let timer = null, ticking = false, saved = '';
  const plain = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const entry = v => (plain(v) && typeof v.providerId === 'string' ? { providerId: v.providerId, opts: plain(v.opts) ? v.opts : {}, cwd: typeof v.cwd === 'string' ? v.cwd : null } : null);
  if (file) {
    try {
      const d = JSON.parse(saved = fs.readFileSync(file, 'utf8'));
      for (const [id, v] of Object.entries(plain(d.runs) ? d.runs : {})) { const e = entry(v); if (e) byRun.set(id, { ...e, auto: !!v.auto }); }
      for (const [id, v] of Object.entries(plain(d.sessions) ? d.sessions : {})) { const e = entry(v); if (e) sessions.set(id, { ...e, done: false, at: 0, lead: 0 }); }
    } catch {}
  }
  /** Writes what a restart has to know: the turns in progress and the sessions still to compact. */
  function save() {
    if (!file) return;
    const keep = {};
    for (const [id, s] of sessions) if (!s.done) keep[id] = { providerId: s.providerId, opts: s.opts, cwd: s.cwd };
    // Nothing to remember is no file, which is also how it starts.
    const text = byRun.size || Object.keys(keep).length ? JSON.stringify({ runs: Object.fromEntries(byRun), sessions: keep }) : '';
    if (text === saved) return;
    try {
      if (text) { fs.writeFileSync(file + '.tmp', text, { mode: 0o600 }); fs.renameSync(file + '.tmp', file); }
      else fs.rmSync(file, { force: true });
      saved = text;
    } catch {}
  }
  const isSkipped = (sid, runId) => { try { return !!skip(sid, runId); } catch { return false; } };
  const canCompact = id => { const p = provider(id); return !!(p && p.capabilities && p.capabilities.compact); };

  /** A turn started: its options are what a compaction of that session has to run with. */
  function turnStarted(runId, prov, body, auto = false) {
    const { text, sessionId, instructions, appendSystemPrompt, cwd, ...opts } = body;
    byRun.set(runId, { providerId: prov.id, opts, cwd: cwd || null, auto });
    for (const k of [...byRun.keys()].slice(0, Math.max(0, byRun.size - 500))) byRun.delete(k);
    save();
  }
  /** A turn ended (its session id is known by now, also for a new session). */
  function turnEnded({ runId, sessionId, cwd }) {
    const t = byRun.get(runId);
    byRun.delete(runId);
    try {
      if (!t || !sessionId) return;
      const prev = sessions.get(sessionId);
      // After a compaction the session is left alone until the user's (or an agent's) next turn.
      if (t.auto) { if (prev) prev.done = true; return; }
      // A provider that cannot compact has nothing to wait for (and nothing to keep the machine
      // awake for): its sessions are not watched at all.
      if (!canCompact(t.providerId)) { sessions.delete(sessionId); return; }
      // A subchat (an agent_run delegate) is done once it has answered: never watched.
      if (isSkipped(sessionId, runId)) { sessions.delete(sessionId); return; }
      sessions.set(sessionId, { providerId: t.providerId, opts: t.opts, cwd: t.cwd || cwd || null, done: false, at: 0, lead: 0 });
    } finally { save(); }
  }

  async function tick() {
    if (ticking || !enabled()) return;
    ticking = true;
    try {
      for (const [sid, s] of [...sessions]) {
        if (s.done) continue;
        // Also one that was saved before it was known to be a subchat.
        if (isSkipped(sid)) { sessions.delete(sid); continue; }
        const p = provider(s.providerId);
        if (!p || !p.capabilities || !p.capabilities.compact) { sessions.delete(sid); continue; }
        if (p.prepareSessionMeta) {
          await p.prepareSessionMeta();
          if (sessions.get(sid) !== s || s.done || !enabled()) continue;
        }
        let meta = null;
        try { const h = p.findSession(sid); meta = h ? p.sessionMeta(h) : null; } catch {}
        if (!meta) { sessions.delete(sid); continue; }
        if (s.at !== meta.lastApiAt) { s.at = meta.lastApiAt; s.lead = LEAD_MIN_MS + random() * (LEAD_MAX_MS - LEAD_MIN_MS); }
        const d = decide(meta, s.lead, now());
        // Before the busy check: a session whose cache has run out while it was busy (open in a
        // terminal for days, say) would otherwise stay watched, and keep the machine awake, for good.
        if (d === 'never') { s.done = true; continue; }
        if (d === 'wait' || busy(sid)) continue;
        s.done = true; // one attempt per reply, whether or not it starts
        save();        // before the request: a restart in the middle of it must not send a second one
        try {
          const body = { ...s.opts, sessionId: sid, cwd: s.cwd || meta.cwd, text: '/compact' };
          const r = await start(p, body);
          started({ sessionId: sid, runId: r.runId, text: body.text });
        } catch {}
      }
    } finally { ticking = false; save(); }
  }

  return {
    turnStarted, turnEnded, tick,
    start() { if (!timer) { timer = setInterval(() => { tick().catch(() => {}); }, tickMs); if (timer.unref) timer.unref(); } },
    close() { clearInterval(timer); timer = null; },
    watching: () => [...sessions.keys()].filter(id => !sessions.get(id).done),
  };
}

module.exports = { createAutoCompact, decide, LEAD_MIN_MS, LEAD_MAX_MS, MIN_TOKENS };
