'use strict';
// Pure parsers behind the Git view (src/server/git/parse.js).

const test = require('node:test');
const assert = require('node:assert');
const P = require('../src/server/git/parse');
const CHECK = String.fromCodePoint(0x2713);

test('porcelain v2 status: branch headers, ordinary, renamed, unmerged and untracked entries', () => {
  const z = [
    '# branch.oid 1234567890abcdef1234567890abcdef12345678', '# branch.head main', '# branch.upstream origin/main', '# branch.ab +2 -3',
    '1 .M N... 100644 100644 100644 aaaaaaa aaaaaaa src/app.js',
    '1 A. N... 000000 100644 100644 0000000 bbbbbbb new file.txt',
    '1 D. N... 100644 000000 000000 ccccccc 0000000 gone.txt',
    '2 R. N... 100644 100644 100644 ddddddd ddddddd R100 lib/new.js', 'lib/old.js',
    'u UU N... 100644 100644 100644 100644 eeeeeee fffffff 0000000 conflict.js',
    '? notes/todo.md',
    '! ignored.log',
  ].join('\0') + '\0';
  const s = P.parseStatusV2(z);
  assert.deepStrictEqual(s.branch, { oid: '1234567890abcdef1234567890abcdef12345678', head: 'main', upstream: 'origin/main', ahead: 2, behind: 3, detached: false });
  assert.deepStrictEqual(s.files.map(f => [f.path, f.kind]), [['src/app.js', 'modified'], ['new file.txt', 'added'], ['gone.txt', 'deleted'], ['lib/new.js', 'renamed'], ['conflict.js', 'conflicted'], ['notes/todo.md', 'untracked']]);
  assert.strictEqual(s.files[0].staged, false); assert.strictEqual(s.files[0].unstaged, true);
  assert.strictEqual(s.files[3].origPath, 'lib/old.js');
  assert.ok(s.files[4].conflicted);
  assert.ok(s.files[5].untracked);
});

test('porcelain v2 status: initial commit and detached HEAD', () => {
  assert.strictEqual(P.parseStatusV2('# branch.oid (initial)\0# branch.head main\0').branch.oid, null);
  const d = P.parseStatusV2('# branch.oid abc\0# branch.head (detached)\0').branch;
  assert.strictEqual(d.detached, true); assert.strictEqual(d.head, null);
  assert.deepStrictEqual(P.parseStatusV2('').files, []);
});

test('log format round trip: fields, refs, multi-line bodies', () => {
  const rec = (...f) => f.join(P.FS) + P.RS;
  const text = rec('a'.repeat(40), 'aaaaaaa', 'p1 p2', 'Ann', 'ann@x.io', '1700000000', 'Cy', 'cy@x.io', '1700000100', 'HEAD -> main, origin/main', 'Fix: the thing', 'Line one\n\nLine two\n')
    + '\n' + rec('b'.repeat(40), 'bbbbbbb', '', 'Bo', 'bo@x.io', '1600000000', 'Bo', 'bo@x.io', '1600000000', '', 'Initial', '');
  const [a, b] = P.parseLog(text);
  assert.strictEqual(a.sha, 'a'.repeat(40)); assert.deepStrictEqual(a.parents, ['p1', 'p2']);
  assert.deepStrictEqual(a.author, { name: 'Ann', email: 'ann@x.io', at: 1700000000000 });
  assert.deepStrictEqual(a.refs, ['HEAD -> main', 'origin/main']);
  assert.strictEqual(a.summary, 'Fix: the thing'); assert.strictEqual(a.body, 'Line one\n\nLine two');
  assert.deepStrictEqual(b.parents, []); assert.deepStrictEqual(b.refs, []); assert.strictEqual(b.body, '');
  assert.ok(P.LOG_FORMAT.includes('%x1f') && P.LOG_FORMAT.endsWith('%x1e'));
});

test('name-status -z with renames', () => {
  const f = P.parseNameStatus('M\0a.js\0R087\0old.js\0new.js\0D\0x y.txt\0A\0z\0');
  assert.deepStrictEqual(f, [
    { kind: 'modified', origPath: null, path: 'a.js' }, { kind: 'renamed', origPath: 'old.js', path: 'new.js' },
    { kind: 'deleted', origPath: null, path: 'x y.txt' }, { kind: 'added', origPath: null, path: 'z' },
  ]);
});

