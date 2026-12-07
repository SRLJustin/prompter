'use strict';
// Lifetime usage from other user folders on this computer.
//
// The stats (stats.js) count the chats each provider's CLI keeps in this user's home. A computer
// with a second system on it has more: the same CLIs' folders in the other system's home (a
// Windows profile seen from Linux under /mnt/<drive>/Users/<name>). Their chats are counted like
// the local ones, read in place and never changed, under ids '@<home>:<session id>'.
//
// Claude Code also keeps its own daily count (<home>/.claude/stats-cache.json), which reaches back
// past the transcripts it has deleted since. It has no cost and no split of the tokens, so it is
// not added to the totals: it is kept as read (stats.extra) and shown beside them.

const fs = require('fs');
const os = require('os');
const path = require('path');

const readdir = d => { try { return fs.readdirSync(d); } catch { return []; } };
const isDir = d => { try { return fs.statSync(d).isDirectory(); } catch { return false; } };
const mtimeOf = f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
const CLI_DIRS = ['.claude', '.codex'];

/** Other users' homes that hold a CLI's folder: on Linux, the profiles of mounted Windows drives. */
function otherHomes({ platform = process.platform, mounts = ['/mnt', '/media/' + (os.userInfo().username || '')], home = os.homedir() } = {}) {
  if (platform !== 'linux') return [];
  const out = [];
  for (const root of mounts) for (const drive of readdir(root)) {
    const users = path.join(root, drive, 'Users');
    for (const name of readdir(users)) {
      const h = path.join(users, name);
      if (h !== home && CLI_DIRS.some(d => isDir(path.join(h, d))) && !out.includes(h)) out.push(h);
    }
  }
  return out;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The chats in `home`, per provider id: [{ id, file, mtime }] (id without the '@<home>:' part). */
function chatsIn(home) {
  const claude = [], codex = [];
  const projects = path.join(home, '.claude', 'projects');
  for (const proj of readdir(projects)) for (const n of readdir(path.join(projects, proj))) {
    if (n.endsWith('.jsonl') && UUID.test(n.slice(0, -6))) claude.push({ id: n.slice(0, -6), file: path.join(projects, proj, n) });
  }
  const root = path.join(home, '.codex', 'sessions');
  for (const y of readdir(root)) for (const m of readdir(path.join(root, y))) for (const d of readdir(path.join(root, y, m))) {
    for (const n of readdir(path.join(root, y, m, d))) {
      const x = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(n);
      if (x) codex.push({ id: x[1], file: path.join(root, y, m, d, n) });
    }
  }
  return { claude, codex };
}

/** Claude Code's own count (stats-cache.json), cut down to what is shown; null when there is none. */
function claudeOwnStats(home) {
  let j; try { j = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'stats-cache.json'), 'utf8')); } catch { return null; }
  if (!j || typeof j !== 'object') return null;
  const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0), days = {};
  for (const d of Array.isArray(j.dailyActivity) ? j.dailyActivity : []) if (d && typeof d.date === 'string') days[d.date] = [num(d.messageCount), num(d.sessionCount), num(d.toolCallCount), {}];
  for (const d of Array.isArray(j.dailyModelTokens) ? j.dailyModelTokens : []) {
    if (!d || typeof d.date !== 'string' || !d.tokensByModel || typeof d.tokensByModel !== 'object') continue;
    const row = days[d.date] || (days[d.date] = [0, 0, 0, {}]);
    for (const [m, t] of Object.entries(d.tokensByModel)) row[3][m] = num(t);
  }
  if (!Object.keys(days).length) return null;
  const models = {};
  for (const [m, u] of Object.entries(j.modelUsage && typeof j.modelUsage === 'object' ? j.modelUsage : {})) {
    if (u && typeof u === 'object') models[m] = [num(u.inputTokens), num(u.outputTokens), num(u.cacheReadInputTokens), num(u.cacheCreationInputTokens)];
  }
  return {
    kind: 'claude-stats-cache', provider: 'claude', home, upTo: typeof j.lastComputedDate === 'string' ? j.lastComputedDate : null,
    first: typeof j.firstSessionDate === 'string' ? j.firstSessionDate : null, sessions: num(j.totalSessions), messages: num(j.totalMessages),
    hours: j.hourCounts && typeof j.hourCounts === 'object' ? Array.from({ length: 24 }, (_, h) => num(j.hourCounts[h])) : null,
    days, models,
  };
}

