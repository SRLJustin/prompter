'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// The price table comes from the CLI's global config; point the CLI's config dir at a temp folder first.
const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-costs-'));
process.env.CLAUDE_CONFIG_DIR = cfg;
fs.writeFileSync(path.join(cfg, '.claude.json'), JSON.stringify({ additionalModelCostsCache: { m: { inputTokens: 1, outputTokens: 10, promptCacheWriteTokens: 1, promptCacheReadTokens: 0.1 } } }));
const { sessionCost } = require('../src/server/providers/claude/costs');

const reply = (id, inp, out) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-01T10:00:00Z', message: { id, model: 'm', usage: { input_tokens: inp, output_tokens: out } } });

test('session cost counts the chat, its subagents and its workflow agents, each on its own', () => {
  const file = path.join(cfg, 's.jsonl'), sub = path.join(cfg, 's', 'subagents'), run = path.join(sub, 'workflows', 'wf_1');
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(file, [reply('a', 1e6, 0), reply('a', 1e6, 0)].join('\n'));
  fs.writeFileSync(path.join(sub, 'agent-x.jsonl'), reply('b', 0, 1e6));
  fs.writeFileSync(path.join(run, 'agent-y.jsonl'), reply('c', 2e6, 0));
  fs.writeFileSync(path.join(run, 'agent-z.jsonl'), reply('d', 0, 1e5));
  const c = sessionCost(file);
  assert.strictEqual(c.total, 1 + 10 + 2 + 1);
  assert.strictEqual(c.parts.main.replies, 1);
  assert.deepStrictEqual([c.parts.subagents.files, c.parts.subagents.usd, c.parts.subagents.out], [1, 10, 1e6]);
  assert.deepStrictEqual([c.parts.workflows.files, c.parts.workflows.runs, c.parts.workflows.usd, c.parts.workflows.inp], [2, 1, 3, 2e6]);
  assert.strictEqual(c.byModel.m.replies, 4);
});
