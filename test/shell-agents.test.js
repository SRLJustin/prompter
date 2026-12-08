'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createShellAgents, cliOf, sessionArg, promptArg } = require('../src/server/shellAgents');

const T0 = 1000000;
const proc = (pid, ppid, cmd, startedAt = T0) => ({ pid, ppid, startedAt, argv: cmd.split(' ') });

test('shell agents: command lines', () => {
  const provs = [{ id: 'claude', cliName: 'claude' }, { id: 'codex', cliName: 'codex' }, { id: 'venice', cliName: null }];
  assert.strictEqual(cliOf(['claude', '-p', 'hi'], provs).id, 'claude');
  assert.strictEqual(cliOf(['node', '--no-warnings', '/usr/lib/node_modules/@openai/codex/bin/codex.js', 'exec', 'x'], provs).id, 'codex');
  assert.strictEqual(cliOf(['/home/u/.local/bin/claude'], provs).id, 'claude');
  assert.strictEqual(cliOf(['bash', '-c', 'claude -p hi'], provs), null);
  assert.strictEqual(sessionArg(['claude', '--resume', '0a53853a-b9e2-4ddb-8950-e32fe2a40729', '-p', 'x']), '0a53853a-b9e2-4ddb-8950-e32fe2a40729');
  assert.strictEqual(sessionArg(['claude', '--session-id=0a53853a-b9e2-4ddb-8950-e32fe2a40729']), '0a53853a-b9e2-4ddb-8950-e32fe2a40729');
  assert.strictEqual(sessionArg(['claude', '-p', 'x']), null);
  assert.strictEqual(promptArg(['claude', '-p', 'fix', 'the', 'bug', '--model', 'm']), 'fix the bug m');
});

test('shell agents: an agent CLI started from a turn\'s shell becomes a subchat of that turn\'s chat, running until it exits', async () => {
  const sessions = [{ id: 'old', cwd: '/w', mtime: T0 - 9e6 }];
  const born = { old: T0 - 9e6 };
  const claude = { id: 'claude', cliName: 'claude', listSessions: () => sessions, findSession: id => (sessions.some(s => s.id === id) ? id : null) };
  let procs = [], turns = [{ runId: 'run-a', pid: 10, sessionId: 'parent' }], env = {};
  const noted = [];
  const sa = createShellAgents({
    turns: () => turns, providers: () => [claude, { id: 'venice', cliName: null }],
    note: (child, parent, info) => noted.push([child, parent, info.provider, info.prompt]),
    listProcs: async () => procs, cwdOf: () => '/w', runOf: pid => env[pid] || null, birthOf: h => born[h] ?? null,
  });
  // The turn is a claude process itself; so is the copy of itself it starts with no shell in between.
  procs = [proc(10, 1, 'claude -p parent'), proc(11, 10, 'claude --helper'), proc(20, 10, 'bash -c claude'), proc(21, 20, 'claude -p review the diff')];
  env = { 11: 'run-a', 21: 'run-a' };
  await sa.tick();
  assert.deepStrictEqual(sa.list().map(x => [x.pid, x.sessionId]), [[21, null]]); // its session does not exist yet
  sessions.push({ id: 'new1', cwd: '/w', mtime: T0 + 500 }, { id: 'elsewhere', cwd: '/other', mtime: T0 + 400 });
  born.new1 = T0 + 400; born.elsewhere = T0 + 300;
  await sa.tick();
  assert.deepStrictEqual(noted, [['new1', 'parent', 'claude', 'review the diff']]);
  assert.strictEqual(sa.running('new1'), 21);
  assert.strictEqual(sa.running('old'), null);

  // Put in the background: the shell is gone, the process hangs under init, the turn has ended.
  // It is still traced by the turn's id in its environment; and a resumed session is named.
  turns = [];
  procs = [proc(21, 1, 'claude -p review the diff'), proc(30, 1, 'claude --resume 0a53853a-b9e2-4ddb-8950-e32fe2a40729 -p go on', T0 + 60000), proc(31, 1, 'claude -p not ours', T0 + 60000)];
  env = { 21: 'run-a', 30: 'run-a' };
  sessions.push({ id: '0a53853a-b9e2-4ddb-8950-e32fe2a40729', cwd: '/w', mtime: T0 - 100 });
  await sa.tick();
  assert.deepStrictEqual(noted[1], ['0a53853a-b9e2-4ddb-8950-e32fe2a40729', 'parent', 'claude', 'go on']);
  assert.strictEqual(sa.list().length, 2); // pid 31 was started by nothing of ours

  procs = [proc(30, 1, 'claude --resume 0a53853a-b9e2-4ddb-8950-e32fe2a40729 -p go on', T0 + 60000)];
  await sa.tick();
  assert.strictEqual(sa.running('new1'), null); // its process ended
  assert.strictEqual(sa.running('0a53853a-b9e2-4ddb-8950-e32fe2a40729'), 30);

  // A chat that was there long before the command resumed it (a test copy of the app opening the
  // user's chats) is at work, but it is not made a subchat: it stays in the list as its own chat.
  const mine = '1b53853a-b9e2-4ddb-8950-e32fe2a40729';
  sessions.push({ id: mine, cwd: '/w', mtime: T0 - 5e6 }); born[mine] = T0 - 5e6;
  procs = [proc(40, 1, `claude --resume ${mine} --output-format stream-json`, T0 + 90000)];
  env = { 40: 'run-a' };
  await sa.tick();
  assert.strictEqual(sa.running(mine), 40);
  assert.strictEqual(noted.length, 2);
});

