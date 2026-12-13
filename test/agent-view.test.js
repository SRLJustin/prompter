'use strict';
// What a subagent's row says about it (PAgent in src/web/helpers.js): how it is, the step it is
// in, what it has done. All of it from the feed of its messages and tool calls and their times.
const test = require('node:test');
const assert = require('node:assert');
const { PAgent } = require('../src/web/helpers');

const T0 = Date.parse('2026-12-13T03:00:00.000Z'), MIN = 60e3, DOT = String.fromCharCode(0xB7);
const use = (id, name, input) => ({ type: 'tool_use', id, name, input: input || {} });
// A feed and its figures, built the way the window does it: add(item), done(id, error, text, at).
function agent() {
  const feed = [], st = PAgent.newStats();
  const add = it => { if (it.mid) PAgent.cutOpen(feed, it.mid); PAgent.note(st, it); feed.push(it); return it; };
  const VERB = { Bash: 'Ran', Read: 'Read', Edit: 'Edited', Write: 'Wrote', Grep: 'Searched' }; // toolInfo's, in app.js
  const tool = (id, name, input, at, mid) => add(PAgent.toolItem(use(id, name, input), { verb: VERB[name] || name, arg: '' }, at, mid || 'm' + id));
  const text = (t, at, extra) => add({ k: 'text', text: t, at, mid: 'mt' + at, ...extra });
  const done = (id, isError, out, at) => PAgent.result(st, feed.find(x => x.id === id), isError, out, at);
  return { feed, st, tool, text, done };
}

test('times: a step counts in seconds, an age is coarser', () => {
  assert.deepStrictEqual([0, 45e3, 60e3, 372e3, 3600e3, 3960e3].map(PAgent.elapsed), ['0s', '45s', '1 min', '6 min 12s', '1 h 0 min', '1 h 6 min']);
  assert.deepStrictEqual([2e3, 40e3, 372e3, 3960e3].map(PAgent.ago), ['just now', '40s ago', '6 min ago', '1 h 6 min ago']);
});

test('a command in plain words, never the cut-off command', () => {
  const p = PAgent.program;
  assert.strictEqual(p('cd /tmp/ctr_q3; until [ $(cat fjad-*.log | grep -c done) -ge 6 ]; do sleep 20; done; tail -3 x.log'), 'a polling loop');
  assert.strictEqual(p('for s in "1280 720" "940 600"; do node shot.js $s; done'), 'a shell loop');
  assert.strictEqual(p('cd /mnt/e/x && git diff --stat; git status'), 'git diff');
  assert.strictEqual(p('npm run check'), 'npm run check');
  assert.strictEqual(p('gh run watch 123 --exit-status'), 'gh run watch');
  assert.strictEqual(p('FOO=1 timeout 60 node --test test/helpers.test.js'), 'node helpers.test.js');
  assert.strictEqual(p('/usr/bin/grep -n "x" file'), 'grep');
  assert.strictEqual(p('sleep 30'), 'sleep');
  assert.strictEqual(p(''), 'a command');
});

test('a tool call becomes a row: its kind, the whole command, the file', () => {
  const b = PAgent.toolItem(use('t1', 'Bash', { command: 'cd /p && git status', description: 'Show the tree\nmore' }), { verb: 'Ran', arg: 'Show the tree' }, T0, 'm1');
  assert.deepStrictEqual([b.kind, b.cmd, b.desc, b.state, b.at, b.mid], ['cmd', 'cd /p && git status', 'Show the tree', 'run', T0, 'm1']);
  const e = PAgent.toolItem(use('t2', 'Edit', { file_path: '/p/src/app.css' }), { verb: 'Edited', arg: 'src/app.css' }, T0);
  assert.deepStrictEqual([e.kind, e.file, PAgent.words(e, true), PAgent.words(e, false)], ['edit', '/p/src/app.css', 'Editing app.css', 'Edited app.css']);
  assert.strictEqual(PAgent.words(b, true), 'Show the tree');
  assert.strictEqual(PAgent.words(PAgent.toolItem(use('t3', 'Bash', { command: 'git push' }), { verb: 'Ran', arg: 'git push' }, T0), true), 'Running git push');
  assert.deepStrictEqual(['Grep', 'WebFetch', 'Agent', 'mcp__prompter__agent_run', 'mcp__x__y', 'Read'].map(PAgent.kindOf), ['search', 'web', 'agent', 'agent', 'other', 'read']);
});

