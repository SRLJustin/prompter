'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createQueue } = require('../src/server/queue');
const { createRuns } = require('../src/server/runs');

test('queue sends in order, one per drain, and keeps busy items', async () => {
  const started = [];
  let busy = false;
  const q = createQueue({ startTurn: async b => { if (busy) throw Object.assign(new Error('busy'), { status: 409 }); started.push(b.text); return { runId: 'r' + started.length }; } });
  const a = q.add('s', { text: 'one' }); q.add('s', { text: 'two' }); const c = q.add('s', { text: 'three' });
  assert.deepStrictEqual(q.list('s').map(x => x.text), ['one', 'two', 'three']);
  assert.ok(q.front('s', c.id));
  assert.deepStrictEqual((await q.drain('s')), { runId: 'r1', text: 'three', id: c.id });
  busy = true;
  assert.strictEqual(await q.drain('s'), null);
  assert.deepStrictEqual(q.list('s').map(x => x.text), ['one', 'two'], 'a busy session keeps its next message');
  busy = false;
  assert.strictEqual(q.take('s', a.id).body.text, 'one');
  assert.strictEqual((await q.drain('s')).text, 'two');
  assert.strictEqual(await q.drain('s'), null);
  assert.deepStrictEqual(q.list('s'), []);
});

test('queued text is trimmed, as the CLI repeats a message it takes up', () => {
  const q = createQueue({ startTurn: async () => ({ runId: 'r' }) });
  const a = q.add('s', { text: '  check the box too \n' });
  assert.strictEqual(q.list('s')[0].text, 'check the box too');
  assert.ok(q.edit('s', a.id, 'edited  '));
  assert.strictEqual(q.take('s', a.id).body.text, 'edited');
});

test('a finished run starts the next queued turn and reports it in its end event', async () => {
  const active = new Map();
  const runs = createRuns({ store: { state: { pins: [] }, setListFlag() {}, save() {} }, activeBySession: active });
  const seen = [];
  runs.onEnd(async info => { seen.push(info); assert.strictEqual(active.has('sid'), false, 'session is free before the next turn starts'); return { runId: 'next', text: 'queued' }; });
  const node = { file: process.execPath, args: ['-e', ''] };
  const id = runs.start({ id: 't', createTurnParser: () => () => ({ events: [] }) }, { sessionId: 'sid', cwd: process.cwd() }, { command: node, cwd: process.cwd(), env: process.env, input: '' });
  const events = await new Promise(resolve => {
    const out = [];
    const res = { writeHead() {}, write(d) { out.push(JSON.parse(d.slice(6))); }, end() { resolve(out); } };
    runs.attach(id, { on() {} }, res);
  });
  const end = events.find(e => e.type === 'end');
  assert.deepStrictEqual(end.next, { runId: 'next', text: 'queued' });
  assert.strictEqual(seen[0].stopped, false);
});

test('detached runs survive a restart: a new instance recovers, replays and finishes them', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-runs-'));
  const store = { state: { pins: [] }, setListFlag() {}, save() {} };
  const provider = { id: 'p', createTurnParser: () => line => ({ events: [{ type: 'line', text: line }] }) };
  // Prints its stdin, then two lines 300 ms apart.
  const script = "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{console.log('in:'+s);setTimeout(()=>console.log('later'),300)})";
  const a = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: () => provider });
  const id = a.start(provider, { sessionId: 'sid', cwd: process.cwd() }, { command: { file: process.execPath, args: ['-e', script] }, cwd: process.cwd(), env: process.env, input: 'hello' });
  await new Promise(r => setTimeout(r, 120));
  a.detachAll(); // Prompter quits; the CLI keeps going
  const active = new Map();
  const b = createRuns({ store, activeBySession: active, dataDir, providerFor: () => provider });
  assert.deepStrictEqual(b.recover(), [id]);
  assert.strictEqual(active.get('sid'), id);
  const events = await new Promise(resolve => {
    const out = [];
    b.attach(id, { on() {} }, { writeHead() {}, write(d) { out.push(JSON.parse(d.slice(6))); }, end() { resolve(out); } });
  });
  assert.deepStrictEqual(events.filter(e => e.type === 'line').map(e => e.text), ['in:hello', 'later']);
  assert.ok(events.some(e => e.type === 'end'));
  await new Promise(r => setTimeout(r, 50));
  assert.deepStrictEqual(fs.readdirSync(path.join(dataDir, 'runs')), [], 'files are removed once finished');
});

