'use strict';
// The lifetime stats' view of a Claude Code folder in another user's home (src/server/statsImport.js):
// where its chats are, and the CLI's own daily count (<home>/.claude/stats-cache.json), which
// reaches back past the transcripts it has deleted since. That count has no cost and no split of
// the tokens, so it is kept as read and shown beside the totals (kind 'own-count').

const fs = require('fs');
const path = require('path');

const readdir = d => { try { return fs.readdirSync(d); } catch { return []; } };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The chats in `home`: [{ id, file }]. `file` is a session handle (sessionCost reads it). */
function chats(home) {
  const out = [];
  const projects = path.join(home, '.claude', 'projects');
  for (const proj of readdir(projects)) for (const n of readdir(path.join(projects, proj))) {
    if (n.endsWith('.jsonl') && UUID.test(n.slice(0, -6))) out.push({ id: n.slice(0, -6), file: path.join(projects, proj, n) });
  }
  return out;
}

/** Claude Code's own count (stats-cache.json), cut down to what is shown; null when there is none. */
function ownStats(home) {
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
    kind: 'own-count', provider: 'claude', home, upTo: typeof j.lastComputedDate === 'string' ? j.lastComputedDate : null,
    first: typeof j.firstSessionDate === 'string' ? j.firstSessionDate : null, sessions: num(j.totalSessions), messages: num(j.totalMessages),
    hours: j.hourCounts && typeof j.hourCounts === 'object' ? Array.from({ length: 24 }, (_, h) => num(j.hourCounts[h])) : null,
    days, models,
  };
}

/** The own count of `home` for stats.extra: { file, record } (record null when there is none). */
const own = home => ({ file: path.join(home, '.claude', 'stats-cache.json'), record: ownStats(home) });

module.exports = { dir: '.claude', chats, own, ownStats };
