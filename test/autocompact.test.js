'use strict';
// Compaction: how a compacted conversation is shown (one conversation, the summary folded), and
// the compaction of idle sessions before their prompt cache expires.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAutoCompact, decide, LEAD_MIN_MS, LEAD_MAX_MS, MIN_TOKENS } = require('../src/server/autocompact');
const { loadTranscript } = require('../src/server/providers/claude/transcripts');
const { createTurnParser, compactDivider } = require('../src/server/providers/claude/stream');

const SUMMARY = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n<system-reminder>\ninternal\n</system-reminder>\n\n1. The user asked for X.';

test('a compaction is a divider and a folded summary, not a message from the user', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-compact-')), 's.jsonl');
  fs.writeFileSync(file, [
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'b1', compactMetadata: { trigger: 'auto', preTokens: 966883, postTokens: 29229 } },
    { type: 'user', uuid: 's1', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: SUMMARY } },
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'carrying on' }] } },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');
  const out = loadTranscript(file);
  assert.deepStrictEqual(out.map(m => m.type), ['user', 'divider', 'compact', 'assistant']);
  assert.match(out[1].text, /^Conversation compacted automatically . 967k to 29k tokens$/);
  assert.strictEqual(out[2].uuid, 's1');
  assert.match(out[2].text, /^This session is being continued/); assert.match(out[2].text, /The user asked for X\.$/);
  assert.doesNotMatch(out[2].text, /system-reminder|internal/);
  // A boundary without numbers (older CLIs), and one the user asked for.
  assert.strictEqual(compactDivider(null).text, 'Conversation compacted');
  assert.match(compactDivider({ trigger: 'manual', pre_tokens: 120000 }).text, /^Conversation compacted . 120k tokens$/);
  // The same in a running turn's stream, flagged or not.
  const parse = createTurnParser();
  assert.match(parse(JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 50000 } })).events[0].text, /50k tokens/);
  for (const ev of [{ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'Summary: X' } }, { type: 'user', message: { role: 'user', content: [{ type: 'text', text: SUMMARY }] } }]) {
    assert.deepStrictEqual(parse(JSON.stringify(ev)).events.map(e => e.type), ['compact']);
  }
});

test('when to compact: inside the lead time, with a long-lived cache and enough context', () => {
  const now = 1e12, hour = 3600e3, lead = 3 * 60e3;
  const meta = (left, o = {}) => ({ lastApiAt: now - (hour - left), cacheTtlMs: hour, contextTokens: 200000, ...o });
  assert.strictEqual(decide(meta(10 * 60e3), lead, now), 'wait');
  assert.strictEqual(decide(meta(lead - 1000), lead, now), 'now');
  assert.strictEqual(decide(meta(5000), lead, now), 'never');               // too late to get the request out
  assert.strictEqual(decide(meta(-1000), lead, now), 'never');              // expired
  assert.strictEqual(decide({ lastApiAt: now - 60e3, cacheTtlMs: 300e3, contextTokens: 200000 }, lead, now), 'never'); // a five-minute cache
  assert.strictEqual(decide(meta(60e3, { contextTokens: MIN_TOKENS - 1 }), lead, now), 'never');
  assert.strictEqual(decide(meta(60e3, { cacheTtlMs: null }), lead, now), 'never');
  assert.strictEqual(decide(null, lead, now), 'never');
});