test('live input: a message goes into the running turn, and the input closes when nothing is left to do', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-live-'));
  const store = { state: { pins: [] }, setListFlag() {}, save() {} };
  // A stand-in CLI: answers every input line with a result. The first also starts a "background
  // task" that ends 250 ms after a second line came in. It exits when its input closes.
  const script = "let n=0,b='';process.stdin.on('data',d=>{b+=d;let i;while((i=b.indexOf('\\n'))>=0){const t=JSON.parse(b.slice(0,i)).text;b=b.slice(i+1);if(n++===0)console.log('bg:1');else{console.log('took:'+t);setTimeout(()=>console.log('bg:0'),250)}console.log('result:'+t)}}).on('end',()=>{console.log('eof');process.exit(0)})";
  const provider = { id: 'p', createTurnParser: () => line => {
    const [k, v] = line.split(/:(.*)/s);
    return { events: k === 'bg' ? [{ type: 'bgtasks', count: Number(v) }] : k === 'took' ? [{ type: 'user', pushed: true, message: { content: v } }] : k === 'result' ? [{ type: 'result', result: v }] : [{ type: 'line', text: line }] };
  } };
  const liveInput = { line: (text, priority) => JSON.stringify({ text, priority }) + '\n' };
  const collect = (runs, id) => new Promise(resolve => { const out = []; runs.attach(id, { on() {} }, { writeHead() {}, write(d) { out.push(JSON.parse(d.slice(6))); }, end() { resolve(out); } }); });
  const until = async f => { for (let i = 0; i < 200 && !f(); i++) await new Promise(r => setTimeout(r, 20)); assert.ok(f(), 'timed out'); };
  const runs = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: () => provider, bgGraceMs: 150, eofExitMs: 1000 });
  const spec = input => ({ command: { file: process.execPath, args: ['-e', script] }, cwd: process.cwd(), env: process.env, input, liveInput });
  const idle = []; runs.onIdle(ev => idle.push(ev));

  // A background task is running after the first result: the turn stays open for messages.
  const id = runs.start(provider, { sessionId: 'sid', cwd: process.cwd() }, spec('first'));
  const seen = [], done = collect(runs, id).then(ev => seen.push(...ev));
  await new Promise(r => setTimeout(r, 400));
  assert.strictEqual(runs.canPush(id), true);
  // Its reply has ended and only the background task runs: free for a queued message.
  assert.strictEqual(runs.waiting(id), true);
  assert.deepStrictEqual(idle, [{ runId: id, sessionId: 'sid' }]);
  assert.strictEqual(runs.push(id, 'second', true), true);
  assert.strictEqual(runs.waiting(id), false, 'not while a message is on its way');
  await done; // the task ended -> input closed -> the stand-in exited
  const kinds = seen.filter(e => e.type !== 'replayed').map(e => e.type + (e.result ? ':' + e.result : e.text ? ':' + e.text : ''));
  // 'eof': the stand-in saw its input close. On macOS 27 a Node program reading a named pipe never
  // does, and the run ends it instead (eofExitMs): either way the turn ends once nothing is left.
  assert.deepStrictEqual(kinds.filter(k => k !== 'line:eof'), ['bgtasks', 'result:first', 'pushing:second', 'user', 'result:second', 'bgtasks', 'end']);
  assert.strictEqual(seen.find(e => e.type === 'pushing').now, true);
  assert.strictEqual(runs.canPush(id), false);
  assert.strictEqual(runs.push(id, 'late'), false);

  // Nothing in the background: the input closes with the first result, like a turn always ended.
  const quick = "let b='';process.stdin.on('data',d=>{b+=d;if(b.includes('\\n')){console.log('result:x')}}).on('end',()=>{console.log('eof');process.exit(0)})";
  const id2 = runs.start(provider, { sessionId: 'sid2', cwd: process.cwd() }, { ...spec('only'), command: { file: process.execPath, args: ['-e', quick] } });
  const ev2 = await collect(runs, id2);
  assert.deepStrictEqual(ev2.filter(e => e.type !== 'replayed' && !(e.type === 'line' && e.text === 'eof')).map(e => e.type), ['result', 'end']);
  await until(() => fs.readdirSync(path.join(dataDir, 'runs')).length === 0);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('live input: the pipe stays open when a background task ends and the agent replies to its result', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-wake-'));
  const store = { state: { pins: [] }, setListFlag() {}, save() {} };
  // A stand-in CLI: a reply with a background task; the task ends, and the reply to its result
  // (an init first) starts a second task. A message sent in then is still taken; with that task
  // over and its reply ended, the input closes.
  const script = "const o=(l,t)=>setTimeout(()=>console.log(l),t);let b='';process.stdin.on('data',d=>{b+=d;if(b.split('\\n').length===2){o('bg:1',0);o('result:one',10);o('bg:0',150);o('init:',160);o('bg:1',300);o('result:two',310)}else if(b.split('\\n').length===3){console.log('took:late');o('bg:0',50);o('init:',60);o('result:three',120)}}).on('end',()=>{console.log('eof');process.exit(0)})";
  const provider = { id: 'p', createTurnParser: () => line => {
    const [k, v] = line.split(/:(.*)/s);
    return { events: k === 'bg' ? [{ type: 'bgtasks', count: Number(v) }] : k === 'init' ? [{ type: 'init' }] : k === 'took' ? [{ type: 'user', pushed: true, message: { content: v } }] : k === 'result' ? [{ type: 'result', result: v }] : [{ type: 'line', text: line }] };
  } };
  const runs = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: () => provider, bgGraceMs: 100, eofExitMs: 1000 });
  const id = runs.start(provider, { sessionId: 'sid', cwd: process.cwd() }, { command: { file: process.execPath, args: ['-e', script] }, cwd: process.cwd(), env: process.env, input: 'first', liveInput: { line: t => JSON.stringify({ text: t }) + '\n' } });
  const seen = [], done = new Promise(resolve => runs.attach(id, { on() {} }, { writeHead() {}, write(d) { seen.push(JSON.parse(d.slice(6))); }, end() { resolve(); } }));
  await new Promise(r => setTimeout(r, 700)); // well past the grace after the first task's end
  assert.strictEqual(runs.waiting(id), true, 'the second task runs and the turn can still take a message');
  assert.strictEqual(runs.push(id, 'late'), true);
  await done;
  assert.deepStrictEqual(seen.filter(e => e.type === 'result' || (e.type === 'line' && e.text !== 'eof')).map(e => e.result || e.text), ['one', 'two', 'three']);
  assert.strictEqual(seen[seen.length - 1].type, 'end');
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('live input: a task that ends during a reply still gets the reply to its result', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-owed-'));
  const store = { state: { pins: [] }, setListFlag() {}, save() {} };
  // A stand-in CLI: the last background task ends while a reply is written, so nothing runs at
  // that reply's result; the reply to the task's result starts only after it (an init), and is
  // lost if its input closes first (it exits at once then, like a CLI ended for sitting idle).
  const script = "const o=(l,t)=>setTimeout(()=>console.log(l),t);let b='';process.stdin.on('data',d=>{b+=d;if(b.includes('\\n')&&!b.includes('!')){b+='!';o('bg:1',0);o('bg:0',30);o('result:one',60);o('init:',90);o('result:two',400)}}).on('end',()=>process.exit(0))";
  const provider = { id: 'p', createTurnParser: () => line => {
    const [k, v] = line.split(/:(.*)/s);
    return { events: k === 'bg' ? [{ type: 'bgtasks', count: Number(v) }] : k === 'init' ? [{ type: 'init' }] : k === 'result' ? [{ type: 'result', result: v }] : [{ type: 'line', text: line }] };
  } };
  const runs = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: () => provider, bgGraceMs: 150, eofExitMs: 1000 });
  const id = runs.start(provider, { sessionId: 'sid-owed', cwd: process.cwd() }, { command: { file: process.execPath, args: ['-e', script] }, cwd: process.cwd(), env: process.env, input: 'first', liveInput: { line: t => JSON.stringify({ text: t }) + '\n' } });
  const seen = [];
  await new Promise(resolve => runs.attach(id, { on() {} }, { writeHead() {}, write(d) { seen.push(JSON.parse(d.slice(6))); }, end() { resolve(); } }));
  assert.deepStrictEqual(seen.filter(e => e.type === 'result').map(e => e.result), ['one', 'two']);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('live input: a finished turn ends even when the CLI never sees its input close', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-bgend-'));
  const store = { state: { pins: [] }, setListFlag() {}, save() {} };
  // A stand-in CLI that ignores the end of its input (as Node and Bun do with a named pipe on
  // macOS 27): one background task starts and ends during the reply, then the reply ends.
  const script = "const o=(l,t)=>setTimeout(()=>console.log(l),t);let b='';process.stdin.on('data',d=>{b+=d;if(b.includes('\\n')){o('bg:1',0);o('bg:0',50);o('result:one',100)}});setInterval(()=>{},1000)";
  const provider = { id: 'p', createTurnParser: () => line => {
    const [k, v] = line.split(/:(.*)/s);
    return { events: k === 'bg' ? [{ type: 'bgtasks', count: Number(v) }] : k === 'result' ? [{ type: 'result', result: v }] : [{ type: 'line', text: line }] };
  } };
  const runs = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: () => provider, bgGraceMs: 100, eofExitMs: 1000 });
  const id = runs.start(provider, { sessionId: 'sid-bgend', cwd: process.cwd() }, { command: { file: process.execPath, args: ['-e', script] }, cwd: process.cwd(), env: process.env, input: 'first', liveInput: { line: t => JSON.stringify({ text: t }) + '\n' } });
  const seen = [];
  await new Promise(resolve => runs.attach(id, { on() {} }, { writeHead() {}, write(d) { seen.push(JSON.parse(d.slice(6))); }, end() { resolve(); } }));
  assert.deepStrictEqual(seen.filter(e => e.type === 'result' || (e.type === 'line' && e.text !== 'eof')).map(e => e.result || e.text), ['one']);
  const end = seen.find(e => e.type === 'end');
  assert.strictEqual(end.code, 0, 'a turn ended for want of end-of-input still ended normally');
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('a recovered turn whose input was already closed, with its reply done, is ended (restart for an update)', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-recidle-'));
  const store = { state: { pins: [] }, setListFlag() {}, save() {} };
  // A stand-in CLI that never sees its input close (Node or Bun reading a named pipe on macOS 27).
  const script = "let b='';process.stdin.on('data',d=>{b+=d;if(b.includes('\\n'))console.log('result:one')});setInterval(()=>{},1000)";
  const provider = { id: 'p', liveInputLine: t => t + '\n', createTurnParser: () => line => { const [k, v] = line.split(/:(.*)/s); return { events: k === 'result' ? [{ type: 'result', result: v }] : [{ type: 'line', text: line }] }; } };
  // The Prompter before the update closed the turn's input but never ended the CLI.
  const a = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: () => provider, eofExitMs: 600000 });
  const id = a.start(provider, { sessionId: 'sid-rec', cwd: process.cwd() }, { command: { file: process.execPath, args: ['-e', script] }, cwd: process.cwd(), env: process.env, input: 'first', liveInput: { line: t => t + '\n' } });
  const meta = path.join(dataDir, 'runs', id + '.json');
  await new Promise(r => setTimeout(r, 500));
  assert.strictEqual(JSON.parse(fs.readFileSync(meta, 'utf8')).holder, undefined, 'the input was closed after the result');
  a.detachAll();
  const b = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: () => provider, eofExitMs: 300 });
  assert.deepStrictEqual(b.recover(), [id]);
  const end = await new Promise(resolve => b.attach(id, { on() {} }, { writeHead() {}, write(d) { const e = JSON.parse(d.slice(6)); if (e.type === 'end') resolve(e); }, end() {} }));
  assert.strictEqual(end.code, 0, 'ended as a normal end');
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('live input: a permission mode change reaches the running CLI', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-mode-'));
  const store = { state: { pins: [] }, setListFlag() {}, save() {} };
  // A stand-in CLI that prints every input line it gets.
  const script = "let b='';process.stdin.on('data',d=>{b+=d;let i;while((i=b.indexOf('\\n'))>=0){console.log('got:'+b.slice(0,i));b=b.slice(i+1)}});setInterval(()=>{},1000)";
  const provider = { id: 'p', createTurnParser: () => line => ({ events: [{ type: 'line', text: line }] }) };
  const runs = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: () => provider });
  const id = runs.start(provider, { sessionId: 'sid-mode', cwd: process.cwd() }, { command: { file: process.execPath, args: ['-e', script] }, cwd: process.cwd(), env: process.env, input: 'first', liveInput: { line: t => t + '\n', mode: m => `mode:${m}\n` } });
  const lines = [];
  runs.attach(id, { on() {} }, { writeHead() {}, write(d) { const e = JSON.parse(d.slice(6)); if (e.type === 'line') lines.push(e.text); }, end() {} });
  await new Promise(r => setTimeout(r, 300));
  assert.ok(runs.setMode(id, 'bypassPermissions'));
  for (let i = 0; i < 100 && !lines.includes('got:mode:bypassPermissions'); i++) await new Promise(r => setTimeout(r, 20));
  assert.deepStrictEqual(lines, ['got:first', 'got:mode:bypassPermissions']);
  runs.stop(id);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('live input: a message the turn never took up is reported when the turn ends', async () => {
  const store = { state: { pins: [] }, setListFlag() {}, save() {} };
  // A stand-in CLI that is busy with one long step: it reads its input and never answers.
  const script = "process.stdin.on('data',()=>{});setTimeout(()=>{},60000)";
  const provider = { id: 'p', createTurnParser: () => line => ({ events: [{ type: 'line', text: line }] }) };
  const fs = require('fs'), os = require('os'), path = require('path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-unsent-'));
  const runs = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: () => provider });
  const ended = new Promise(resolve => runs.onEnd(ev => { resolve(ev); return null; }));
  const id = runs.start(provider, { sessionId: 'busy', cwd: process.cwd() }, { command: { file: process.execPath, args: ['-e', script] }, cwd: process.cwd(), env: process.env, input: 'first', liveInput: { line: t => t + '\n' } });
  await new Promise(r => setTimeout(r, 200));
  assert.strictEqual(runs.push(id, 'do not lose me', true), true);
  assert.strictEqual(runs.unsent(id, 'do not lose me'), true);
  assert.strictEqual(runs.unsent(id, 'something else'), false);
  runs.stop(id);
  const ev = await ended;
  assert.deepStrictEqual([ev.runId, ev.stopped, ev.unsent], [id, true, ['do not lose me']]);
  assert.strictEqual(runs.unsent(id, 'do not lose me'), false);
});

