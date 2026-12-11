'use strict';
// /api/git/* for the Git view. Reads are GET, everything that changes a repository, an account
// or Git view settings is POST. Calls come from Prompter's own window over IPC (../dispatch.js);
// the main process has already checked the sender.

/**
 * @param {Object} o
 * @param {ReturnType<import('./service').createGitService>} o.git
 * @param {(res, code, obj) => void} o.json
 * @param {(req) => Promise<object>} o.readBody
 */
function createGitRoutes({ git, json, readBody }) {
  const q = (url, k) => url.searchParams.get(k);
  const GET = {
    repos: url => git.listRepos({ refresh: url.searchParams.has('refresh'), summaries: !url.searchParams.has('fast') }),
    status: url => git.status(q(url, 'repo'), { since: q(url, 'since') || null }),
    diff: url => git.fileDiff(q(url, 'repo'), q(url, 'path'), { untracked: q(url, 'untracked') === '1', origPath: q(url, 'orig') || null }),
    log: url => git.log(q(url, 'repo'), { skip: q(url, 'skip'), limit: q(url, 'limit'), path: q(url, 'path') || null }),
    'web-url': url => git.webUrl(q(url, 'path')),
    commit: url => git.commitInfo(q(url, 'repo'), q(url, 'sha')),
    'commit-diff': url => git.commitDiff(q(url, 'repo'), q(url, 'sha'), q(url, 'path') || null, q(url, 'orig') || null),
    branches: url => git.branches(q(url, 'repo')),
    fetched: async url => ({ at: await git.lastFetched(q(url, 'repo')) }),
    identity: url => git.identity(q(url, 'repo') || null),
    emails: url => git.emails(q(url, 'repo') || null),
    accounts: () => git.accounts(),
    avatar: url => git.avatar(q(url, 'login')),
    runs: url => git.runs(q(url, 'repo'), { branch: q(url, 'branch') || null, limit: q(url, 'limit') }),
    run: url => git.runDetail(q(url, 'repo'), q(url, 'id')),
    'session-run': url => git.sessionRun(q(url, 'cwd'), { id: q(url, 'id') || null, slug: q(url, 'slug') || null, job: q(url, 'job') || null, since: q(url, 'since') || null }),
    'session-runs': url => git.sessionRuns(q(url, 'cwd'), { slug: q(url, 'slug') || null, commit: q(url, 'commit') || null, branch: q(url, 'branch') || null, workflow: q(url, 'workflow') || null, pr: url.searchParams.has('pr') ? q(url, 'pr') || '' : null }),
    'job-log': url => git.jobLog(q(url, 'repo'), q(url, 'job'), { failed: q(url, 'failed') === '1', tail: q(url, 'tail') }),
    prs: url => git.prs(q(url, 'repo')),
    'remote-owners': () => git.remoteOwners(),
    'remote-repos': url => git.remoteRepos(q(url, 'owner') || null),
  };
  const POST = {
    commit: b => git.commit(b.repo, b),
    discard: b => git.discard(b.repo, b.files),
    ignore: b => git.ignore(b.repo, b.path),
    revert: b => git.revert(b.repo, b.sha),
    'find-commits': async b => ({ commits: await git.findCommits(b.dirs, b.ids) }),
    checkout: b => git.checkout(b.repo, b.branch),
    'branch-create': b => git.createBranch(b.repo, b.name, b.start || null),
    'branch-delete': b => git.deleteBranch(b.repo, b.name, b.force === true),
    merge: b => git.merge(b.repo, b.branch),
    fetch: b => git.fetch(b.repo),
    pull: b => git.pull(b.repo),
    push: b => git.push(b.repo),
    'pr-checkout': b => git.checkoutPr(b.repo, b.number),
    'run-rerun': b => git.rerun(b.repo, b.id, b.failed === true),
    'run-cancel': b => git.cancelRun(b.repo, b.id),
    identity: b => git.setIdentity(b.repo || null, b),
    'account-switch': b => git.switchAccount(b.host, b.login),
    'repo-add': b => git.addRepo(b.path),
    'repo-scan': b => git.scanFolder(b.path),
    'repo-remove': async b => { git.removeRepo(b.path); return { ok: true }; },
    'repo-open-path': b => git.openPath(b.path),
    'session-repos': b => git.sessionRepos(b.cwd, b.dirs, b.edited, b.touched),
    favourite: async b => { git.setFavourite(b.path, b.on !== false); return { ok: true }; },
    roots: async b => ({ roots: git.setRoots(b.roots === null ? null : b.roots) }),
    clone: b => git.clone(b.fullName, b.dest),
  };

  /**
   * GET /api/git/watch?repo=: an event stream of change notices for one repository, for as long
   * as the caller keeps it open. First { ready, partial, watches } once the watches are in place,
   * then { kinds: ['worktree'|'index'|'refs'|'fetch'|'state'], paths: [...] | null } per burst.
   */
  async function watchRoute(req, res, url) {
    let gone = false, sub = null;
    req.on('close', () => { gone = true; if (sub) sub.close(); });
    const send = ev => { if (!gone && !res.writableEnded) res.write(`data: ${JSON.stringify(ev)}\n\n`); };
    try { sub = await git.subscribe(q(url, 'repo'), send); }
    catch (e) { json(res, e.status || 400, { error: (e && e.message) || String(e) }); return; }
    if (gone) { sub.close(); return; }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(': watching\n\n');
    sub.started.then(() => send({ ready: true, ...sub.info() }), () => send({ ready: true, partial: true }));
  }

  /** Returns true when the request was handled. */
  return async function gitRoute(req, res, url) {
    const name = url.pathname.slice('/api/git/'.length);
    if (name === 'watch' && req.method === 'GET') { await watchRoute(req, res, url); return true; }
    const table = req.method === 'GET' ? GET : req.method === 'POST' ? POST : null;
    if (!table || !Object.hasOwn(table, name)) {
      const other = req.method === 'GET' ? POST : GET;
      if (Object.hasOwn(other, name)) { json(res, 405, { error: `use ${req.method === 'GET' ? 'POST' : 'GET'}` }); return true; }
      return false;
    }
    try {
      const b = req.method === 'POST' ? await readBody(req) : null;
      json(res, 200, await table[name](req.method === 'POST' ? (b && typeof b === 'object' ? b : {}) : url));
    } catch (e) {
      json(res, e.status || 400, { error: (e && e.message) || String(e) });
    }
    return true;
  };
}

module.exports = { createGitRoutes };
