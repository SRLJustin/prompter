'use strict';
// npm "prepare" (and `npm run setup:agents`): point Claude Code's project memory at the repository's
// .claude/memory, so every clone and machine shares the same memories and git syncs them.
//
// Claude Code ignores autoMemoryDirectory in the checked-in .claude/settings.json, so it goes into
// this clone's untracked .claude/settings.local.json, merged with what is already there. A linked
// worktree points at the main checkout's folder, so a memory written there is not lost with it.
// Never fails an install: any error is reported and ignored.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

try {
  const root = path.resolve(__dirname, '..');
  const git = args => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  if (git(['rev-parse', '--is-inside-work-tree']) !== 'true') process.exit(0);
  if (path.resolve(git(['rev-parse', '--show-toplevel'])) !== root) process.exit(0); // someone else's dependency
  const common = path.resolve(root, git(['rev-parse', '--git-common-dir']));
  const main = path.basename(common) === '.git' ? path.dirname(common) : root;
  const memory = path.join(fs.existsSync(path.join(main, '.claude', 'memory')) ? main : root, '.claude', 'memory');
  if (!fs.existsSync(memory)) process.exit(0);
  const file = path.join(root, '.claude', 'settings.local.json');
  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw new Error(`${file} is not valid JSON; left as it is`); }
  if (settings.autoMemoryDirectory === memory) process.exit(0);
  settings.autoMemoryDirectory = memory;
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  console.log(`Claude Code memory for this clone: ${memory} (shared through git; start a new session to use it)`);
  // Memories written before this clone shared them stay where they were: say so once.
  const old = path.join(os.homedir(), '.claude', 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
  const have = new Set(fs.readdirSync(memory));
  const left = fs.existsSync(old) ? fs.readdirSync(old).filter(f => f.endsWith('.md') && f !== 'MEMORY.md' && !have.has(f)) : [];
  if (left.length) console.log(`${left.length} older memories are still in ${old}: move any that should be shared into .claude/memory (cleaned of anything private, ASCII only) and commit them.`);
} catch (e) {
  console.log(`setup-agents: ${e.message || e} (skipped)`);
}
