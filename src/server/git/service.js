'use strict';
// The Git view's service: repository discovery, read operations (status, diff, log, branches,
// Actions runs, pull requests, identity, accounts) and the mutating ones (commit, discard,
// branches, fetch/pull/push, reruns, clone).
//
// Every git/gh call goes through run.js (execFile, no shell). Commands only ever run inside a
// repository Prompter knows about (scanned from the configured folders or added by the user);
// file paths are checked to stay inside it and always follow `--`. Git view state (scan folders,
// added / hidden repositories, favourites) lives in <dataDir>/git.json.

const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { run, GitError } = require('./run');
const P = require('./parse');
const { watchShared: watchRepo } = require('./watch');
const { gitConfigFor } = require('./mounts');

const SKIP_DIRS = new Set(['node_modules', '.git', '.cache', 'dist', 'out', 'build', 'target', 'vendor', '__pycache__']);
const NET_TIMEOUT = 180000, LONG_TIMEOUT = 120000, CLONE_TIMEOUT = 15 * 60000;
const SHA_RE = /^[0-9a-f]{4,64}$/i;
const HOST_RE = /^[a-z0-9.-]{1,253}(:\d{1,5})?$/i;
const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const EMAIL_RE = /^[^\s<>@]{1,200}@[^\s<>@]{1,200}$/;
const FULLNAME_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

const bad = msg => new GitError(msg, { status: 400 });
const forbidden = msg => new GitError(msg, { status: 403 });

function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }
// An empty path is no path: realpathSync('') would answer the process's own working folder.
function real(p) { if (!p) return null; try { return fs.realpathSync(p); } catch { return null; } }
// A .git folder only counts when it holds a HEAD (an empty or half-deleted .git is not a repository).
function hasGit(dir) { try { const s = fs.statSync(path.join(dir, '.git')); return s.isFile() || (s.isDirectory() && fs.existsSync(path.join(dir, '.git', 'HEAD'))); } catch { return false; } }

/** The git dir's config file for a work tree (handles .git files of worktrees and submodules). */
function configFile(dir) {
  const dotgit = path.join(dir, '.git');
  try {
    if (fs.statSync(dotgit).isDirectory()) return path.join(dotgit, 'config');
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotgit, 'utf8'));
    if (!m) return null;
    const gd = path.resolve(dir, m[1].trim());
    try { return path.join(path.resolve(gd, fs.readFileSync(path.join(gd, 'commondir'), 'utf8').trim()), 'config'); } catch { return path.join(gd, 'config'); }
  } catch { return null; }
}
/**
 * The main checkout a linked worktree belongs to (`git worktree add`), else null. Its .git is a
 * file naming <main>/.git/worktrees/<name>, whose commondir leads back to <main>/.git.
 */
function worktreeOf(dir) {
  try {
    const dotgit = path.join(dir, '.git');
    if (!fs.statSync(dotgit).isFile()) return null;
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotgit, 'utf8'));
    if (!m) return null;
    const gd = path.resolve(dir, m[1].trim());
    if (path.basename(path.dirname(gd)) !== 'worktrees') return null;
    const common = path.resolve(gd, fs.readFileSync(path.join(gd, 'commondir'), 'utf8').trim());
    return path.basename(common) === '.git' ? path.dirname(common) : null;
  } catch { return null; }
}
/** origin's URL (or the first remote's) read straight from the config file: no process needed. */
function remoteUrlOf(dir) {
  const f = configFile(dir);
  if (!f) return null;
  let text; try { text = fs.readFileSync(f, 'utf8'); } catch { return null; }
  return remoteUrlIn(text);
}
function remoteUrlIn(text) {
  const remotes = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const sec = /^\s*\[\s*remote\s+"([^"]+)"\s*\]/.exec(line);
    if (sec) { cur = { name: sec[1], url: null }; remotes.push(cur); continue; }
    if (/^\s*\[/.test(line)) { cur = null; continue; }
    const kv = /^\s*url\s*=\s*(.+?)\s*$/.exec(line);
    if (cur && kv && !cur.url) cur.url = kv[1];
  }
  const o = remotes.find(r => r.name === 'origin' && r.url) || remotes.find(r => r.url);
  return o ? o.url : null;
}

// The same checks without stopping the main process (which also carries the window's keystrokes)
// for the time the disk takes: on a slow drive each is milliseconds, and a session's repositories
// (sessionRepos) need hundreds of them every time a chat is opened.
const fsp = fs.promises;
async function isDirA(p) { try { return (await fsp.stat(p)).isDirectory(); } catch { return false; } }
async function realA(p) { if (!p) return null; try { return await fsp.realpath(p); } catch { return null; } }
async function hasGitA(dir) {
  try {
    const s = await fsp.stat(path.join(dir, '.git'));
    if (s.isFile()) return true;
    if (!s.isDirectory()) return false;
    await fsp.access(path.join(dir, '.git', 'HEAD'));
    return true;
  } catch { return false; }
}
async function findTopA(dir) {
  let d = dir;
  for (let i = 0; i < 40 && d; i++) { if (await hasGitA(d)) return d; const up = path.dirname(d); if (up === d) break; d = up; }
  return null;
}
/** What a work tree's .git says: { config, worktreeOf } (see configFile and worktreeOf). */
async function gitFilesA(dir) {
  const dotgit = path.join(dir, '.git');
  try {
    if ((await fsp.stat(dotgit)).isDirectory()) return { config: path.join(dotgit, 'config'), worktreeOf: null };
    const m = /^gitdir:\s*(.+)$/m.exec(await fsp.readFile(dotgit, 'utf8'));
    if (!m) return { config: null, worktreeOf: null };
    const gd = path.resolve(dir, m[1].trim());
    let common = null; try { common = path.resolve(gd, (await fsp.readFile(path.join(gd, 'commondir'), 'utf8')).trim()); } catch {}
    const linked = common && path.basename(path.dirname(gd)) === 'worktrees' && path.basename(common) === '.git';
    return { config: path.join(common || gd, 'config'), worktreeOf: linked ? path.dirname(common) : null };
  } catch { return { config: null, worktreeOf: null }; }
}
/** repoRecord and worktreeOf for a work tree, read without blocking. */
async function repoRecordA(dir) {
  const g = await gitFilesA(dir);
  let text = null; if (g.config) { try { text = await fsp.readFile(g.config, 'utf8'); } catch {} }
  return { ...recordOf(dir, text == null ? null : remoteUrlIn(text)), worktreeOf: g.worktreeOf };
}

function repoRecord(dir) { return recordOf(dir, remoteUrlOf(dir)); }
function recordOf(dir, url) {
  const gh = P.parseRemoteUrl(url);
  // Never return credentials embedded in a remote URL (https://user:token@host/...).
  const safeUrl = url ? url.replace(/^(\w+:\/\/)[^@/]+@/, '$1') : null;
  return { path: dir, name: path.basename(dir), owner: gh ? gh.owner : null, host: gh ? gh.host : null, remoteName: gh ? gh.name : null, remoteUrl: safeUrl };
}

/**
 * @param {{ dataDir: string, sessionFolders?: () => string[] }} o
 */