/**
 * Count the chats of `homes` that changed since they were last counted.
 * @param {Object} o
 * @param {Object} o.stats                      createStats()
 * @param {string[]} o.homes
 * @param {Object<string, (file:string) => {byModel:Object, byDay?:Object}>} o.readers  per provider id
 * @param {(providerId:string, id:string) => boolean} [o.local]  the chat is one of this user's too (counted there)
 * @param {(done:number, total:number) => void} [o.progress]
 */
async function sweepHomes({ stats, homes, readers, local = () => false, progress = () => {}, pause = () => new Promise(r => setImmediate(r)) }) {
  let n = 0;
  const todo = [];
  for (const home of homes) {
    const chats = chatsIn(home);
    for (const pid of Object.keys(chats)) {
      if (!readers[pid]) continue;
      const pre = `@${home}:`, listed = new Set();
      for (const c of chats[pid]) {
        if (local(pid, c.id)) continue;
        listed.add(pre + c.id);
        const mtime = mtimeOf(c.file);
        if (!stats.counted(pid, pre + c.id, mtime)) todo.push({ pid, id: pre + c.id, file: c.file, mtime });
      }
      // A chat that is gone from a folder that is still there is forgotten (its figures stay).
      if (chats[pid].length) stats.forget(pid, id => id.startsWith(pre) && !listed.has(id));
    }
    const own = claudeOwnStats(home);
    if (own) stats.extra(path.join(home, '.claude', 'stats-cache.json'), own);
  }
  let done = 0;
  for (const c of todo) {
    progress(done++, todo.length);
    try {
      const u = readers[c.pid](c.file);
      if (u && u.byModel && stats.record(c.pid, c.id, u.byModel, { at: c.mtime || Date.now(), mtime: c.mtime, byDay: u.byDay })) n++;
    } catch {}
    await pause();
  }
  progress(todo.length, todo.length);
  return n;
}

/** Take everything counted from other folders out again (`keep`: this user's own count stays). */
function dropHomes(stats, providerIds, { keep = null } = {}) {
  let n = 0;
  for (const pid of providerIds) n += stats.drop(pid, id => id.startsWith('@'));
  for (const x of stats.summary().extra) if (x.file !== keep) stats.extra(x.file, null);
  return n;
}

/**
 * The days Claude Code's own count has and the chats do not (their transcripts are gone), added
 * to a stats summary. That count has one figure per day and model, all tokens together, so the
 * split into input, cache and output, and the cost, are estimated from the model's all-time
 * split in the same file, at the prices of `priceTable` (USD per million tokens). Such days and
 * figures are marked `est`. The oldest days have only a message count: they share the tokens the
 * all-time totals hold beyond the days that have tokens, by their message counts, with the same
 * mix of models on each (`spread`).
 */
