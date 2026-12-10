'use strict';
// Lifetime usage: what every provider's chats have cost and used since tracking began.
//
// Kept as counters, not as a log, in one small file (<dataDir>/stats.json, compact JSON):
//   d   per day:   { "2026-12-03": { "<provider>\t<model>": [replies, in, out, cacheRead, cacheWrite, microUsd] } }
//       every day is kept: a row per day and model is a few dozen bytes
//   s   per chat:  { "<provider>\t<sessionId>": [mtime, { "<model>": [the same six figures] }, { "<day>": { "<model>": [...] } }] }
//   x   other records of a CLI, kept as read: { "<file>": the CLI's own count, cut down (statsImport.js) }
//   t   per provider: [turns, seconds worked]
//   r   counting revision: raising it makes the next sweep count every chat again (by difference)
//   p   per plan window: { "<provider>\t<label>": [resetsAt, lastPercent, percentSum, windows] }
// So the file grows with the number of models and chats, not with the number of replies.
//
// The figures come from the transcripts (a provider's sessionCost: per model, replies, tokens and
// API-priced cost). A chat is counted by difference: `s` holds what was already counted for it, so
// counting it again adds only what is new. That makes every call idempotent, lets a sweep pick up
// chats from before tracking began or continued outside Prompter, and keeps the totals when a
// chat is deleted later (its row in `s` goes, its figures stay in `d`/`m`).
// A chat's figures are dated by the day of each reply (the provider's byDay). Without that (or for
// a reply with no time in the transcript) what is new is dated by the day of the call, or by the
// chat's last change when a sweep finds it.
// Chats of another user folder on this computer (statsImport.js) are counted the same way, under
// ids that start with '@'.

const fs = require('fs');
const path = require('path');

const KEEP_DAYS = Infinity; // days are never folded away
const N = 6; // replies, in, out, cacheRead, cacheWrite, microUsd
const SEP = '\t';

