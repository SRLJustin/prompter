'use strict';
// Live change notices for the repository open in the Git view, so a commit, checkout or file edit
// made anywhere (an agent, a terminal, an editor) shows up within a fraction of a second instead
// of on the next poll.
//
// A repository is watched only while a window holds a /api/git/watch stream for it (the Git view
// is open, visible and showing that repository); the last subscriber leaving stops every watcher.
// Two kinds of watch:
//   - the git dir: HEAD, index, refs (commits, staging, checkouts, branches), FETCH_HEAD, and the
//     merge / rebase markers. A handful of non-recursive watches.
//   - the working tree. macOS and Windows have native recursive watches. On Linux fs.watch needs
//     one inotify watch per directory, so the tree is walked once, skipping .git and every folder
//     git ignores (node_modules, build output: `git ls-files --others --ignored --directory`),
//     up to MAX_DIRS directories (and half the system's inotify watches in all); past that the watch is `partial` and the page keeps polling.
// Events are coalesced for DEBOUNCE_MS and sent as { kinds: [...], paths?: [...] }.

const fs = require('fs');
const path = require('path');
const { run } = require('./run');

const DEBOUNCE_MS = 120;
// One inotify watch per folder on Linux: a repository may use up to MAX_DIRS, and all of them
// together at most half of the system's fs.inotify.max_user_watches (other programs need theirs).
const MAX_DIRS = 30000;
let inUse = 0;
const systemWatches = (() => { try { return parseInt(require('fs').readFileSync('/proc/sys/fs/inotify/max_user_watches', 'utf8'), 10) || 8192; } catch { return 8192; } })();
const budgetLeft = () => Math.floor(systemWatches / 2) - inUse;
const MAX_PATHS = 40;
const JOURNAL_MAX = 2000;
const NATIVE_RECURSIVE = process.platform === 'darwin' || process.platform === 'win32';

/** What a change in the git dir means for the view. null: not interesting (locks, objects, logs). */
function gitDirKind(name) {
  if (!name) return 'refs';
  const n = String(name).replace(/\\/g, '/');
  if (n.endsWith('.lock') || n.startsWith('objects') || n.startsWith('logs') || n === 'gc.pid' || n.startsWith('tmp_')) return null;
  if (n === 'index') return 'index';
  if (n === 'FETCH_HEAD') return 'fetch';
  if (/^(MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|rebase-merge|rebase-apply|MERGE_MSG)/.test(n)) return 'state';
  if (n === 'HEAD' || n === 'ORIG_HEAD' || n === 'packed-refs' || n.startsWith('refs')) return 'refs';
  return null;
}

/**
 * @param {string} repo           the work tree (real path)
 * @param {{ gd: string, common: string }} dirs  the git dir and the common git dir (worktrees)
 * @param {(ev: object) => void} emit
 * @returns {{ close(): void, info(): object }}
 */
