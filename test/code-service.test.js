'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createCodeService, decode, encode, parseBlame, searchRegExp, globs } = require('../src/server/code/service');
const { createLsp, frameReader, frame, splitCommand, SERVERS } = require('../src/server/code/lsp');
const { createCodeRoutes } = require('../src/server/code/routes');
const { createDispatcher } = require('../src/server/dispatch');

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-code-')));
const rejects = (p, status) => assert.rejects(p, e => (status == null || e.status === status));

test('text files keep their encoding', () => {
  for (const enc of ['utf8', 'utf8bom', 'utf16le', 'utf16be']) {
    const text = `h${String.fromCharCode(233)}llo\nw${String.fromCharCode(246)}rld`; // accented letters, from their code points
    assert.deepStrictEqual(decode(encode(text, enc)), { encoding: enc, text }, enc);
  }
  assert.strictEqual(decode(Buffer.from([1, 2, 0, 3])), null);
});

test('list, read, write and the conflict check', async () => {
  const dir = tmp(), code = createCodeService({ dataDir: tmp() });
  fs.mkdirSync(path.join(dir, 'src')); fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, 'b.txt'), 'one\r\ntwo\r\n'); fs.writeFileSync(path.join(dir, 'a10.txt'), ''); fs.writeFileSync(path.join(dir, 'a2.txt'), ''); fs.writeFileSync(path.join(dir, '.DS_Store'), '');
  const l = await code.list(dir);
  assert.deepStrictEqual(l.entries.map(e => e.name), ['src', 'a2.txt', 'a10.txt', 'b.txt']);
  assert.strictEqual(l.entries[0].dir, true);
  await rejects(code.list(path.join(dir, 'nope')), 404);
  await rejects(code.list('relative'), 400);

  const f = path.join(dir, 'b.txt');
  const r = await code.read(f);
  assert.strictEqual(r.text, 'one\r\ntwo\r\n'); assert.strictEqual(r.encoding, 'utf8'); assert.strictEqual(r.readonly, false);
  const w = await code.write({ path: f, text: 'changed', mtime: r.mtime });
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'changed');
  // Someone else writes the file: the stale save is refused, a forced one goes through.
  fs.writeFileSync(f, 'theirs'); fs.utimesSync(f, new Date(), new Date(Date.now() + 5000));
  await assert.rejects(code.write({ path: f, text: 'mine', mtime: w.mtime }), e => e.status === 409 && e.conflict === 'changed');
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'theirs');
  await code.write({ path: f, text: 'mine', mtime: w.mtime, force: true });
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'mine');
  fs.unlinkSync(f);
  await assert.rejects(code.write({ path: f, text: 'x', mtime: 1 }), e => e.status === 409 && e.conflict === 'deleted');
  await code.write({ path: f, text: 'x', create: true });

  fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 0]));
  assert.strictEqual((await code.read(path.join(dir, 'bin.dat'))).binary, true);
  fs.writeFileSync(path.join(dir, 'p.png'), Buffer.from([137, 80, 78, 71]));
  assert.match((await code.read(path.join(dir, 'p.png'))).image, /^data:image\/png;base64,/);
  const st = await code.stat([f, path.join(dir, 'gone')]);
  assert.deepStrictEqual(st.map(x => x.exists), [true, false]);
});

test('create, rename, copy and delete (to the trash)', async () => {
  const dir = tmp(), data = tmp(), code = createCodeService({ dataDir: data });
  const a = (await code.create({ path: path.join(dir, 'x', 'y', 'a.js') })).path;
  assert.ok(fs.existsSync(a));
  await rejects(code.create({ path: a }), 409);
  await code.create({ path: path.join(dir, 'd'), dir: true });
  const b = (await code.rename({ from: a, to: path.join(dir, 'x', 'b.js') })).path;
  assert.ok(!fs.existsSync(a) && fs.existsSync(b));
  await rejects(code.rename({ from: b, to: path.join(dir, 'd') }), 409);
  await rejects(code.rename({ from: path.join(dir, 'x'), to: path.join(dir, 'x', 'y', 'x') }));
  const c = (await code.copy({ from: b })).path;
  assert.strictEqual(path.basename(c), 'b copy.js');
  const r = await code.remove([b, path.join(dir, 'd')]);
  assert.ok(!fs.existsSync(b) && !fs.existsSync(path.join(dir, 'd')));
  assert.strictEqual(fs.readdirSync(r.trash).length, 2);
  await rejects(code.remove([path.parse(dir).root]));
  // With a desktop shell the system trash is used.
  const trashed = [];
  const code2 = createCodeService({ dataDir: data, hooks: () => ({ trashItem: async p => { trashed.push(p); fs.rmSync(p, { recursive: true }); } }) });
  await code2.remove([c]);
  assert.deepStrictEqual(trashed, [c]);
});

