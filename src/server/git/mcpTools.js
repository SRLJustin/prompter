'use strict';
// Read-only git tools for the built-in MCP server (src/server/mcp): list the Git view's
// repositories, a repository's status and its recent history. Nothing here changes a repository.
// A session's grant may only look at repositories inside its own folder (or the one containing
// it); the launch token may look at any repository in the Git view.

const fs = require('fs');
const path = require('path');
const { ToolError } = require('../mcp/protocol');

function inside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function createGitTools({ git }) {
  if (!git) return [];
  function allowed(repo, grant) {
    if (!grant || grant.launch || !grant.cwd) return true;
    let base; try { base = fs.realpathSync(grant.cwd); } catch { return false; }
    return inside(repo, base) || inside(base, repo);
  }
  function repoArg(args, grant) {
    const raw = args.repo;
    let p = typeof raw === 'string' && raw ? raw : grant && grant.cwd;
    if (!p) throw new ToolError('repo is required (an absolute path from git_repos)');
    if (!path.isAbsolute(p)) { if (!grant || !grant.cwd) throw new ToolError('repo must be an absolute path'); p = path.join(grant.cwd, p); }
    let repo;
    try { repo = git.known(p); }
    catch {
      // The session folder itself may sit below the repository's top level.
      try { repo = git.known(findTop(p)); } catch { throw new ToolError(`not a repository in Prompter's Git view: ${p}`); }
    }
    if (!allowed(repo, grant)) throw new ToolError("this session may only read the repository it is working in");
    return repo;
  }
  function findTop(p) {
    let d = p;
    for (let i = 0; i < 40; i++) { if (fs.existsSync(path.join(d, '.git'))) return d; const up = path.dirname(d); if (up === d) break; d = up; }
    return p;
  }
  const wrap = fn => async (args, ctx) => {
    try { return await fn(args || {}, (ctx && ctx.grant) || {}); }
    catch (e) { if (e instanceof ToolError) throw e; throw new ToolError(String((e && e.message) || e)); }
  };

  return [
    {
      name: 'git_repos',
      description: "List the git repositories in Prompter's Git view (path, name, GitHub owner, current branch, commits ahead/behind its upstream, favourite). Read-only.",
      inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Only repositories whose name, owner or path contains this text.' } }, additionalProperties: false },
      annotations: { title: 'List git repositories', readOnlyHint: true },
      run: wrap(async (args, grant) => {
        const qy = typeof args.query === 'string' ? args.query.toLowerCase().slice(0, 200) : '';
        const { repos } = await git.listRepos({});
        const list = repos.filter(r => allowed(r.path, grant) && (!qy || [r.name, r.owner, r.path].some(x => String(x || '').toLowerCase().includes(qy))));
        return JSON.stringify(list.map(r => ({ path: r.path, name: r.name, owner: r.owner, branch: r.branch, ahead: r.ahead, behind: r.behind, favourite: r.favourite })), null, 1);
      }),
    },
    {
      name: 'git_status',
      description: 'Working tree status of a repository: branch, upstream, ahead/behind and the changed files (staged, unstaged, untracked, conflicted). Read-only. repo defaults to the session folder.',
      inputSchema: { type: 'object', properties: { repo: { type: 'string', description: 'Absolute repository path (from git_repos).' } }, additionalProperties: false },
      annotations: { title: 'Git status', readOnlyHint: true },
      run: wrap(async (args, grant) => {
        const s = await git.status(repoArg(args, grant));
        return JSON.stringify({ branch: s.branch, state: s.state, files: s.files.slice(0, 2000).map(f => ({ path: f.path, origPath: f.origPath || undefined, kind: f.kind, staged: f.staged, unstaged: f.unstaged })), truncated: s.files.length > 2000 }, null, 1);
      }),
    },
    {
      name: 'git_log',
      description: 'Recent commits of the current branch of a repository (sha, author, date, summary). Read-only. repo defaults to the session folder.',
      inputSchema: { type: 'object', properties: { repo: { type: 'string', description: 'Absolute repository path (from git_repos).' }, limit: { type: 'integer', minimum: 1, maximum: 200, description: 'How many commits (default 20).' }, skip: { type: 'integer', minimum: 0, maximum: 100000, description: 'Skip this many first.' } }, additionalProperties: false },
      annotations: { title: 'Git log', readOnlyHint: true },
      run: wrap(async (args, grant) => {
        const limit = Number.isInteger(args.limit) ? Math.min(200, Math.max(1, args.limit)) : 20;
        const skip = Number.isInteger(args.skip) ? Math.max(0, args.skip) : 0;
        const { commits } = await git.log(repoArg(args, grant), { limit, skip });
        return JSON.stringify(commits.map(c => ({ sha: c.sha, author: `${c.author.name} <${c.author.email}>`, date: new Date(c.author.at).toISOString(), summary: c.summary, unpushed: c.unpushed })), null, 1);
      }),
    },
  ];
}

module.exports = { createGitTools };
