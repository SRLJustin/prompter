'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStats, sweep, dayOf } = require('../src/server/stats');

const by = (usd, replies, inp, out, cr = 0, cw = 0) => ({ usd, replies, inp, out, cr, cw });

test('stats: a chat is counted by difference, and the totals survive a restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pstats-'));
  let t = Date.parse('2026-12-03T10:00:00');
  const s = createStats({ dataDir: dir, now: () => t });
  assert.strictEqual(s.record('venice', 'a', { m1: by(0.5, 2, 100, 20, 1000) }), true);
  assert.strictEqual(s.record('venice', 'a', { m1: by(0.5, 2, 100, 20, 1000) }), false); // nothing new
  t += 864e5;
  s.record('venice', 'a', { m1: by(0.75, 3, 150, 30, 1500), m2: by(0.1, 1, 10, 5) });
  s.record('claude', 'b', { opus: by(2, 4, 400, 80, 0, 50) });
  s.turn('claude', 90500); s.turn('claude', 30000);
  let sum = s.summary({ claude: 'Claude Code' });
  assert.strictEqual(Math.round(sum.total.usd * 100), 285);
  assert.deepStrictEqual([sum.total.replies, sum.total.input, sum.total.output, sum.total.cacheRead, sum.total.cacheWrite], [8, 560, 115, 1500, 50]);
  assert.deepStrictEqual(sum.days.map(d => [d.day, Math.round(d.usd * 100)]), [['2026-12-03', 50], ['2026-12-04', 235]]);
  assert.deepStrictEqual(sum.models.map(m => [m.providerName, m.model, m.replies]), [['Claude Code', 'opus', 4], ['venice', 'm1', 3], ['venice', 'm2', 1]]);
  assert.deepStrictEqual([sum.turns, sum.seconds, sum.chats], [2, 121, 2]);
  // A transcript that got shorter takes nothing back, and what follows counts from where it was.
  assert.strictEqual(s.record('venice', 'a', { m1: by(0.1, 1, 10, 5) }), false);
  s.flush();
  const again = createStats({ dataDir: dir, now: () => t });
  sum = again.summary();
  assert.strictEqual(Math.round(sum.total.usd * 100), 285);
  // A deleted chat keeps its figures.
  again.forget('venice', () => true);
  assert.strictEqual(again.summary().chats, 1);
  assert.strictEqual(Math.round(again.summary().total.usd * 100), 285);
  assert.ok(fs.statSync(path.join(dir, 'stats.json')).size < 700); // counters, not a log
});

test('stats: every day is kept, and a chat is dated by the day of each reply', () => {
  let t = Date.parse('2026-12-03T10:00:00');
  const s = createStats({ now: () => t });
  s.record('p', 'a', { m: by(3, 3, 3, 3) }, { byDay: { '2026-01-10': { m: by(1, 1, 1, 1) }, '2026-01-11': { m: by(2, 2, 2, 2) } } });
  s.record('p', 'b', { m: by(4, 1, 1, 1) }); // no days known: the day it is counted
  let sum = s.summary();
  assert.deepStrictEqual(sum.days.map(d => [d.day, d.usd]), [['2026-01-10', 1], ['2026-01-11', 2], ['2026-12-03', 4]]);
  assert.deepStrictEqual(sum.days[0].models.map(m => [m.provider, m.model, m.replies]), [['p', 'm', 1]]);
  // counted again with one more reply on a later day: only that is added
  assert.strictEqual(s.record('p', 'a', { m: by(8, 4, 4, 4) }, { byDay: { '2026-01-10': { m: by(1, 1, 1, 1) }, '2026-01-11': { m: by(2, 2, 2, 2) }, '2026-01-12': { m: by(5, 1, 1, 1) } } }), true);
  sum = s.summary();
  assert.strictEqual(sum.total.usd, 12);
  assert.deepStrictEqual([sum.models[0].first, sum.models[0].last], ['2026-01-10', '2026-12-03']);
  // taken out again, with its figures
  assert.strictEqual(s.drop('p', id => id === 'a'), 1);
  assert.deepStrictEqual(s.summary().days.map(d => [d.day, d.usd]), [['2026-12-03', 4]]);
});