test('Find in Files: patterns, masks and the plain scan', async () => {
  assert.ok(searchRegExp({ query: 'a.b' }).test('xA.Bx'));
  assert.ok(!searchRegExp({ query: 'a.b' }).test('axb'));
  assert.ok(!searchRegExp({ query: 'cat', wholeWord: true }).test('concat'));
  assert.ok(!searchRegExp({ query: 'Cat', matchCase: true }).test('cat'));
  assert.deepStrictEqual(globs('*.js, src/ ,'), ['*.js', 'src/**']);
  const dir = tmp(), code = createCodeService({ dataDir: tmp() });
  fs.mkdirSync(path.join(dir, 'src')); fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'const needle = 1;\n  needle + needle;\n');
  fs.writeFileSync(path.join(dir, 'b.md'), 'no match\nNEEDLE here\n');
  fs.writeFileSync(path.join(dir, 'node_modules', 'c.js'), 'needle');
  const run = o => new Promise((resolve, reject) => { const found = []; try { code.search(dir, { engine: 'scan', ...o }, ev => { if (ev.matches) found.push(...ev.matches); if (ev.done) resolve({ found, ev }); }); } catch (e) { reject(e); } });
  let r = await run({ query: 'needle' });
  assert.strictEqual(r.ev.count, 3); assert.strictEqual(r.ev.files, 2); assert.strictEqual(r.ev.engine, 'scan');
  const two = r.found.find(m => m.line === 2 && path.basename(m.file) === 'a.js');
  assert.deepStrictEqual(two.ranges, [[2, 8], [11, 17]]); assert.strictEqual(two.col, 3);
  r = await run({ query: 'needle', matchCase: true, include: '*.js' });
  assert.deepStrictEqual(r.found.map(m => path.basename(m.file)), ['a.js', 'a.js']);
  r = await run({ query: 'needle', exclude: 'src/' });
  assert.deepStrictEqual(r.found.map(m => path.basename(m.file)), ['b.md']);
  r = await run({ query: 'ne+dle\\s=', regex: true });
  assert.strictEqual(r.ev.count, 1);
  r = await run({ query: 'needle', max: 2 });
  assert.strictEqual(r.ev.count, 2); assert.strictEqual(r.ev.truncated, true);
  assert.throws(() => code.search(dir, { query: '(', regex: true }, () => {}));
  assert.throws(() => code.search(dir, { query: '' }, () => {}));
});

test('git: status, committed text, blame and change notices', async t => {
  let ok = true; try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { ok = false; }
  if (!ok) { t.skip('git not installed'); return; }
  const dir = tmp(), code = createCodeService({ dataDir: tmp() });
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' } });
  git('init', '-q', '-b', 'main'); fs.writeFileSync(path.join(dir, '.gitignore'), 'out/\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n'); fs.mkdirSync(path.join(dir, 'out')); fs.writeFileSync(path.join(dir, 'out', 'x'), '');
  git('add', '.'); git('commit', '-q', '-m', 'first');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n2\n'); fs.mkdirSync(path.join(dir, 'new')); fs.writeFileSync(path.join(dir, 'new', 'n.txt'), 'n');
  const g = await code.gitInfo(dir);
  assert.strictEqual(g.top, dir); assert.strictEqual(g.branch, 'main');
  assert.deepStrictEqual(g.files.map(([p, k]) => [path.relative(dir, p), k]).sort(), [['a.txt', 'modified'], ['new', 'untracked']]);
  assert.ok(g.files.find(([p]) => /new[\\/]$/.test(p)), 'an untracked folder ends in a separator');
  assert.strictEqual((await code.list(dir)).entries.find(e => e.name === 'out').ignored, true);
  assert.strictEqual((await code.head(path.join(dir, 'a.txt'))).text, 'one\ntwo\n');
  assert.strictEqual((await code.head(path.join(dir, 'new', 'n.txt'))).text, null);
  const b = await code.blame(path.join(dir, 'a.txt'));
  assert.strictEqual(b.lines.length, 2); assert.ok(b.commits.some(c => c.author === 'T' && c.summary === 'first'));
  assert.deepStrictEqual((await code.gitInfo(os.tmpdir())).top === dir, false);
  const events = [];
  const sub = await code.subscribe(dir, ev => events.push(ev));
  await new Promise(r => setTimeout(r, 400));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  await new Promise(r => setTimeout(r, 900));
  sub.close();
  assert.ok(events.some(e => e.ready));
  if (!events.some(e => e.ready && e.partial)) assert.ok(events.some(e => e.kinds && (e.paths === null || e.paths.includes(path.join(dir, 'a.txt')))), JSON.stringify(events));
  assert.deepStrictEqual(code.watching(), []);
});

test('parseBlame reads porcelain output', () => {
  const sha = 'a'.repeat(40), sha2 = 'b'.repeat(40);
  const out = [`${sha} 1 1 2`, 'author Ann', 'author-time 1700000000', 'summary First', '\tline one', `${sha} 2 2`, '\tline two', `${sha2} 1 3 1`, 'author Bob', 'author-time 1700000100', 'summary Second', '\tline three'].join('\n');
  const b = parseBlame(out);
  assert.deepStrictEqual(b.lines, [0, 0, 1]);
  assert.deepStrictEqual(b.commits.map(c => [c.author, c.summary, c.time]), [['Ann', 'First', 1700000000000], ['Bob', 'Second', 1700000100000]]);
});