function withOwnCounts(sum, priceTable = {}) {
  const have = new Set(sum.days.filter(d => d.models.some(m => m.provider === 'claude')).map(d => d.day));
  const firstOwn = [...have].sort()[0] || '9999';
  const byDay = new Map(sum.days.map(d => [d.day, d]));
  const est = { days: 0, usd: 0, tokens: 0, messages: 0, from: null, to: null, unpriced: [] };
  const blank = () => ({ replies: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, usd: 0 });
  const addTo = (into, r) => { for (const k of Object.keys(blank())) into[k] = (into[k] || 0) + (r[k] || 0); };
  for (const x of sum.extra || []) {
    if (x.kind !== 'claude-stats-cache') continue;
    const split = {};
    for (const [m, r] of Object.entries(x.models || {})) {
      const all = r[0] + r[1] + r[2] + r[3]; if (!all) continue;
      const p = priceTable[m];
      split[m] = { f: r.map(v => v / all), perToken: p ? (r[0] * p.inputTokens + r[1] * p.outputTokens + r[3] * (p.promptCacheWriteTokens || 0) + r[2] * (p.promptCacheReadTokens || 0)) / 1e6 / all : null };
    }
    // What the all-time totals hold beyond the days with tokens belongs to the days without.
    const left = {}; let bare = 0;
    for (const [m, r] of Object.entries(x.models || {})) left[m] = r[0] + r[1] + r[2] + r[3];
    for (const r of Object.values(x.days || {})) {
      const t = Object.entries(r[3] || {}).filter(e => e[1]);
      if (!t.length) bare += r[0];
      for (const [m, v] of t) if (left[m] != null) left[m] -= v;
    }
    for (const [day, r] of Object.entries(x.days || {})) {
      if (day >= firstOwn || have.has(day)) continue; // the chats of that day are counted themselves
      let perModel = Object.entries(r[3] || {}).filter(e => e[1]), spread = false;
      if (!perModel.length && bare && r[0]) { perModel = Object.entries(left).map(([m, v]) => [m, Math.round(v * r[0] / bare)]).filter(e => e[1] > 0); spread = perModel.length > 0; }
      let d = byDay.get(day);
      if (!d) { d = { day, ...blank(), models: [] }; byDay.set(day, d); }
      if (!d.est) { d.est = true; d.messages = 0; d.sessions = 0; est.days++; if (!est.from || day < est.from) est.from = day; if (!est.to || day > est.to) est.to = day; }
      d.messages += r[0]; d.sessions += r[1]; est.messages += r[0];
      if (spread) d.spread = true;
      for (const [model, tokens] of perModel) {
        const s = split[model] || { f: [0, 0, 1, 0], perToken: null };
        const part = { replies: 0, input: Math.round(tokens * s.f[0]), output: Math.round(tokens * s.f[1]), cacheRead: Math.round(tokens * s.f[2]), cacheWrite: Math.round(tokens * s.f[3]), tokens, usd: s.perToken == null ? 0 : tokens * s.perToken };
        if (s.perToken == null && !est.unpriced.includes(model)) est.unpriced.push(model);
        addTo(d, part); addTo(sum.total, part);
        d.models.push({ provider: 'claude', model, est: true, ...part });
        est.usd += part.usd; est.tokens += tokens;
        let row = sum.models.find(o => o.provider === 'claude' && o.model === model);
        if (!row) { row = { provider: 'claude', providerName: (sum.providers.find(o => o.id === 'claude') || {}).name || 'Claude Code', model, first: day, last: day, ...blank() }; sum.models.push(row); }
        addTo(row, part); row.est = true; if (day < row.first) row.first = day; if (day > row.last) row.last = day;
        let prov = sum.providers.find(o => o.id === 'claude');
        if (!prov) { prov = { id: 'claude', name: 'Claude Code', ...blank(), turns: 0, seconds: 0 }; sum.providers.push(prov); }
        addTo(prov, part); prov.est = true;
      }
      d.models.sort((a, b) => b.usd - a.usd || b.tokens - a.tokens);
    }
  }
  if (!est.days) return sum;
  const byUse = (a, b) => b.usd - a.usd || b.tokens - a.tokens;
  sum.days = [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
  sum.activeDays = sum.days.length;
  sum.models.sort(byUse); sum.providers.sort(byUse);
  const top = sum.days.reduce((a, d) => (!a || d.usd > a.usd ? d : a), null);
  sum.busiest = top && top.usd > 0 ? { day: top.day, usd: top.usd } : null;
  sum.estimated = est;
  return sum;
}

module.exports = { otherHomes, chatsIn, claudeOwnStats, sweepHomes, dropHomes, withOwnCounts };