test('state: working, then waiting on a long command, with a quiet cue when it runs very long', () => {
  const a = agent(), task = { at: T0, last: T0, done: null };
  a.text('First I check the diff.', T0 + 1e3);
  a.tool('c1', 'Bash', { command: 'until [ -f done ]; do sleep 20; done' }, T0 + 2e3);
  let s = PAgent.state(task, a.feed, a.st, T0 + 12e3);
  assert.deepStrictEqual([s.key, s.quiet, s.step.id, s.stepMs, s.idleMs], ['working', false, 'c1', 10e3, 10e3]);
  assert.strictEqual(PAgent.nowLine(s), 'Running a polling loop for 10s');
  s = PAgent.state(task, a.feed, a.st, T0 + 2e3 + 6 * MIN + 12e3);
  assert.deepStrictEqual([s.key, s.label, s.quiet], ['waiting', 'Waiting on a command', false]);
  assert.strictEqual(PAgent.nowLine(s), 'Waiting on a command for 6 min 12s (a polling loop)');
  s = PAgent.state(task, a.feed, a.st, T0 + 2e3 + 20 * MIN);
  assert.deepStrictEqual([s.key, s.quiet], ['waiting', true]);
  // Its result: at work again, and the time of the result is the last sign of life.
  a.done('c1', false, 'ok', T0 + 21 * MIN);
  s = PAgent.state(task, a.feed, a.st, T0 + 21 * MIN + 4e3);
  assert.deepStrictEqual([s.key, s.step, s.idleMs, PAgent.nowLine(s)], ['working', null, 4e3, 'Thinking']);
  assert.strictEqual(a.feed[1].end - a.feed[1].at, 21 * MIN - 2e3);
});

test('state: a command with a description says what it waits for; other open calls are counted', () => {
  const a = agent(), task = { at: T0 };
  a.tool('c1', 'Bash', { command: 'npm test', description: 'Run the tests' }, T0, 'm1');
  a.tool('r1', 'Read', { file_path: '/p/a.js' }, T0, 'm1');
  const s = PAgent.state(task, a.feed, a.st, T0 + 90e3);
  assert.strictEqual(PAgent.nowLine(s), 'Waiting on a command for 1 min 30s: Run the tests, and 1 more');
});

test('state: nothing heard for long is quiet, never failed; a progress report counts as a sign of life', () => {
  const a = agent();
  a.tool('r1', 'Read', { file_path: '/p/a.js' }, T0); a.done('r1', false, '', T0 + 1e3);
  let s = PAgent.state({ at: T0 }, a.feed, a.st, T0 + 1e3 + 20 * MIN);
  assert.deepStrictEqual([s.key, s.quiet, PAgent.nowLine(s)], ['quiet', true, 'Quiet for 20 min']);
  s = PAgent.state({ at: T0, last: T0 + 20 * MIN }, a.feed, a.st, T0 + 1e3 + 20 * MIN);
  assert.strictEqual(s.key, 'working');
  // A file read that has been open for minutes is unusual: the cue, while the step is still named.
  a.tool('r2', 'Read', { file_path: '/p/b.js' }, T0 + 30 * MIN);
  s = PAgent.state({ at: T0 }, a.feed, a.st, T0 + 34 * MIN);
  assert.deepStrictEqual([s.key, s.quiet, s.step.id], ['working', true, 'r2']);
});

test('state: how it ended, and a usage limit', () => {
  const a = agent();
  a.text('Done, report follows.', T0 + 5e3);
  const st = done => PAgent.state({ at: T0, done }, a.feed, a.st, T0 + MIN);
  assert.deepStrictEqual(['completed', 'failed', 'error', 'timed_out', 'killed', 'stopped', 'cancelled'].map(d => st(d).key), ['done', 'failed', 'failed', 'failed', 'stopped', 'stopped', 'stopped']);
  assert.deepStrictEqual([st('completed').label, st('timed_out').label, PAgent.nowLine(st('failed'))], ['Finished', 'Timed out', 'Failed']);
  // The CLI's notice as the last thing it wrote: the limit, however the task is said to have ended.
  const limit = { message: { model: '<synthetic>', content: [{ type: 'text', text: `You've hit your weekly limit ${DOT} resets Dec 15, 4pm` }] } };
  assert.strictEqual(PAgent.isLimit(limit), true);
  assert.strictEqual(PAgent.isLimit({ error: 'usage_limit_reached', message: { content: [] } }), true);
  assert.strictEqual(PAgent.isLimit({ message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'the usage limit card is drawn in renderLimits' }] } }), false);
  a.text("You've hit your weekly limit", T0 + 10e3, { limit: true });
  assert.deepStrictEqual([st('completed').key, st(null).key, st('killed').label], ['limit', 'limit', 'Stopped by a usage limit']);
  // Continued afterwards: what it writes then is its state again.
  a.tool('c9', 'Bash', { command: 'git status' }, T0 + 30e3);
  assert.strictEqual(st(null).key, 'working');
});

test('a call left without a result is cut when the agent goes on or ends, not shown as running', () => {
  const a = agent();
  a.tool('c1', 'Bash', { command: 'npm test' }, T0, 'm1'); a.tool('c2', 'Read', { file_path: '/p/a' }, T0, 'm1');
  assert.deepStrictEqual(a.feed.map(x => x.state), ['run', 'run']); // two calls of one message
  a.text('Carrying on.', T0 + 5e3);                                  // a later message: no result came
  assert.deepStrictEqual(a.feed.map(x => x.state), ['cut', 'cut', undefined]);
  assert.strictEqual(PAgent.outcome(a.feed[0]), 'no result');
  a.tool('c3', 'Bash', { command: 'ls' }, T0 + 6e3, 'm3');
  assert.deepStrictEqual(PAgent.cutOpen(a.feed).map(x => x.id), ['c3']); // the task ended
  // A result that does come late still counts.
  a.done('c3', false, '', T0 + 7e3);
  assert.strictEqual(a.feed[3].state, 'ok');
});