const dayOf = ts => { const d = new Date(ts); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const row = () => new Array(N).fill(0);
const add = (into, r) => { for (let i = 0; i < N; i++) into[i] += r[i] || 0; return into; };
const int = v => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
/** A provider's byModel entry ({ usd, replies, inp, out, cr, cw }) as a row. */
const toRow = b => [int(b.replies), int(b.inp), int(b.out), int(b.cr), int(b.cw), int((b.usd || 0) * 1e6)];

function createStats({ dataDir = null, now = Date.now } = {}) {
  const file = dataDir ? path.join(dataDir, 'stats.json') : null;
  let st = { v: 2, r: 1, since: now(), d: {}, m: {}, s: {}, t: {}, p: {}, x: {} };
  let timer = null, dirty = false;
  if (file) {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (j && j.v === 2) st = { ...st, ...j };
      // v1 dated a chat's figures by when it was counted: the chats are counted again, by reply.
      else if (j && j.v === 1) st = { ...st, since: j.since || st.since, t: j.t, p: j.p };
      for (const k of ['d', 'm', 's', 't', 'p', 'x']) if (!st[k] || typeof st[k] !== 'object' || Array.isArray(st[k])) st[k] = {};
      // r: counting revision. Below 1, Claude chats were counted without their workflow agents'
      // transcripts: forget when each chat was counted so the next sweep adds what was missed.
      if (j && j.v === 2 && !(j.r >= 1)) { for (const e of Object.values(st.s)) if (Array.isArray(e)) e[0] = 0; dirty = true; }
      st.r = 1;
    } catch {}
  }
  function flush() {
    clearTimeout(timer); timer = null;
    if (!file || !dirty) return;
    dirty = false;
    try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(file + '.tmp', JSON.stringify(st)); fs.renameSync(file + '.tmp', file); } catch {}
  }
  function touch() { dirty = true; if (!timer && file) { timer = setTimeout(flush, 5000); if (timer.unref) timer.unref(); } }

  /**
   * Count a chat: `byModel` is everything it used so far (a provider's sessionCost().byModel).
   * Only what was not counted before is added, to the day of `at`.
   * @returns {boolean} whether anything was new.
   */
  function record(providerId, sessionId, byModel, { at = now(), mtime = at, byDay = null } = {}) {
    if (!providerId || !sessionId || !byModel) return false;
    const key = providerId + SEP + sessionId, e = st.s[key];
    const hadDays = (e && e[2]) || {};
    // Without days from the provider, everything new goes to the day of `at` (kept under '?').
    const src = byDay && Object.keys(byDay).length ? byDay : { '?': byModel };
    const curDays = {}, totals = {};
    let any = false;
    const put = (dayKey, model, r) => {
      const old = (hadDays[dayKey] || {})[model] || row();
      // Never below what was counted (a transcript rewritten shorter does not take figures back).
      const cur = r.map((v, i) => Math.max(v, old[i] || 0));
      (curDays[dayKey] || (curDays[dayKey] = {}))[model] = cur;
      add(totals[model] || (totals[model] = row()), cur);
      const delta = cur.map((v, i) => v - (old[i] || 0));
      if (!delta.some(Boolean)) return;
      any = true;
      const dk = dayKey === '?' ? dayOf(at) : dayKey;
      const day = st.d[dk] || (st.d[dk] = {});
      add(day[providerId + SEP + model] || (day[providerId + SEP + model] = row()), delta);
    };
    for (const [dayKey, models] of Object.entries(src)) for (const [model, b] of Object.entries(models || {})) put(dayKey, model, toRow(b));
    for (const [dayKey, models] of Object.entries(hadDays)) for (const [model, old] of Object.entries(models)) {
      if (curDays[dayKey] && curDays[dayKey][model]) continue;
      (curDays[dayKey] || (curDays[dayKey] = {}))[model] = old; add(totals[model] || (totals[model] = row()), old);
    }
    if (!any && e && e[0] === mtime) return false;
    st.s[key] = [mtime, totals, curDays];
    touch();
    return any;
  }
  /**
   * Take chats out again, figures included (a source that is no longer counted). Only chats whose
   * days are kept can be taken out exactly; `match(sessionId)` picks them.
   */
  function drop(providerId, match) {
    let n = 0;
    for (const k of Object.keys(st.s)) {
      if (!k.startsWith(providerId + SEP) || !match(k.slice(providerId.length + 1))) continue;
      const days = st.s[k][2] || {};
      for (const [dayKey, models] of Object.entries(days)) {
        if (dayKey === '?') continue; // dated by the day it was counted, which is not kept
        const day = st.d[dayKey]; if (!day) continue;
        for (const [model, r] of Object.entries(models)) {
          const into = day[providerId + SEP + model]; if (!into) continue;
          for (let i = 0; i < N; i++) into[i] = Math.max(0, into[i] - (r[i] || 0));
          if (!into.some(Boolean)) delete day[providerId + SEP + model];
        }
        if (!Object.keys(day).length) delete st.d[dayKey];
      }
      delete st.s[k]; n++;
    }
    if (n) touch();
    return n;
  }
  /** Another record of a CLI's use, kept as read (statsImport.js); null removes it. */
  function extra(key, value) {
    if (value == null) { if (st.x[key]) { delete st.x[key]; touch(); } return; }
    if (JSON.stringify(st.x[key]) !== JSON.stringify(value)) { st.x[key] = value; touch(); }
  }
  /** Whether a chat last changed at `mtime` is counted already (the sweep skips it). */
  const counted = (providerId, sessionId, mtime) => { const e = st.s[providerId + SEP + sessionId]; return !!e && e[0] === mtime; };
  /** Drop the per-chat rows of chats that are gone; their figures stay in the totals. */
  function forget(providerId, gone) {
    for (const k of Object.keys(st.s)) if (k.startsWith(providerId + SEP) && gone(k.slice(providerId.length + 1))) { delete st.s[k]; touch(); }
  }

  /** A turn ended after `ms`. */
  function turn(providerId, ms) {
    const t = st.t[providerId] || (st.t[providerId] = [0, 0]);
    t[0]++; t[1] += int(ms / 1000);
    touch();
  }

  /**
   * Plan windows as last seen ({ label, percent, resetsAt }): adds what each has risen by. A
   * window that started over (another reset time, or a lower figure) counts from zero again.
   */
  function percent(providerId, limits) {
    for (const w of limits || []) {
      if (!w || typeof w.percent !== 'number' || !w.label) continue;
      const key = providerId + SEP + w.label, pct = Math.max(0, w.percent);
      const at = w.resetsAt ? (w.resetsAt > 1e12 ? w.resetsAt : w.resetsAt * 1000) : 0;
      const e = st.p[key];
      if (!e) { st.p[key] = [at, pct, pct, 1]; touch(); continue; }
      // The reset time of one window wanders by seconds between answers; a new window is hours off.
      const fresh = (at && e[0] && Math.abs(at - e[0]) > 10 * 60e3) || pct < e[1] - 1;
      const delta = fresh ? pct : Math.max(0, pct - e[1]);
      if (!fresh && !delta && at === e[0]) continue;
      st.p[key] = [at || e[0], fresh ? pct : Math.max(pct, e[1]), e[2] + delta, e[3] + (fresh ? 1 : 0)];
      touch();
    }
  }

  /** Everything, summed up for the window. `names`: provider id -> display name. */
  /** A provider's figures over its last `days` days (today included): { usd, tokens, replies }. */
  function recent(providerId, days = 7) {
    const from = dayOf(now() - (days - 1) * 86400e3), out = row();
    for (const [day, bucket] of Object.entries(st.d)) {
      if (day < from) continue;
      for (const [k, r] of Object.entries(bucket)) if (k.slice(0, k.indexOf(SEP)) === providerId) add(out, r);
    }
    return { usd: out[5] / 1e6, tokens: out[1] + out[2] + out[3] + out[4], replies: out[0] };
  }
  function summary(names = {}) {
    const obj = r => ({ replies: r[0], input: r[1], output: r[2], cacheRead: r[3], cacheWrite: r[4], tokens: r[1] + r[2] + r[3] + r[4], usd: r[5] / 1e6 });
    const total = row(), models = new Map(), provs = new Map(), days = [];
    const take = (bucket, dayKey) => {
      const sum = row();
      for (const [k, r] of Object.entries(bucket)) {
        const i = k.indexOf(SEP), pid = k.slice(0, i), model = k.slice(i + 1);
        add(total, r); add(sum, r);
        const m = models.get(k) || models.set(k, { provider: pid, model, r: row(), first: dayKey, last: dayKey }).get(k);
        add(m.r, r); if (dayKey < m.first) m.first = dayKey; if (dayKey > m.last) m.last = dayKey;
        add(provs.get(pid) || provs.set(pid, row()).get(pid), r);
      }
      return sum;
    };
    for (const [mo, b] of Object.entries(st.m)) take(b, mo);
    for (const day of Object.keys(st.d).sort()) {
      const sum = take(st.d[day], day);
      // The day's own breakdown, largest first.
      const parts = Object.entries(st.d[day]).map(([k, r]) => { const i = k.indexOf(SEP); return { provider: k.slice(0, i), model: k.slice(i + 1), ...obj(r) }; }).sort((a, b) => b.usd - a.usd || b.tokens - a.tokens);
      days.push({ day, ...obj(sum), models: parts });
    }
    const busiest = days.reduce((a, d) => (!a || d.usd > a.usd ? d : a), null);
    return {
      since: st.since, days, activeDays: days.length, extra: Object.entries(st.x).map(([file, v]) => ({ file, ...v })),
      months: Object.keys(st.m).sort().map(mo => ({ month: mo, ...obj(Object.values(st.m[mo]).reduce(add, row())) })),
      busiest: busiest && busiest.usd > 0 ? { day: busiest.day, usd: busiest.usd } : null,
      total: obj(total),
      chats: Object.keys(st.s).length, otherChats: Object.keys(st.s).filter(k => k.slice(k.indexOf(SEP) + 1).startsWith('@')).length,
      models: [...models.values()].map(m => ({ provider: m.provider, providerName: names[m.provider] || m.provider, model: m.model, first: m.first, last: m.last, ...obj(m.r) })).sort((a, b) => b.usd - a.usd || b.tokens - a.tokens),
      providers: [...new Set([...provs.keys(), ...Object.keys(st.t)])].map(pid => ({ id: pid, name: names[pid] || pid, ...obj(provs.get(pid) || row()), turns: (st.t[pid] || [0, 0])[0], seconds: (st.t[pid] || [0, 0])[1] })).sort((a, b) => b.usd - a.usd || b.tokens - a.tokens),
      turns: Object.values(st.t).reduce((a, t) => a + t[0], 0), seconds: Object.values(st.t).reduce((a, t) => a + t[1], 0),
      limits: Object.entries(st.p).map(([k, e]) => { const i = k.indexOf(SEP), pid = k.slice(0, i); return { provider: pid, providerName: names[pid] || pid, label: k.slice(i + 1), percent: Math.round(e[2] * 10) / 10, windows: e[3], current: e[1] }; }),
    };
  }

  return { record, counted, forget, drop, extra, turn, percent, recent, summary, flush, file };
}

