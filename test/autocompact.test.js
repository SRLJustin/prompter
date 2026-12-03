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
  assert.match(out[1].text, /^Conversation compacted \(the context was full\) . 967k to 29k tokens$/);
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
  assert.deepStrictEqual(ac.watching(), ['s1', 's2']);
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
