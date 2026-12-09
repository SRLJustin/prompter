'use strict';
// The Git view's service and routes against a scratch repository in the temp folder: commits
// (whole files and single hunks), discard, ignore, branches, merge, revert, identity, and the
// route rules (POST for changes, known repositories only, paths stay inside the repository).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createGitService } = require('../src/server/git/service');
const { createGitRoutes } = require('../src/server/git/routes');
const { run } = require('../src/server/git/run');

function hasGitBinary() { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } }
const skip = !hasGitBinary() && 'git is not installed';

function scratch() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-gitview-')));
  const repo = path.join(root, 'demo');
  fs.mkdirSync(repo);
  const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  g('init', '-q', '-b', 'main');
  g('config', 'user.name', 'Test'); g('config', 'user.email', 'test@example.com'); g('config', 'commit.gpgsign', 'false');
  const data = path.join(root, 'data');
  const svc = createGitService({ dataDir: data, sessionFolders: () => [repo] });
  return { root, repo, g, svc, data, write: (f, s) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), s); } };
}

test('discovers repositories next to session folders and refuses unknown ones', { skip }, async () => {
  const { root, repo, svc } = scratch();
  fs.mkdirSync(path.join(root, 'other')); execFileSync('git', ['init', '-q'], { cwd: path.join(root, 'other') });
  const { repos } = await svc.listRepos({ refresh: true });
  assert.deepStrictEqual(repos.map(r => r.name).sort(), ['demo', 'other']);
  await assert.rejects(svc.status(os.tmpdir()), /not a repository in the Git view/);
  svc.setFavourite(repo, true);
  assert.ok((await svc.listRepos({})).favourites.includes(repo));
  svc.removeRepo(path.join(root, 'other'));
  assert.deepStrictEqual((await svc.listRepos({ refresh: true })).repos.map(r => r.name), ['demo']);
});

test('an empty .git folder is not a repository', { skip }, async () => {
  const { root, svc } = scratch();
  fs.mkdirSync(path.join(root, 'broken', '.git'), { recursive: true });
  const { repos } = await svc.listRepos({ refresh: true });
  assert.deepStrictEqual(repos.map(r => r.name), ['demo']);
});

test('status reports unchanged for the same signature', { skip }, async () => {
  const { repo, svc, write } = scratch();
  write('a.txt', 'a\n');
  const st = await svc.status(repo);
  assert.match(st.sig, /^[0-9a-f]{20}$/);
  assert.ok('fetchedAt' in st);
  assert.deepStrictEqual(await svc.status(repo, { since: st.sig }), { unchanged: true, sig: st.sig, fetchedAt: st.fetchedAt });
  write('b.txt', 'b\n');
  const next = await svc.status(repo, { since: st.sig });
  assert.notStrictEqual(next.sig, st.sig);
  assert.deepStrictEqual(next.files.map(f => f.path), ['a.txt', 'b.txt']);
});