test('an idle session is compacted once per reply, with its last turn\'s options', async () => {
  let now = 1e12, on = true, isBusy = false;
  const hour = 3600e3, started = [], told = [];
  const meta = { id: 's1', cwd: '/w', lastApiAt: now, cacheTtlMs: hour, contextTokens: 300000 };
  const prov = { id: 'claude', capabilities: { compact: true }, findSession: id => (id === 's1' ? 'h' : null), sessionMeta: () => ({ ...meta }) };
  const plain = { id: 'api', capabilities: {}, findSession: () => 'h', sessionMeta: () => ({ ...meta }) };
  const ac = createAutoCompact({
    enabled: () => on, provider: id => (id === 'claude' ? prov : id === 'api' ? plain : null), busy: () => isBusy,
    start: async (p, body) => { started.push(body); ac.turnStarted('auto-' + started.length, p, body, true); return { runId: 'auto-' + started.length }; },
    started: ev => told.push(ev), now: () => now, random: () => 0.5, // a lead of 3.5 minutes
  });
  const lead = (LEAD_MIN_MS + LEAD_MAX_MS) / 2;
  // A new session's turn: its id is only known when the turn ends.
  ac.turnStarted('r1', prov, { text: 'hi', cwd: '/w', provider: 'claude', model: 'opus[1m]', permissionMode: 'acceptEdits', instructions: { mode: 'set', id: 'x' } });
  ac.turnEnded({ runId: 'r1', sessionId: 's1', cwd: '/w' });
  ac.turnStarted('r2', plain, { text: 'hi', sessionId: 's2' }); ac.turnEnded({ runId: 'r2', sessionId: 's2' }); // a provider that can't compact
  assert.deepStrictEqual(ac.watching(), ['s1']); // so nothing is kept awake for s2, not even until the next tick
  await ac.tick();
  assert.deepStrictEqual([started.length, ac.watching()], [0, ['s1']]);
  now = meta.lastApiAt + hour - lead - 1000; await ac.tick();
  assert.strictEqual(started.length, 0); // not yet
  now = meta.lastApiAt + hour - lead + 1000;
  isBusy = true; await ac.tick(); assert.strictEqual(started.length, 0);   // a reply runs, or a message waits
  on = false; isBusy = false; await ac.tick(); assert.strictEqual(started.length, 0); // turned off
  on = true; await ac.tick();
  assert.deepStrictEqual(started, [{ provider: 'claude', model: 'opus[1m]', permissionMode: 'acceptEdits', sessionId: 's1', cwd: '/w', text: '/compact' }]);
  assert.deepStrictEqual(told, [{ sessionId: 's1', runId: 'auto-1', text: '/compact' }]);
  // The compaction's own end doesn't arm it again; the next real turn does.
  ac.turnEnded({ runId: 'auto-1', sessionId: 's1' });
  meta.lastApiAt = now; now += hour - 60e3; await ac.tick();
  assert.strictEqual(started.length, 1);
  ac.turnStarted('r3', prov, { text: 'more', sessionId: 's1', model: 'sonnet' }); ac.turnEnded({ runId: 'r3', sessionId: 's1', cwd: '/w' });
  meta.lastApiAt = now; now += hour - 60e3; await ac.tick();
  assert.deepStrictEqual(started[1], { model: 'sonnet', sessionId: 's1', cwd: '/w', text: '/compact' });
  // A session whose context is small is left alone.
  ac.turnStarted('r4', prov, { text: 'x', sessionId: 's1' }); ac.turnEnded({ runId: 'r4', sessionId: 's1' });
  meta.contextTokens = 1000; meta.lastApiAt = now; now += hour - 60e3; await ac.tick();
  assert.strictEqual(started.length, 2);
});

// What the desktop shell keeps the machine awake for is watching(): it has to survive a restart
// (an update restarts Prompter inside a session's warm hour), and it has to end.
function watcher(file, o = {}) {
  const hour = 3600e3, state = { now: 1e12, busy: false, started: [] };
  const metas = { s1: { id: 's1', cwd: '/w', lastApiAt: state.now, cacheTtlMs: hour, contextTokens: 300000 } };
  const prov = { id: 'claude', capabilities: { compact: true }, findSession: id => (metas[id] ? id : null), sessionMeta: id => ({ ...metas[id] }) };
  // Providers without `compact` (Gemini CLI today), whatever their sessions report.
  const others = Object.fromEntries(['codex', 'gemini', 'deepseek'].map(id => [id, { id, capabilities: {}, findSession: () => 'h', sessionMeta: () => ({ ...metas.s1 }) }]));
  const ac = createAutoCompact({
    enabled: () => true, provider: id => (id === 'claude' ? prov : others[id] || null), busy: () => state.busy, file,
    start: async (p, body) => { state.started.push(body); const runId = 'auto-' + state.started.length; ac.turnStarted(runId, p, body, true); if (o.onStart) o.onStart(); return { runId }; },
    now: () => state.now, random: () => 0.5, ...(o.skip ? { skip: o.skip } : {}),
  });
  return { ac, state, metas, prov, others, hour, lead: (LEAD_MIN_MS + LEAD_MAX_MS) / 2 };
}
const tmpDirs = [];
const tmpFile = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-autocompact-')); tmpDirs.push(d); return path.join(d, 'autocompact.json'); };
test.after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

test('a warm session is still watched, and compacted with its options, after a restart', async () => {
  const file = tmpFile();
  const a = watcher(file);
  a.ac.turnStarted('r1', a.prov, { text: 'secret prompt', sessionId: 's1', cwd: '/w', model: 'opus[1m]', permissionMode: 'acceptEdits', appendSystemPrompt: 'private' });
  a.ac.turnEnded({ runId: 'r1', sessionId: 's1', cwd: '/w' });
  assert.deepStrictEqual(a.ac.watching(), ['s1']);
  const onDisk = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(onDisk, /secret prompt|private/); // the options, not the conversation
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);

  // Prompter restarts: the session is watched at once (keep-awake holds), then compacted in time.
  const b = watcher(file);
  assert.deepStrictEqual(b.ac.watching(), ['s1']);
  b.state.now = b.metas.s1.lastApiAt + b.hour - b.lead - 1000; await b.ac.tick();
  assert.deepStrictEqual([b.state.started.length, b.ac.watching()], [0, ['s1']]);
  b.state.now += 2000; await b.ac.tick();
  assert.deepStrictEqual(b.state.started, [{ model: 'opus[1m]', permissionMode: 'acceptEdits', sessionId: 's1', cwd: '/w', text: '/compact' }]);
  assert.deepStrictEqual(b.ac.watching(), []);

  // Restarted while the compaction runs: no second one, and its end does not arm the session.
  const c = watcher(file);
  assert.deepStrictEqual(c.ac.watching(), []);
  c.ac.turnEnded({ runId: 'auto-1', sessionId: 's1' });
  await c.ac.tick();
  assert.deepStrictEqual([c.state.started.length, c.ac.watching()], [0, []]);
});