const DIFF = `diff --git a/src/a.js b/src/a.js
index 1111111..2222222 100644
--- a/src/a.js
+++ b/src/a.js
@@ -1,4 +1,5 @@ function top() {
 one
-two
+TWO
+two and a half
 three

@@ -20,3 +21,2 @@ later
 x
-y
 z
\\ No newline at end of file
diff --git a/img.png b/img.png
new file mode 100644
index 0000000..3333333
Binary files /dev/null and b/img.png differ
diff --git a/old name.txt b/new name.txt
similarity index 90%
rename from old name.txt
rename to new name.txt
`;

test('unified diff: hunks with line numbers, binary files, renames, no-newline markers', () => {
  const files = P.parseDiff(DIFF);
  assert.strictEqual(files.length, 3);
  const [a, img, ren] = files;
  assert.strictEqual(a.newPath, 'src/a.js'); assert.strictEqual(a.hunks.length, 2);
  const h = a.hunks[0];
  assert.deepStrictEqual([h.oldStart, h.oldLines, h.newStart, h.newLines, h.section], [1, 4, 1, 5, 'function top() {']);
  assert.deepStrictEqual(h.lines.map(l => [l.type, l.oldNo, l.newNo]), [['ctx', 1, 1], ['del', 2, null], ['add', null, 2], ['add', null, 3], ['ctx', 3, 4], ['ctx', 4, 5]]);
  assert.deepStrictEqual(a.hunks[1].lines.map(l => l.type), ['ctx', 'del', 'ctx', 'meta']);
  assert.ok(img.binary && img.isNew);
  assert.deepStrictEqual([ren.oldPath, ren.newPath, ren.hunks.length], ['old name.txt', 'new name.txt', 0]);
});

test('a deleted line that looks like a file header stays a deleted line', () => {
  const f = P.parseDiff('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,1 @@\n--- not a header\n keep\n')[0];
  assert.deepStrictEqual(f.hunks[0].lines.map(l => [l.type, l.text]), [['del', '-- not a header'], ['ctx', 'keep']]);
});

test('partial patch keeps chosen hunks and shifts later new-side starts', () => {
  const text = 'diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,2 +1,3 @@\n a\n+b\n c\n@@ -10,2 +11,2 @@\n x\n-y\n+Y\n@@ -20,0 +22,1 @@\n+tail\n';
  const f = P.parseDiff(text)[0];
  const only2 = P.buildPartialPatch(f, [1]);
  assert.match(only2, /^diff --git a\/f b\/f\n--- a\/f\n\+\+\+ b\/f\n@@ -10,2 \+10,2 @@\n x\n-y\n\+Y\n$/);
  const all = P.buildPartialPatch(f, [0, 1, 2]);
  assert.ok(all.includes('@@ -1,2 +1,3 @@') && all.includes('@@ -10,2 +11,2 @@') && all.includes('@@ -20,0 +22 @@'));
  assert.ok(P.buildPartialPatch(f, [2]).includes('@@ -20,0 +21 @@'));
});

test('for-each-ref branches: tracking, current, remotes without HEAD', () => {
  const row = (...f) => f.join(P.FS);
  const b = P.parseBranches([
    row('refs/heads/main', 'main', 'origin/main', '[ahead 1, behind 2]', '*', '1700000000', 'abc1234', 'Tip'),
    row('refs/heads/old', 'old', 'origin/old', '[gone]', ' ', '1600000000', 'def5678', 'Old'),
    row('refs/remotes/origin/HEAD', 'origin/HEAD', '', '', ' ', '1700000000', 'abc1234', 'Tip'),
    row('refs/remotes/origin/feature/x', 'origin/feature/x', '', '', ' ', '1700000000', 'abc1234', 'Feat'),
  ].join('\n'));
  assert.deepStrictEqual(b.local.map(x => [x.name, x.ahead, x.behind, x.current, x.gone]), [['main', 1, 2, true, false], ['old', 0, 0, false, true]]);
  assert.deepStrictEqual(b.remote.map(x => [x.name, x.remote, x.branch]), [['origin/feature/x', 'origin', 'feature/x']]);
});

