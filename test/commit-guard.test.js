'use strict';
// Commit checks (src/server/commitGuard): Prompter's git hooks, run here by a real git in
// throwaway repositories, with the environment an agent gets.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { createCommitGuard, normalize, DEFAULTS } = require('../src/server/commitGuard');

let hasGit = true; try { execFileSync('git', ['--version'], { stdio: 'ignore' }); } catch { hasGit = false; }
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-guard-')));
// The lines the checks exist to stop, put together here so this file passes the repository's own hooks.
const CREDIT = ['Co-Auth', 'ored-By: Cl', 'aude <noreply@anthro', 'pic.com>'].join('');
const GENERATED = ['Gener', 'ated with Cl', 'aude Code'].join('');
const DASH = String.fromCodePoint(0x2014), CURLY = String.fromCodePoint(0x201C), COPY = String.fromCodePoint(0xA9);

function setup(commitGuard) {
  const prefs = { commitGuard };
  const guard = createCommitGuard({ dataDir: tmp(), prefs: () => prefs });
  guard.install();
  const base = { ...process.env, GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'dev@example.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: 'dev@example.com', GIT_CONFIG_NOSYSTEM: '1', HOME: tmp() };
  for (const k of Object.keys(base)) if (/^GIT_CONFIG_(COUNT|KEY_|VALUE_)/.test(k) || k === 'ALLOW_UNICODE') delete base[k];
  const repo = tmp();
  const plain = (args, env = base) => spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
  const git = (args, extra = {}) => plain(args, guard.env({ ...base, ...extra }, 'agent'));
  plain(['init', '-q', '-b', 'main']);
  const write = (name, text) => fs.writeFileSync(path.join(repo, name), text);
  const commit = (msg, extra) => git(['commit', '-q', '--allow-empty', '-m', msg], extra);
  return { guard, prefs, repo, base, plain, git, write, commit, set: v => { prefs.commitGuard = { ...prefs.commitGuard, ...v }; guard.writeConfig(); } };
}

test('settings are made whole and checked', () => {
  assert.deepStrictEqual(normalize(undefined), DEFAULTS);
  assert.strictEqual(DEFAULTS.level, 'credits');
  assert.strictEqual(normalize({ level: 'nope' }).level, 'credits');
  assert.throws(() => normalize({ level: 'nope' }, true));
  assert.throws(() => normalize({ extra: 'no bar here' }, true));
  assert.strictEqual(normalize({ extra: 'todo-left|TODO\n# note\n' }, true).extra, 'todo-left|TODO\n# note');
});

test('the environment points git at the hooks, after the user\'s own config variables', () => {
  const { guard, prefs } = setup({});
  const e = guard.env({ PATH: 'x', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'A' }, 'agent');
  assert.strictEqual(e.GIT_CONFIG_COUNT, '2'); assert.strictEqual(e.GIT_CONFIG_KEY_1, 'core.hooksPath'); assert.strictEqual(e.GIT_CONFIG_VALUE_1, guard.dir);
  assert.strictEqual(guard.env(e, 'agent').GIT_CONFIG_COUNT, '2', 'not added twice');
  const shell = { PATH: 'x' };
  assert.strictEqual(guard.env(shell, 'shell'), shell, 'plain terminals are left alone by default');
  prefs.commitGuard = { scope: 'all' };
  assert.strictEqual(guard.env(shell, 'shell').GIT_CONFIG_KEY_0, 'core.hooksPath');
  assert.ok(Object.values(guard.vars('gitview')).includes(guard.dir), 'the Git view gets the variables alone');
  assert.ok(Object.keys(guard.vars('gitview')).every(k => k.startsWith('GIT_CONFIG_')));
  prefs.commitGuard = { level: 'off' };
  assert.strictEqual(guard.env(shell, 'agent'), shell);
  for (const n of ['commit-msg', 'pre-commit', 'pre-push', 'post-merge', 'lib.sh', 'config.sh']) assert.ok(fs.existsSync(path.join(guard.dir, n)), n);
});

test('by default commits that credit an AI are stopped, and nothing else', { skip: !hasGit }, () => {
  const t = setup({});
  assert.strictEqual(t.commit('Add the thing').status, 0);
  let r = t.commit(`Add more\n\n${CREDIT}`);
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /ai-credit-trailer/); assert.match(r.stderr, /Prompter commit check/);
  r = t.commit(`Add more\n\n${GENERATED}`);
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /ai-generated-with/);
  assert.strictEqual(t.commit(`Typography ${DASH} is fine at this level`).status, 0);
  // A credit line added to a file is stopped as well; other text is not looked at.
  t.write('a.txt', `plain ${DASH} text\n`); t.git(['add', '.']);
  assert.strictEqual(t.git(['commit', '-q', '-m', 'Add a']).status, 0);
  t.write('b.md', `# Notes\n${GENERATED}\n`); t.git(['add', '.']);
  r = t.git(['commit', '-q', '-m', 'Add b']);
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /b\.md: /);
  // Outside Prompter's agents (no such environment) git is untouched.
  assert.strictEqual(t.plain(['commit', '-q', '-m', `By hand\n\n${CREDIT}`]).status, 0);
});