test('language servers: framing, commands and a round trip', async () => {
  const got = [];
  const push = frameReader(m => got.push(m));
  const bytes = Buffer.concat([frame({ a: 1 }), frame({ b: 'h' + String.fromCharCode(233) })]);
  push(bytes.subarray(0, 7)); push(bytes.subarray(7, 40)); push(bytes.subarray(40));
  assert.deepStrictEqual(got, [{ a: 1 }, { b: 'h' + String.fromCharCode(233) }]);
  assert.deepStrictEqual(splitCommand('"/a b/server" --stdio \'x y\''), ['/a b/server', '--stdio', 'x y']);
  assert.ok(SERVERS.every(s => s.id && s.languages.length && s.commands.length), 'every server has languages and a command');

  const fake = path.join(__dirname, 'fixtures', 'fake-lsp.js'), root = tmp();
  const prefs = { codeLsp: { go: { command: `"${process.execPath}" "${fake}" --serve` }, rust: { off: true } } };
  const lsp = createLsp({ dataDir: tmp(), prefs: () => prefs });
  const list = lsp.servers(root);
  assert.strictEqual(list.find(s => s.id === 'go').from, 'settings');
  assert.strictEqual(list.find(s => s.id === 'rust').off, true);
  assert.throws(() => lsp.open(root, 'rust', () => {}), /turned off/);
  assert.throws(() => lsp.open(root, 'nope', () => {}), /unknown/);
  const events = [];
  let wake = () => {};
  const next = pred => new Promise((resolve, reject) => { const t = setTimeout(() => reject(new Error('timeout: ' + JSON.stringify(events))), 8000); const check = () => { const e = events.find(pred); if (e) { clearTimeout(t); resolve(e); } }; wake = check; check(); });
  const s = lsp.open(root, 'go', ev => { events.push(ev); wake(); });
  assert.strictEqual(events[0].sid, s.sid);
  lsp.send(s.sid, [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { jsonrpc: '2.0', id: 2, method: 'textDocument/hover', params: {} }]);
  assert.strictEqual((await next(e => e.msg && e.msg.id === 1)).msg.result.serverInfo.name, 'fake');
  const r2 = (await next(e => e.msg && e.msg.id === 2)).msg.result;
  assert.strictEqual(r2.echo, 'textDocument/hover'); assert.strictEqual(fs.realpathSync(r2.cwd), root);
  assert.throws(() => lsp.send(s.sid, [{ nope: 1 }]));
  assert.strictEqual(lsp.running(), 1);
  s.close();
  assert.strictEqual(lsp.running(), 0);
  assert.throws(() => lsp.send(s.sid, []), /not running/);
});

test('/api/code routes: reads, writes with conflict details and a search stream', async () => {
  const dir = tmp(), data = tmp();
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const readBody = req => new Promise(resolve => { let b = ''; req.on('data', c => { b += c; }); req.on('end', () => resolve(b ? JSON.parse(b) : {})); });
  const codeRoute = createCodeRoutes({ code: createCodeService({ dataDir: data }), lsp: createLsp({ dataDir: data }), json, readBody });
  const { request, stream } = createDispatcher(async (req, res, url) => { if (!(await codeRoute(req, res, url))) json(res, 404, { error: 'not found' }); });
  const q = encodeURIComponent;
  const f = path.join(dir, 'a.txt'); fs.writeFileSync(f, 'hello world\n');
  let r = await request('GET', `/api/code/read?path=${q(f)}`);
  assert.strictEqual(r.status, 200); const file = JSON.parse(r.body); assert.strictEqual(file.text, 'hello world\n');
  r = await request('POST', '/api/code/write', { path: f, text: 'x', mtime: file.mtime - 5000 });
  assert.strictEqual(r.status, 409); assert.strictEqual(JSON.parse(r.body).conflict, 'changed');
  r = await request('POST', '/api/code/write', { path: f, text: 'hello there\n', mtime: file.mtime });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await request('POST', '/api/code/read', {})).status, 405);
  assert.strictEqual((await request('GET', '/api/code/nothing')).status, 404);
  assert.strictEqual((await request('GET', '/api/code/list?dir=relative')).status, 400);
  r = await request('GET', `/api/code/lsp/servers?root=${q(dir)}`);
  assert.ok(JSON.parse(r.body).servers.some(s => s.id === 'typescript'));
  const events = await new Promise(resolve => { const evs = []; stream(`/api/code/search?root=${q(dir)}&q=hello&engine=scan`, d => evs.push(JSON.parse(d)), () => resolve(evs)); });
  assert.strictEqual(events.find(e => e.matches).matches[0].text, 'hello there');
  assert.strictEqual(events[events.length - 1].done, true);
  const err = await new Promise(resolve => stream('/api/code/search?root=relative&q=x', () => {}, e => resolve(e)));
  assert.strictEqual(err.status, 400);
});