test('shell agents: without the environment, a process below a running turn with a shell in between', async () => {
  const sessions = [];
  const codex = { id: 'codex', cliName: 'codex', listSessions: () => sessions, findSession: id => id };
  let procs = [proc(10, 1, 'prompter.bin --agent-turn'), proc(20, 10, '/bin/sh -c x'), proc(21, 20, 'node /opt/codex/bin/codex.js exec do it')];
  const noted = [];
  const sa = createShellAgents({ turns: () => [{ runId: 'r', pid: 10, sessionId: 'parent' }], providers: () => [codex], note: (c, p) => noted.push([c, p]), listProcs: async () => procs, cwdOf: () => null, runOf: () => null, birthOf: () => null });
  await sa.tick(); // sees the process; the sessions known now are not its
  sessions.push({ id: 'c1', cwd: '/anywhere', mtime: T0 + 1000 });
  await sa.tick();
  assert.deepStrictEqual(noted, [['c1', 'parent']]);
});

test('agents at work are remembered across a restart, and dropped when their pid is someone else by then', async () => {
  const os = require('os'), fs = require('fs'), path = require('path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sa-')), 'shell-agents.json');
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify({ agents: [
    { pid: process.pid, parent: 'parent', provider: 'codex', startedAt: now - 60000, sessionId: 'kept' },
    { pid: process.ppid, parent: 'parent', provider: 'codex', startedAt: now - 60000, sessionId: 'reused' },
    { pid: 2 ** 22 + 12345, parent: 'parent', provider: 'codex', startedAt: now - 60000, sessionId: 'gone' },
  ] }));
  const procs = [{ pid: process.pid, ppid: 1, startedAt: now - 60000, argv: ['codex', 'exec', 'x'] }, { pid: process.ppid, ppid: 1, startedAt: now - 5 * 3600e3, argv: ['bash'] }];
  const sa = createShellAgents({ turns: () => [], providers: () => [], note: () => {}, file, listProcs: async () => procs, cwdOf: () => null, runOf: () => null, birthOf: () => null });
  // Busy from the first moment, before the process table was looked at.
  assert.equal(sa.running('kept'), process.pid);
  assert.equal(sa.running('gone'), null);
  await sa.tick();
  assert.equal(sa.running('kept'), process.pid);
  assert.equal(sa.running('reused'), null);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).agents.map(a => a.sessionId), ['kept']);
});