test('summary: counts by kind, failures with their exit code, files changed, commits, time in commands', () => {
  const a = agent();
  a.text('Plan.', T0);
  a.tool('c1', 'Bash', { command: 'npm run check' }, T0 + 1e3); a.done('c1', true, 'Exit code 2\nboom', T0 + 4e3);
  a.tool('r1', 'Read', { file_path: '/p/a.js' }, T0 + 5e3); a.done('r1', false, 'x', T0 + 5e3);
  a.tool('e1', 'Edit', { file_path: '/p/a.js' }, T0 + 6e3); a.done('e1', false, 'ok', T0 + 6e3);
  a.tool('e2', 'Edit', { file_path: '/p/a.js' }, T0 + 7e3); a.done('e2', false, 'ok', T0 + 7e3);
  a.tool('e3', 'Write', { file_path: '/p/b.css' }, T0 + 8e3); a.done('e3', false, 'ok', T0 + 8e3);
  a.tool('e4', 'Edit', { file_path: '/p/c.js' }, T0 + 9e3); a.done('e4', true, 'String to replace not found', T0 + 9e3);
  a.tool('g1', 'Grep', { pattern: 'x' }, T0 + 10e3); a.done('g1', false, '', T0 + 10e3);
  a.tool('c2', 'Bash', { command: 'git add -- a.js && git commit -m "Row: clearer"' }, T0 + 11e3);
  a.done('c2', false, '[main 1a2b3c4d5] Row: clearer\n 1 file changed, 2 insertions(+)', T0 + 13e3);
  a.tool('c3', 'Bash', { command: 'cat log.txt' }, T0 + 14e3); a.done('c3', false, '[main 9999999] not a commit, only a log line', T0 + 14e3);
  a.tool('c4', 'Bash', { command: 'sleep 600' }, T0 + 20e3);
  const s = PAgent.summary(a.st, a.feed, T0 + 80e3);
  assert.deepStrictEqual(s.parts, ['4 commands', '1 file read', '4 edits to 2 files', '1 search', '1 note']);
  assert.strictEqual(s.failed, 2);
  assert.deepStrictEqual(s.files, [{ path: '/p/a.js', n: 2 }, { path: '/p/b.css', n: 1 }]); // the failed edit changed nothing
  assert.deepStrictEqual(s.commits, [{ hash: '1a2b3c4d', title: 'Row: clearer' }]);
  assert.strictEqual(s.cmdMs, 3e3 + 2e3 + 0 + 60e3); // the finished ones and the one still running
  assert.strictEqual(s.kept, true);
  assert.deepStrictEqual([a.feed[1].exit, PAgent.outcome(a.feed[1]), PAgent.outcome(a.feed[2]), PAgent.outcome(a.feed[8])], [2, `failed, exit 2 ${DOT} 3s`, '0s', '2s']);
  // The log keeps only its newest items; the figures still count them all, and say so.
  a.feed.shift();
  assert.strictEqual(PAgent.summary(a.st, a.feed, T0).kept, false);
  assert.deepStrictEqual(PAgent.commitsIn('[detached HEAD abc1234] One\n[main (root-commit) def5678] Two\n[x] no'), [{ hash: 'abc1234', title: 'One' }, { hash: 'def5678', title: 'Two' }]);
  assert.deepStrictEqual([PAgent.exitCode('Error: Exit code 137'), PAgent.exitCode('fine')], [137, null]);
});

test('the log: a pause worth a line, and a folded run of like steps', () => {
  const a = agent();
  const c = a.tool('c1', 'Bash', { command: 'ls' }, T0); a.done('c1', false, '', T0 + 10 * MIN);
  const t1 = a.text('Next.', T0 + 10 * MIN + 30e3), t2 = a.text('Later.', T0 + 19 * MIN);
  assert.deepStrictEqual([PAgent.gap(null, c), PAgent.gap(c, t1), PAgent.gap(t1, t2)], [0, 0, 8.5 * MIN]); // the command's own ten minutes are no pause
  assert.strictEqual(PAgent.gap({ k: 'text', at: 0 }, { k: 'text', at: T0 }), 0); // a time that is not known
  assert.strictEqual(PAgent.groupLabel('cmd', 6, 1, 130e3), `6 commands ${DOT} 1 failed ${DOT} 2 min 10s`);
  assert.strictEqual(PAgent.groupLabel('read', 5, 0, 0), '5 files read');
  assert.strictEqual(PAgent.T.GROUP, 4);
});