test('queue survives a restart', () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-q-')), 'queue.json');
  const a = createQueue({ startTurn: async () => ({ runId: 'x' }), file });
  a.add('s', { text: 'one' }); const two = a.add('s', { text: 'two' });
  assert.ok(a.edit('s', two.id, 'two!'));
  const b = createQueue({ startTurn: async () => ({ runId: 'x' }), file });
  assert.deepStrictEqual(b.list('s').map(x => x.text), ['one', 'two!']);
  assert.ok(b.add('s', { text: 'three' }).id > two.id);
});

test('runs remember each model\'s context window from the CLI\'s result report', async () => {
  const store = { state: { pins: [] }, setListFlag() {}, save() {} };
  const provider = { id: 'p', createTurnParser: () => line => ({ events: [JSON.parse(line)] }) };
  const runs = createRuns({ store, activeBySession: new Map() });
  const out = JSON.stringify({ type: 'result', modelUsage: { 'claude-opus-5-5[1m]': { contextWindow: 1000000, maxOutputTokens: 128000 }, 'claude-haiku-5-5': { contextWindow: 200000 } } });
  const id = runs.start(provider, { sessionId: 's2', cwd: process.cwd() }, { command: { file: process.execPath, args: ['-e', `console.log(${JSON.stringify(out)})`] }, cwd: process.cwd(), env: process.env, input: '' });
  await new Promise(resolve => runs.attach(id, { on() {} }, { writeHead() {}, write() {}, end: resolve }));
  // A 1M ("[1m]") run is kept apart from the model's standard window.
  assert.deepStrictEqual(Object.keys(store.state.modelLimits).sort(), ['claude-haiku-5-5', 'claude-opus-5-5[1m]']);
  assert.strictEqual(store.state.modelLimits['claude-opus-5-5[1m]'].contextWindow, 1000000);
  assert.strictEqual(store.state.modelLimits['claude-opus-5-5[1m]'].maxOutputTokens, 128000);
});