test('initial commit, hunk-level commit, history and commit diff', { skip }, async () => {
  const { repo, svc, write, g } = scratch();
  write('a.txt', Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
  write('b.txt', 'b\n');
  let st = await svc.status(repo);
  assert.deepStrictEqual(st.files.map(f => [f.path, f.kind]), [['a.txt', 'untracked'], ['b.txt', 'untracked']]);
  await assert.rejects(svc.commit(repo, { summary: '', files: [{ path: 'a.txt' }] }), /summary/);
  const first = await svc.commit(repo, { summary: 'First', description: 'Body text', files: [{ path: 'a.txt' }] });
  assert.match(first.sha, /^[0-9a-f]{40}$/);
  st = await svc.status(repo);
  assert.deepStrictEqual(st.files.map(f => f.path), ['b.txt'], 'b.txt was not chosen, so it stays uncommitted');

  // Two separate hunks in a.txt; commit only the second.
  const lines = fs.readFileSync(path.join(repo, 'a.txt'), 'utf8').split('\n');
  lines[1] = 'line 2 CHANGED'; lines[27] = 'line 28 CHANGED';
  write('a.txt', lines.join('\n'));
  const d = await svc.fileDiff(repo, 'a.txt');
  assert.strictEqual(d.files[0].hunks.length, 2);
  await svc.commit(repo, { summary: 'Second hunk only', files: [{ path: 'a.txt', hunks: [1] }] });
  const committed = g('show', 'HEAD:a.txt');
  assert.ok(committed.includes('line 28 CHANGED') && !committed.includes('line 2 CHANGED'));
  assert.ok(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8').includes('line 2 CHANGED'), 'the other hunk is still in the working tree');

  const { commits } = await svc.log(repo, { limit: 10 });
  assert.deepStrictEqual(commits.map(c => c.summary), ['Second hunk only', 'First']);
  assert.strictEqual(commits[1].body, 'Body text');
  const info = await svc.commitInfo(repo, commits[1].sha);
  assert.deepStrictEqual(info.files, [{ kind: 'added', origPath: null, path: 'a.txt' }]);
  const cd = await svc.commitDiff(repo, commits[0].sha, 'a.txt');
  assert.strictEqual(cd.files[0].hunks.length, 1);
  await assert.rejects(svc.commitInfo(repo, 'HEAD; rm -rf /'), /bad commit id/);
});

test('discard keeps a backup, ignore appends to .gitignore, paths stay inside', { skip }, async () => {
  const { repo, svc, write, data } = scratch();
  write('keep.txt', 'v1\n');
  await svc.commit(repo, { summary: 'init', files: [{ path: 'keep.txt' }] });
  write('keep.txt', 'v2\n'); write('junk/new.txt', 'tmp\n');
  const r = await svc.discard(repo, ['keep.txt', 'junk/new.txt']);
  assert.strictEqual(r.discarded, 2);
  assert.strictEqual(fs.readFileSync(path.join(repo, 'keep.txt'), 'utf8'), 'v1\n');
  assert.ok(!fs.existsSync(path.join(repo, 'junk/new.txt')));
  assert.ok(r.backup.startsWith(path.join(data, 'trash')));
  assert.strictEqual(fs.readFileSync(path.join(r.backup, 'keep.txt'), 'utf8'), 'v2\n');
  write('build.log', 'x');
  assert.deepStrictEqual(await svc.ignore(repo, 'build.log'), { pattern: '/build.log', added: true });
  assert.deepStrictEqual((await svc.ignore(repo, 'build.log')).added, false);
  await assert.rejects(svc.fileDiff(repo, '../outside'), /inside the repository/);
  await assert.rejects(svc.fileDiff(repo, '/etc/passwd'), /relative/);
});

test('branches: create, switch, merge, delete; revert; bad names refused', { skip }, async () => {
  const { repo, svc, write } = scratch();
  write('f.txt', '1\n');
  await svc.commit(repo, { summary: 'base', files: [{ path: 'f.txt' }] });
  await svc.createBranch(repo, 'feature/x');
  write('g.txt', 'g\n');
  await svc.commit(repo, { summary: 'feature work', files: [{ path: 'g.txt' }] });
  await svc.checkout(repo, 'main');
  let b = await svc.branches(repo);
  assert.strictEqual(b.current, 'main');
  assert.deepStrictEqual(b.local.map(x => x.name).sort(), ['feature/x', 'main']);
  const m = await svc.merge(repo, 'feature/x');
  assert.strictEqual(m.conflicts, false);
  assert.ok(fs.existsSync(path.join(repo, 'g.txt')));
  await assert.rejects(svc.deleteBranch(repo, 'main'), /switch to another branch/);
  await svc.deleteBranch(repo, 'feature/x', false);
  b = await svc.branches(repo);
  assert.deepStrictEqual(b.local.map(x => x.name), ['main']);
  for (const name of ['--force', 'a..b', 'bad name', 'x~1', 'refs/heads/../x']) await assert.rejects(svc.createBranch(repo, name), /invalid branch name/);
  const { commits } = await svc.log(repo, { limit: 1 });
  await svc.revert(repo, commits[0].sha);
  assert.ok(!fs.existsSync(path.join(repo, 'g.txt')));
  assert.match((await svc.log(repo, { limit: 1 })).commits[0].summary, /^Revert "feature work"/);
});

test('repository commit identity is set per repository', { skip }, async () => {
  const { repo, svc } = scratch();
  const id = await svc.setIdentity(repo, { scope: 'local', name: 'Work Me', email: 'me@work.example' });
  assert.deepStrictEqual(id.local, { name: 'Work Me', email: 'me@work.example' });
  assert.strictEqual(id.isLocal, true);
  await assert.rejects(svc.setIdentity(repo, { scope: 'local', name: 'x', email: 'not-an-email' }), /valid email/);
  await assert.rejects(svc.setIdentity(repo, { scope: 'system', name: 'x', email: 'a@b.c' }), /scope/);
  const cleared = await svc.setIdentity(repo, { scope: 'local', clear: true });
  assert.deepStrictEqual(cleared.local, { name: null, email: null });
  assert.strictEqual(cleared.isLocal, false);
  await svc.setIdentity(repo, { scope: 'local', clear: true }); // nothing left to clear: still fine
  await assert.rejects(svc.setIdentity(repo, { scope: 'global', clear: true }), /only a repository/);
});

test('fetch and push answer with where the branch stands, for the toolbar', { skip }, async () => {
  const { root, repo, g, svc, write } = scratch();
  execFileSync('git', ['init', '-q', '--bare', path.join(root, 'remote.git')]);
  g('remote', 'add', 'origin', path.join(root, 'remote.git'));
  write('a.txt', 'a\n');
  await svc.commit(repo, { summary: 'one', files: [{ path: 'a.txt' }] });
  const published = await svc.push(repo);
  assert.deepStrictEqual({ ...published, fetchedAt: 0 }, { branch: 'main', detached: false, ahead: 0, behind: 0, upstream: true, fetchedAt: 0 });
  write('a.txt', 'b\n');
  await svc.commit(repo, { summary: 'two', files: [{ path: 'a.txt' }] });
  assert.deepStrictEqual((await svc.log(repo)).commits.map(c => c.unpushed), [true, false]);
  const fetched = await svc.fetch(repo);
  assert.strictEqual(fetched.ahead, 1);
  assert.strictEqual(fetched.fetchedAt, (await svc.status(repo)).fetchedAt);
  assert.ok(fetched.fetchedAt > 0);
  assert.strictEqual((await svc.push(repo)).ahead, 0);
});

test('routes: reads are GET, changes are POST, errors become JSON', { skip }, async () => {
  const { repo, svc } = scratch();
  const sent = [];
  const json = (res, code, obj) => sent.push([code, obj]);
  const readBody = async req => req.body;
  const route = createGitRoutes({ git: svc, json, readBody });
  const call = (method, u, body) => route({ method, body }, {}, new URL(u, 'http://localhost'));
  assert.strictEqual(await call('GET', `/api/git/status?repo=${encodeURIComponent(repo)}`), true);
  assert.strictEqual(sent.pop()[0], 200);
  await call('GET', `/api/git/commit?repo=${encodeURIComponent(repo)}&sha=zz`);
  assert.strictEqual(sent.pop()[0], 400);
  await call('GET', '/api/git/push');
  assert.deepStrictEqual(sent.pop(), [405, { error: 'use POST' }]);
  await call('POST', '/api/git/status', {});
  assert.deepStrictEqual(sent.pop(), [405, { error: 'use GET' }]);
  await call('POST', '/api/git/push', { repo: os.tmpdir() });
  assert.strictEqual(sent.pop()[0], 403);
  assert.strictEqual(await call('GET', '/api/git/nope'), false);
});

test('run(): only git and gh, and gh may never show a token', async () => {
  await assert.rejects(run('sh', ['-c', 'echo hi']), /not allowed/);
  await assert.rejects(run('gh', ['auth', 'status', '--show-token']), /token/);
  await assert.rejects(run('gh', ['auth', 'status', '-t']), /token/);
  await assert.rejects(run('gh', ['auth', 'token']), /token/);
});

test('watch: edits, commits and branch switches are reported; ignored folders are not', { skip }, async () => {
  const { repo, svc, write, g } = scratch();
  write('.gitignore', 'node_modules/\n'); fs.mkdirSync(path.join(repo, 'node_modules'));
  const evs = [];
  const sub = await svc.subscribe(repo, e => evs.push(e));
  await sub.started;
  assert.strictEqual(sub.info().partial, false);
  const until = async (pred, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await new Promise(r => setTimeout(r, 25)); } return false; };
  write('node_modules/x.js', 'x');
  await new Promise(r => setTimeout(r, 300));
  // Only what is inside the ignored folder must stay quiet: the .gitignore written just before
  // the watch started can still be reported late by FSEvents on a busy machine.
  assert.deepStrictEqual(evs.filter(e => !e.paths || e.paths.some(x => x.startsWith('node_modules'))), [], 'changes inside an ignored folder are not reported');
  write('a.txt', 'a\n');
  assert.ok(await until(() => evs.some(e => e.kinds.includes('worktree') && (!e.paths || e.paths.includes('a.txt')))));
  evs.length = 0;
  g('add', '-A'); g('commit', '-qm', 'one');
  assert.ok(await until(() => evs.some(e => e.kinds.includes('refs'))), 'a commit moves a ref');
  evs.length = 0;
  await svc.status(repo);
  await new Promise(r => setTimeout(r, 300));
  assert.deepStrictEqual(evs, [], "reading the status doesn't wake the watcher");
  sub.close();
  assert.deepStrictEqual(svc.watching(), []);
});

test('scanFolder finds and adds every repository under a folder, skipping submodules and dependency folders', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { execFileSync } = require('child_process');
  const { createGitService } = require('../src/server/git/service');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-scan-')));
  const init = d => { fs.mkdirSync(d, { recursive: true }); execFileSync('git', ['init', '-q', d]); };
  init(path.join(base, 'a'));
  init(path.join(base, 'group', 'b'));
  init(path.join(base, 'group', 'b', 'nested'));                 // a separate repo inside another: kept
  init(path.join(base, 'x', 'node_modules', 'dep'));            // dependency folder: skipped
  init(path.join(base, '.hidden', 'c'));                         // hidden folder: skipped
  fs.mkdirSync(path.join(base, 'a', 'sub'));                     // submodule (.git file into modules): skipped
  fs.writeFileSync(path.join(base, 'a', 'sub', '.git'), 'gitdir: ../.git/modules/sub\n');
  const g = createGitService({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-scan-data-')), sessionFolders: () => [] });
  const r = await g.scanFolder(base);
  assert.deepStrictEqual(r.repos.map(p => path.relative(base, p)).sort(), ['a', path.join('group', 'b'), path.join('group', 'b', 'nested')]);
  assert.strictEqual(r.added, 3);
  const list = await g.listRepos({ summaries: false });
  assert.ok(r.repos.every(p => list.repos.some(x => x.path === p)), 'all found repositories are in the list');
  await assert.rejects(g.scanFolder('relative/path'), /absolute/);
});

test('a session\'s repositories: its own, the nested ones and the ones it committed in', { skip }, async () => {
  const { root, repo, svc, write } = scratch();
  const init = dir => { fs.mkdirSync(dir, { recursive: true }); execFileSync('git', ['init', '-q', '-b', 'dev'], { cwd: dir }); };
  init(path.join(repo, 'packages', 'inner'));
  init(path.join(repo, 'node_modules', 'dep'));
  init(path.join(root, 'elsewhere'));
  fs.writeFileSync(path.join(repo, 'packages', 'inner', 'a.txt'), 'a\n');
  write('src/x.txt', 'x\n');
  const { repos } = await svc.sessionRepos(path.join(repo, 'src'), [path.join(root, 'elsewhere'), '/nope', 7]);
  assert.deepStrictEqual(repos.map(r => r.name), ['demo', 'elsewhere']);
  const all = (await svc.sessionRepos(repo, [path.join(root, 'elsewhere')])).repos;
  assert.deepStrictEqual(all.map(r => [r.name, r.rel, r.inside, r.branch, r.changes, r.committed]), [
    ['demo', '', true, 'main', 3, false], // node_modules/, packages/ and src/ are untracked
    ['elsewhere', '../elsewhere', false, 'dev', 0, true],
    ['inner', 'packages/inner', true, 'dev', 1, false],
  ]);
  assert.strictEqual(all[2].known, false, 'nothing is added to the Git view');
  assert.deepStrictEqual((await svc.sessionRepos(path.join(root, 'missing'))).repos, []);
  await assert.rejects(svc.sessionRepos('relative'), /absolute/);
});

test('a session\'s repositories: a worktree it edited files in is listed and named as one', { skip }, async () => {
  const { root, repo, svc } = scratch();
  const wt = path.join(root, 'demo-wt');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'feature', wt], { cwd: repo });
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  const { repos } = await svc.sessionRepos(repo, [], [path.join(wt, 'src'), '/nope', 7]);
  assert.deepStrictEqual(repos.map(r => [r.name, r.branch, r.edited, r.worktreeOf]), [
    ['demo', 'main', false, null],
    ['demo-wt', 'feature', true, fs.realpathSync(repo)],
  ]);
});

