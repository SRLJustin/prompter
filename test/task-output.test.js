'use strict';
// src/server/taskOutput.js: a running shell command's output, followed from the CLI's task file.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTaskTails } = require('../src/server/taskOutput');
const { claudeTaskFile } = require('../src/server/providers/claude/taskFile');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-taskout-'));

test('claudeTaskFile: finds <root>/<slug>/<session>/tasks/<task>.output, rejects odd ids', () => {
  const root = tmp(), f = path.join(root, '-Users-me-proj', 'sess-1', 'tasks', 'b9tr24ya6.output');
  fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x');
  assert.strictEqual(claudeTaskFile('sess-1', 'b9tr24ya6', [root]), f);
  assert.strictEqual(claudeTaskFile('sess-2', 'b9tr24ya6', [root]), null);
  assert.strictEqual(claudeTaskFile('sess-1', '../tasks/b9tr24ya6', [root]), null);
  assert.strictEqual(claudeTaskFile('../x', 'b9tr24ya6', [root]), null);
});

test('createTaskTails: sends what a running command printed, its tail when long, stops at its end', () => {
  const dir = tmp(), file = path.join(dir, 't1.output'), sent = [], run = { sessionId: 's' };
  const tails = createTaskTails({ locate: (r, id) => (id === 't1' && fs.existsSync(file) ? file : null), send: (r, ev) => sent.push(ev), pollMs: 1e9 });
  // Not a shell command, or one without its tool call: not followed.
  tails.onEvent(run, { type: 'task', id: 'a1', status: 'started', kind: 'local_agent', tool: 'toolu_a' });
  tails.onEvent(run, { type: 'task', id: 't1', status: 'started', kind: 'local_bash', tool: 'toolu_1' });
  tails.poll(); // no file yet
  assert.deepStrictEqual(sent, []);
  fs.writeFileSync(file, 'line1\n');
  tails.poll();
  assert.deepStrictEqual(sent.pop(), { type: 'tooloutput', tool: 'toolu_1', task: 't1', text: 'line1\n', cut: false });
  tails.poll(); // nothing new: nothing sent
  assert.strictEqual(sent.length, 0);
  fs.appendFileSync(file, 'line2\n');
  tails.poll();
  assert.strictEqual(sent.pop().text, 'line1\nline2\n');
  // A window that opens the run now gets the output so far.
  assert.deepStrictEqual(tails.snapshot(run).map(e => e.text), ['line1\nline2\n']);
  // While a recovered run's output is read again, files are left alone.
  fs.appendFileSync(file, 'x'.repeat(40000));
  run.replaying = true; tails.poll(); assert.strictEqual(sent.length, 0); run.replaying = false;
  tails.poll();
  const big = sent.pop();
  assert.ok(big.cut && big.text.length === 16000 && /^x+$/.test(big.text));
  tails.onEvent(run, { type: 'task', id: 't1', status: 'completed', tool: 'toolu_1' });
  fs.appendFileSync(file, 'more');
  tails.poll();
  assert.strictEqual(sent.length, 0);
  assert.deepStrictEqual(tails.snapshot(run), []);
});

test('createTaskTails: a parser\'s own appended output (Prompter\'s agent), kept until the step\'s result', () => {
  const sent = [], run = {};
  const tails = createTaskTails({ locate: () => null, send: (r, ev) => sent.push(ev), pollMs: 1e9 });
  tails.onOutput(run, { type: 'tooloutput', tool: 'call_1', append: 'a\n' });
  tails.onOutput(run, { type: 'tooloutput', tool: 'call_1', append: 'b\n' });
  tails.onOutput(run, { type: 'tooloutput', tool: 'call_1', append: '' }); // nothing new: nothing sent
  assert.deepStrictEqual(sent.map(e => e.text), ['a\n', 'a\nb\n']);
  assert.deepStrictEqual(tails.snapshot(run), [{ type: 'tooloutput', tool: 'call_1', text: 'a\nb\n', cut: false }]);
  tails.onOutput(run, { type: 'tooloutput', tool: 'call_1', append: 'y'.repeat(20000) });
  const last = sent.pop(); assert.ok(last.cut && last.text.length === 16000);
  tails.onEvent(run, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'done' }] } });
  assert.deepStrictEqual(tails.snapshot(run), []);
});

test('agent tools: Bash reports output while the command runs, before its result', { skip: process.platform === 'win32' }, async () => {
  const { createTools } = require('../src/server/agent/tools');
  const cwd = tmp(), parts = [], at = [];
  const tools = createTools({ cwd, mode: 'bypassPermissions', addDirs: [], deny: [], shell: true });
  const t0 = Date.now();
  const r = await tools.run('Bash', { command: 'echo one; sleep 1; echo two' }, { onOutput: s => { parts.push(s); at.push(Date.now() - t0); } });
  assert.strictEqual(r.text, 'one\ntwo');
  assert.strictEqual(parts.join(''), 'one\n'); // "two" came with the end, as the result
  assert.ok(at[0] < 900, `first output after ${at[0]}ms`);
});