test('onReply: called once per reply, with only that reply\'s events', async () => {
  const runs = createRuns({ store: { state: { pins: [] }, setListFlag() {}, save() {} }, activeBySession: new Map() });
  const replies = [];
  runs.onReply(ev => replies.push(ev));
  const provider = { id: 'p', createTurnParser: () => line => ({ events: line.startsWith('result:') ? [{ type: 'result', result: line.slice(7) }] : [{ type: 'line', text: line }] }) };
  const script = "console.log('a');console.log('result:one');console.log('b');console.log('c');console.log('result:two')";
  const id = runs.start(provider, { sessionId: 'sid', cwd: process.cwd() }, { command: { file: process.execPath, args: ['-e', script] }, cwd: process.cwd(), env: process.env, input: '' });
  await new Promise(resolve => runs.attach(id, { on() {} }, { writeHead() {}, write() {}, end: resolve }));
  await new Promise(r => setImmediate(r));
  assert.deepStrictEqual(replies.map(r => r.events.map(e => e.text || e.result)), [['a', 'one'], ['b', 'c', 'two']]);
  assert.strictEqual(replies[0].sessionId, 'sid');
  assert.strictEqual(replies[0].outBg, 0);
});

test('live input: a message on its way can be taken back until the turn takes it up', async () => {
  const store = { state: { pins: [] }, setListFlag() {}, save() {} };
  // A stand-in CLI busy with a long step: messages wait in its queue; "take a" takes message a
  // up, and a retract line is answered with whether the message still waited.
  const script = `const q=[];let b='';process.stdin.on('data',d=>{b+=d;let i;while((i=b.indexOf('\\n'))>=0){const m=JSON.parse(b.slice(0,i));b=b.slice(i+1);
    if(m.retract){const k=q.findIndex(x=>x.id===m.retract);if(k>=0)q.splice(k,1);console.log(JSON.stringify({type:'retracted',id:m.retract,ok:k>=0}));}
    else if(/^take /.test(m.text)){const k=q.findIndex(x=>x.text===m.text.slice(5));if(k>=0)console.log(JSON.stringify({type:'user',pushed:true,message:{role:'user',content:q.splice(k,1)[0].text}}));}
    else q.push(m);}});setTimeout(()=>{},60000)`;
  const provider = { id: 'p', createTurnParser: () => line => ({ events: [JSON.parse(line)] }) };
  const fs = require('fs'), os = require('os'), path = require('path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-retract-'));
  const runs = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: () => provider, retractMs: 2000 });
  const ended = new Promise(resolve => runs.onEnd(ev => { resolve(ev); return null; }));
  const liveInput = { line: (text, _p, id) => JSON.stringify({ text, id }) + '\n', retract: id => JSON.stringify({ retract: id }) + '\n' };
  const id = runs.start(provider, { sessionId: 'busy2', cwd: process.cwd() }, { command: { file: process.execPath, args: ['-e', script] }, cwd: process.cwd(), env: process.env, input: 'first', liveInput });
  await new Promise(r => setTimeout(r, 200));
  assert.strictEqual(runs.push(id, 'a', true), true);
  assert.strictEqual(runs.push(id, 'b', false), true);
  assert.strictEqual(await runs.retract(id, 'never sent'), false);
  assert.strictEqual(await runs.retract(id, 'b'), true);
  assert.strictEqual(runs.unsent(id, 'b'), false, 'taken back: not on its way any more');
  assert.strictEqual(await runs.retract(id, 'b'), false, 'only once');
  // The agent took 'a' up: too late to take it back.
  runs.push(id, 'take a', false);
  await new Promise(r => setTimeout(r, 300));
  assert.strictEqual(await runs.retract(id, 'a'), false);
  runs.stop(id);
  const ev = await ended;
  assert.deepStrictEqual(ev.unsent, ['take a'], 'a message taken back does not return to the queue');
});

