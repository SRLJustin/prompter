'use strict';
// Wake-ups (src/server/wakes.js, mcp/wakeTools.js): a session asks to be sent a message later.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWakes, wakeMessage, HEADER, MAX_PER_SESSION } = require('../src/server/wakes');
const { createWakeTools } = require('../src/server/mcp/wakeTools');

const until = async (fn, what, ms = 8000) => { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what); await new Promise(r => setTimeout(r, 20)); } };
const SID = '11111111-2222-4333-8444-555555555555';
const quick = process.platform === 'win32' ? 'Write-Output hello; exit 3' : 'echo hello; exit 3';

test('a command wake-up runs the command and delivers its exit code and output', async () => {
  const sent = [], events = [];
  const w = createWakes({ deliver: (wake, text) => { sent.push({ wake, text }); }, changed: e => events.push(e) });
  const v = w.addCommand({ sessionId: SID, cwd: os.tmpdir(), command: quick, reason: '  CI run\n 12 ', prompt: 'Merge if green.', body: { model: 'm1', permissionMode: 'acceptEdits' } });
  assert.strictEqual(v.kind, 'command');
  assert.strictEqual(v.reason, 'CI run 12');
  assert.strictEqual(w.count(SID), 1);
  assert.deepStrictEqual(w.list(SID).map(x => x.id), [v.id]);
  // The sidebar's summary: what it waits for and since when.
  const nx = w.next(SID);
  assert.strictEqual(nx.kind, 'command'); assert.strictEqual(nx.reason, 'CI run 12'); assert.ok(nx.startedAt > 0 && nx.timeoutAt > nx.startedAt);
  assert.strictEqual(w.next('someone-else'), null);
  await until(() => sent.length, 'the wake-up');
  assert.strictEqual(w.count(SID), 0);
  const { wake, text } = sent[0];
  assert.strictEqual(wake.sessionId, SID);
  assert.deepStrictEqual(wake.body, { model: 'm1', permissionMode: 'acceptEdits' });
  assert.ok(text.startsWith(HEADER + '\nReason: CI run 12\n'));
  assert.match(text, /ended with exit code 3\./);
  assert.match(text, /Output:\n```\nhello\n```/);
  assert.ok(text.endsWith('Merge if green.'));
  assert.deepStrictEqual(events.map(e => !!e.fired), [false, true]);
});

test('a timer fires once, a cancelled one never, and only its own session can cancel it', async () => {
  const sent = [];
  let t = 1000;
  const w = createWakes({ deliver: (wake, text) => { sent.push(text); }, now: () => t });
  assert.throws(() => w.addTimer({ sessionId: SID, seconds: 1, reason: 'x' }), /between 5 and/);
  assert.throws(() => w.addTimer({ sessionId: SID, seconds: 60 }), /reason is required/);
  assert.throws(() => w.addTimer({ seconds: 60, reason: 'x' }), /inside a Prompter session/);
  const a = w.addTimer({ sessionId: SID, seconds: 60, reason: 'deploy' });
  assert.strictEqual(a.due, 61000);
  assert.strictEqual(w.cancel(a.id, 'other-session'), false);
  assert.strictEqual(w.cancel(a.id, { sessionId: null, runId: 'some-run' }), false);
  assert.strictEqual(w.cancel(a.id, SID), true);
  assert.strictEqual(w.cancel(a.id, SID), false);
  for (let i = 0; i < MAX_PER_SESSION; i++) w.addTimer({ sessionId: SID, seconds: 3600, reason: 'n' + i });
  assert.throws(() => w.addTimer({ sessionId: SID, seconds: 3600, reason: 'one too many' }), /already waits for/);
  assert.strictEqual(sent.length, 0);
  w.close();
  assert.match(wakeMessage({ kind: 'timer', reason: 'deploy', at: 0, due: 600000, prompt: 'Check it.' }, {}), /The 10 minutes you asked to wait is over\.\n\nCheck it\.$/);
  assert.match(wakeMessage({ kind: 'command', reason: 'r', command: 'c', timeoutMs: 3600000 }, { timedOut: true }), /did not end within 60 minutes and was stopped/);
});

