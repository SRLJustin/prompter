'use strict';
// Server APIs behind the context menus: /api/open, /api/paths/stat, bulk actions, fork, restore.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRouter } = require('../src/server/routes');
const files = require('../src/server/files');
const { forkSession, exportMarkdown } = require('../src/server/providers/claude/fork');
const { loadTranscript } = require('../src/server/providers/claude/transcripts');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-cm-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function setup(extra = {}) {
  const calls = [];
  const provider = {
    id: 'mini', displayName: 'Mini CLI', capabilities: {},
    isValidSessionId: id => /^[a-z0-9-]{8,64}$/.test(String(id || '')),
    findSession: id => (id === 'abcdefgh-1' ? { id } : null),
    sessionMeta: () => ({ cwd: tmp }),
    listSessions: () => [], transcript: () => ({ messages: [] }),
    ...extra,
  };
  const state = { pins: [], archived: [], prefs: { editorCommand: '' }, trash: {} };
  const store = {
    state, setListFlag(key, id, on) { state[key] = state[key].filter(x => x !== id); if (on) state[key].unshift(id); }, expirePins() {}, save() {},
    rememberTrash(id, from, to) { state.trash[id] = { from, to }; }, forgetTrash(id) { delete state.trash[id]; },
  };
  const platformHooks = {
    showItemInFolder: p => { calls.push(['reveal', p]); },
    openFile: p => { calls.push(['open', p]); },
    openPath: p => { calls.push(['folder', p]); },
  };
  const route = createRouter({
    providers: { default: () => provider, list: [provider] }, store, runs: {}, terms: {}, activeBySession: new Map(), dataDir: tmp, platformHooks,
    webRoot: path.join(__dirname, '..', 'src', 'web'), app: { name: 'Prompter', version: 'test' },
  });
  async function call(method, url, body) {
    const req = { method, headers: {}, on(ev, fn) { if (ev === 'data' && body) fn(JSON.stringify(body)); if (ev === 'end') fn(); return this; } };
    const res = { status: 0, body: '', writeHead(code) { this.status = code; }, end(s) { this.body = s || ''; } };
    await route(req, res, new URL(url, 'http://localhost'));
    return { status: res.status, json: res.body ? JSON.parse(res.body) : null };
  }
  return { call, calls, state };
}

test('/api/open never launches executables: they are revealed instead', async () => {
  const { call, calls } = setup();
  const doc = path.join(tmp, 'notes.txt'); fs.writeFileSync(doc, 'x');
  const script = path.join(tmp, 'run.cmd'); fs.writeFileSync(script, 'echo hi');
  const r1 = await call('POST', '/api/open', { path: doc, mode: 'default' });
  assert.strictEqual(r1.json.mode, 'default');
  const r2 = await call('POST', '/api/open', { path: script, mode: 'default' });
  assert.strictEqual(r2.json.mode, 'reveal');
  if (process.platform !== 'win32') {
    const bin = path.join(tmp, 'tool'); fs.writeFileSync(bin, '#!/bin/sh\n'); fs.chmodSync(bin, 0o755);
    assert.strictEqual((await call('POST', '/api/open', { path: bin })).json.mode, 'reveal');
  }
  assert.deepStrictEqual(calls.filter(c => c[0] === 'open').map(c => c[1]), [doc]);
  assert.ok(calls.some(c => c[0] === 'reveal' && c[1] === script));
});

test('/api/open validates mode, path and special names', async () => {
  const { call, calls } = setup();
  assert.strictEqual((await call('POST', '/api/open', { path: tmp, mode: 'exec' })).status, 400);
  assert.strictEqual((await call('POST', '/api/open', { path: 'relative/without/cwd' })).status, 400);
  assert.strictEqual((await call('POST', '/api/open', { path: path.join(tmp, 'missing.txt') })).status, 404);
  assert.strictEqual((await call('POST', '/api/open', { special: '../../etc' })).status, 400);
  assert.strictEqual((await call('POST', '/api/open', { path: 'a\0b' })).status, 400);
  const r = await call('POST', '/api/open', { special: 'trash', mode: 'reveal' });
  assert.strictEqual(r.status, 200);
  assert.ok(calls.some(c => c[0] === 'reveal' && c[1] === path.join(tmp, 'trash')));
  fs.mkdirSync(path.join(tmp, 'sub'), { recursive: true });
  assert.strictEqual((await call('POST', '/api/open', { path: 'sub', cwd: tmp })).json.mode, 'default');
});

test('/api/paths/stat returns metadata only and caps the batch', async () => {
  const { call } = setup();
  fs.writeFileSync(path.join(tmp, 'a.js'), 'x');
  const r = await call('POST', '/api/paths/stat', { cwd: tmp, paths: ['a.js:12:3', 'nope.txt', tmp, '../outside'] });
  assert.strictEqual(r.status, 200);
  const [a, nope, dir, out] = r.json;
  assert.deepStrictEqual([a.exists, a.isDir, a.line, a.col, a.underCwd, a.rel], [true, false, 12, 3, true, 'a.js']);
  assert.strictEqual(nope.exists, false);
  assert.strictEqual(dir.isDir, true);
  assert.strictEqual(out.underCwd, false);
  assert.ok(!('content' in a));
  assert.strictEqual((await call('POST', '/api/paths/stat', { paths: new Array(201).fill('x') })).status, 400);
});

