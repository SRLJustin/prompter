'use strict';
// Where updates come from. In order:
//   1. PROMPTER_UPDATE_REPO in the environment ("owner/repo"), for testing against a fork
//   2. "prompterUpdateRepo" in the packaged package.json; the release workflow writes the
//      repository it publishes to (PROMPTER_RELEASE_REPO, else its own) there at build time
//   3. roe69/prompter
// PROMPTER_UPDATE_DISABLE=1 turns the updater off entirely.

const DEFAULT_REPO = 'roe69/prompter';

function resolveRepo({ env = process.env, pkg = safePkg() } = {}) {
  const fromEnv = String(env.PROMPTER_UPDATE_REPO || '').trim();
  if (fromEnv) return { repo: fromEnv, from: 'env' };
  const fromPkg = pkg && typeof pkg.prompterUpdateRepo === 'string' ? pkg.prompterUpdateRepo.trim() : '';
  if (fromPkg) return { repo: fromPkg, from: 'build' };
  return { repo: DEFAULT_REPO, from: 'default' };
}

function safePkg() {
  try { return require('../../package.json'); } catch { return null; }
}

function disabled(env = process.env) { return env.PROMPTER_UPDATE_DISABLE === '1'; }

module.exports = { DEFAULT_REPO, resolveRepo, disabled };
