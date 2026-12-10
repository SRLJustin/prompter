'use strict';
// Plan calibration against a throwaway CLAUDE_CONFIG_DIR (set before the modules load).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-plan-'));
process.env.CLAUDE_CONFIG_DIR = dir;
// $1 per million input tokens for both families keeps the arithmetic obvious.
const price = { inputTokens: 1, outputTokens: 0, promptCacheWriteTokens: 0, promptCacheReadTokens: 0 };
fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ additionalModelCostsCache: { 'claude-fable-5': price, 'claude-opus-4-5': price } }));
const proj = path.join(dir, 'projects', 'p');
fs.mkdirSync(proj, { recursive: true });
const start = Date.now() - 3600e3; // files written now are newer than the window start
const reply = (id, model, mtok, at) => JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), message: { id, model, usage: { input_tokens: mtok * 1e6 } } });
fs.writeFileSync(path.join(proj, 'a.jsonl'), [
  reply('old', 'claude-opus-4-5', 100, start - 1000), // before the window: ignored
  reply('m1', 'claude-fable-5', 6, start + 1000),
  reply('m2', 'claude-opus-4-5', 30, start + 2000),
].join('\n') + '\n');
// A fork copies m1 into a new transcript; it must count once.
fs.writeFileSync(path.join(proj, 'b.jsonl'), reply('m1', 'claude-fable-5', 6, start + 1000) + '\n');

const { spendSince, spendSinceAsync, calibrate } = require('../src/server/providers/claude/plan');
const { fromGetUsage, scopeFamily } = require('../src/server/providers/claude/limits');

// First, so the transcripts are really read here (the sync reader below then finds them indexed).
test('spend since window start, read without blocking: the same figures', async () => {
  const sp = await spendSinceAsync(start);
  assert.strictEqual(sp.total, 36);
  assert.deepStrictEqual(sp.byFam, { fable: 6, opus: 30 });
});

test('spend since window start counts each reply once, by family', () => {
  const sp = spendSince(start);
  assert.strictEqual(sp.total, 36);
  assert.deepStrictEqual(sp.byFam, { fable: 6, opus: 30 });
});

test('calibration: scoped windows use their family, under 3% stays uncalibrated', () => {
  const resets = new Date(start + 7 * 86400e3).toISOString();
  const limits = calibrate(fromGetUsage({ limits: [
    { kind: 'weekly_all', group: 'weekly', percent: 12, resets_at: resets },
    { kind: 'weekly_scoped', group: 'weekly', percent: 3, resets_at: resets, scope: { model: { display_name: 'Fable' } } },
    { kind: 'five_hour', group: 'session', percent: 2, resets_at: new Date(start + 5 * 3600e3).toISOString() },
  ] }));
  assert.strictEqual(limits[0].usdPerPercent, 3);  // $36 / 12%
  assert.strictEqual(limits[1].usdPerPercent, 2);  // $6 of Fable / 3%
  assert.strictEqual(limits[2].usdPerPercent, null);
});

test('scope family comes from display names and ids alike', () => {
  assert.strictEqual(scopeFamily('Fable'), 'fable');
  assert.strictEqual(scopeFamily('Opus 4.5'), 'opus');
  assert.strictEqual(scopeFamily('claude-fable-5'), 'fable');
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