test('stats: chats and a CLI\'s own count from another user folder, through its provider\'s source', async () => {
  const im = require('../src/server/statsImport');
  const claudeSource = require('../src/server/providers/claude/statsSource');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pstats-home-'));
  try {
    const id = '11111111-2222-3333-4444-555555555555';
    fs.mkdirSync(path.join(home, '.claude', 'projects', 'proj'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'projects', 'proj', id + '.jsonl'), '{}\n');
    fs.writeFileSync(path.join(home, '.claude', 'stats-cache.json'), JSON.stringify({ lastComputedDate: '2026-11-19', firstSessionDate: '2026-06-02T06:18:24.972Z', totalSessions: 9, totalMessages: 90,
      dailyActivity: [{ date: '2026-06-02', messageCount: 40, sessionCount: 2, toolCallCount: 7 }], dailyModelTokens: [{ date: '2026-06-02', tokensByModel: { 'm-1': 1234 } }], modelUsage: { 'm-1': { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 } } }));
    const s = createStats({});
    const sources = { claude: { ...claudeSource, read: () => ({ byModel: { m: by(2, 1, 5, 5) }, byDay: { '2026-10-30': { m: by(2, 1, 5, 5) } } }) } };
    assert.deepStrictEqual(claudeSource.chats(home).map(c => c.id), [id]);
    const run = () => im.sweepHomes({ stats: s, homes: [home], sources, pause: async () => {} });
    assert.strictEqual(await run(), 1);
    assert.strictEqual(await run(), 0); // unchanged: not read again
    const sum = s.summary();
    assert.deepStrictEqual(sum.days.map(d => [d.day, d.usd]), [['2026-10-30', 2]]);
    assert.strictEqual(sum.otherChats, 1);
    assert.deepStrictEqual(sum.extra[0].days['2026-06-02'], [40, 2, 7, { 'm-1': 1234 }]);
    assert.deepStrictEqual(sum.extra[0].models['m-1'], [1, 2, 3, 4]);
    assert.deepStrictEqual([sum.extra[0].kind, sum.extra[0].provider], ['own-count', 'claude']);
    // a provider without an own count, and one whose folder is not there
    assert.strictEqual(await im.sweepHomes({ stats: createStats({}), homes: [home], sources: { codex: { ...require('../src/server/providers/codex/statsSource'), read: () => null } }, pause: async () => {} }), 0);
    // the local sweep leaves chats of other folders alone
    await sweep(s, () => [{ id: 'claude', listSessions: () => [{ id: 'x', mtime: 1 }], findSession: () => null, sessionCost: () => null }], { pause: async () => {} });
    assert.strictEqual(s.summary().otherChats, 1);
    // a chat this user has too is counted there, not twice
    const s2 = createStats({});
    assert.strictEqual(await im.sweepHomes({ stats: s2, homes: [home], sources, local: () => true, pause: async () => {} }), 0);
    // Turning other folders off keeps this user's own count (read on every platform).
    s.extra('/me/.claude/stats-cache.json', { kind: 'own-count', provider: 'claude', days: {}, models: {} });
    im.dropHomes(s, ['claude'], { keep: ['/me/.claude/stats-cache.json'] });
    assert.deepStrictEqual([s.summary().days.length, s.summary().extra.map(x => x.file)], [0, ['/me/.claude/stats-cache.json']]);
    im.dropHomes(s, ['claude']);
    assert.deepStrictEqual([s.summary().days.length, s.summary().extra.length], [0, 0]);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('stats: plan percent adds up over windows', () => {
  const s = createStats({});
  const w = (percent, resetsAt) => [{ label: 'Weekly', percent, resetsAt }, { label: 'Balance', amount: 3 }];
  s.percent('claude', w(10, 1000000)); s.percent('claude', w(40, 1000030)); s.percent('claude', w(40, 1000000));
  s.percent('claude', w(5, 1000000 + 7 * 86400)); // next week
  s.percent('claude', w(25, 1000000 + 7 * 86400));
  assert.deepStrictEqual(s.summary().limits.map(l => [l.label, l.percent, l.windows, l.current]), [['Weekly', 65, 2, 25]]);
});

test('stats: the sweep counts changed chats once and forgets only chats that are gone', async () => {
  const s = createStats({});
  const cost = { a: { m: by(1, 1, 10, 1) }, b: { m: by(2, 1, 10, 1) } };
  let list = [{ id: 'a', mtime: 5 }, { id: 'b', mtime: 6 }], reads = 0;
  const p = { id: 'p', listSessions: () => list, findSession: id => (cost[id] ? id : null), sessionCost: id => { reads++; return { byModel: cost[id] }; } };
  assert.strictEqual(await sweep(s, () => [p]), 2);
  assert.strictEqual(await sweep(s, () => [p]), 0);
  assert.strictEqual(reads, 2); // unchanged chats are not read again
  cost.a = { m: by(1.5, 2, 20, 2) }; list = [{ id: 'a', mtime: 9 }]; // b is not listed, but still exists
  assert.strictEqual(await sweep(s, () => [p]), 1);
  assert.strictEqual(s.summary().chats, 2);
  delete cost.b;
  await sweep(s, () => [p]);
  assert.strictEqual(s.summary().chats, 1);
  assert.strictEqual(s.summary().total.usd, 3.5);
  assert.strictEqual(typeof dayOf(0), 'string');
});

test('codex and gemini sessions are counted by their tokens', async () => {
  const { usageByModel: codex } = require('../src/server/providers/codex/sessions');
  const { usageByModel: gemini } = require('../src/server/providers/gemini/sessions');
  const tc = (input, cached, output) => ({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } } });
  const c = codex([
    { type: 'turn_context', payload: { model: 'gpt-a' } },
    { type: 'event_msg', payload: { type: 'token_count', info: null } },
    tc(1000, 200, 50), tc(1000, 200, 50), // the same total twice counts once
    { type: 'turn_context', payload: { model: 'gpt-b' } },
    tc(3000, 1200, 80),
  ]);
  assert.deepStrictEqual(c['gpt-a'], { usd: 0, replies: 1, inp: 800, out: 50, cr: 200, cw: 0, priced: false });
  assert.deepStrictEqual(c['gpt-b'], { usd: 0, replies: 1, inp: 1000, out: 30, cr: 1000, cw: 0, priced: false });
  const g = gemini([
    { type: 'user', content: 'hi' },
    { type: 'gemini', model: 'gem-1', tokens: { input: 500, cached: 100, output: 20 } },
    { type: 'gemini', model: 'gem-1', tokens: { input: 700, cached: 500, output: 10 } },
    { type: 'gemini', model: 'gem-1' },
  ]);
  assert.deepStrictEqual(g['gem-1'], { usd: 0, replies: 2, inp: 600, out: 30, cr: 600, cw: 0, priced: false });
  // a provider without prices is swept through sessionStats (sessionUsage is the context answer, never the stats)
  const { createStats, sweep } = require('../src/server/stats');
  const stats = createStats({});
  const prov = { id: 'codex', listSessions: () => [{ id: 's1', mtime: 5 }], findSession: () => 'h', sessionStats: () => ({ byModel: c }) };
  assert.strictEqual(await sweep(stats, () => [prov], { pause: async () => {} }), 1);
  assert.strictEqual(await sweep(createStats({}), () => [{ ...prov, sessionStats: undefined, sessionUsage: () => ({ byModel: c }) }], { pause: async () => {} }), 0);
});

test('stats: days only a CLI\'s own count has are added as estimates, at its provider\'s prices', () => {
  const { withOwnCounts } = require('../src/server/statsImport');
  const s = createStats({});
  s.record('claude', 'a', { m: by(5, 2, 10, 10) }, { byDay: { '2026-10-23': { m: by(5, 2, 10, 10) } } });
  s.extra('f', { kind: 'own-count', provider: 'claude', home: '/h', models: { m: [100, 100, 700, 100] },
    days: { '2026-06-02': [40, 2, 7, {}], '2026-08-01': [50, 3, 9, { m: 2000 }], '2026-10-23': [9, 1, 1, { m: 999 }], '2026-11-01': [9, 1, 1, { m: 999 }] } });
  // Another provider's price list is not used for it.
  const sum = withOwnCounts(s.summary({ claude: 'Claude Code' }), { claude: { m: { inputTokens: 10, outputTokens: 50, promptCacheWriteTokens: 20, promptCacheReadTokens: 1 } }, other: { m: { inputTokens: 999, outputTokens: 999 } } });
  // only days before the first day counted from chats; the per-token price is the all-time blend
  assert.deepStrictEqual(sum.days.map(d => [d.day, !!d.est]), [['2026-06-02', true], ['2026-08-01', true], ['2026-10-23', false]]);
  const d = sum.days[1], perToken = (100 * 10 + 100 * 50 + 100 * 20 + 700 * 1) / 1e6 / 1000;
  assert.deepStrictEqual([d.tokens, d.input, d.output, d.cacheRead, d.cacheWrite, d.messages], [2000, 200, 200, 1400, 200, 50]);
  assert.ok(Math.abs(d.usd - 2000 * perToken) < 1e-12);
  assert.deepStrictEqual([sum.estimated.days, sum.estimated.tokens, sum.estimated.from, sum.estimated.to], [2, 2000, '2026-06-02', '2026-08-01']);
  assert.ok(Math.abs(sum.total.usd - (5 + 2000 * perToken)) < 1e-9);
  assert.strictEqual(sum.models[0].first, '2026-08-01');
});

test('stats: days with only a message count share what the all-time totals hold beyond the other days', () => {
  const { withOwnCounts } = require('../src/server/statsImport');
  const s = createStats({});
  s.record('claude', 'a', { m: by(5, 2, 10, 10) }, { byDay: { '2026-10-23': { m: by(5, 2, 10, 10) } } });
  // 'claude-stats-cache' is the kind a stats file from before 'own-count' holds.
  s.extra('f', { kind: 'claude-stats-cache', provider: 'claude', home: '/h', models: { m: [100, 100, 700, 100], n: [0, 0, 400, 0] },
    days: { '2026-06-02': [30, 2, 7, {}], '2026-06-03': [10, 1, 1, {}], '2026-08-01': [50, 3, 9, { m: 600 }], '2026-11-01': [9, 1, 1, { n: 400 }] } });
  const sum = withOwnCounts(s.summary({ claude: 'Claude Code' }), {});
  // m: 1000 all-time, 600 on a day of its own, so 400 for the two bare days, 3 to 1; n has nothing left
  assert.deepStrictEqual(sum.days.map(d => [d.day, d.tokens, !!d.spread]), [['2026-06-02', 300, true], ['2026-06-03', 100, true], ['2026-08-01', 600, false], ['2026-10-23', sum.days[3].tokens, false]]);
  assert.deepStrictEqual(sum.days[0].models.map(m => [m.model, m.cacheRead]), [['m', 210]]);
  assert.strictEqual(sum.estimated.tokens, 1000);
});

test('a stats file from before workflow agents were counted gets its chats counted again', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-stats-r-'));
  fs.writeFileSync(path.join(dir, 'stats.json'), JSON.stringify({ v: 2, since: 1, d: {}, m: {}, s: { 'claude\tx': [5, {}, {}] }, t: {}, p: {}, x: {} }));
  const s = createStats({ dataDir: dir });
  assert.strictEqual(s.counted('claude', 'x', 5), false);
  s.flush();
  assert.strictEqual(createStats({ dataDir: dir }).counted('claude', 'x', 0), true); // revision kept: not reset again
});