test('the levels: messages, strict and off', { skip: !hasGit }, () => {
  const t = setup({ level: 'messages' });
  let r = t.commit(`Dash ${DASH} in the message`);
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /em-dash/);
  t.write('a.txt', `quote ${CURLY}x\n`); t.git(['add', '.']);
  assert.strictEqual(t.git(['commit', '-q', '-m', 'Files are not checked for typography yet']).status, 0);
  t.set({ level: 'strict' });
  t.write('c.txt', `quote ${CURLY}x\nnotice ${COPY} 2026\n`); t.git(['add', '.']);
  r = t.git(['commit', '-q', '-m', 'Add c']);
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /curly-quote/); assert.doesNotMatch(r.stderr, /notice/, 'the copyright sign is allowed');
  t.set({ copyright: false });
  assert.match(t.git(['commit', '-q', '-m', 'Add c']).stderr, /notice/);
  assert.strictEqual(t.git(['commit', '-q', '-m', 'Add c'], { ALLOW_UNICODE: '1' }).status, 0, 'ALLOW_UNICODE=1 lets typography through');
  assert.strictEqual(t.commit(`Still no credits\n\n${CREDIT}`, { ALLOW_UNICODE: '1' }).status, 1);
  t.set({ level: 'off' });
  assert.strictEqual(t.commit(`Anything goes\n\n${CREDIT}`).status, 0);
});

test('ticket references, skip markers and rules of your own', { skip: !hasGit }, () => {
  const t = setup({ tickets: true, skipCi: true, extra: 'no-wip|^WIP' });
  assert.match(t.commit('Fix the crash (#123)').stderr, /ticket-ref/);
  assert.match(t.commit('Docs only [skip ci]').stderr, /skip-ci/);
  assert.match(t.commit('WIP more').stderr, /no-wip/);
  assert.strictEqual(t.commit('Fix the crash').status, 0);
});

test('the repository\'s own hooks still run', { skip: !hasGit || process.platform === 'win32' }, () => {
  const t = setup({});
  const mark = path.join(t.repo, 'ran.txt');
  const hook = (dir, name) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho ${name} >> "${mark}"\n`, { mode: 0o755 }); };
  hook(path.join(t.repo, '.git', 'hooks'), 'commit-msg'); hook(path.join(t.repo, '.git', 'hooks'), 'post-commit');
  assert.strictEqual(t.commit('One').status, 0);
  assert.deepStrictEqual(fs.readFileSync(mark, 'utf8').trim().split('\n'), ['commit-msg', 'post-commit']);
  // A hooks folder of the repository's own (core.hooksPath), and a failing hook in it.
  fs.rmSync(mark);
  hook(path.join(t.repo, '.githooks'), 'pre-commit');
  fs.writeFileSync(path.join(t.repo, '.githooks', 'commit-msg'), '#!/bin/sh\necho "repo says no" >&2\nexit 1\n', { mode: 0o755 });
  t.plain(['config', 'core.hooksPath', '.githooks']);
  const r = t.commit('Two');
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /repo says no/);
  assert.strictEqual(fs.readFileSync(mark, 'utf8').trim(), 'pre-commit');
  // A repository with AI-tell hooks of its own decides for itself.
  fs.writeFileSync(path.join(t.repo, '.githooks', 'commit-msg'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(t.repo, '.githooks', 'ai-tells.sh'), '# its own rules\n');
  assert.strictEqual(t.commit(`Three\n\n${CREDIT}`).status, 0);
});

test('a push is stopped for commits that got past the checks, and for an AI as author', { skip: !hasGit }, () => {
  const t = setup({});
  const remote = tmp();
  spawnSync('git', ['init', '-q', '--bare', remote], { env: t.base });
  t.plain(['remote', 'add', 'origin', remote]);
  assert.strictEqual(t.commit('First').status, 0);
  assert.strictEqual(t.git(['push', '-q', 'origin', 'main']).status, 0);
  assert.strictEqual(t.git(['commit', '-q', '--allow-empty', '--no-verify', '-m', `Sneaked\n\n${CREDIT}`]).status, 0);
  let r = t.git(['push', '-q', 'origin', 'main']);
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /ai-credit-trailer/); assert.match(r.stderr, /must be fixed before they are pushed/);
  assert.strictEqual(t.git(['commit', '-q', '--amend', '--allow-empty', '-m', 'Honest']).status, 0);
  assert.strictEqual(t.git(['push', '-q', 'origin', 'main']).status, 0);
  const bot = ['Cl', 'aude'].join('');
  assert.strictEqual(t.commit('By a bot', { GIT_AUTHOR_NAME: bot, GIT_AUTHOR_EMAIL: 'bot@example.com' }).status, 0);
  r = t.git(['push', '-q', 'origin', 'main']);
  assert.strictEqual(r.status, 1); assert.match(r.stderr, /ai-or-bot-identity/);
  t.set({ identity: false });
  assert.strictEqual(t.git(['push', '-q', 'origin', 'main']).status, 0);
  t.set({ push: false });
  assert.strictEqual(t.git(['commit', '-q', '--allow-empty', '--no-verify', '-m', `Again\n\n${CREDIT}`]).status, 0);
  assert.strictEqual(t.git(['push', '-q', 'origin', 'main']).status, 0, 'the push check can be turned off');
});