test('remote URLs: https, ssh, scp-style, enterprise hosts', () => {
  assert.deepStrictEqual(P.parseRemoteUrl('https://github.com/roe69/prompter.git'), { host: 'github.com', owner: 'roe69', name: 'prompter' });
  assert.deepStrictEqual(P.parseRemoteUrl('git@github.com:Org/repo.git'), { host: 'github.com', owner: 'Org', name: 'repo' });
  assert.deepStrictEqual(P.parseRemoteUrl('ssh://git@ghe.corp:2222/team/svc'), { host: 'ghe.corp', owner: 'team', name: 'svc' });
  assert.deepStrictEqual(P.parseRemoteUrl('https://user@github.com/a/b/'), { host: 'github.com', owner: 'a', name: 'b' });
  assert.strictEqual(P.parseRemoteUrl('/srv/git/repo.git'), null);
  assert.strictEqual(P.parseRemoteUrl(''), null);
});

test('gh auth status: multiple accounts and hosts, token lines dropped', () => {
  const text = `github.com
  ${CHECK} Logged in to github.com account alice (keyring)
  - Active account: true
  - Git operations protocol: https
  - Token: gho_************************************
  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'

  ${CHECK} Logged in to github.com account bob-work (keyring)
  - Active account: false
  - Git operations protocol: ssh
  - Token: gho_************************************
  - Token scopes: 'repo'

ghe.example.com
  X Failed to log in to ghe.example.com account carol (default)
  - Active account: true
  - The token in default is invalid.
  - To re-authenticate, run: gh auth login -h ghe.example.com
`;
  const a = P.parseGhAuthStatus(text);
  assert.deepStrictEqual(a.map(x => [x.host, x.login, x.active, x.ok, x.protocol]), [['github.com', 'alice', true, true, 'https'], ['github.com', 'bob-work', false, true, 'ssh'], ['ghe.example.com', 'carol', true, false, null]]);
  assert.deepStrictEqual(a[0].scopes, ['gist', 'read:org', 'repo', 'workflow']);
  assert.ok(!JSON.stringify(a).includes('gho_'));
});

test('gh auth status from older gh (one account per host, no Active line)', () => {
  const a = P.parseGhAuthStatus('github.com\n  ' + CHECK + ' Logged in to github.com as dave (/home/d/.config/gh/hosts.yml)\n  ' + CHECK + ' Git operations for github.com configured to use https protocol.\n');
  assert.deepStrictEqual(a.map(x => [x.login, x.active]), [['dave', true]]);
});

