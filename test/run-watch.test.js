'use strict';
// src/server/runWatch.js: a reply that starts a workflow run and ends without waiting for it gets
// a wait set by Prompter.
const test = require('node:test');
const assert = require('node:assert');
const { createRunWatch, startedRuns, watches } = require('../src/server/runWatch');

const call = (id, command, extra = {}) => ({ type: 'assistant', at: 1_000_000, message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command, ...extra } }] } });
const result = (id, content, isError = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } });
const URL = 'https://github.com/roe69/prompter/actions/runs/47810291428';

test('startedRuns: runs started by gh workflow run / gh run rerun, not background or failed calls', () => {
  const r = startedRuns([
    call('a', 'gh workflow run build-all.yml -R roe69/prompter --ref main -f channel=release && sleep 6'), result('a', URL),
    call('b', 'gh workflow run --ref main "CI"'), result('b', [{ type: 'text', text: 'Created workflow_dispatch event' }]),
    call('c', 'gh run rerun 12345678 --failed'), result('c', ''),
    call('d', 'gh workflow run x.yml'), result('d', 'HTTP 404', true),
    call('e', 'gh workflow run y.yml', { run_in_background: true }), result('e', ''),
    call('f', 'gh run list -L 5'), result('f', URL),
  ]);
  assert.deepStrictEqual(r.map(x => [x.id, x.slug, x.workflow]), [['47810291428', 'roe69/prompter', 'build-all.yml'], [null, null, 'CI'], ['12345678', null, null]]);
});

test('watches: a wake-up command naming the run, or gh run watch with no id', () => {
  assert.ok(watches('gh run watch 47810291428 -R roe69/prompter --exit-status', { id: '47810291428' }));
  assert.ok(watches('gh run watch --exit-status', { id: '1' }));
  assert.ok(!watches('gh run watch 999999 --exit-status', { id: '47810291428' }));
  assert.ok(!watches('npm test', { id: '47810291428' }));
});

function fakes({ status = 'in_progress', existing = [], list = [] } = {}) {
  const added = [], calls = [];
  const wakes = { list: () => existing, addCommand: o => { added.push(o); return { id: 'w' + added.length, ...o }; } };
  const gh = async args => {
    calls.push(args.join(' '));
    if (args[1] === 'list') return JSON.stringify(list);
    return JSON.stringify({ status, workflowName: 'Build and sign', url: URL });
  };
  return { added, calls, rw: createRunWatch({ wakes, gh, platform: 'darwin' }) };
}
const reply = (events, extra = {}) => ({ sessionId: 's1', runId: 'r1', cwd: '/repo', events, ...extra });
const started = [call('a', 'gh workflow run build-all.yml -R roe69/prompter'), result('a', URL)];

test('a run started without a wait gets one, once', async () => {
  const f = fakes();
  const set = await f.rw.onReply(reply(started));
  assert.strictEqual(set.length, 1);
  const w = f.added[0];
  assert.strictEqual(w.sessionId, 's1');
  assert.match(w.command, /^gh run watch 47810291428 -R roe69\/prompter --exit-status --interval 30 2>&1; s=\$\?;/);
  assert.match(w.reason, /Build and sign run 47810291428/);
  assert.match(w.prompt, /without waiting/);
  assert.strictEqual((await f.rw.onReply(reply(started))).length, 0, 'not twice');
});

test('no wait added: one already set, the run finished, background work, or no session', async () => {
  let f = fakes({ existing: [{ kind: 'command', command: 'gh run watch 47810291428 --exit-status' }] });
  assert.strictEqual((await f.rw.onReply(reply(started))).length, 0);
  f = fakes({ status: 'completed' });
  assert.strictEqual((await f.rw.onReply(reply(started))).length, 0);
  f = fakes();
  assert.strictEqual((await f.rw.onReply(reply(started, { outBg: 1 }))).length, 0);
  assert.strictEqual((await f.rw.onReply(reply(started, { sessionId: null }))).length, 0);
  assert.deepStrictEqual(f.calls, []);
});

test('without the run in the output, the newest run of that workflow since the command is used', async () => {
  const f = fakes({ list: [{ databaseId: 111, createdAt: new Date(1_000_000 - 3600_000).toISOString() }, { databaseId: 222, createdAt: new Date(1_000_000 + 4000).toISOString() }] });
  await f.rw.onReply(reply([call('a', 'gh workflow run ci.yml'), result('a', 'Created workflow_dispatch event for ci.yml at main')]));
  assert.match(f.calls[0], /^run list --workflow ci\.yml/);
  assert.match(f.added[0].command, /^gh run watch 222 -R roe69\/prompter /);
  const old = fakes({ list: [{ databaseId: 111, createdAt: new Date(1_000_000 - 3600_000).toISOString() }] });
  assert.strictEqual((await old.rw.onReply(reply([call('a', 'gh workflow run ci.yml'), result('a', '')]))).length, 0, 'an older run is not it');
});

test('commandAt: only gh run as a command, not quoted, echoed or written into a file', () => {
  const { commandAt } = require('../src/server/runWatch');
  assert.strictEqual(commandAt('gh workflow run x.yml'), 0);
  assert.strictEqual(commandAt('cd a && gh workflow run x.yml -R a/b'), 8);
  assert.strictEqual(commandAt('GH_REPO=a/b gh run rerun 123456'), 12);
  assert.ok(commandAt('x=$(gh workflow run a.yml)') > 0);
  for (const c of ['grep -l "gh workflow run build-all" f', "echo gh workflow run", "cat > t.js <<'EOF'\ncall('a', 'gh workflow run y')\nEOF\nnode t.js", 'python3 - <<EOF\ngh workflow run z\nEOF', "git commit -m 'gh workflow run docs'"]) {
    assert.strictEqual(commandAt(c), -1, c);
  }
});
