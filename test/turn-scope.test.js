'use strict';
// A chat turn runs in a systemd scope of its own, so a memory kill ends that turn and not Prompter.
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const { inScope } = require('../src/server/turnScope');

test('a turn command is wrapped in its own scope only where scopes work', () => {
  assert.deepStrictEqual(inScope('claude', ['-p'], 'abc', false), { file: 'claude', args: ['-p'] });
  assert.deepStrictEqual(inScope('claude', ['-p', '--x'], 'abc', true), { file: 'systemd-run', args: ['--user', '--scope', '--collect', '--quiet', '--unit=prompter-turn-abc', '--', 'claude', '-p', '--x'] });
});

test('the wrapped command keeps its stdio and exit code, in a cgroup named after the turn', () => {
  const id = `test-${process.pid}-${Date.now()}`;
  const c = inScope('/bin/sh', ['-c', 'cat /proc/self/cgroup; cat; exit 7'], id);
  const r = spawnSync(c.file, c.args, { input: 'piped', encoding: 'utf8' });
  assert.strictEqual(r.status, 7);
  assert.strictEqual(r.stderr, '');
  assert.ok(r.stdout.endsWith('piped'));
  if (c.file === 'systemd-run') assert.ok(r.stdout.includes(`prompter-turn-${id}.scope`), r.stdout);
});