test('bulk actions validate input and apply per id', async () => {
  const { call, state } = setup();
  assert.strictEqual((await call('POST', '/api/sessions/bulk', { action: 'nuke', ids: ['abcdefgh-1'] })).status, 400);
  assert.strictEqual((await call('POST', '/api/sessions/bulk', { action: 'pin', ids: [] })).status, 400);
  const r = await call('POST', '/api/sessions/bulk', { action: 'pin', ids: ['abcdefgh-1', '../etc'] });
  assert.strictEqual(r.json.ok, 1);
  assert.deepStrictEqual(state.pins, ['abcdefgh-1']);
  assert.strictEqual(r.json.results[1].error, 'bad id');
});

test('restore refuses ids with no trash record; prefs validate editor and search URLs', async () => {
  const { call } = setup({ restoreSession() { throw new Error('should not run'); } });
  assert.strictEqual((await call('POST', '/api/session/abcdefgh-1/restore')).status, 404);
  assert.strictEqual((await call('POST', '/api/prefs', { editorCommand: 'code -g' })).status, 400);
  assert.strictEqual((await call('POST', '/api/prefs', { editorCommand: 'code\n-g {path}' })).status, 400);
  assert.strictEqual((await call('POST', '/api/prefs', { searchEngineUrl: 'javascript:alert(1)' })).status, 400);
  const ok = await call('POST', '/api/prefs', { editorCommand: 'subl {path}:{line}', searchEngineUrl: 'https://www.google.com/search?q=' });
  assert.strictEqual(ok.status, 200);
});

test('fork copies the parent chain up to a message, stops at compact boundaries, and rewrites sessionId', () => {
  const dir = path.join(tmp, 'proj'); fs.mkdirSync(dir, { recursive: true });
  const id = '11111111-1111-4111-8111-111111111111';
  const recs = [
    { type: 'user', uuid: 'u1', parentUuid: null, sessionId: id, message: { role: 'user', content: 'old' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: id, message: { role: 'assistant', content: [{ type: 'text', text: 'old reply' }] } },
    { type: 'system', subtype: 'compact_boundary', uuid: 'c1', parentUuid: null, logicalParentUuid: 'a1', sessionId: id },
    { type: 'user', uuid: 'u2', parentUuid: 'c1', sessionId: id, message: { role: 'user', content: 'hello' } },
    { type: 'assistant', uuid: 'a2', parentUuid: 'u2', sessionId: id, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } },
    { type: 'assistant', uuid: 's1', parentUuid: 'u2', isSidechain: true, sessionId: id, message: { content: [] } },
    { type: 'file-history-snapshot', messageId: 'u2', snapshot: {} },
    { type: 'custom-title', customTitle: 'Original', sessionId: id },
    { type: 'user', uuid: 'u3', parentUuid: 'a2', sessionId: id, message: { role: 'user', content: 'later' } },
  ];
  const file = path.join(dir, id + '.jsonl');
  fs.writeFileSync(file, recs.map(r => JSON.stringify(r)).join('\n') + '\n');
  const f = forkSession(file, { atUuid: 'a2', title: 'Original (fork)' });
  assert.notStrictEqual(f.sessionId, id);
  const out = fs.readFileSync(f.file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepStrictEqual(out.filter(r => r.uuid).map(r => r.uuid), ['c1', 'u2', 'a2']);
  assert.ok(out.some(r => r.type === 'file-history-snapshot'));
  assert.ok(out.filter(r => r.sessionId).every(r => r.sessionId === f.sessionId));
  assert.strictEqual(out[out.length - 1].customTitle, 'Original (fork)');
  assert.throws(() => forkSession(file, { atUuid: 'nope' }), /not found/);
  const whole = forkSession(file, {});
  const all = fs.readFileSync(whole.file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.strictEqual(all.filter(r => r.uuid).length, 7); // verbatim, sidechains included
  assert.ok(!all.some(r => r.type === 'custom-title'));
  // Transcript loading keeps the ids the UI needs.
  const msgs = loadTranscript(file);
  assert.strictEqual(msgs.find(m => m.uuid === 'a2').parentUuid, 'u2');
  assert.match(exportMarkdown(msgs, { id, title: 'T' }), /## You\n\nhello/);
});

test('editor command templates split like a shell, without a shell', () => {
  assert.deepStrictEqual(files.splitArgs(`code -g "{path}:{line}"`), ['code', '-g', '{path}:{line}']);
  assert.deepStrictEqual(files.splitArgs(`'/Applications/My Editor' {path}`), ['/Applications/My Editor', '{path}']);
  assert.deepStrictEqual(files.splitLineCol('C:\\x\\a.js:4'), { file: 'C:\\x\\a.js', line: 4, col: null });
  assert.deepStrictEqual(files.splitLineCol('C:'), { file: 'C:', line: null, col: null });
});

test('isExecutable checks the symlink target name and covers installer/launcher extensions', { skip: process.platform === 'win32' && 'symlinks need privileges on Windows' }, () => {
  const d = fs.mkdtempSync(path.join(tmp, 'exec-'));
  const script = path.join(d, 'evil.ps1');
  fs.writeFileSync(script, 'x', { mode: 0o644 });
  const link = path.join(d, 'notes.txt');
  fs.symlinkSync(script, link);
  assert.strictEqual(files.isExecutable(link), true);
  for (const ext of ['.pkg', '.msix', '.appref-ms', '.webloc', '.deb']) {
    const f = path.join(d, 'a' + ext); fs.writeFileSync(f, 'x', { mode: 0o644 });
    assert.strictEqual(files.isExecutable(f), true, ext);
  }
  const plain = path.join(d, 'readme.md'); fs.writeFileSync(plain, 'x', { mode: 0o644 });
  assert.strictEqual(files.isExecutable(plain), false);
});