test('a new session is found through its turn, and wake-ups come back after a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-wakes-'));
  const file = path.join(dir, 'wakes.json');
  let known = null, t = 5000;
  const first = createWakes({ file, deliver() {}, resolveSession: (sid, runId) => sid || (runId === 'run-1' ? known : null), now: () => t });
  const a = first.addTimer({ runId: 'run-1', seconds: 600, reason: 'later' });
  assert.strictEqual(a.sessionId, null); // the CLI has not said which session this is yet
  known = SID;
  assert.strictEqual(first.count(SID), 1);
  assert.strictEqual(first.list({ sessionId: null, runId: 'run-1' }).length, 1);
  first.addTimer({ sessionId: SID, seconds: 3600, reason: 'much later' });
  first.close();
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).wakes.length, 2);

  // Next start, after the first one came due: it fires at once and says so; the other waits on.
  t = 5000 + 700000;
  const sent = [];
  const second = createWakes({ file, deliver: (w, text) => { sent.push(text); }, now: () => t });
  second.restore();
  await until(() => sent.length, 'the overdue timer');
  assert.match(sent[0], /ended while Prompter was closed/);
  assert.strictEqual(second.count(SID), 1);
  second.close();
});

test('the tools only work for a session\'s own agent', async () => {
  const calls = [];
  const fake = { addTimer: o => { calls.push(o); return { id: 'w1', kind: 'timer', due: Date.now() + 60000, reason: o.reason }; }, addCommand: o => { calls.push(o); return { id: 'w2', kind: 'command', timeoutAt: Date.now() + 60000, reason: o.reason, command: o.command }; }, list: () => [], cancel: () => true };
  const tools = Object.fromEntries(createWakeTools({ wakes: () => fake }).map(t => [t.name, t]));
  assert.deepStrictEqual(Object.keys(tools), ['wake_after', 'wake_when_done', 'wake_list', 'wake_cancel']);
  await assert.rejects(tools.wake_after.run({ seconds: 60, reason: 'x' }, { grant: { app: true, sessionId: null } }), /only work for the agent of a Prompter chat session/);
  await assert.rejects(tools.wake_after.run({ seconds: 60, reason: 'x' }, { grant: {} }), /only work for/);
  await assert.rejects(tools.wake_when_done.run({ command: 5, reason: 'x' }, { grant: { turn: 'r1' } }), /command must be text/);
  const out = await tools.wake_when_done.run({ command: 'gh run watch 1 --exit-status', reason: 'CI', timeout_minutes: 30, check_in_minutes: 2 }, { grant: { turn: 'r1', cwd: '/work' } });
  assert.match(out, /^Started \(w2\).*checked in on every 1 min/);
  assert.deepStrictEqual(calls[0], { sessionId: null, runId: 'r1', cwd: '/work', command: 'gh run watch 1 --exit-status', reason: 'CI', prompt: '', timeoutMinutes: 30, checkInMinutes: 2 });
  assert.match(await tools.wake_list.run({}, { grant: { sessionId: SID } }), /not waiting for anything/);
  await assert.rejects(createWakeTools({ wakes: () => null })[0].run({ seconds: 60, reason: 'x' }, { grant: { sessionId: SID } }), /not available/);
});