test('live input: a turn that cannot take messages back says no', async () => {
  const store = { state: { pins: [] }, setListFlag() {}, save() {} };
  const provider = { id: 'p', createTurnParser: () => line => ({ events: [{ type: 'line', text: line }] }) };
  const fs = require('fs'), os = require('os'), path = require('path');
  const runs = createRuns({ store, activeBySession: new Map(), dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-retract-')), providerFor: () => provider });
  const id = runs.start(provider, { sessionId: 'busy3', cwd: process.cwd() }, { command: { file: process.execPath, args: ['-e', "process.stdin.on('data',()=>{});setTimeout(()=>{},60000)"] }, cwd: process.cwd(), env: process.env, input: 'first', liveInput: { line: t => t + '\n' } });
  await new Promise(r => setTimeout(r, 200));
  runs.push(id, 'x', true);
  assert.strictEqual(await runs.retract(id, 'x'), false);
  assert.strictEqual(runs.unsent(id, 'x'), true);
  runs.stop(id);
});

test('queue: a refused message does not strand the ones behind it, and two drains at once start one turn', async () => {
  const started = [];
  let gate; const open = new Promise(r => { gate = r; });
  const q = createQueue({ startTurn: async b => { if (b.text === 'bad') throw Object.assign(new Error('refused'), { status: 400 }); await open; started.push(b.text); return { runId: 'r' + started.length }; } });
  q.add('s', { text: 'bad' }); q.add('s', { text: 'one' }); q.add('s', { text: 'two' });
  assert.deepStrictEqual(q.waitingSessions(), ['s']);
  const first = q.drain('s'), second = q.drain('s');
  assert.strictEqual(await second, null, 'a turn is already being started for the session');
  await new Promise(r => setImmediate(r));
  assert.deepStrictEqual(q.waitingSessions(), [], 'not offered for a retry while its turn starts');
  gate();
  assert.strictEqual((await first).text, 'one', 'the refused one is dropped, the next one goes');
  assert.deepStrictEqual(started, ['one']);
  assert.deepStrictEqual(q.list('s').map(x => x.text), ['two']);
  assert.deepStrictEqual(q.waitingSessions(), ['s']);
});

test('live input: a message the CLI repeats with other text is known by its id, so the turn still settles', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-live-'));
  const store = { state: { pins: [] }, setListFlag() {}, save() {} };
  // The stand-in starts a "background task" with its first line and repeats the second by its id only.
  const script = "let n=0,b='';process.stdin.on('data',d=>{b+=d;let i;while((i=b.indexOf('\\n'))>=0){const m=JSON.parse(b.slice(0,i));b=b.slice(i+1);if(n++===0)console.log('bg:1');else{console.log('took:'+m.id);setTimeout(()=>console.log('bg:0'),100)}console.log('result:'+m.text)}}).on('end',()=>process.exit(0))";
  const provider = { id: 'p', createTurnParser: () => line => {
    const [k, v] = line.split(/:(.*)/s);
    return { events: k === 'bg' ? [{ type: 'bgtasks', count: Number(v) }] : k === 'took' ? [{ type: 'user', pushed: true, uuid: v, message: { content: 'not the text that went in' } }] : k === 'result' ? [{ type: 'result', result: v }] : [] };
  } };
  const liveInput = { line: (text, priority, id) => JSON.stringify({ text, id }) + '\n' };
  const runs = createRuns({ store, activeBySession: new Map(), dataDir, providerFor: () => provider, bgGraceMs: 100, eofExitMs: 1000 });
  const id = runs.start(provider, { sessionId: 'sid', cwd: process.cwd() }, { command: { file: process.execPath, args: ['-e', script] }, cwd: process.cwd(), env: process.env, input: 'first', liveInput });
  const done = new Promise(resolve => { runs.attach(id, { on() {} }, { writeHead() {}, write() {}, end() { resolve(true); } }); });
  for (let i = 0; i < 100 && !runs.waiting(id); i++) await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(runs.push(id, 'second'), true);
  for (let i = 0; i < 100 && runs.unsent(id, 'second'); i++) await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(runs.unsent(id, 'second'), false, 'taken up');
  assert.strictEqual(await Promise.race([done, new Promise(r => setTimeout(() => r(false), 5000))]), true, 'the turn ended');
  fs.rmSync(dataDir, { recursive: true, force: true });
});