/**
 * Count every chat of the given providers that changed since it was last counted. Chats are read
 * one at a time, with a pause between them, so a first run over years of history does not stall
 * the app (`read` gets one off the main thread). `providers`: () => enabled providers (listSessions, findSession, and sessionCost or
 * sessionStats). That is every chat a CLI keeps on this computer, whichever app ran it.
 */
/** A provider's figures for one chat ({ byModel, byDay }): priced (sessionCost), or tokens only (sessionStats). */
const usageFn = p => (typeof p.sessionCost === 'function' ? h => p.sessionCost(h) : typeof p.sessionStats === 'function' ? h => p.sessionStats(h) : null);
async function sweep(stats, providers, { pause = () => new Promise(r => setImmediate(r)), progress = () => {}, read = null } = {}) {
  let n = 0, done = 0, total = 0;
  for (const p of providers()) {
    const usage = usageFn(p);
    if (!usage || typeof p.listSessions !== 'function') continue;
    let list = []; try { list = p.listSessions(100000); } catch { continue; }
    total += list.filter(s => s && s.id && !stats.counted(p.id, s.id, s.mtime)).length;
    for (const s of list) {
      if (!s || !s.id || stats.counted(p.id, s.id, s.mtime)) continue;
      progress(done++, total);
      try {
        const h = p.findSession(s.id);
        const c = h && (read ? await read(p, h) : usage(h)); // read: the same figures, got without blocking (routes.js usageOf)
        if (c && c.byModel && stats.record(p.id, s.id, c.byModel, { at: s.mtime || Date.now(), mtime: s.mtime, byDay: c.byDay })) n++;
      } catch {}
      await pause();
    }
    // Only a chat the provider no longer finds is forgotten: one that is merely not listed (a
    // list that failed or was cut short) would otherwise be counted a second time later.
    const listed = new Set(list.map(s => s.id));
    if (list.length) stats.forget(p.id, id => { if (listed.has(id) || id.startsWith('@')) return false; try { return !p.findSession(id); } catch { return false; } });
  }
  return n;
}

module.exports = { createStats, sweep, usageFn, dayOf, KEEP_DAYS };
