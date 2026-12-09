'use strict';
// Pure parsers for git and gh output used by the Git view. No I/O here, so every function can be
// unit tested with captured output (test/git-parse.test.js).

/** Fields and records for `git log --format`: unit and record separators never appear in text. */
const FS = '\x1f', RS = '\x1e';
const LOG_FORMAT = ['%H', '%h', '%P', '%an', '%ae', '%at', '%cn', '%ce', '%ct', '%D', '%s', '%b'].join('%x1f') + '%x1e';

// ------------------------------------------------------------------ status (porcelain v2, -z)
const XY = { '.': null, M: 'modified', T: 'typechange', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', U: 'unmerged' };

/**
 * Parse `git status --porcelain=v2 --branch -z [--untracked-files=all]`.
 * @returns {{ branch: { oid, head, upstream, ahead, behind, detached }, files: Array<{ path, origPath, index, worktree, kind, staged, unstaged, conflicted, untracked }> }}
 */
function parseStatusV2(text) {
  const branch = { oid: null, head: null, upstream: null, ahead: 0, behind: 0, detached: false };
  const files = [];
  const parts = String(text || '').split('\0');
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i];
    if (!line) continue;
    if (line.startsWith('# ')) {
      const [key, ...rest] = line.slice(2).split(' ');
      const val = rest.join(' ');
      if (key === 'branch.oid') branch.oid = val === '(initial)' ? null : val;
      else if (key === 'branch.head') { branch.detached = val === '(detached)'; branch.head = branch.detached ? null : val; }
      else if (key === 'branch.upstream') branch.upstream = val;
      else if (key === 'branch.ab') { const m = /^\+(\d+) -(\d+)$/.exec(val); if (m) { branch.ahead = +m[1]; branch.behind = +m[2]; } }
      continue;
    }
    const type = line[0];
    if (type === '?' || type === '!') {
      if (type === '?') files.push(entry(line.slice(2), null, '?', '?'));
      continue;
    }
    if (type === '1') {
      // 1 XY sub mH mI mW hH hI path
      const f = line.split(' ');
      files.push(entry(f.slice(8).join(' '), null, f[1][0], f[1][1], f[2]));
    } else if (type === '2') {
      // 2 XY sub mH mI mW hH hI Xscore path \0 origPath
      const f = line.split(' ');
      files.push(entry(f.slice(9).join(' '), parts[++i] || null, f[1][0], f[1][1], f[2]));
    } else if (type === 'u') {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const f = line.split(' ');
      const e = entry(f.slice(10).join(' '), null, f[1][0], f[1][1], f[2]);
      e.conflicted = true; e.kind = 'conflicted';
      files.push(e);
    }
  }
  return { branch, files };
}

function entry(path, origPath, x, y, sub) {
  const untracked = x === '?';
  const kindOf = c => XY[c] || null;
  const index = untracked ? null : kindOf(x), worktree = untracked ? null : kindOf(y);
  // What GitHub Desktop shows: the change relative to HEAD, whichever side it sits on.
  const kind = untracked ? 'untracked' : (index === 'renamed' || worktree === 'renamed') ? 'renamed'
    : (index === 'added') ? 'added' : (index === 'deleted' || worktree === 'deleted') ? 'deleted' : (index || worktree || 'modified');
  return { path, origPath, index, worktree, kind, staged: !!index, unstaged: !!worktree, conflicted: false, untracked, submodule: !!(sub && sub[0] === 'S') };
}

// ------------------------------------------------------------------ log
/** Parse output made with LOG_FORMAT. */
function parseLog(text) {
  const out = [];
  for (const rec of String(text || '').split(RS)) {
    const r = rec.replace(/^\n+/, '');
    if (!r.trim()) continue;
    const f = r.split(FS);
    if (f.length < 12) continue;
    out.push({
      sha: f[0], short: f[1], parents: f[2] ? f[2].split(' ') : [],
      author: { name: f[3], email: f[4], at: Number(f[5]) * 1000 },
      committer: { name: f[6], email: f[7], at: Number(f[8]) * 1000 },
      refs: f[9] ? f[9].split(', ').map(s => s.trim()).filter(Boolean) : [],
      summary: f[10], body: f[11].replace(/\n+$/, ''),
    });
  }
  return out;
}

