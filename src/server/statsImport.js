'use strict';
// Lifetime usage from other user folders on this computer.
//
// The stats (stats.js) count the chats each provider's CLI keeps in this user's home. A computer
// with a second system on it has more: the same CLIs' folders in the other system's home (a
// Windows profile seen from Linux under /mnt/<drive>/Users/<name>). Their chats are counted like
// the local ones, read in place and never changed, under ids '@<home>:<session id>'.
//
// What a CLI keeps where is its provider's knowledge: a provider with a `statsSource`
// ({ dir, chats(home), own?(home) }) is counted, read with its own sessionCost / sessionStats.
// A CLI may also keep a count of its own (`own`: Claude Code's stats-cache.json), which reaches
// back past the transcripts it has deleted since. It has no cost and no split of the tokens, so it
// is not added to the totals: it is kept as read (stats.extra, kind 'own-count') and shown beside them.

const fs = require('fs');
const os = require('os');
const path = require('path');

const readdir = d => { try { return fs.readdirSync(d); } catch { return []; } };
const isDir = d => { try { return fs.statSync(d).isDirectory(); } catch { return false; } };
const mtimeOf = f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };

/**
 * Other users' homes that hold a CLI's folder: on Linux, the profiles of mounted Windows drives.
 * `dirs`: the folder names to look for (each source's `dir`).
 */
function otherHomes({ dirs = [], platform = process.platform, mounts = ['/mnt', '/media/' + (os.userInfo().username || '')], home = os.homedir() } = {}) {
  if (platform !== 'linux') return [];
  const out = [];
  for (const root of mounts) for (const drive of readdir(root)) {
    const users = path.join(root, drive, 'Users');
    for (const name of readdir(users)) {
      const h = path.join(users, name);
      if (h !== home && dirs.some(d => isDir(path.join(h, d))) && !out.includes(h)) out.push(h);
    }
  }
  return out;
}

/**
 * Count the chats of `homes` that changed since they were last counted.
 * @param {Object} o
 * @param {Object} o.stats                      createStats()
 * @param {string[]} o.homes
 * @param {Object<string, { chats:(home:string) => {id:string,file:string}[], read:(file:string) => {byModel:Object, byDay?:Object}, own?:(home:string) => {file:string, record:Object|null} }>} o.sources  per provider id
 * @param {(providerId:string, id:string) => boolean} [o.local]  the chat is one of this user's too (counted there)
 * @param {(done:number, total:number) => void} [o.progress]
 */
async function sweepHomes({ stats, homes, sources, local = () => false, progress = () => {}, pause = () => new Promise(r => setImmediate(r)) }) {
  let n = 0;
  const todo = [];
  for (const home of homes) {
    for (const [pid, src] of Object.entries(sources)) {
      let chats = []; try { chats = src.chats(home) || []; } catch {}
      const pre = `@${home}:`, listed = new Set();
      for (const c of chats) {
        if (local(pid, c.id)) continue;
        listed.add(pre + c.id);
        const mtime = mtimeOf(c.file);
        if (!stats.counted(pid, pre + c.id, mtime)) todo.push({ pid, id: pre + c.id, file: c.file, mtime });
      }
      // A chat that is gone from a folder that is still there is forgotten (its figures stay).
      if (chats.length) stats.forget(pid, id => id.startsWith(pre) && !listed.has(id));
      if (src.own) { try { const o = src.own(home); if (o && o.record) stats.extra(o.file, o.record); } catch {} }
    }
  }
  let done = 0;
  for (const c of todo) {
    progress(done++, todo.length);
    try {
      const u = await sources[c.pid].read(c.file); // may be read off the main thread (routes.js usageOf)
      if (u && u.byModel && stats.record(c.pid, c.id, u.byModel, { at: c.mtime || Date.now(), mtime: c.mtime, byDay: u.byDay })) n++;
    } catch {}
    await pause();
  }
  progress(todo.length, todo.length);
  return n;
}

/** Take everything counted from other folders out again (`keep`: files of this user's own counts, which stay). */
function dropHomes(stats, providerIds, { keep = [] } = {}) {
  const kept = new Set(Array.isArray(keep) ? keep : [keep]);
  let n = 0;
  for (const pid of providerIds) n += stats.drop(pid, id => id.startsWith('@'));
  for (const x of stats.summary().extra) if (!kept.has(x.file)) stats.extra(x.file, null);
  return n;
}

/**
 * The days a CLI's own count has and the chats do not (their transcripts are gone), added to a
 * stats summary. Such a count has one figure per day and model, all tokens together, so the
 * split into input, cache and output, and the cost, are estimated from the model's all-time
 * split in the same file, at the prices of `priceTables[provider]` (the provider's priceTable():
 * USD per million tokens). Such days and
 * figures are marked `est`. The oldest days have only a message count: they share the tokens the
 * all-time totals hold beyond the days that have tokens, by their message counts, with the same
 * mix of models on each (`spread`).
 */
function withOwnCounts(sum, priceTables = {}) {
  const byDay = new Map(sum.days.map(d => [d.day, d]));
  const est = { days: 0, usd: 0, tokens: 0, messages: 0, from: null, to: null, unpriced: [] };
  const blank = () => ({ replies: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, usd: 0 });
  const addTo = (into, r) => { for (const k of Object.keys(blank())) into[k] = (into[k] || 0) + (r[k] || 0); };
  for (const x of sum.extra || []) {
    if (!isOwnCount(x) || !x.provider) continue;
    const pid = x.provider, priceTable = priceTables[pid] || {};
    const name = (sum.providers.find(o => o.id === pid) || {}).name || x.providerName || pid;
    const have = new Set(sum.days.filter(d => d.models.some(m => m.provider === pid && !m.est)).map(d => d.day));
    const firstOwn = [...have].sort()[0] || '9999';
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
        d.models.push({ provider: pid, model, est: true, ...part });
        est.usd += part.usd; est.tokens += tokens;
        let row = sum.models.find(o => o.provider === pid && o.model === model);
        if (!row) { row = { provider: pid, providerName: name, model, first: day, last: day, ...blank() }; sum.models.push(row); }
        addTo(row, part); row.est = true; if (day < row.first) row.first = day; if (day > row.last) row.last = day;
        let prov = sum.providers.find(o => o.id === pid);
        if (!prov) { prov = { id: pid, name, ...blank(), turns: 0, seconds: 0 }; sum.providers.push(prov); }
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

// 'claude-stats-cache' is what the record was called in stats files written before 'own-count'.
const isOwnCount = x => !!x && (x.kind === 'own-count' || x.kind === 'claude-stats-cache');

module.exports = { otherHomes, sweepHomes, dropHomes, withOwnCounts, isOwnCount };