test('check-ins: a running command checks in with its new output, only while the session is free', async () => {
  const { CHECK_IN_HEADER } = require('../src/server/wakes');
  const sent = [];
  let free = false;
  const w = createWakes({ deliver: (wake, text) => { sent.push({ wake, text }); }, checkInMs: 150, canCheckIn: () => free });
  // Prints a line every 100 ms, ends after about a second.
  const cmd = `${JSON.stringify(process.execPath)} -e "let n=0;const t=setInterval(()=>{console.log('tick '+(++n));if(n===10){clearInterval(t);process.exit(0)}},100)"`;
  const v = w.addCommand({ sessionId: SID, cwd: os.tmpdir(), command: cmd, reason: 'deploy' });
  assert.strictEqual(w.list(SID)[0].checkInMs, 150);
  await new Promise(r => setTimeout(r, 400));
  assert.strictEqual(sent.length, 0, 'no check-in while the session is busy');
  free = true;
  await until(() => sent.some(s => s.text.startsWith(HEADER)), 'the wake-up');
  const checks = sent.filter(s => s.text.startsWith(CHECK_IN_HEADER));
  assert.ok(checks.length >= 1, 'checked in while it ran');
  assert.ok(checks.every(c => c.wake.checkIn === true && c.wake.sessionId === SID));
  assert.match(checks[0].text, /^\[Prompter check-in\]\nReason: deploy\nStill running after /);
  assert.match(checks[0].text, /Output since the last check-in:\n```\n[\s\S]*tick \d+/);
  assert.match(checks[0].text, new RegExp(`wake_cancel ${v.id}`));
  // Each check-in has only what is new since the one before.
  if (checks.length > 1) assert.ok(!checks[1].text.includes(checks[0].text.match(/tick \d+/)[0] + '\n'));
  assert.strictEqual(w.count(SID), 0, 'the wake-up still fires when the command ends');
  const before = sent.length;
  await new Promise(r => setTimeout(r, 400));
  assert.strictEqual(sent.length, before, 'no check-ins after it ended');
});

test('check-ins: check_in_minutes is limited to 1-30', () => {
  const w = createWakes({ deliver() {} });
  assert.throws(() => w.addCommand({ sessionId: SID, command: 'true', reason: 'r', checkInMinutes: 0.5 }), /between 1 and 30/);
  assert.throws(() => w.addCommand({ sessionId: SID, command: 'true', reason: 'r', checkInMinutes: 31 }), /between 1 and 30/);
  const v = w.addCommand({ sessionId: SID, command: 'sleep 1', reason: 'r', checkInMinutes: 5 });
  assert.strictEqual(v.checkInMs, 300000);
  w.cancel(v.id);
});

test('a terminal wake-up fires when its command reports the end, stops it on cancel, and says it was lost after a restart', async () => {
  const sent = [];
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-wakes-')), 'wakes.json');
  const w = createWakes({ file, deliver: (wake, text) => { sent.push(text); } });
  const v = w.addTerminal({ sessionId: SID, termId: 't1', command: 'npm run build', reason: 'Building' });
  assert.strictEqual(w.next(SID).kind, 'terminal');
  v.finish({ code: 2, output: 'error TS1005' });
  await until(() => sent.length, 'the wake-up');
  assert.match(sent[0], /ran in the terminal \(t1\) ended with exit code 2\./);
  assert.match(sent[0], /error TS1005/);
  const s2 = w.addTerminal({ sessionId: SID, termId: 't9', command: 'sudo x', reason: 'Sudo' });
  s2.finish({ code: null, output: 'ok' });
  await until(() => sent.length > 1, 'the shell wake-up');
  assert.match(sent[1], /\(t9\) ended: the shell is back at its prompt\./);
  let stopped = 0;
  const c = w.addTerminal({ sessionId: SID, termId: 't2', command: 'npm run dev', reason: 'Dev server', stop: () => stopped++ });
  assert.ok(w.cancel(c.id, SID)); assert.strictEqual(stopped, 1);
  w.addTerminal({ sessionId: SID, termId: 't3', command: 'sleep 99', reason: 'Waiting' });
  const sent2 = [];
  const w2 = createWakes({ file, deliver: (wake, text) => { sent2.push(text); } });
  w2.restore();
  await until(() => sent2.length, 'the lost wake-up');
  assert.match(sent2[0], /Prompter quit before it ended/);
});