function createGitService({ dataDir, sessionFolders = () => [], gitEnv = null }) {
  const stateFile = path.join(dataDir, 'git.json');
  let state = { roots: null, added: [], removed: [], favourites: [] };
  try { state = Object.assign(state, JSON.parse(fs.readFileSync(stateFile, 'utf8'))); } catch {}
  for (const k of ['added', 'removed', 'favourites']) if (!Array.isArray(state[k])) state[k] = [];
  if (state.roots != null && !Array.isArray(state.roots)) state.roots = null;
  function save() {
    try { fs.mkdirSync(dataDir, { recursive: true }); const t = stateFile + '.tmp'; fs.writeFileSync(t, JSON.stringify(state, null, 2)); fs.renameSync(t, stateFile); } catch {}
  }

  // ---------------------------------------------------------------- discovery
  /** Parent folders of the folders Prompter sessions use (e.g. ~/code for ~/code/app). */
  function defaultRoots(folders = sessionFolders(), has = hasGit) {
    const home = os.homedir();
    const out = new Set();
    for (const cwd of new Set(folders)) {
      if (!cwd || !path.isAbsolute(cwd) || /[\\/]scratch-workspaces[\\/]/.test(cwd) || cwd.startsWith(path.join(dataDir, 'scratch'))) continue;
      const top = findTop(cwd, has);
      const parent = path.dirname(top || cwd);
      // Never scan a filesystem root or the folder that holds home directories.
      if (parent === path.parse(parent).root || parent === path.dirname(home)) continue;
      out.add(parent);
    }
    return [...out].filter(isDir).sort();
  }
  function roots(folders, has) { return state.roots || defaultRoots(folders, has); }
  function findTop(dir, has = hasGit) {
    let d = dir;
    for (let i = 0; i < 40 && d; i++) { if (has(d)) return d; const up = path.dirname(d); if (up === d) break; d = up; }
    return null;
  }

  let cache = null; // { at, repos: Map(path -> record), roots }
  // The scan asks the disk about every folder a session ran in and every folder beside it. That is
  // hundreds of checks for a few dozen folders (many sessions share one), and a check takes
  // milliseconds on a slow or busy drive: each folder is asked once per scan, and the scan is cut
  // into steps (a `yield` between them) so a rescan in the background never holds the process.
  function* scanSteps() {
    const found = new Map(), git = new Map(), tried = new Set();
    const has = d => { let v = git.get(d); if (v === undefined) { v = hasGit(d); git.set(d, v); } return v; };
    const add = dir => {
      if (tried.has(dir)) return;
      tried.add(dir);
      const r = real(dir);
      if (r && !found.has(r) && has(r)) found.set(r, repoRecord(r));
    };
    // Listing sessions reads every transcript folder: once per scan, not once per use.
    const folders = [...new Set(sessionFolders())];
    yield;
    const rootList = roots(folders, has);
    yield;
    for (const root of rootList) {
      if (!isDir(root)) continue;
      if (has(root)) add(root);
      let ents = []; try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch {}
      for (const e of ents.slice(0, 2000)) {
        if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
        const d = path.join(root, e.name);
        if (has(d)) add(d);
        yield;
      }
    }
    for (const cwd of folders) { const t = cwd && isDir(cwd) ? findTop(cwd, has) : null; if (t) add(t); yield; }
    for (const p of state.added) if (isDir(p)) add(p);
    const removed = new Set(state.removed);
    for (const p of [...found.keys()]) if (removed.has(p) && !state.added.includes(p)) found.delete(p);
    cache = { at: Date.now(), repos: found, roots: rootList };
    return found;
  }
  /** The whole scan at once: for the first list and for a change the caller waits for. */
  function scan() {
    const g = scanSteps();
    for (;;) { const r = g.next(); if (r.done) return r.value; }
  }
  // A stale list is served as is and rescanned after the response, a few milliseconds at a time,
  // so a request never waits on a scan of the folders (only the first one, or an explicit refresh, does).
  let rescanQueued = false;
  function rescan() {
    if (rescanQueued) return;
    rescanQueued = true;
    const g = scanSteps();
    const slice = () => {
      const until = Date.now() + 5;
      try { do { if (g.next().done) { rescanQueued = false; return; } } while (Date.now() < until); }
      catch { rescanQueued = false; return; }
      setImmediate(slice);
    };
    setImmediate(slice);
  }
  function repos(refresh) {
    if (refresh || !cache) scan();
    else if (Date.now() - cache.at > 30000) rescan();
    return cache.repos;
  }
  const realCache = new Map();
  /** The real path of a repository Prompter knows, or a 403. */
  function known(p) {
    if (typeof p !== 'string' || !p || p.length > 4096 || !path.isAbsolute(p)) throw bad('repo must be an absolute path');
    const list = repos();
    if (list.has(p)) return p;
    const r = realCache.get(p) || real(p);
    if (r) { if (realCache.size > 500) realCache.clear(); realCache.set(p, r); }
    if (r && list.has(r)) return r;
    if (r && repos(true).has(r)) return r;
    throw forbidden('not a repository in the Git view (add it first)');
  }
  /** A path inside the repo, as git expects it (relative, forward slashes). */
  function rel(repo, p) {
    if (typeof p !== 'string' || !p || p.length > 4096 || p.includes('\0')) throw bad('path required');
    if (path.isAbsolute(p) || /^[a-zA-Z]:/.test(p)) throw bad('path must be relative to the repository');
    const parts = p.split(/[\\/]/);
    if (parts.includes('..')) throw bad('path must stay inside the repository');
    const abs = path.resolve(repo, p);
    if (abs !== repo && !abs.startsWith(repo + path.sep)) throw bad('path must stay inside the repository');
    return parts.join('/');
  }
  function sha(s) { if (typeof s !== 'string' || !SHA_RE.test(s)) throw bad('bad commit id'); return s; }
  async function branchName(repo, name) {
    if (typeof name !== 'string' || !name || name.length > 250 || name.startsWith('-') || /[\s~^:?*[\\\0]|\.\.|@\{|\/\/|\.lock$|\/$|\.$/.test(name)) throw bad(`invalid branch name: ${String(name).slice(0, 80)}`);
    await run('git', ['check-ref-format', '--branch', name], { cwd: repo }).catch(() => { throw bad(`invalid branch name: ${name}`); });
    return name;
  }

  // Mutations of one repository run one at a time (git's index.lock would fail the second).
  const locks = new Map();
  function exclusive(repo, fn) {
    forgetSummary(repo);
    const prev = locks.get(repo) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    locks.set(repo, next.finally(() => { forgetSummary(repo); if (locks.get(repo) === next) locks.delete(repo); }).catch(() => {}));
    return next;
  }

  // --no-optional-locks: reads (status above all) never take index.lock, so they can't collide
  // with an agent's or a terminal's git commands, and never rewrite the index (which would wake
  // the repository watcher for nothing).
  // gitEnv: extra variables for every git call (Prompter's commit checks, when they cover the Git view).
  // gitConfigFor: settings for the repository's filesystem (no parallel preload on a FUSE mount).
  const git = (repo, args, o = {}) => run('git', ['--no-optional-locks', '-c', 'core.quotepath=false', '-c', 'color.ui=false', ...gitConfigFor(repo), ...args], { cwd: repo, ...o, env: { ...(gitEnv ? gitEnv() : {}), ...(o.env || {}) } });
  const gh = (repo, args, o = {}) => run('gh', args, { cwd: repo || os.homedir(), ...o });
  const out = async (repo, args, o) => (await git(repo, args, o)).stdout;

  async function hasHead(repo) { return (await git(repo, ['rev-parse', '-q', '--verify', 'HEAD'], { okCodes: [0, 1, 128] })).code === 0; }

  // ---------------------------------------------------------------- repository list
  /** The checked-out branch, read from HEAD (a worktree's .git is a file naming its git dir); null when detached. */
  async function headOf(repo) {
    try {
      let gd = path.join(repo, '.git');
      if (!(await fs.promises.stat(gd)).isDirectory()) { const m = /^gitdir:\s*(.+)$/m.exec(await fs.promises.readFile(gd, 'utf8')); gd = m ? path.resolve(repo, m[1].trim()) : gd; }
      const m = /^ref: refs\/heads\/(.+)$/m.exec(await fs.promises.readFile(path.join(gd, 'HEAD'), 'utf8'));
      return m ? m[1].trim() : null;
    } catch { return null; }
  }
  async function summary(repo) {
    // The branch is read from HEAD (starting a process is a pause for the app); only the counts need git.
    const [h, ab] = await Promise.all([
      headOf(repo),
      git(repo, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], { okCodes: [0, 128], timeout: 10000 }).catch(() => null),
    ]);
    const head = h || '';
    let ahead = 0, behind = 0, upstream = false;
    if (ab && ab.code === 0) { const [a, b] = ab.stdout.trim().split(/\s+/).map(Number); ahead = a || 0; behind = b || 0; upstream = true; }
    return { branch: head || null, detached: !head, ahead, behind, upstream };
  }
  async function listRepos({ refresh = false, summaries = true } = {}) {
    const list = [...repos(refresh).values()].map(r => ({ ...r, favourite: state.favourites.includes(r.path), added: state.added.includes(r.path) }));
    if (summaries) {
      let i = 0;
      const work = async () => { while (i < list.length) { const r = list[i++]; try { Object.assign(r, await summary(r.path)); } catch { r.branch = null; } } };
      await Promise.all(Array.from({ length: Math.min(8, list.length) }, work));
    }
    return { repos: list, favourites: state.favourites.filter(p => list.some(r => r.path === p)), roots: cache.roots, customRoots: state.roots != null };
  }
  /**
   * Find every repository under a folder and add them all: a breadth-first walk with many
   * directory reads in flight at once. Skips build/dependency folders, hidden folders and
   * symlinks (no loops); looks inside repositories too (nested ones). Stops after `limitMs` or
   * `maxDirs` and says so. Returns { found, added, repos, stopped, dirs, ms }.
   */
  async function scanFolder(p, { limitMs = 120000, maxDirs = 400000, depth = 12, concurrency = 32 } = {}) {
    if (typeof p !== 'string' || !path.isAbsolute(p) || !isDir(p)) throw bad('choose an existing folder (absolute path)');
    const start = Date.now(), base = real(p) || p;
    const found = [];
    let queue = [[base, 0]], dirs = 0, stopped = null;
    const visit = async ([dir, d]) => {
      let ents; try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
      dirs++;
      const g = ents.find(e => e.name === '.git' && (e.isDirectory() || e.isFile()));
      // A submodule's .git is a file pointing into its parent's .git/modules: part of that repo, not its own.
      let sub = false;
      if (g && g.isFile()) { try { sub = /[\\/]modules[\\/]/.test(await fs.promises.readFile(path.join(dir, '.git'), 'utf8')); } catch {} }
      if (g && !sub && hasGit(dir)) found.push(dir);
      if (d >= depth) return;
      for (const e of ents) {
        if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
        queue.push([path.join(dir, e.name), d + 1]);
      }
    };
    while (queue.length) {
      if (Date.now() - start > limitMs) { stopped = 'time'; break; }
      if (dirs > maxDirs) { stopped = 'size'; break; }
      const batch = queue.splice(0, concurrency * 4);
      let i = 0;
      await Promise.all(Array.from({ length: Math.min(concurrency, batch.length) }, async () => { while (i < batch.length) await visit(batch[i++]); }));
    }
    let added = 0;
    for (const dir of found) {
      const r = real(dir); if (!r) continue;
      if (!state.added.includes(r) && !(cache && cache.repos.has(r))) added++;
      if (!state.added.includes(r)) state.added.push(r);
      state.removed = state.removed.filter(x => x !== r);
    }
    if (found.length) { save(); scan(); }
    return { found: found.length, added, repos: found.sort(), stopped, dirs, ms: Date.now() - start };
  }
  async function addRepo(p) {
    if (typeof p !== 'string' || !path.isAbsolute(p) || !isDir(p)) throw bad('choose an existing folder (absolute path)');
    const r = await git(real(p), ['rev-parse', '--show-toplevel'], { okCodes: [0, 128] });
    if (r.code !== 0 || !r.stdout.trim()) throw bad('that folder is not inside a git repository');
    const top = real(path.resolve(r.stdout.trim()));
    if (!top) throw bad('repository folder not found');
    if (!state.added.includes(top)) state.added.push(top);
    state.removed = state.removed.filter(x => x !== top);
    save(); scan();
    return repoRecord(top);
  }
  function removeRepo(p) {
    const r = real(p) || p;
    state.added = state.added.filter(x => x !== r);
    state.favourites = state.favourites.filter(x => x !== r);
    if (!state.removed.includes(r)) state.removed.push(r);
    save(); scan();
  }
  function setFavourite(p, on) {
    const r = known(p);
    state.favourites = state.favourites.filter(x => x !== r);
    if (on) state.favourites.push(r);
    save();
  }
  function setRoots(list) {
    if (list === null) { state.roots = null; save(); scan(); return roots(); }
    if (!Array.isArray(list) || list.length > 50) throw bad('roots must be a list of at most 50 folders');
    const clean = [];
    for (const x of list) {
      const s = String(x || '').trim();
      if (!s) continue;
      if (!path.isAbsolute(s) || !isDir(s)) throw bad(`not an existing folder: ${s.slice(0, 200)}`);
      if (!clean.includes(s)) clean.push(s);
    }
    state.roots = clean; save(); scan();
    return clean;
  }
  /** The repository containing a folder (a session's), added to the list when it wasn't there. */
  async function openPath(p) {
    if (typeof p !== 'string' || !path.isAbsolute(p) || !isDir(p)) throw bad('folder not found');
    const top = findTop(real(p));
    if (!top) throw new GitError('this folder is not inside a git repository', { status: 404 });
    const r = real(top);
    if (!repos().has(r) && !repos(true).has(r)) return addRepo(r);
    return repos().get(r);
  }

  /**
   * A file or folder's page on its repository's host (GitHub): on the branch's upstream when it
   * has one, else on the default branch (HEAD). Nothing is added to the repository list.
   */
  async function webUrl(p) {
    const rp = typeof p === 'string' && path.isAbsolute(p) ? real(p) : null;
    if (!rp) throw bad('file not found');
    const dir = isDir(rp), top = findTop(dir ? rp : path.dirname(rp));
    if (!top) throw new GitError('this file is not inside a git repository', { status: 404 });
    const rec = repoRecord(top);
    if (!rec.host || !rec.owner) throw new GitError('this repository has no GitHub remote', { status: 404 });
    const u = (await git(top, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { okCodes: [0, 128] })).stdout.trim();
    const ref = u && u.includes('/') ? u.slice(u.indexOf('/') + 1) : 'HEAD';
    const enc = parts => parts.map(encodeURIComponent).join('/');
    const rel = path.relative(top, rp).split(path.sep).filter(Boolean);
    const base = `https://${rec.host}/${rec.owner}/${rec.remoteName}`;
    return { url: rel.length ? `${base}/${dir ? 'tree' : 'blob'}/${enc(ref.split('/'))}/${enc(rel)}` : base };
  }

  // ---------------------------------------------------------------- a session's repositories
  /** Repositories under a folder (nested ones and submodules too), nearest first. A short, bounded walk. */
  async function nestedRepos(base, { depth = 4, maxDirs = 3000, limitMs = 1500, max = 40 } = {}) {
    const start = Date.now(), found = [];
    let level = [base], dirs = 0;
    for (let d = 0; d <= depth && level.length && found.length < max; d++) {
      const next = [];
      for (let i = 0; i < level.length; i += 32) {
        if (Date.now() - start > limitMs || dirs > maxDirs) return found;
        await Promise.all(level.slice(i, i + 32).map(async dir => {
          let ents; try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
          dirs++;
          if (dir !== base && ents.some(e => e.name === '.git') && await hasGitA(dir)) found.push(dir);
          for (const e of ents) if (e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) next.push(path.join(dir, e.name));
        }));
      }
      level = next.sort();
    }
    return found.slice(0, max);
  }
  const nestedCache = new Map(); // folder -> { at, list }
  /**
   * The repositories a session works in: the one its folder is in, the ones under that folder,
   * and the ones of `dirs` (folders it committed in, `committed`). Each with its branch, what is to
   * push and pull, and how many files are changed. Read-only: nothing is added to the Git view.
   * @returns {Promise<{cwd: string, repos: object[]}>}
   */
  // One status per repository for the session lists, shared by every caller for SUMMARY_MS (each
  // chat switch asked again for all of them) and dropped when the repository changes.
  const SUMMARY_MS = 15000, summaries = new Map(); // repo -> { at, p }
  function forgetSummary(repo) { summaries.delete(repo); }
  function repoSummary(repo) {
    const c = summaries.get(repo);
    if (c && Date.now() - c.at < SUMMARY_MS) return c.p;
    // One git process for the branch, what is to push and pull, and the changed files.
    const p = git(repo, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'], { okCodes: [0, 128], timeout: 15000, walk: 'low' }).then(st => {
      if (st.code !== 0) return { branch: null, detached: true, ahead: 0, behind: 0, upstream: false, changes: null };
      const { branch: b, files } = P.parseStatusV2(st.stdout);
      const upstream = /(^|\0)# branch\.ab /.test(st.stdout);
      return { branch: b.head || null, detached: !b.head, ahead: upstream ? b.ahead : 0, behind: upstream ? b.behind : 0, upstream, changes: files.length };
    });
    p.catch(() => { if (summaries.get(repo)?.p === p) summaries.delete(repo); });
    summaries.set(repo, { at: Date.now(), p });
    if (summaries.size > 200) summaries.delete(summaries.keys().next().value);
    return p;
  }
  /** The branch from .git/HEAD, without starting git (a folded repository of a session). */
  async function headOnly(repo) {
    const c = summaries.get(repo);
    if (c && Date.now() - c.at < SUMMARY_MS) { try { return await c.p; } catch {} }
    const head = await headOf(repo);
    return { branch: head, detached: !head, ahead: 0, behind: 0, upstream: false, changes: null };
  }
  async function sessionRepos(cwd, dirs = [], edited = [], touched = null) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.length > 4096) throw bad('cwd must be an absolute path');
    // Nothing here may block: it runs each time a chat is opened and whenever a running reply
    // touches a new folder, in the process that carries the window's keystrokes.
    const base = await realA(cwd);
    if (!base || !(await isDirA(base))) return { cwd, repos: [] };
    const paths = [];
    const add = async p => { const r = p && await realA(p); if (r && !paths.includes(r)) paths.push(r); return r; };
    const top = await realA(await findTopA(base));
    await add(top);
    let n = nestedCache.get(base);
    if (!n || Date.now() - n.at > 20000) {
      n = { at: Date.now(), list: await nestedRepos(base) };
      if (nestedCache.size > 50) nestedCache.clear();
      nestedCache.set(base, n);
    }
    for (const p of n.list) await add(p);
    // Where it committed, and where it edited files or ran commands outside its folder: a
    // worktree it made, another checkout.
    const topsOf = async list => {
      const out = new Set();
      for (const d of (Array.isArray(list) ? list : []).slice(0, 40)) {
        if (typeof d !== 'string' || !path.isAbsolute(d) || d.length > 4096) continue;
        const r = await realA(d), t = r && await isDirA(r) ? await add(await findTopA(r)) : null;
        if (t) out.add(t);
      }
      return out;
    };
    const committed = await topsOf(dirs), wrote = await topsOf(edited);
    // The repositories a touched folder is in: with a chat open only those, its own, and where it
    // committed or edited get a status; the rest are shown folded, with their branch only.
    const hit = Array.isArray(touched) ? await topsOf(touched) : null;
    const known = repos();
    const list = await Promise.all(paths.slice(0, 30).map(async p => {
      const rel = path.relative(base, p);
      return { ...(await repoRecordA(p)), rel: rel.split(path.sep).join('/'), inside: !rel || (!rel.startsWith('..') && !path.isAbsolute(rel)), own: p === top, known: known.has(p), favourite: state.favourites.includes(p), committed: committed.has(p), edited: wrote.has(p) };
    }));
    let i = 0;
    const work = async () => {
      while (i < list.length) {
        const r = list[i++];
        if (hit && !(r.own || r.committed || r.edited || hit.has(r.path))) { Object.assign(r, await headOnly(r.path)); continue; }
        try { Object.assign(r, await repoSummary(r.path)); } catch { r.branch = null; r.changes = null; }
      }
    };
    // Three at a time: starting a process stops the app for a few milliseconds, and more at once make that one long pause.
    await Promise.all(Array.from({ length: Math.min(3, list.length) }, work));
    // The session's own repository first, then where it committed or edited, then what has work in it.
    const rank = r => (r.path === top ? 0 : r.committed || r.edited ? 1 : r.changes || r.ahead ? 2 : 3);
    list.sort((a, b) => rank(a) - rank(b) || a.rel.localeCompare(b.rel, undefined, { sensitivity: 'base' }));
    return { cwd: base, repos: list };
  }

  // ---------------------------------------------------------------- changes
  const gitDirs = new Map(); // repo -> { gd, common }
  async function dirsOf(repo) {
    let d = gitDirs.get(repo);
    if (!d) {
      const [gd, common] = (await out(repo, ['rev-parse', '--git-dir', '--git-common-dir'])).trim().split(/\r?\n/);
      d = { gd: path.resolve(repo, gd), common: path.resolve(repo, common || gd) };
      gitDirs.set(repo, d);
    }
    return d;
  }
  /**
   * Working tree status, plus when the repository was last fetched. `since` is the `sig` of a
   * status the caller already has: when nothing changed only { unchanged, sig, fetchedAt } comes
   * back, so polling a repository with thousands of changed files stays cheap.
   */
  // ---- git's fsmonitor, served by the repository watcher (watch.js) of the open Git view.
  // A status walks the whole tree (4 s for 14k files on an NTFS drive through FUSE). With an
  // fsmonitor git only looks at the paths it is told changed, and its untracked cache skips the
  // folder walk: 0.06 s. Only Prompter's own status uses it, on a private copy of the index
  // (GIT_INDEX_FILE): the owner's git never sees the extensions, and nothing takes index.lock.
  //   - The copy is made again ("primed": one full status that writes the extensions into it)
  //     whenever the real index changed (a commit, a stage, a checkout), the watcher was restarted
  //     or overflowed, or FSM_PRIME_MS passed. The journal is reset before that status starts, so a
  //     change made during it is reported next time.
  //   - Later statuses get the same token back and every path changed since the prime (the hook
  //     never moves the token: git only saves a new one when it writes the index for another reason).
  //   - Tracked files inside ignored folders are not watched: they are named in every answer.
  const FSM_PRIME_MS = 5 * 60000;
  const fsmDir = path.join(dataDir, 'git-index');
  const fsmHook = path.join(fsmDir, 'fsmonitor.sh');
  const fsm = new Map(); // repo -> { w, token, real: 'mtime|size|ino', at, extra: string[] }
  let fsmSeq = 0;
  function fsmReady() {
    if (process.platform === 'win32') return false;
    try {
      fs.mkdirSync(fsmDir, { recursive: true });
      const body = '#!/bin/sh\n# Prompter: git fsmonitor v2 hook for its own status calls (src/server/git/service.js).\nif [ "$2" = "$PFSM_TOKEN" ]; then cat "$PFSM_ANSWER"; else printf \'%s\\0/\\0\' "$PFSM_TOKEN"; fi\n';
      if (!fs.existsSync(fsmHook) || fs.readFileSync(fsmHook, 'utf8') !== body) fs.writeFileSync(fsmHook, body, { mode: 0o755 });
      return true;
    } catch { return false; }
  }
  async function statusFsm(repo) {
    const e = live.get(repo), info = e && e.w.info();
    if (!info || !info.ready || info.partial || !fsmReady()) return null;
    const dirs = await dirsOf(repo);
    const realIndex = path.join(dirs.gd, 'index');
    let st; try { st = await fs.promises.stat(realIndex); } catch { return null; }
    const real = `${st.mtimeMs}|${st.size}|${st.ino}`;
    const key = crypto.createHash('sha1').update(dirs.gd).digest('hex').slice(0, 16);
    const priv = path.join(fsmDir, key + '.index'), answer = path.join(fsmDir, key + '.answer');
    let f = fsm.get(repo);
    const j = e.w.journal();
    const prime = !f || f.w !== e.w || f.real !== real || j.all || Date.now() - f.at > FSM_PRIME_MS || !fs.existsSync(priv);
    const cfg = ['-c', `core.fsmonitor=${fsmHook}`, '-c', 'core.fsmonitorHookVersion=2', '-c', 'core.untrackedCache=true', '-c', 'status.showUntrackedFiles=all'];
    const args = ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'];
    if (prime) {
      f = { w: e.w, token: `prompter-${process.pid}-${Date.now()}-${++fsmSeq}`, real, at: Date.now(), extra: null };
      fsm.set(repo, f);
      e.w.resetJournal();
      await fs.promises.copyFile(realIndex, priv);
      await fs.promises.writeFile(answer, f.token + '\0/\0');
      // Tracked files under ignored folders (the watcher does not look there): a walk of its own
      // (1.7 s), so after this status, not before it; the next one waits for it.
      const ff = f;
      setImmediate(() => { ff.extra = out(repo, ['ls-files', '-z', '--cached', '--ignored', '--exclude-standard'], { timeout: 60000, walk: 'low' }).then(o => o.split('\0').filter(Boolean)); ff.extra.catch(() => {}); });
      // Without --no-optional-locks: this one writes the private index (its own lock, not the real one's).
      const r = await run('git', ['-c', 'core.quotepath=false', '-c', 'color.ui=false', ...gitConfigFor(repo), ...cfg, ...args],
        { cwd: repo, timeout: 60000, walk: 'high', env: { ...(gitEnv ? gitEnv() : {}), GIT_INDEX_FILE: priv, PFSM_TOKEN: f.token, PFSM_ANSWER: answer } });
      return r.stdout;
    }
    let extra; try { extra = await f.extra; } catch { return null; }
    if (!extra) return null;
    await fs.promises.writeFile(answer, [f.token, ...j.paths, ...extra].join('\0') + '\0');
    return out(repo, [...cfg, ...args], { timeout: 60000, walk: 'high', env: { GIT_INDEX_FILE: priv, PFSM_TOKEN: f.token, PFSM_ANSWER: answer } });
  }

  // Callers asking at the same time (the view opening, a change notice, a poll) share one git status.
  const statusRuns = new Map(); // repo -> Promise<stdout>
  function statusRaw(repo) {
    let p = statusRuns.get(repo);
    if (!p) {
      p = statusFsm(repo).catch(() => null).then(raw => raw != null ? raw : out(repo, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], { timeout: 60000, walk: 'high' }));
      statusRuns.set(repo, p);
      p.finally(() => { if (statusRuns.get(repo) === p) statusRuns.delete(repo); }).catch(() => {});
    }
    return p;
  }
  async function status(repoPath, { since = null } = {}) {
    const repo = known(repoPath);
    const [raw, dirs] = await Promise.all([statusRaw(repo), dirsOf(repo)]);
    const ex = f => fs.existsSync(path.join(dirs.gd, f));
    const state = ex('MERGE_HEAD') ? 'merging' : ex('rebase-merge') || ex('rebase-apply') ? 'rebasing' : ex('CHERRY_PICK_HEAD') ? 'cherry-picking' : ex('REVERT_HEAD') ? 'reverting' : null;
    let fetchedAt = null; try { fetchedAt = fs.statSync(path.join(dirs.common, 'FETCH_HEAD')).mtimeMs; } catch {}
    const sig = crypto.createHash('sha1').update(raw).update('\0' + (state || '')).digest('hex').slice(0, 20);
    if (since && since === sig) return { unchanged: true, sig, fetchedAt };
    const s = P.parseStatusV2(raw);
    s.state = state; s.sig = sig; s.fetchedAt = fetchedAt;
    s.repo = repoRecord(repo);
    return s;
  }

  const DIFF_CAP = 2 * 1024 * 1024;
  function shapeDiff(text) {
    if (text.length > DIFF_CAP) return { tooLarge: true, size: text.length, files: [] };
    return { tooLarge: false, files: P.parseDiff(text) };
  }
  async function fileDiff(repoPath, file, { untracked = false, origPath = null } = {}) {
    const repo = known(repoPath);
    const p = rel(repo, file);
    if (untracked) {
      try { if (fs.statSync(path.join(repo, p)).size > DIFF_CAP) return { tooLarge: true, files: [] }; } catch {}
      return shapeDiff((await git(repo, ['diff', '--no-index', '--no-ext-diff', '--', os.platform() === 'win32' ? 'NUL' : '/dev/null', p], { okCodes: [0, 1] })).stdout);
    }
    const paths = origPath ? [rel(repo, origPath), p] : [p];
    const args = (await hasHead(repo)) ? ['diff', '--no-ext-diff', '-M', 'HEAD', '--', ...paths] : ['diff', '--no-ext-diff', '--cached', '--', ...paths];
    return shapeDiff(await out(repo, args));
  }

  async function commit(repoPath, b) {
    const repo = known(repoPath);
    const summaryLine = String(b.summary || '').trim();
    if (!summaryLine) throw bad('a commit summary is required');
    if (summaryLine.length > 1000 || /[\0]/.test(summaryLine)) throw bad('summary is too long');
    const description = String(b.description || '').replace(/\0/g, '').slice(0, 100000).trim();
    if (!Array.isArray(b.files) || !b.files.length || b.files.length > 20000) throw bad('choose at least one file to commit');
    return exclusive(repo, async () => {
      const st = P.parseStatusV2(await out(repo, ['status', '--porcelain=v2', '-z', '--untracked-files=all'], { timeout: 60000 }));
      const byPath = new Map(st.files.map(f => [f.path, f]));
      const whole = [], partial = [];
      for (const f of b.files) {
        const p = rel(repo, f && f.path);
        const cur = byPath.get(p);
        if (!cur) throw bad(`no longer changed: ${p}`);
        if (Array.isArray(f.hunks) && !cur.untracked && cur.kind === 'modified') partial.push({ path: p, hunks: f.hunks.filter(Number.isInteger) });
        else { whole.push(p); if (cur.origPath) whole.push(cur.origPath); }
      }
      const head = await hasHead(repo);
      // Start from HEAD, then stage exactly what was chosen (as GitHub Desktop does). The pathspec
      // form keeps an in-progress merge's state.
      if (head) await git(repo, ['reset', '-q', '--', '.']);
      else await git(repo, ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', '.']);
      for (let i = 0; i < whole.length; i += 200) await git(repo, ['add', '-A', '--', ...whole.slice(i, i + 200)]);
      for (const f of partial) {
        if (!f.hunks.length) continue;
        const d = P.parseDiff(await out(repo, ['diff', '--no-ext-diff', '--', f.path]))[0];
        if (!d || d.binary) { await git(repo, ['add', '--', f.path]); continue; }
        const keep = f.hunks.filter(i => i >= 0 && i < d.hunks.length);
        if (keep.length === d.hunks.length) { await git(repo, ['add', '--', f.path]); continue; }
        await git(repo, ['apply', '--cached', '--whitespace=nowarn', '-'], { input: P.buildPartialPatch(d, keep) });
      }
      const msg = summaryLine + (description ? '\n\n' + description : '') + '\n';
      await git(repo, ['commit', '--cleanup=strip', '-F', '-'], { input: msg, timeout: LONG_TIMEOUT });
      return { sha: (await out(repo, ['rev-parse', 'HEAD'])).trim() };
    });
  }

  function trashDir() { const d = path.join(dataDir, 'trash', 'git-discarded', new Date().toISOString().replace(/[:.]/g, '-')); fs.mkdirSync(d, { recursive: true }); return d; }
  /** Discard changes: every file that exists is first copied to Prompter's trash folder. */
  async function discard(repoPath, files) {
    const repo = known(repoPath);
    if (!Array.isArray(files) || !files.length || files.length > 5000) throw bad('choose files to discard');
    return exclusive(repo, async () => {
      const st = P.parseStatusV2(await out(repo, ['status', '--porcelain=v2', '-z', '--untracked-files=all'], { timeout: 60000 }));
      const byPath = new Map(st.files.map(f => [f.path, f]));
      const list = files.map(f => byPath.get(rel(repo, typeof f === 'string' ? f : f && f.path))).filter(Boolean);
      if (!list.length) return { discarded: 0, backup: null };
      const backup = trashDir();
      for (const f of list) {
        const src = path.join(repo, f.path);
        try { if (fs.statSync(src).isFile()) { const dst = path.join(backup, f.path); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); } } catch {}
      }
      const head = await hasHead(repo);
      const untracked = list.filter(f => f.untracked).map(f => f.path);
      const tracked = list.filter(f => !f.untracked).flatMap(f => (f.origPath ? [f.origPath, f.path] : [f.path]));
      for (let i = 0; i < tracked.length; i += 200) {
        const chunk = tracked.slice(i, i + 200);
        if (head) await git(repo, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...chunk]);
        else { await git(repo, ['rm', '-q', '-r', '--cached', '--ignore-unmatch', '--', ...chunk]); for (const p of chunk) fs.rmSync(path.join(repo, p), { force: true }); }
      }
      for (const p of untracked) fs.rmSync(path.join(repo, p), { force: true, recursive: true });
      return { discarded: list.length, backup };
    });
  }
  async function ignore(repoPath, file) {
    const repo = known(repoPath);
    const p = rel(repo, file);
    const pattern = '/' + p.replace(/([*?[\]!#\\ ])/g, '\\$1');
    const gi = path.join(repo, '.gitignore');
    let cur = ''; try { cur = fs.readFileSync(gi, 'utf8'); } catch {}
    if (cur.split(/\r?\n/).includes(pattern)) return { pattern, added: false };
    fs.writeFileSync(gi, cur + (cur && !cur.endsWith('\n') ? '\n' : '') + pattern + '\n');
    return { pattern, added: true };
  }

  // ---------------------------------------------------------------- history
  async function log(repoPath, { skip = 0, limit = 100, path: file = null } = {}) {
    const repo = known(repoPath);
    if (!(await hasHead(repo))) return { commits: [] };
    const n = Math.max(1, Math.min(500, Number(limit) || 100)), s = Math.max(0, Math.min(1e6, Number(skip) || 0));
    const args = ['log', `--format=${P.LOG_FORMAT}`, '-n', String(n), '--skip', String(s), 'HEAD'];
    if (file) args.push('--', rel(repo, file));
    // Which commits are on the upstream already (GitHub Desktop marks unpushed ones).
    const [text, ab] = await Promise.all([
      out(repo, args, { timeout: 60000 }),
      git(repo, ['rev-list', '@{upstream}..HEAD'], { okCodes: [0, 128] }).catch(() => null),
    ]);
    const commits = P.parseLog(text);
    const unpushed = new Set(ab && ab.code === 0 ? ab.stdout.split('\n').filter(Boolean) : []);
    for (const c of commits) c.unpushed = unpushed.has(c.sha);
    return { commits, upstream: !!(ab && ab.code === 0) };
  }
  async function commitInfo(repoPath, id) {
    const repo = known(repoPath);
    const s = sha(id);
    const [c] = P.parseLog(await out(repo, ['log', '-1', `--format=${P.LOG_FORMAT}`, s]));
    if (!c) throw new GitError('commit not found', { status: 404 });
    const files = P.parseNameStatus(await out(repo, ['diff-tree', '-r', '-M', '--root', '-m', '--first-parent', '--no-commit-id', '--name-status', '-z', s]));
    return { commit: c, files };
  }
  /**
   * Which of these (possibly abbreviated) commit ids exist, and where: for the commits a session
   * made. Looked up in the repositories containing `dirs` and in repositories directly inside
   * them (a workspace of nested repositories). Read-only; nothing is added to the Git view.
   * @returns {Promise<{id: string, sha: string, repo: string, at: number, summary: string, own: boolean}[]>}
   */
  async function findCommits(dirs, ids) {
    const want = [...new Set((Array.isArray(ids) ? ids : []).filter(x => typeof x === 'string' && /^[0-9a-f]{7,40}$/i.test(x)))].slice(0, 400);
    const repoSet = new Set();
    for (const d of (Array.isArray(dirs) ? dirs : []).slice(0, 40)) {
      if (typeof d !== 'string' || !path.isAbsolute(d) || d.length > 4096) continue;
      const r = real(d); if (!r || !isDir(r)) continue;
      const top = findTop(r); if (top) repoSet.add(real(top) || top);
      try { for (const e of fs.readdirSync(r, { withFileTypes: true }).slice(0, 400)) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && hasGit(path.join(r, e.name))) repoSet.add(path.join(r, e.name)); } catch {}
    }
    const found = [], left = new Set(want);
    for (const repo of [...repoSet].slice(0, 40)) {
      if (!left.size) break;
      const asked = [...left];
      let chk; try { chk = await git(repo, ['cat-file', '--batch-check'], { input: asked.map(x => x + '^{commit}').join('\n') + '\n', okCodes: [0, 1, 128] }); } catch { continue; }
      if (chk.code !== 0) continue;
      const lines = chk.stdout.split('\n'), have = new Map(); // full sha -> the id asked for
      asked.forEach((id, i) => { const m = /^([0-9a-f]{40,64}) commit\b/.exec(lines[i] || ''); if (m) have.set(m[1], id); });
      if (!have.size) continue;
      let text; try { text = await out(repo, ['log', '--no-walk=unsorted', '--format=%H%x00%ct%x00%ce%x00%s', ...have.keys()]); } catch { continue; }
      // Committed with this repository's own identity (false for commits that were only fetched).
      const me = (await git(repo, ['config', 'user.email'], { okCodes: [0, 1] }).catch(() => null))?.stdout.trim().toLowerCase() || null;
      for (const l of text.split('\n')) {
        const [sha, ct, email, summary] = l.split('\0'); const id = have.get(sha);
        if (!id) continue;
        found.push({ id, sha, repo, at: Number(ct) * 1000, summary: summary || '', own: !me || String(email).toLowerCase() === me }); left.delete(id);
      }
    }
    return found;
  }
  async function commitDiff(repoPath, id, file, origPath) {
    const repo = known(repoPath);
    const s = sha(id);
    const paths = file ? [...(origPath ? [rel(repo, origPath)] : []), rel(repo, file)] : [];
    return shapeDiff(await out(repo, ['diff-tree', '-p', '-M', '--root', '-m', '--first-parent', '--no-commit-id', '--no-ext-diff', s, ...(paths.length ? ['--', ...paths] : [])]));
  }
  async function revert(repoPath, id) {
    const repo = known(repoPath);
    const s = sha(id);
    return exclusive(repo, async () => { await git(repo, ['revert', '--no-edit', s], { timeout: LONG_TIMEOUT }); return { sha: (await out(repo, ['rev-parse', 'HEAD'])).trim() }; });
  }

  // ---------------------------------------------------------------- branches
  async function branches(repoPath) {
    const repo = known(repoPath);
    const b = P.parseBranches(await out(repo, ['for-each-ref', `--format=${P.BRANCH_FORMAT}`, '--sort=-committerdate', 'refs/heads', 'refs/remotes']));
    const st = await summary(repo);
    let defaultBranch = null;
    const r = await git(repo, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], { okCodes: [0, 1, 128] }).catch(() => null);
    if (r && r.code === 0) defaultBranch = r.stdout.trim().replace(/^origin\//, '') || null;
    return { ...b, current: st.branch, detached: st.detached, defaultBranch };
  }
  async function checkout(repoPath, name) {
    const repo = known(repoPath);
    await branchName(repo, name);
    return exclusive(repo, async () => {
      const local = (await git(repo, ['show-ref', '--verify', '-q', `refs/heads/${name}`], { okCodes: [0, 1] })).code === 0;
      if (local) await git(repo, ['switch', name], { timeout: LONG_TIMEOUT });
      else {
        // A remote branch: create the local tracking branch (origin/feature -> feature).
        const remotes = (await out(repo, ['remote'])).split('\n').filter(Boolean);
        const rm = remotes.find(r => name.startsWith(r + '/'));
        if (rm) await git(repo, ['switch', '--track', name], { timeout: LONG_TIMEOUT });
        else await git(repo, ['switch', name], { timeout: LONG_TIMEOUT });
      }
      return summary(repo);
    });
  }
  async function createBranch(repoPath, name, start) {
    const repo = known(repoPath);
    await branchName(repo, name);
    const args = ['switch', '-c', name];
    if (start) { if (SHA_RE.test(start)) args.push(start); else args.push(await branchName(repo, start)); }
    return exclusive(repo, async () => { await git(repo, args, { timeout: LONG_TIMEOUT }); return summary(repo); });
  }
  async function deleteBranch(repoPath, name, force) {
    const repo = known(repoPath);
    await branchName(repo, name);
    const cur = (await summary(repo)).branch;
    if (cur === name) throw bad('switch to another branch before deleting this one');
    return exclusive(repo, async () => { await git(repo, ['branch', force ? '-D' : '-d', name]); return { ok: true }; });
  }
  async function merge(repoPath, name) {
    const repo = known(repoPath);
    await branchName(repo, name);
    return exclusive(repo, async () => {
      const r = await git(repo, ['merge', '--no-edit', name], { timeout: LONG_TIMEOUT, okCodes: [0, 1] });
      return { conflicts: r.code !== 0, message: (r.stdout + r.stderr).trim().split('\n').slice(-3).join('\n') };
    });
  }

  // ---------------------------------------------------------------- remotes
  async function upstreamRemote(repo) {
    const r = await git(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { okCodes: [0, 128] });
    if (r.code === 0 && r.stdout.includes('/')) return r.stdout.trim().split('/')[0];
    const remotes = (await out(repo, ['remote'])).split('\n').filter(Boolean);
    if (!remotes.length) throw bad('this repository has no remote');
    return remotes.includes('origin') ? 'origin' : remotes[0];
  }
  // What fetch, pull and push answer with: where the branch stands now, so the page can show it
  // at once instead of waiting for its next status.
  const synced = async repo => ({ ...(await summary(repo)), fetchedAt: await lastFetched(repo) });
  async function fetchRepo(repoPath) {
    const repo = known(repoPath);
    return exclusive(repo, async () => { await git(repo, ['fetch', '--prune', await upstreamRemote(repo)], { timeout: NET_TIMEOUT }); return synced(repo); });
  }
  async function pull(repoPath) {
    const repo = known(repoPath);
    return exclusive(repo, async () => {
      const s = await summary(repo);
      if (!s.upstream) throw bad('this branch has no upstream branch to pull from (publish it first)');
      const rebase = (await git(repo, ['config', '--get', 'pull.rebase'], { okCodes: [0, 1] })).stdout.trim();
      await git(repo, rebase ? ['pull'] : ['pull', '--no-rebase', '--no-edit'], { timeout: NET_TIMEOUT });
      return synced(repo);
    });
  }
  // ---------------------------------------------------------------- before a chat turn
  // Every repository a chat works in is brought up to date with its upstream before each turn, so an
  // agent never builds on a stale tree. Only what cannot lose anything: a fast-forward, or a merge
  // that `git merge-tree` predicts clean. Never a rebase, stash, reset or push (other chats'
  // uncommitted edits live in the same checkouts); anything else is reported, not forced.
  const lastSync = new Map(); // repo -> ms of its last fetch here
  // The files git names when it refuses a merge ("would be overwritten by merge:", one per tab-indented line).
  const inTheWay = err => String(err || '').split('\n').filter(l => l.startsWith('\t')).map(l => l.trim()).filter(Boolean).slice(0, 50);
  async function syncRepo(repo, { every = 180000, timeout = 20000 } = {}) {
    if (Date.now() - (lastSync.get(repo) || 0) < every) return null;
    lastSync.set(repo, Date.now());
    if (lastSync.size > 500) lastSync.clear();
    const gd = (await git(repo, ['rev-parse', '--absolute-git-dir'], { okCodes: [0, 128], timeout: 10000 })).stdout.trim();
    if (!gd || ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'].some(m => fs.existsSync(path.join(gd, m)))) return null;
    const s0 = await summary(repo);
    if (s0.detached || !s0.upstream) return null;
    return exclusive(repo, async () => {
      await git(repo, ['fetch', '-q', '--no-tags', await upstreamRemote(repo)], { timeout });
      const s = await summary(repo);
      if (!s.behind) return null;
      const base = { repo, name: path.basename(repo), branch: s.branch, ahead: s.ahead, behind: s.behind };
      if (!s.ahead) {
        const ff = await git(repo, ['merge', '--ff-only', '-q', '@{upstream}'], { okCodes: [0, 1, 128], timeout: 60000 });
        return ff.code === 0 ? { ...base, result: 'pulled' } : { ...base, result: 'blocked', files: inTheWay(ff.stderr) };
      }
      const pred = await git(repo, ['merge-tree', '--write-tree', 'HEAD', '@{upstream}'], { okCodes: [0, 1, 128], timeout: 60000 });
      if (pred.code !== 0) return { ...base, result: 'conflict' };
      const m = await git(repo, ['merge', '--no-edit', '-q', '@{upstream}'], { okCodes: [0, 1, 128], timeout: 60000 });
      if (m.code === 0) return { ...base, result: 'merged' };
      await git(repo, ['merge', '--abort'], { okCodes: [0, 1, 128] }).catch(() => {});
      return { ...base, result: 'blocked', files: inTheWay(m.stderr) };
    });
  }
  /**
   * Sync the repository a folder is in and the ones under it (at most `max`, `concurrency` at a
   * time). Resolves within `waitMs` with what has finished by then; the rest go on in the background
   * and are returned with the same folder's next call.
   * @returns {Promise<Array<{repo, name, branch, ahead, behind, result: 'pulled'|'merged'|'blocked'|'conflict'|'failed', files?: string[]}>>}
   */
  // What finished after a turn had stopped waiting: told with the folder's next turn.
  const lateSync = new Map(); // folder -> results
  async function syncUpstream(cwd, { max = 30, concurrency = 8, waitMs = 5000 } = {}) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return [];
    const base = real(cwd);
    if (!base || !isDir(base)) return [];
    const list = [];
    const add = p => { const r = p && real(p); if (r && !list.includes(r)) list.push(r); };
    add(findTop(base));
    let n = nestedCache.get(base);
    if (!n || Date.now() - n.at > 20000) { n = { at: Date.now(), list: await nestedRepos(base) }; nestedCache.set(base, n); }
    n.list.forEach(add);
    const repos = list.slice(0, max), done = [];
    let i = 0;
    const work = async () => {
      while (i < repos.length) {
        const repo = repos[i++];
        try { const r = await syncRepo(repo); if (r) done.push(r); }
        catch (e) { done.push({ repo, name: path.basename(repo), result: 'failed', error: String(e.message || e).split('\n')[0].slice(0, 200) }); }
      }
    };
    const all = Promise.all(Array.from({ length: Math.min(concurrency, repos.length) }, work));
    await Promise.race([all, new Promise(r => setTimeout(r, waitMs).unref())]);
    const now = done.length, late = lateSync.get(base) || [];
    lateSync.delete(base);
    // Repositories still fetching go on in the background; what they did is told next time.
    all.then(() => { if (done.length > now) { if (lateSync.size > 100) lateSync.clear(); lateSync.set(base, [...(lateSync.get(base) || []), ...done.slice(now)]); } });
    return [...late.filter(l => !done.some(d => d.repo === l.repo)), ...done.slice(0, now)];
  }
  async function push(repoPath) {
    const repo = known(repoPath);
    return exclusive(repo, async () => {
      const s = await summary(repo);
      if (s.detached) throw bad('check out a branch before pushing');
      if (s.upstream) await git(repo, ['push'], { timeout: NET_TIMEOUT });
      else await git(repo, ['push', '--set-upstream', await upstreamRemote(repo), s.branch], { timeout: NET_TIMEOUT });
      return synced(repo);
    });
  }
  async function lastFetched(repoPath) {
    const repo = known(repoPath);
    const { common } = await dirsOf(repo);
    try { return fs.statSync(path.join(common, 'FETCH_HEAD')).mtimeMs; } catch { return null; }
  }

  // ---------------------------------------------------------------- identity and accounts
  async function cfg(repo, scope, key) {
    const r = await git(repo || os.homedir(), ['config', `--${scope}`, '--get', key], { okCodes: [0, 1, 128] }).catch(() => ({ stdout: '' }));
    return r.stdout.trim() || null;
  }
  async function identity(repoPath) {
    const repo = repoPath ? known(repoPath) : null;
    const [gn, ge, ln, le] = await Promise.all([
      cfg(null, 'global', 'user.name'), cfg(null, 'global', 'user.email'),
      repo ? cfg(repo, 'local', 'user.name') : null, repo ? cfg(repo, 'local', 'user.email') : null,
    ]);
    const global = { name: gn, email: ge }, local = { name: ln, email: le };
    return { global, local, effective: { name: local.name || global.name, email: local.email || global.email }, isLocal: !!(local.name || local.email) };
  }
  async function setIdentity(repoPath, { scope, name, email, clear = false }) {
    if (scope !== 'local' && scope !== 'global') throw bad('scope must be local or global');
    // clear: drop this repository's own name and email so the global ones apply again.
    if (clear === true) {
      if (scope !== 'local') throw bad('only a repository identity can be cleared');
      const repo = known(repoPath);
      for (const k of ['user.name', 'user.email']) await git(repo, ['config', '--local', '--unset-all', k], { okCodes: [0, 5] });
      return identity(repoPath);
    }
    const repo = scope === 'local' ? known(repoPath) : (repoPath ? known(repoPath) : os.homedir());
    const n = String(name || '').trim(), e = String(email || '').trim();
    if (!n || n.length > 200 || /[\r\n\0<>]/.test(n)) throw bad('enter a name (one line)');
    if (!EMAIL_RE.test(e)) throw bad('enter a valid email address');
    await git(repo, ['config', `--${scope}`, 'user.name', n]);
    await git(repo, ['config', `--${scope}`, 'user.email', e]);
    return identity(repoPath || null);
  }
  async function accounts() {
    const r = await run('gh', ['auth', 'status'], { okCodes: [0, 1], timeout: 20000 }).catch(e => ({ error: e }));
    if (r.error) return { gh: false, error: r.error.message, accounts: [] };
    return { gh: true, accounts: P.parseGhAuthStatus(r.stdout + '\n' + r.stderr) };
  }
  async function switchAccount(host, login) {
    if (typeof host !== 'string' || !HOST_RE.test(host)) throw bad('bad host');
    if (typeof login !== 'string' || !LOGIN_RE.test(login)) throw bad('bad account name');
    await run('gh', ['auth', 'switch', '--hostname', host, '--user', login], { timeout: 20000 });
    return accounts();
  }
  /** Emails to commit with: the account's verified emails when gh may read them, else history. */
  async function emails(repoPath) {
    const repo = repoPath ? known(repoPath) : null;
    const list = [];
    const add = (email, source, extra = {}) => { if (email && EMAIL_RE.test(email) && !list.some(x => x.email.toLowerCase() === email.toLowerCase())) list.push({ email, source, ...extra }); };
    let scopeMissing = false, login = null;
    try {
      const me = JSON.parse((await run('gh', ['api', 'user'], { timeout: 15000 })).stdout);
      login = me.login;
      if (me.email) add(me.email, 'github', { verified: true });
      try {
        const em = JSON.parse((await run('gh', ['api', 'user/emails'], { timeout: 15000 })).stdout);
        for (const x of em || []) if (x.verified) add(x.email, 'github', { verified: true, primary: !!x.primary });
      } catch { scopeMissing = true; }
      if (me.id && me.login) add(`${me.id}+${me.login}@users.noreply.github.com`, 'github', { verified: true, noreply: true });
    } catch { /* gh missing or signed out: config and history only */ }
    const id = await identity(repoPath || null);
    add(id.local.email, 'repo config'); add(id.global.email, 'global config');
    if (repo && await hasHead(repo)) {
      const names = new Set([id.global.name, id.local.name].filter(Boolean).map(s => s.toLowerCase()));
      const r = await git(repo, ['log', '-n', '3000', '--format=%an%x1f%ae'], { timeout: 20000 }).catch(() => ({ stdout: '' }));
      for (const line of r.stdout.split('\n')) {
        const [n, e] = line.split('\x1f');
        if (!e) continue;
        if (names.has(String(n).toLowerCase()) || (login && e.toLowerCase().includes(login.toLowerCase()))) add(e, 'history');
      }
    }
    return { emails: list, login, scopeMissing };
  }

  // ---------------------------------------------------------------- GitHub (gh)
  const RUN_FIELDS = 'databaseId,number,displayTitle,workflowName,headBranch,headSha,event,status,conclusion,createdAt,startedAt,updatedAt,url';
  async function runs(repoPath, { branch = null, limit = 30 } = {}) {
    const repo = known(repoPath);
    const args = ['run', 'list', '-L', String(Math.max(1, Math.min(100, Number(limit) || 30))), '--json', RUN_FIELDS];
    if (branch) args.push('-b', await branchName(repo, branch));
    return { runs: JSON.parse((await gh(repo, args, { timeout: 30000 })).stdout || '[]').map(P.normalizeRun) };
  }
  function runId(id) { const s = String(id); if (!/^\d{1,20}$/.test(s)) throw bad('bad run id'); return s; }
  async function runDetail(repoPath, id) {
    const repo = known(repoPath);
    const r = JSON.parse((await gh(repo, ['run', 'view', runId(id), '--json', RUN_FIELDS + ',jobs'], { timeout: 30000 })).stdout);
    return { run: P.normalizeRun(r), jobs: P.normalizeJobs(r.jobs) };
  }
  /**
   * The workflow run a command in a session's folder waits for (the chat's status line): the one
   * with this id, or without an id the newest one still going (else the newest), among those made
   * since `since` (ms) when that is given. The folder is a
   * repository of the Git view or inside one, unless `slug` (owner/name) names the repository.
   */
  async function sessionRun(cwd, { id = null, slug = null, job = null, since = null } = {}) {
    if (slug != null && !/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(slug)) throw bad('bad repository');
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.length > 4096) throw bad('cwd must be an absolute path');
    const at = real(cwd) || cwd;
    const repo = [...repos().keys()].filter(r => at === r || at.startsWith(r + path.sep)).sort((a, b) => b.length - a.length)[0] || null;
    if (!repo && !slug) throw bad('no GitHub repository for this folder');
    const R = slug ? ['-R', slug] : [];
    let guessed = false;
    // A job (a wait on `gh api .../actions/jobs/<id>`): the run it belongs to.
    if (id == null && job != null) {
      const out = (await gh(repo, ['api', `repos/${slug || '{owner}/{repo}'}/actions/jobs/${runId(job)}`, '--jq', '.run_id'], { timeout: 30000 })).stdout.trim();
      if (/^\d+$/.test(out)) id = out;
    }
    if (id == null) {
      let list = JSON.parse((await gh(repo, ['run', 'list', '-L', '10', '--json', 'databaseId,status,createdAt', ...R], { timeout: 30000 })).stdout || '[]');
      // Only a run made since the chat's reply began: an older one is somebody else's.
      if (Number(since) > 0) list = list.filter(r => Date.parse(r.createdAt) >= Number(since));
      const pick = list.find(r => r.status !== 'completed') || list[0];
      if (!pick) throw bad('no workflow runs');
      id = pick.databaseId; guessed = true;
    }
    const r = JSON.parse((await gh(repo, ['run', 'view', runId(id), '--json', RUN_FIELDS + ',jobs', ...R], { timeout: 30000 })).stdout);
    const run = P.normalizeRun(r);
    return { run, jobs: P.normalizeJobs(r.jobs), guessed, started: await startedBy(repo, slug, run) };
  }
  /**
   * The runs this run started (a `workflow_run` trigger, a dispatch from a step, a release it
   * published), each a chip beside its own. Looked for among the repository's runs made from its
   * start until half an hour after its end; [] when that cannot be asked.
   */
  async function startedBy(repo, slug, run) {
    if (!run.startedAt) return [];
    const iso = t => new Date(t).toISOString().replace(/\.\d+Z$/, 'Z');
    const to = Math.min(Date.now() + 60000, (run.endedAt || Date.now()) + 30 * 60000);
    try {
      const out = (await gh(repo, ['api', '-X', 'GET', `repos/${slug || '{owner}/{repo}'}/actions/runs`, '-f', `created=${iso(run.startedAt - 5000)}..${iso(to)}`, '-F', 'per_page=100', '--jq', '.workflow_runs'], { timeout: 30000, maxBuffer: 16 * 1024 * 1024 })).stdout;
      return P.startedRuns(run, JSON.parse(out || '[]'));
    } catch { return []; }
  }
  /**
   * The workflow runs a command in a session's folder waits for as a set (a loop over
   * `gh run list -c <sha>`, `gh pr checks --watch`): those of a commit, of a pull request's head
   * (pr: its number or branch, "" for the folder's own branch), or the newest of a branch or
   * workflow. The folder is found like sessionRun's, and for a commit a repository inside the
   * folder that has it counts too (the command may have run in there).
   */
  const commitRepo = new Map(); // "<folder>|<commit>" -> the repository inside the folder that has it
  async function sessionRuns(cwd, { slug = null, commit = null, branch = null, workflow = null, pr = null } = {}) {
    if (slug != null && !/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(slug)) throw bad('bad repository');
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.length > 4096) throw bad('cwd must be an absolute path');
    if (commit != null && !/^(HEAD|[0-9a-f]{7,40})$/i.test(commit)) throw bad('bad commit');
    if (workflow != null && (!workflow || workflow.length > 250 || workflow.startsWith('-'))) throw bad('bad workflow');
    if (pr != null && !/^(?!-)[\w./#-]{0,250}$/.test(pr)) throw bad('bad pull request');
    if (commit == null && branch == null && workflow == null && pr == null) throw bad('nothing to look for');
    const at = real(cwd) || cwd;
    let repo = [...repos().keys()].filter(r => at === r || at.startsWith(r + path.sep)).sort((a, b) => b.length - a.length)[0] || null;
    if (commit && !(slug && commit.length === 40)) {
      const full = async r => { const o = await git(r, ['rev-parse', '-q', '--verify', `${commit}^{commit}`], { okCodes: [0, 1, 128], timeout: 10000 }).catch(() => null); return o && o.code === 0 ? o.stdout.trim() : null; };
      const key = `${at}|${commit}`;
      let sha = repo ? await full(repo) : null;
      if (!sha && !slug && commit !== 'HEAD') {
        const inside = [...repos().keys()].filter(r => r.startsWith(at + path.sep));
        for (const r of commitRepo.has(key) ? [commitRepo.get(key)] : inside) {
          if ((sha = await full(r))) { repo = r; if (commitRepo.size > 200) commitRepo.clear(); commitRepo.set(key, r); break; }
        }
      }
      if (sha) commit = sha; else if (commit.length !== 40) throw bad('no such commit here');
    }
    if (!repo && !slug) throw bad('no GitHub repository for this folder');
    const R = slug ? ['-R', slug] : [];
    if (pr != null) {
      commit = JSON.parse((await gh(repo, ['pr', 'view', ...(pr ? [pr] : []), '--json', 'headRefOid', ...R], { timeout: 30000 })).stdout).headRefOid;
      if (!/^[0-9a-f]{40}$/.test(commit || '')) throw bad('no such pull request');
      branch = null;
    }
    const args = ['run', 'list', '-L', '40', '--json', RUN_FIELDS, ...R];
    if (commit) args.push('-c', commit);
    if (branch) args.push('-b', await branchName(repo, branch));
    if (workflow) args.push('-w', workflow);
    let list = JSON.parse((await gh(repo, args, { timeout: 30000 })).stdout || '[]').map(P.normalizeRun);
    // The newest commit's runs (without a commit the list goes back in time), the newest of each
    // workflow, and any still going.
    list = P.currentRuns(list, { commit });
    return { runs: list.slice(0, 20) };
  }
  async function jobLog(repoPath, jobId, { failed = false, tail = 3000 } = {}) {
    const repo = known(repoPath);
    const big = { timeout: 60000, maxBuffer: 32 * 1024 * 1024 };
    let text = failed ? (await gh(repo, ['run', 'view', '--job', runId(jobId), '--log-failed'], big).catch(() => ({ stdout: '' }))).stdout : '';
    // Some gh versions print nothing for `run view --job --log`; the REST endpoint always works
    // ({owner}/{repo} is filled in by gh from the repository's remote).
    if (!text.trim()) text = (await gh(repo, ['api', `repos/{owner}/{repo}/actions/jobs/${runId(jobId)}/logs`], big)).stdout;
    const lines = (text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text).split('\n');
    const n = Math.max(1, Math.min(20000, Number(tail) || 3000));
    return { lines: lines.length, truncated: lines.length > n, text: lines.slice(-n).join('\n') };
  }
  async function rerun(repoPath, id, failedOnly) {
    const repo = known(repoPath);
    await gh(repo, ['run', 'rerun', runId(id), ...(failedOnly ? ['--failed'] : [])], { timeout: 30000 });
    return { ok: true };
  }
  async function cancelRun(repoPath, id) {
    const repo = known(repoPath);
    await gh(repo, ['run', 'cancel', runId(id)], { timeout: 30000 });
    return { ok: true };
  }
  async function prs(repoPath) {
    const repo = known(repoPath);
    const r = await gh(repo, ['pr', 'list', '-L', '50', '--json', 'number,title,headRefName,baseRefName,author,isDraft,url,updatedAt,statusCheckRollup'], { timeout: 30000 });
    return { prs: P.normalizePrs(JSON.parse(r.stdout || '[]')) };
  }
  async function checkoutPr(repoPath, number) {
    const repo = known(repoPath);
    if (!/^\d{1,9}$/.test(String(number))) throw bad('bad pull request number');
    return exclusive(repo, async () => { await gh(repo, ['pr', 'checkout', String(number)], { timeout: NET_TIMEOUT }); return summary(repo); });
  }
  async function remoteOwners() {
    const me = JSON.parse((await run('gh', ['api', 'user'], { timeout: 15000 })).stdout);
    let orgs = [];
    try { orgs = JSON.parse((await run('gh', ['api', 'user/orgs', '--paginate'], { timeout: 20000 })).stdout || '[]').map(o => o.login); } catch {}
    return { login: me.login, owners: [me.login, ...orgs.filter(o => o !== me.login)] };
  }
  async function remoteRepos(owner) {
    if (owner != null && !LOGIN_RE.test(String(owner))) throw bad('bad owner');
    const args = ['repo', 'list', ...(owner ? [String(owner)] : []), '-L', '400', '--json', 'nameWithOwner,name,owner,description,isPrivate,isFork,isArchived,updatedAt,url'];
    const list = JSON.parse((await run('gh', args, { timeout: 45000 })).stdout || '[]');
    const local = new Set([...repos().values()].filter(r => r.owner).map(r => `${r.owner}/${r.remoteName}`.toLowerCase()));
    return { repos: list.map(r => ({ fullName: r.nameWithOwner, name: r.name, owner: r.owner && r.owner.login, description: r.description || '', private: !!r.isPrivate, fork: !!r.isFork, archived: !!r.isArchived, updatedAt: Date.parse(r.updatedAt || '') || null, url: r.url, cloned: local.has(String(r.nameWithOwner).toLowerCase()) })) };
  }
  async function clone(fullName, dest) {
    if (typeof fullName !== 'string' || !FULLNAME_RE.test(fullName)) throw bad('choose a repository (owner/name)');
    if (typeof dest !== 'string' || !path.isAbsolute(dest)) throw bad('destination must be an absolute path');
    const parent = path.dirname(dest);
    if (!isDir(parent)) throw bad(`folder not found: ${parent}`);
    if (fs.existsSync(dest)) throw bad(`already exists: ${dest}`);
    await run('gh', ['repo', 'clone', fullName, dest], { cwd: parent, timeout: CLONE_TIMEOUT });
    return addRepo(dest);
  }

  // ---------------------------------------------------------------- avatars
  // GitHub profile pictures for the account picker and the commit box. The page may not load
  // remote images (its CSP keeps transcripts from pinging other servers), so they are fetched
  // here, once a day per login, and handed over as data: URLs. Cached in <dataDir>/avatars.
  const AVATAR_TTL = 24 * 3600e3, AVATAR_MAX = 256 * 1024;
  const avatarMem = new Map(); // login -> { at, data }
  const avatarInflight = new Map();
  async function avatar(login) {
    if (typeof login !== 'string' || !LOGIN_RE.test(login)) throw bad('bad login');
    const key = login.toLowerCase();
    const m = avatarMem.get(key);
    if (m && Date.now() - m.at < AVATAR_TTL) return { data: m.data };
    if (avatarInflight.has(key)) return avatarInflight.get(key);
    const dir = path.join(dataDir, 'avatars'), file = path.join(dir, key + '.json');
    const job = (async () => {
      try {
        const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Date.now() - disk.at < AVATAR_TTL) { avatarMem.set(key, disk); return { data: disk.data }; }
      } catch {}
      let data = null;
      try {
        const r = await fetch(`https://github.com/${encodeURIComponent(login)}.png?size=80`, { redirect: 'follow', signal: AbortSignal.timeout(8000) });
        const type = String(r.headers.get('content-type') || '').split(';')[0];
        if (r.ok && /^image\/(png|jpeg|gif|webp)$/.test(type)) {
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length <= AVATAR_MAX) data = `data:${type};base64,${buf.toString('base64')}`;
        }
      } catch { /* offline: the page shows the initial */ }
      const rec = { at: Date.now(), data };
      avatarMem.set(key, rec);
      if (data) { try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(rec)); } catch {} }
      return { data };
    })().finally(() => avatarInflight.delete(key));
    avatarInflight.set(key, job);
    return job;
  }

  // ---------------------------------------------------------------- live changes
  // One watcher per repository, shared by every window subscribed to it; the last one leaving
  // stops it (see watch.js).
  const live = new Map(); // repo -> { w, subs: Set }
  /** Subscribe to change notices for a repository. Returns { close(), started, info() }. */
  async function subscribe(repoPath, fn) {
    const repo = known(repoPath);
    const dirs = await dirsOf(repo);
    let e = live.get(repo);
    if (!e) {
      e = { subs: new Set() };
      e.w = watchRepo(repo, dirs, ev => { forgetSummary(repo); for (const f of e.subs) { try { f(ev); } catch {} } });
      live.set(repo, e);
      // Once the whole tree is watched, the fsmonitor copy of the index is made in the background,
      // so the next status (the first change) is already a quick one.
      const w = e.w;
      w.started.then(() => { const i = w.info(); if (live.get(repo) === e && i.ready && !i.partial) statusRaw(repo).catch(() => {}); }).catch(() => {});
    }
    e.subs.add(fn);
    let open = true;
    return {
      started: e.w.started, info: () => e.w.info(),
      close() { if (!open) return; open = false; e.subs.delete(fn); if (!e.subs.size && live.get(repo) === e) { e.w.close(); live.delete(repo); } },
    };
  }

  return {
    subscribe, watching: () => [...live.keys()],
    listRepos, addRepo, scanFolder, removeRepo, setFavourite, setRoots, openPath, webUrl, sessionRepos, defaultRoots, known,
    status, fileDiff, commit, discard, ignore,
    log, commitInfo, commitDiff, findCommits, revert,
    branches, checkout, createBranch, deleteBranch, merge,
    fetch: fetchRepo, pull, push, lastFetched, syncUpstream,
    identity, setIdentity, accounts, switchAccount, emails, avatar,
    runs, runDetail, sessionRun, sessionRuns, jobLog, rerun, cancelRun, prs, checkoutPr, remoteOwners, remoteRepos, clone,
    _state: () => state,
  };
}

module.exports = { createGitService, remoteUrlOf, repoRecord, worktreeOf };
