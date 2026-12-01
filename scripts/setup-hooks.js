'use strict';
// npm "prepare": point git at the repo's hooks (.githooks) so every clone gets them.
// Does nothing outside a git work tree (an npm tarball, a CI cache, a vendored copy) and never
// fails an install: any error is reported and ignored.

const { execFileSync } = require('child_process');
const path = require('path');

try {
  const root = path.resolve(__dirname, '..');
  const git = args => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  if (git(['rev-parse', '--is-inside-work-tree']) !== 'true') process.exit(0);
  if (path.resolve(git(['rev-parse', '--show-toplevel'])) !== root) process.exit(0); // installed as someone else's dependency
  let current = '';
  try { current = git(['config', '--get', 'core.hooksPath']); } catch { /* unset */ }
  if (current.replace(/\/$/, '') === '.githooks') process.exit(0);
  execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: root, stdio: 'ignore' });
  console.log('git hooks enabled (core.hooksPath = .githooks)');
} catch {
  // Not a git checkout, git not installed, or git config failed: hooks stay off, install goes on.
}