// ------------------------------------------------------------------ name-status (-z)
const NS = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'copied', T: 'typechange', U: 'unmerged' };
/** Parse `git diff/show --name-status -z`: "M\0path\0R100\0old\0new\0". */
function parseNameStatus(text) {
  const parts = String(text || '').split('\0').filter((x, i, a) => !(x === '' && i === a.length - 1));
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].replace(/^\n+/, '');
    if (!code) continue;
    const kind = NS[code[0]] || 'modified';
    if (code[0] === 'R' || code[0] === 'C') { out.push({ kind, origPath: parts[i + 1], path: parts[i + 2] }); i += 2; }
    else { out.push({ kind, origPath: null, path: parts[i + 1] }); i += 1; }
  }
  return out.filter(f => f.path);
}

// ------------------------------------------------------------------ diff
/**
 * Parse a unified diff (git diff / git show output) into files and hunks.
 * Each line: { type: 'add'|'del'|'ctx'|'meta', text, oldNo, newNo }.
 */
function parseDiff(text) {
  const files = [];
  let f = null, h = null, oldNo = 0, newNo = 0;
  const lines = String(text || '').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  for (const line of lines) {
    if (line.startsWith('diff --git ') || line.startsWith('diff --cc ') || line.startsWith('diff --combined ')) {
      f = { header: [line], oldPath: null, newPath: null, binary: false, hunks: [], isNew: false, isDeleted: false };
      const m = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/.exec(line);
      if (m) { f.oldPath = m[1]; f.newPath = m[2]; }
      files.push(f); h = null; continue;
    }
    if (!f) continue;
    const inHunk = h && (line === '' || /^[ +\-\\]/.test(line));
    if (!inHunk && !line.startsWith('@@')) {
      f.header.push(line);
      if (line.startsWith('--- ')) { const p = unq(line.slice(4)); if (p !== '/dev/null') f.oldPath = p.replace(/^a\//, ''); else f.isNew = true; }
      else if (line.startsWith('+++ ')) { const p = unq(line.slice(4)); if (p !== '/dev/null') f.newPath = p.replace(/^b\//, ''); else f.isDeleted = true; }
      else if (line.startsWith('new file mode')) f.isNew = true;
      else if (line.startsWith('deleted file mode')) f.isDeleted = true;
      else if (line.startsWith('Binary files ') || line === 'GIT binary patch') f.binary = true;
      else if (line.startsWith('rename from ')) f.oldPath = line.slice(12);
      else if (line.startsWith('rename to ')) f.newPath = line.slice(10);
      continue;
    }
    if (line.startsWith('@@')) {
      const m = /^@@+ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@+ ?(.*)$/.exec(line);
      if (!m) { f.header.push(line); continue; }
      h = { header: line, oldStart: +m[1], oldLines: m[2] == null ? 1 : +m[2], newStart: +m[3], newLines: m[4] == null ? 1 : +m[4], section: m[5] || '', lines: [] };
      oldNo = h.oldStart; newNo = h.newStart;
      f.hunks.push(h); continue;
    }
    const c = line[0];
    if (c === '+') h.lines.push({ type: 'add', text: line.slice(1), oldNo: null, newNo: newNo++ });
    else if (c === '-') h.lines.push({ type: 'del', text: line.slice(1), oldNo: oldNo++, newNo: null });
    else if (c === '\\') h.lines.push({ type: 'meta', text: line, oldNo: null, newNo: null });
    else h.lines.push({ type: 'ctx', text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
  }
  return files;
}
function unq(p) {
  p = p.replace(/\t$/, '');
  if (p.startsWith('"') && p.endsWith('"')) { try { return JSON.parse(p); } catch { return p.slice(1, -1); } }
  return p;
}

/**
 * Build a patch with only some hunks of one parsed file, for `git apply --cached`. Later hunks'
 * new-side start lines are shifted to account for the hunks left out.
 */
function buildPartialPatch(file, keep) {
  const want = new Set(keep);
  const out = file.header.slice();
  let delta = 0;
  file.hunks.forEach((h, i) => {
    if (!want.has(i)) return;
    // An empty range names the line before it, hence the +1 / -1 for pure inserts and deletes.
    const newStart = h.oldStart + delta + (h.oldLines === 0 ? 1 : 0) - (h.newLines === 0 ? 1 : 0);
    out.push(`@@ -${h.oldStart}${h.oldLines === 1 ? '' : ',' + h.oldLines} +${Math.max(newStart, 0)}${h.newLines === 1 ? '' : ',' + h.newLines} @@${h.section ? ' ' + h.section : ''}`);
    for (const l of h.lines) out.push(l.type === 'add' ? '+' + l.text : l.type === 'del' ? '-' + l.text : l.type === 'meta' ? l.text : ' ' + l.text);
    delta += h.newLines - h.oldLines;
  });
  return out.join('\n') + '\n';
}

// ------------------------------------------------------------------ refs
/** Parse `git for-each-ref` with fields separated by \x1f (see BRANCH_FORMAT). */
const BRANCH_FORMAT = ['%(refname)', '%(refname:short)', '%(upstream:short)', '%(upstream:track)', '%(HEAD)', '%(committerdate:unix)', '%(objectname:short)', '%(subject)'].join('%1f');
function parseBranches(text) {
  const local = [], remote = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    const [ref, name, upstream, track, head, at, sha, subject] = line.split(FS);
    if (ref.startsWith('refs/heads/')) {
      const m = /ahead (\d+)/.exec(track || ''), n = /behind (\d+)/.exec(track || '');
      local.push({ name, upstream: upstream || null, ahead: m ? +m[1] : 0, behind: n ? +n[1] : 0, gone: /gone/.test(track || ''), current: head === '*', at: Number(at) * 1000, sha, subject: subject || '' });
    } else if (ref.startsWith('refs/remotes/') && !ref.endsWith('/HEAD')) {
      remote.push({ name, remote: name.split('/')[0], branch: name.split('/').slice(1).join('/'), at: Number(at) * 1000, sha, subject: subject || '' });
    }
  }
  return { local, remote };
}

// ------------------------------------------------------------------ remotes
/** owner/name/host from an https, ssh or scp-style remote URL; null when it isn't one. */
function parseRemoteUrl(url) {
  const u = String(url || '').trim();
  let m = /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)\/([^/]+?)(?:\.git)?\/?$/.exec(u);
  if (!m) m = /^(?:[^@]+@)?([^:/]+):(?!\/)(.+?)\/([^/]+?)(?:\.git)?\/?$/.exec(u);
  if (!m) return null;
  return { host: m[1].toLowerCase(), owner: m[2], name: m[3] };
}

// ------------------------------------------------------------------ gh
/**
 * Parse `gh auth status` text into accounts. Lines that mention a token are skipped before
 * anything else looks at them, so nothing token-related ever leaves this function.
 * @returns {Array<{ host, login, active, ok, protocol, scopes, error }>}
 */
function parseGhAuthStatus(text) {
  const accounts = [];
  let host = null, cur = null;
  for (const raw of String(text || '').split('\n')) {
    if (/token/i.test(raw) && !/scopes/i.test(raw)) continue;
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) continue;
    if (/^\S/.test(line)) { host = line.trim(); cur = null; continue; }
    const t = line.trim();
    let m = /^(?:\S\s+)?Logged in to (\S+?) (?:account|as) (\S+)/.exec(t);
    if (m) { cur = { host: m[1] || host, login: m[2].replace(/[()]/g, ''), active: false, ok: true, protocol: null, scopes: [], error: null }; accounts.push(cur); continue; }
    m = /^\S\s*Failed to log in to (\S+?) (?:account|using) (\S+)/.exec(t);
    if (m) { cur = { host: m[1] || host, login: m[2].replace(/[()]/g, ''), active: false, ok: false, protocol: null, scopes: [], error: 'not signed in' }; accounts.push(cur); continue; }
    if (!cur) continue;
    m = /^- Active account: (true|false)/.exec(t); if (m) { cur.active = m[1] === 'true'; continue; }
    m = /^- Git operations protocol: (\S+)/.exec(t); if (m) { cur.protocol = m[1]; continue; }
    m = /^- Token scopes: (.*)$/.exec(t); if (m) { cur.scopes = m[1].split(',').map(s => s.trim().replace(/^'|'$/g, '')).filter(s => s && s !== 'none'); continue; }
    if (/^- (The token|To re-authenticate|To forget)/.test(t)) cur.error = cur.error || 'sign-in expired';
  }
  // Older gh (one account per host) doesn't print "Active account": the only one is active.
  const hosts = new Set(accounts.map(a => a.host));
  for (const h of hosts) { const list = accounts.filter(a => a.host === h); if (list.length === 1 && !/Active account/.test(text)) list[0].active = true; }
  return accounts;
}

const RUN_STATUS = new Set(['queued', 'in_progress', 'completed', 'requested', 'waiting', 'pending', 'action_required']);
/** Normalize one `gh run list --json` entry; adds a duration in ms and a display state. */
function normalizeRun(r) {
  const start = Date.parse(r.startedAt || r.createdAt || '') || null;
  const end = r.status === 'completed' ? Date.parse(r.updatedAt || '') || null : null;
  return {
    id: r.databaseId, number: r.number ?? null, title: r.displayTitle || r.name || '', workflow: r.workflowName || '',
    branch: r.headBranch || '', sha: r.headSha || null, event: r.event || '', url: r.url || null,
    status: RUN_STATUS.has(r.status) ? r.status : String(r.status || ''), conclusion: r.conclusion || null,
    state: runState(r.status, r.conclusion), createdAt: Date.parse(r.createdAt || '') || null,
    duration: start ? (end || Date.now()) - start : null, attempt: r.attempt ?? null,
    startedAt: start, endedAt: end,
  };
}
/**
 * The runs a wait on a set of runs (a commit's, a branch's, a workflow's) is about, from a list
 * newest first: without a commit, those of the newest commit; and of each workflow only its
 * newest run, so a workflow run again on the same commit replaces the earlier run instead of
 * showing beside it. Runs still going are always kept.
 */
function currentRuns(list, { commit = null } = {}) {
  const seen = new Set();
  return list.filter(r => {
    const first = !seen.has(r.workflow); seen.add(r.workflow);
    return r.status !== 'completed' || (first && (commit || r.sha === list[0].sha));
  });
}
// Events a workflow run sets off itself: a run of one of these made while another run goes on
// (or just after it) counts as started by it. Anything else (a push, a tag) only when a bot did it.
const RUN_CAUSED = new Set(['workflow_run', 'workflow_dispatch', 'repository_dispatch', 'release', 'deployment', 'deployment_status', 'registry_package', 'page_build', 'dynamic']);
/**
 * The runs a run started, and the ones those started: from the repository's runs as the REST API
 * lists them (`actions/runs`), those made while a run of the chain went on or within two minutes
 * of its end (a `workflow_run` on completion). Returns them normalized, oldest first, at most 12.
 */
function startedRuns(parent, apiRuns, now = Date.now()) {
  const all = (apiRuns || []).map(r => ({
    run: normalizeRun({ databaseId: r.id, number: r.run_number, displayTitle: r.display_title, workflowName: r.name, headBranch: r.head_branch, headSha: r.head_sha, event: r.event, status: r.status, conclusion: r.conclusion, createdAt: r.created_at, startedAt: r.run_started_at, updatedAt: r.updated_at, url: r.html_url, attempt: r.run_attempt }),
    bot: (r.triggering_actor || r.actor || {}).type === 'Bot',
  })).filter(c => c.run.createdAt && String(c.run.id) !== String(parent.id) && (RUN_CAUSED.has(c.run.event) || c.bot))
    .sort((a, b) => a.run.createdAt - b.run.createdAt);
  const chain = [parent], out = [];
  for (const { run } of all) {
    if (out.length >= 12) break;
    // The same workflow again is somebody starting it anew, not the run starting itself.
    if (run.workflow && run.workflow === parent.workflow) continue;
    const by = chain.find(p => p.startedAt && run.createdAt >= p.startedAt - 5000 && run.createdAt <= (p.endedAt || now) + 120000);
    if (by) { chain.push(run); out.push(run); }
  }
  return out;
}
/** One word for the run's icon: success, failure, cancelled, skipped, running, queued, neutral. */
function runState(status, conclusion) {
  if (status && status !== 'completed') return status === 'in_progress' ? 'running' : 'queued';
  if (conclusion === 'success') return 'success';
  if (['failure', 'timed_out', 'startup_failure', 'action_required'].includes(conclusion)) return 'failure';
  if (conclusion === 'cancelled') return 'cancelled';
  if (conclusion === 'skipped') return 'skipped';
  return 'neutral';
}
/** Normalize `gh run view --json jobs` jobs. */
function normalizeJobs(jobs) {
  return (jobs || []).map(j => ({
    id: j.databaseId, name: j.name, status: j.status, conclusion: j.conclusion || null, state: runState(j.status, j.conclusion), url: j.url || null,
    duration: j.startedAt && Date.parse(j.startedAt) > 0 ? ((j.completedAt && Date.parse(j.completedAt) > 0 ? Date.parse(j.completedAt) : Date.now()) - Date.parse(j.startedAt)) : null,
    steps: (j.steps || []).map(s => ({ name: s.name, number: s.number, status: s.status, conclusion: s.conclusion || null, state: runState(s.status, s.conclusion) })),
  }));
}
/** Normalize `gh pr list --json` entries. */
function normalizePrs(prs) {
  return (prs || []).map(p => ({
    number: p.number, title: p.title, branch: p.headRefName, base: p.baseRefName, author: p.author && p.author.login || '',
    draft: !!p.isDraft, url: p.url, updatedAt: Date.parse(p.updatedAt || '') || null,
    checks: summarizeChecks(p.statusCheckRollup),
  }));
}
function summarizeChecks(list) {
  if (!Array.isArray(list) || !list.length) return null;
  const states = list.map(c => runState(c.status || (c.state ? 'completed' : ''), c.conclusion || (c.state ? String(c.state).toLowerCase() : null)));
  if (states.includes('failure')) return 'failure';
  if (states.some(s => s === 'running' || s === 'queued')) return 'running';
  return 'success';
}

// ------------------------------------------------------------------ repository list
/**
 * Sidebar groups: favourites first, then the rest by owner (alphabetical, "Other" last),
 * each sorted by name. Search matches name, owner or path.
 */
function groupRepos(repos, favourites = [], query = '') {
  const fav = new Set(favourites);
  const q = String(query || '').trim().toLowerCase();
  const hit = r => !q || [r.name, r.owner, r.path].some(x => String(x || '').toLowerCase().includes(q));
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  const list = repos.filter(hit);
  const groups = [];
  const favs = list.filter(r => fav.has(r.path)).sort(byName);
  if (favs.length) groups.push({ key: '__fav', name: 'Favourites', repos: favs });
  const owners = new Map();
  for (const r of list) {
    if (fav.has(r.path)) continue;
    const k = r.owner || '';
    if (!owners.has(k)) owners.set(k, []);
    owners.get(k).push(r);
  }
  const keys = [...owners.keys()].sort((a, b) => (a === '') - (b === '') || a.localeCompare(b, undefined, { sensitivity: 'base' }));
  for (const k of keys) groups.push({ key: k || '__other', name: k || 'Other', repos: owners.get(k).sort(byName) });
  return groups;
}

module.exports = {
  FS, RS, LOG_FORMAT, BRANCH_FORMAT,
  parseStatusV2, parseLog, parseNameStatus, parseDiff, buildPartialPatch, parseBranches, parseRemoteUrl,
  parseGhAuthStatus, normalizeRun, startedRuns, normalizeJobs, normalizePrs, runState, groupRepos, currentRuns };