function watchRepo(repo, dirs, emit) {
  const watchers = new Map(); // dir -> FSWatcher
  let closed = false, partial = false, ready = false, pending = null, timer = null;
  const gitDirReal = path.resolve(dirs.gd);

  // Every working-tree path changed since the last reset, for git's fsmonitor (service.js: the
  // Git view's status asks git to look only at these). Past JOURNAL_MAX, or on a change it cannot
  // place (no name, the ignore rules), it only says "everything".
  let journal = { paths: new Set(), all: false };
  function note(rel) {
    if (rel == null || journal.paths.size >= JOURNAL_MAX || /(^|\/)\.gitignore$/.test(rel)) { journal.all = true; return; }
    journal.paths.add(rel);
  }
  function queue(kind, rel) {
    if (closed) return;
    if (kind === 'worktree') note(rel || null);
    if (!pending) pending = { kinds: new Set(), paths: new Set(), overflow: false };
    pending.kinds.add(kind);
    if (rel) { if (pending.paths.size < MAX_PATHS) pending.paths.add(rel); else pending.overflow = true; }
    else if (kind === 'worktree') pending.overflow = true;
    if (!timer) timer = setTimeout(flush, DEBOUNCE_MS);
  }
  function flush() {
    timer = null;
    if (closed || !pending) return;
    const p = pending; pending = null;
    emit({ kinds: [...p.kinds], paths: p.overflow ? null : [...p.paths] });
  }
  function add(dir, opts, onEvent) {
    if (closed || watchers.has(dir)) return true;
    try {
      const w = fs.watch(dir, { persistent: false, ...opts }, onEvent);
      w.on('error', () => { try { w.close(); } catch {} if (watchers.delete(dir)) inUse--; });
      watchers.set(dir, w); inUse++;
      return true;
    } catch (e) {
      if (e && (e.code === 'ENOSPC' || e.code === 'EMFILE')) partial = true;
      return false;
    }
  }

  // ---- git dir
  const onGit = base => (type, name) => {
    if (!base && (!name || String(name).startsWith('info'))) journal.all = true; // info/exclude: the ignore rules
    const k = gitDirKind(base ? base + '/' + (name || '') : name);
    if (k) queue(k);
  };
  add(dirs.gd, {}, onGit(''));
  if (dirs.common !== dirs.gd) add(dirs.common, {}, onGit(''));
  const refs = path.join(dirs.common, 'refs');
  add(refs, { recursive: true }, onGit('refs')) || add(path.join(refs, 'heads'), {}, onGit('refs/heads'));

  // ---- working tree
  const relOf = abs => path.relative(repo, abs).split(path.sep).join('/');
  const inGitDir = abs => abs === gitDirReal || abs.startsWith(gitDirReal + path.sep) || relOf(abs) === '.git' || relOf(abs).startsWith('.git/');
  let ignored = new Set(); // repo-relative directory paths git ignores ("build", "a/node_modules")
  const isIgnoredDir = rel => { if (!rel) return false; let r = rel; for (;;) { if (ignored.has(r)) return true; const i = r.lastIndexOf('/'); if (i < 0) return false; r = r.slice(0, i); } };

  function onTree(dir) {
    return (type, name) => {
      if (!name) { queue('worktree'); return; }
      const abs = path.join(dir, String(name));
      if (inGitDir(abs)) return; // the git dir has its own watches
      const rel = relOf(abs);
      if (isIgnoredDir(path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel)) || ignored.has(rel)) return;
      queue('worktree', rel);
      // A new folder (Linux): watch it and whatever it already holds.
      // As a folder ("a/") it tells git to look at everything inside it, made before its watch was.
      if (!NATIVE_RECURSIVE && type === 'rename') fs.stat(abs, (err, st) => { if (!err && st.isDirectory()) { note(rel + '/'); if (!watchers.has(abs)) walk([abs]); } });
    };
  }
  async function walk(start) {
    const queueDirs = [...start];
    while (queueDirs.length && !closed) {
      if (watchers.size >= MAX_DIRS || (!NATIVE_RECURSIVE && budgetLeft() <= 0)) { partial = true; return; }
      const dir = queueDirs.shift();
      const rel = relOf(dir);
      if (rel === '.git' || rel.startsWith('.git/') || isIgnoredDir(rel)) continue;
      if (!add(dir, {}, onTree(dir))) { if (partial) return; continue; }
      let ents = [];
      try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) if (e.isDirectory() && e.name !== '.git') queueDirs.push(path.join(dir, e.name));
    }
  }

  const started = (async () => {
    if (NATIVE_RECURSIVE) {
      const r = await run('git', ['--no-optional-locks', 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], { cwd: repo, timeout: 20000 }).catch(() => null);
      if (r) ignored = new Set(r.stdout.split('\0').filter(s => s.endsWith('/')).map(s => s.slice(0, -1)));
      if (!add(repo, { recursive: true }, (type, name) => {
        if (!name) { queue('worktree'); return; }
        const rel = String(name).split(path.sep).join('/');
        if (rel === '.git' || rel.startsWith('.git/') || isIgnoredDir(path.posix.dirname(rel)) || ignored.has(rel)) return;
        queue('worktree', rel);
      })) partial = true;
    } else {
      const r = await run('git', ['--no-optional-locks', 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], { cwd: repo, timeout: 20000, walk: 'low' }).catch(() => null);
      if (r) ignored = new Set(r.stdout.split('\0').filter(s => s.endsWith('/')).map(s => s.slice(0, -1)));
      else partial = true; // without the ignore list a walk could wander into node_modules
      if (r) await walk([repo]);
    }
    ready = true;
  })().catch(() => { partial = true; ready = true; });

  return {
    started,
    info: () => ({ ready, partial, watches: watchers.size }),
    /** The paths changed since the last reset ({ paths, all }); `reset` starts a new list. */
    journal: () => journal,
    resetJournal() { journal = { paths: new Set(), all: !ready || partial }; },
    close() {
      closed = true; clearTimeout(timer);
      for (const w of watchers.values()) { try { w.close(); } catch {} }
      inUse -= watchers.size;
      watchers.clear();
    },
  };
}

// One watcher per repository, shared by the Git and Code views (two would walk the tree twice and
// hold twice the inotify watches). Each caller gets its own handle; the last close stops it.
const shared = new Map(); // repo -> { w, emits: Set }
function watchShared(repo, dirs, emit) {
  let s = shared.get(repo);
  if (!s) {
    const emits = new Set();
    s = { emits, w: watchRepo(repo, dirs, ev => { for (const f of emits) { try { f(ev); } catch {} } }) };
    shared.set(repo, s);
  }
  s.emits.add(emit);
  const me = s;
  let open = true;
  return {
    started: me.w.started, info: () => me.w.info(), journal: () => me.w.journal(), resetJournal: () => me.w.resetJournal(),
    close() {
      if (!open) return; open = false;
      me.emits.delete(emit);
      if (!me.emits.size) { me.w.close(); if (shared.get(repo) === me) shared.delete(repo); }
    },
  };
}

module.exports = { watchRepo, watchShared, gitDirKind, MAX_DIRS };
