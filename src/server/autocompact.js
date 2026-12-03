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
//   - the provider can compact a session with a message (capability `compact`: its `/compact`),
//   - the session had a turn since Prompter started (the compaction must run with that turn's
//     model and options, or it would miss the cache it is there to use),
//   - the cache lifetime is known and longer than the lead time (a five-minute cache would be
//     compacted the moment each reply ends),
//   - the conversation is large enough for a cold resume to cost something,
//   - nothing runs or waits in the session, and it was not compacted since its last turn.
// The lead time is a random 2 to 5 minutes, drawn once per reply, so sessions that went idle
// together are not all compacted in the same moment.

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
function createAutoCompact({ enabled, provider, busy, start, started = () => {}, now = Date.now, random = Math.random, tickMs = TICK_MS }) {
  const byRun = new Map();     // runId -> { providerId, opts, cwd, auto }
  const sessions = new Map();  // sessionId -> { providerId, opts, cwd, done, at, lead }
  let timer = null, ticking = false;

  /** A turn started: its options are what a compaction of that session has to run with. */
  function turnStarted(runId, prov, body, auto = false) {
    const { text, sessionId, instructions, appendSystemPrompt, cwd, ...opts } = body;
    byRun.set(runId, { providerId: prov.id, opts, cwd: cwd || null, auto });
    for (const k of [...byRun.keys()].slice(0, Math.max(0, byRun.size - 500))) byRun.delete(k);
  }
  /** A turn ended (its session id is known by now, also for a new session). */
  function turnEnded({ runId, sessionId, cwd }) {
    const t = byRun.get(runId);
    byRun.delete(runId);
    if (!t || !sessionId) return;
    const prev = sessions.get(sessionId);
    // After a compaction the session is left alone until the user's (or an agent's) next turn.
    if (t.auto) { if (prev) prev.done = true; return; }
    sessions.set(sessionId, { providerId: t.providerId, opts: t.opts, cwd: t.cwd || cwd || null, done: false, at: 0, lead: 0 });
  }

  async function tick() {
    if (ticking || !enabled()) return;
    ticking = true;
    try {
      for (const [sid, s] of [...sessions]) {
        if (s.done) continue;
        const p = provider(s.providerId);
        if (!p || !p.capabilities || !p.capabilities.compact) { sessions.delete(sid); continue; }
        let meta = null;
        try { const h = p.findSession(sid); meta = h ? p.sessionMeta(h) : null; } catch {}
        if (!meta) { sessions.delete(sid); continue; }
        if (s.at !== meta.lastApiAt) { s.at = meta.lastApiAt; s.lead = LEAD_MIN_MS + random() * (LEAD_MAX_MS - LEAD_MIN_MS); }
        const d = decide(meta, s.lead, now());
        if (d === 'wait' || busy(sid)) continue;
        if (d === 'never') { s.done = true; continue; }
        s.done = true; // one attempt per reply, whether or not it starts
        try {
          const body = { ...s.opts, sessionId: sid, cwd: s.cwd || meta.cwd, text: '/compact' };
          const r = await start(p, body);
          started({ sessionId: sid, runId: r.runId, text: body.text });
        } catch {}
      }
    } finally { ticking = false; }
  }

  return {
    turnStarted, turnEnded, tick,
    start() { if (!timer) { timer = setInterval(() => { tick().catch(() => {}); }, tickMs); if (timer.unref) timer.unref(); } },
    close() { clearInterval(timer); timer = null; },
    watching: () => [...sessions.keys()].filter(id => !sessions.get(id).done),
  };
}

module.exports = { createAutoCompact, decide, LEAD_MIN_MS, LEAD_MAX_MS, MIN_TOKENS };