test('a session\'s repositories: a folder in no repository adds none (not the app\'s own working folder)', { skip }, async () => {
  const { root, repo, svc } = scratch();
  const plain = path.join(root, 'plain');
  fs.mkdirSync(plain);
  assert.deepStrictEqual((await svc.sessionRepos(repo, [plain], [plain])).repos.map(r => r.name), ['demo']);
  assert.deepStrictEqual((await svc.sessionRepos(plain)).repos, []);
});

test('webUrl gives a file or folder on GitHub, on the upstream branch or the default one', { skip }, async () => {
  const { repo, g, svc, write } = scratch();
  write('docs/a b.md', 'x\n');
  await assert.rejects(svc.webUrl(path.join(repo, 'docs', 'a b.md')), /no GitHub remote/);
  g('remote', 'add', 'origin', 'https://github.com/acme/widgets.git');
  assert.strictEqual((await svc.webUrl(path.join(repo, 'docs', 'a b.md'))).url, 'https://github.com/acme/widgets/blob/HEAD/docs/a%20b.md');
  assert.strictEqual((await svc.webUrl(path.join(repo, 'docs'))).url, 'https://github.com/acme/widgets/tree/HEAD/docs');
  assert.strictEqual((await svc.webUrl(repo)).url, 'https://github.com/acme/widgets');
  g('add', '-A'); g('commit', '-qm', 'one'); g('update-ref', 'refs/remotes/origin/feat/x', 'HEAD'); g('branch', '-q', '-u', 'origin/feat/x');
  assert.strictEqual((await svc.webUrl(path.join(repo, 'docs', 'a b.md'))).url, 'https://github.com/acme/widgets/blob/feat/x/docs/a%20b.md');
  await assert.rejects(svc.webUrl(os.tmpdir()), /not inside a git repository/);
});