test('a turn that ends after a restart arms its session; a cache that ran out while Prompter was closed does not', async () => {
  const file = tmpFile();
  const a = watcher(file);
  a.ac.turnStarted('r1', a.prov, { text: 'hi', cwd: '/w', model: 'sonnet' }); // a new session, still running at the restart
  const b = watcher(file);
  assert.deepStrictEqual(b.ac.watching(), []);
  b.ac.turnEnded({ runId: 'r1', sessionId: 's1', cwd: '/w' }); // the recovered run ends under its own id
  assert.deepStrictEqual(b.ac.watching(), ['s1']);

  // Closed (or asleep) past the expiry: nothing to gain any more, so nothing to stay awake for.
  const c = watcher(file);
  assert.deepStrictEqual(c.ac.watching(), ['s1']);
  c.state.now = c.metas.s1.lastApiAt + c.hour + 60e3; await c.ac.tick();
  assert.deepStrictEqual([c.state.started.length, c.ac.watching()], [0, []]);
  assert.deepStrictEqual(watcher(file).ac.watching(), []);
});

test('a session that stays busy past its expiry is let go, not watched for good', async () => {
  const w = watcher(null);
  w.ac.turnStarted('r1', w.prov, { text: 'hi', sessionId: 's1' }); w.ac.turnEnded({ runId: 'r1', sessionId: 's1' });
  w.state.busy = true; // open in the Terminal view, say
  w.state.now = w.metas.s1.lastApiAt + w.hour - 60e3; await w.ac.tick();
  assert.deepStrictEqual([w.state.started.length, w.ac.watching()], [0, ['s1']]); // could still free up in time
  w.state.now = w.metas.s1.lastApiAt + w.hour + 1000; await w.ac.tick();
  assert.deepStrictEqual(w.ac.watching(), []);
  w.state.busy = false; await w.ac.tick();
  assert.strictEqual(w.state.started.length, 0);
});

test('providers that cannot compact are never watched, before or after a restart', async () => {
  const file = tmpFile();
  const a = watcher(file);
  for (const id of ['codex', 'gemini', 'deepseek', 'gone']) {
    a.ac.turnStarted('r-' + id, a.others[id] || { id }, { text: 'hi', sessionId: 's-' + id });
    a.ac.turnEnded({ runId: 'r-' + id, sessionId: 's-' + id });
  }
  assert.deepStrictEqual(a.ac.watching(), []);
  assert.deepStrictEqual(watcher(file).ac.watching(), []);
  // A saved file that is damaged, or names a provider that has since been turned off, is harmless.
  fs.writeFileSync(file, JSON.stringify({ sessions: { s9: { providerId: 'gone', opts: {} }, bad: 7, s1: { providerId: 'claude', opts: 'x' } }, runs: [] }));
  const b = watcher(file);
  await b.ac.tick();
  assert.deepStrictEqual(b.ac.watching(), ['s1']);
  fs.writeFileSync(file, '{not json');
  assert.deepStrictEqual(watcher(file).ac.watching(), []);
});

test('a subchat (an agent started with agent_run) is done when it answers: never compacted', async () => {
  const file = tmpFile(), subs = new Set(['s1']), seen = [];
  const a = watcher(file, { skip: (sid, runId) => { seen.push([sid, runId]); return subs.has(sid); } });
  a.ac.turnStarted('r1', a.prov, { text: 'review this', sessionId: 's1', cwd: '/w' });
  a.ac.turnEnded({ runId: 'r1', sessionId: 's1' });
  // Asked with the run id too: a new subchat's parent is known by its running first turn.
  assert.deepStrictEqual(seen[0], ['s1', 'r1']);
  assert.deepStrictEqual(a.ac.watching(), []);
  a.state.now += a.hour - a.lead / 2;
  await a.ac.tick();
  assert.deepStrictEqual(a.state.started, []);
  // One saved before it was known to be a subchat (an older Prompter) is let go at the next tick.
  fs.writeFileSync(file, JSON.stringify({ sessions: { s1: { providerId: 'claude', opts: {} } }, runs: {} }));
  const b = watcher(file, { skip: sid => subs.has(sid) });
  assert.deepStrictEqual(b.ac.watching(), ['s1']);
  await b.ac.tick();
  assert.deepStrictEqual(b.ac.watching(), []);
  assert.deepStrictEqual(b.state.started, []);
  // A chat of its own is still compacted as before.
  subs.clear();
  const c = watcher(tmpFile(), { skip: sid => subs.has(sid) });
  c.ac.turnStarted('r2', c.prov, { text: 'hi', sessionId: 's1', cwd: '/w' });
  c.ac.turnEnded({ runId: 'r2', sessionId: 's1' });
  assert.deepStrictEqual(c.ac.watching(), ['s1']);
});
