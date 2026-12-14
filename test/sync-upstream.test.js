'use strict';
// Repositories catch up with their upstream before a chat turn (git/service.js syncUpstream).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createGitService } = require('../src/server/git/service');

function hasGitBinary() { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } }
const skip = !hasGitBinary() && 'git is not installed';
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1', HOME: os.tmpdir() };
const g = (cwd, ...a) => execFileSync('git', a, { cwd, env: ENV, encoding: 'utf8' }).trim();

// A bare "remote", a clone of it (the chat's folder), and a second clone that pushes new work.
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-sync-'));
  const remote = path.join(root, 'remote.git'), mine = path.join(root, 'mine'), other = path.join(root, 'other');
  g(root, 'init', '-q', '--bare', '-b', 'main', remote);
  g(root, 'clone', '-q', remote, other);
  fs.writeFileSync(path.join(other, 'a.txt'), 'one\n'); fs.writeFileSync(path.join(other, 'b.txt'), 'one\n');
  g(other, 'add', '-A'); g(other, 'commit', '-qm', 'first'); g(other, 'push', '-q', 'origin', 'HEAD:main');
  g(root, 'clone', '-q', remote, mine);
  const upstreamCommit = (file, text) => { fs.writeFileSync(path.join(other, file), text); g(other, 'commit', '-qam', 'up ' + file); g(other, 'push', '-q', 'origin', 'HEAD:main'); };
  // The service's own git (the merge commit) needs an identity too: a CI runner has none.
  const svc = createGitService({ dataDir: path.join(root, 'data'), gitEnv: () => ENV });
  return { root, mine, upstreamCommit, svc };
}

test('a checkout that is only behind is fast-forwarded', { skip }, async () => {
  const { mine, upstreamCommit, svc } = setup();
  upstreamCommit('a.txt', 'two\n');
  const r = await svc.syncUpstream(mine);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].result, 'pulled');
  assert.strictEqual(r[0].behind, 1);
  assert.strictEqual(fs.readFileSync(path.join(mine, 'a.txt'), 'utf8'), 'two\n');
  // Fetched once per few minutes: an immediate second call does nothing.
  upstreamCommit('a.txt', 'three\n');
  assert.deepStrictEqual(await svc.syncUpstream(mine), []);
});

test('uncommitted edits an incoming change touches are kept and reported', { skip }, async () => {
  const { mine, upstreamCommit, svc } = setup();
  upstreamCommit('a.txt', 'two\n');
  fs.writeFileSync(path.join(mine, 'a.txt'), 'my edit\n');
  const r = await svc.syncUpstream(mine);
  assert.strictEqual(r[0].result, 'blocked');
  assert.deepStrictEqual(r[0].files, ['a.txt']);
  assert.strictEqual(fs.readFileSync(path.join(mine, 'a.txt'), 'utf8'), 'my edit\n');
});

test('local commits: a clean merge is made, a conflicting one is only reported', { skip }, async () => {
  const a = setup();
  a.upstreamCommit('a.txt', 'two\n');
  fs.writeFileSync(path.join(a.mine, 'b.txt'), 'mine\n'); g(a.mine, 'commit', '-qam', 'local b');
  const r = await a.svc.syncUpstream(a.mine);
  assert.strictEqual(r[0].result, 'merged', r[0].error);
  assert.strictEqual(fs.readFileSync(path.join(a.mine, 'a.txt'), 'utf8'), 'two\n');

  const b = setup();
  b.upstreamCommit('a.txt', 'two\n');
  fs.writeFileSync(path.join(b.mine, 'a.txt'), 'mine\n'); g(b.mine, 'commit', '-qam', 'local a');
  const head = g(b.mine, 'rev-parse', 'HEAD');
  const r2 = await b.svc.syncUpstream(b.mine);
  assert.strictEqual(r2[0].result, 'conflict');
  assert.strictEqual(g(b.mine, 'rev-parse', 'HEAD'), head);
  assert.strictEqual(g(b.mine, 'status', '--porcelain'), '');
});

test('nested repositories under the chat folder are synced too; no upstream or a detached HEAD is left alone', { skip }, async () => {
  const { root, mine, upstreamCommit, svc } = setup();
  upstreamCommit('a.txt', 'two\n');
  const lone = path.join(root, 'lone'); g(root, 'init', '-q', lone);
  const r = await svc.syncUpstream(root); // root is not a repository; mine and lone are inside it
  assert.deepStrictEqual(r.map(x => [path.basename(x.repo), x.result]), [['mine', 'pulled']]);
  const { mine: m2, upstreamCommit: up2, svc: s2 } = setup();
  up2('a.txt', 'two\n');
  g(m2, 'checkout', '-q', '--detach');
  assert.deepStrictEqual(await s2.syncUpstream(m2), []);
});

test('a repository still syncing when the wait is over is reported with the next call', { skip }, async () => {
  const { mine, upstreamCommit, svc } = setup();
  upstreamCommit('a.txt', 'two\n');
  assert.deepStrictEqual(await svc.syncUpstream(mine, { waitMs: 0 }), []);
  for (let i = 0; i < 100 && fs.readFileSync(path.join(mine, 'a.txt'), 'utf8') !== 'two\n'; i++) await new Promise(r => setTimeout(r, 50));
  // The file is there before the sync has recorded its result: ask until it is told (a busy machine takes a while).
  let r = [];
  for (let i = 0; i < 100 && !r.length; i++) { await new Promise(w => setTimeout(w, 50)); r = await svc.syncUpstream(mine); }
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].result, 'pulled');
  assert.deepStrictEqual(await svc.syncUpstream(mine), []); // told once
});