test('gh run JSON: states and durations', () => {
  const r = P.normalizeRun({ databaseId: 7, number: 3, displayTitle: 'CI', workflowName: 'Build', headBranch: 'main', event: 'push', status: 'completed', conclusion: 'failure', createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:10Z', updatedAt: '2026-01-01T00:02:10Z', url: 'u' });
  assert.deepStrictEqual([r.id, r.state, r.duration, r.branch, r.event], [7, 'failure', 120000, 'main', 'push']);
  assert.strictEqual(P.runState('in_progress', null), 'running');
  assert.strictEqual(P.runState('queued', null), 'queued');
  assert.strictEqual(P.runState('completed', 'success'), 'success');
  assert.strictEqual(P.runState('completed', 'cancelled'), 'cancelled');
  assert.strictEqual(P.runState('completed', 'skipped'), 'skipped');
  const [j] = P.normalizeJobs([{ databaseId: 9, name: 'lint', status: 'completed', conclusion: 'success', startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:00:30Z', steps: [{ name: 'Set up', number: 1, status: 'completed', conclusion: 'success' }] }]);
  assert.deepStrictEqual([j.id, j.state, j.duration, j.steps[0].state], [9, 'success', 30000, 'success']);
  const [pr] = P.normalizePrs([{ number: 5, title: 'T', headRefName: 'f', baseRefName: 'main', author: { login: 'a' }, isDraft: true, url: 'u', updatedAt: '2026-01-01T00:00:00Z', statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { state: 'FAILURE' }] }]);
  assert.deepStrictEqual([pr.number, pr.branch, pr.draft, pr.author, pr.checks], [5, 'f', true, 'a', 'failure']);
});

test('repository groups: favourites first, then owners alphabetically, Other last; search', () => {
  const repos = [
    { path: '/r/z', name: 'zeta', owner: 'acme' }, { path: '/r/a', name: 'alpha', owner: 'acme' },
    { path: '/r/l', name: 'local', owner: null }, { path: '/r/m', name: 'mine', owner: 'Bob' },
  ];
  const g = P.groupRepos(repos, ['/r/z']);
  assert.deepStrictEqual(g.map(x => [x.name, x.repos.map(r => r.name)]), [['Favourites', ['zeta']], ['acme', ['alpha']], ['Bob', ['mine']], ['Other', ['local']]]);
  assert.deepStrictEqual(P.groupRepos(repos, [], 'BOB').map(x => x.name), ['Bob']);
});

test('startedRuns: the runs a run set off, and theirs, but not a push or the same workflow again', () => {
  const parent = P.normalizeRun({ databaseId: 1, workflowName: 'Deploy', status: 'completed', conclusion: 'success', createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:05:00Z' });
  const api = (id, name, event, created, o = {}) => ({ id, name, event, status: 'completed', conclusion: 'success', created_at: created, run_started_at: created, updated_at: o.end || created, html_url: 'u' + id, actor: { type: o.bot ? 'Bot' : 'User' } });
  const got = P.startedRuns(parent, [
    api(1, 'Deploy', 'workflow_dispatch', '2026-01-01T00:00:00Z'),
    api(2, 'Smoke test', 'workflow_dispatch', '2026-01-01T00:02:00Z'),
    api(3, 'Notify', 'workflow_run', '2026-01-01T00:05:20Z', { end: '2026-01-01T00:20:00Z' }),
    api(4, 'After notify', 'workflow_run', '2026-01-01T00:20:30Z'),
    api(5, 'CI', 'push', '2026-01-01T00:03:00Z'),
    api(6, 'Tagged', 'push', '2026-01-01T00:04:00Z', { bot: true }),
    api(7, 'Deploy', 'workflow_dispatch', '2026-01-01T00:04:30Z'),
    api(8, 'Late', 'workflow_run', '2026-01-01T01:00:00Z'),
    api(9, 'Before', 'workflow_dispatch', '2025-12-31T23:59:00Z'),
  ], Date.parse('2026-01-01T02:00:00Z'));
  assert.deepEqual(got.map(r => r.id), [2, 6, 3, 4]);
  assert.equal(got[0].workflow, 'Smoke test');
  assert.equal(got[0].url, 'u2');
});

test('currentRuns: the same workflow run again replaces its earlier run; runs going on stay', () => {
  const r = (id, workflow, sha, status) => ({ id, workflow, sha, status });
  // Newest first: Build dispatched twice on one commit (the second still queued), CI once, an older commit below.
  const list = [r(3, 'Build', 'b', 'queued'), r(2, 'CI', 'b', 'completed'), r(1, 'Build', 'b', 'completed'), r(0, 'Build', 'a', 'completed')];
  assert.deepStrictEqual(P.currentRuns(list).map(x => x.id), [3, 2]);
  // Both done: the newest Build only.
  list[0].status = 'completed';
  assert.deepStrictEqual(P.currentRuns(list).map(x => x.id), [3, 2]);
  // A run of an older commit that still goes on is kept.
  assert.deepStrictEqual(P.currentRuns([r(5, 'CI', 'c', 'completed'), r(4, 'Deploy', 'a', 'in_progress')]).map(x => x.id), [5, 4]);
  // A commit's runs: of each workflow the newest.
  assert.deepStrictEqual(P.currentRuns([r(7, 'Build', 'b', 'completed'), r(6, 'Build', 'b', 'completed')], { commit: 'b' }).map(x => x.id), [7]);
  assert.deepStrictEqual(P.currentRuns([]), []);
});
