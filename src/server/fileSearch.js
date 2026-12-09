'use strict';
// "@" file references in the message box: find files and folders to mention, like the CLI.
// Inside a session folder: every file git knows (tracked + untracked, .gitignore respected),
// including the files of repositories nested in it (each listed by its own git); a folder that
// is no repository is walked (dependency/build folders skipped) and the repositories in it are
// listed by git as well. Indexed per folder for a short while; what is shown is checked on disk.
// A query that is a path ("../", "/", "~/") browses the folder typed so far and searches inside
// the repository on that path (pathSearch).
// Only names are returned, never file contents.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const SKIP = new Set(['node_modules', '.git', 'dist', 'out', 'build', 'target', 'vendor', '__pycache__', '.venv', 'venv', '.next', '.cache', 'coverage', 'obj', 'bower_components', 'site-packages', 'Pods', 'DerivedData', '$RECYCLE.BIN', 'System Volume Information']);
// Compiled and system leftovers a walk (a folder git does not list) leaves out.
// Left out of every listing, also when a repository has them checked in: nobody mentions them.
const JUNK_DIR = /(^|\/)(node_modules|bower_components|__pycache__|site-packages|\.venv|venv)\//;
const JUNK_FILE = /\.(class|pyc|pyo|o|pdb|ilk|tlog|lastbuildstate)$|(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/i;
const MIN_TTL = 5000, CHECK_MS = 25, MAX_FILES = 200000, WALK_MAX = 60000, MAX_REPOS = 300, LIMIT = 40;
const SIDE_DIR = /(^|\/)(tests?|__tests__|specs?|resources?|testfixtures|fixtures|testdata|test-data|__mocks__|mocks)(\/|$)/i;
const SIDE_WORD = /test|spec|resource|fixture|mock/;
const cache = new Map(); // cwd -> index (see build)
// The back end runs in Electron's main process, which also carries the window's keystrokes: no
// synchronous disk call here (slow on a network or WSL drive) and long loops let go every few
// thousand rows, so building an index never freezes typing.
const tick = () => new Promise(r => setImmediate(r));
const exists = p => fs.promises.access(p).then(() => true, () => false);
const isDir = p => fs.promises.stat(p).then(st => st.isDirectory(), () => false);

// What git knows in a folder: tracked + untracked files, .gitignore respected, without checked-in
// dependencies and compiled leftovers. null = not a repository. An untracked repository inside
// comes back as "dir/" (subs). quick: tracked files only, which git answers from its index
// without reading the folders (a big repository takes a second or two to look for new files).
function gitFiles(cwd, quick) {
  return new Promise(resolve => {
    execFile('git', quick ? ['ls-files', '-c', '-z'] : ['ls-files', '-co', '--exclude-standard', '-z'], { cwd, maxBuffer: 64 * 1024 * 1024, timeout: 8000, windowsHide: true }, async (err, out) => {
      if (err) return resolve(null);
      const files = [], subs = [], all = String(out).split('\0');
      for (let i = 0; i < all.length; i++) {
        const f = all[i]; if (!(i & 8191) && i) await tick();
        if (!f) continue; if (f.endsWith('/')) subs.push(f.slice(0, -1)); else if (files.length < MAX_FILES && !JUNK_DIR.test(f) && !JUNK_FILE.test(f)) files.push(f);
      }
      resolve({ files, subs });
    });
  });
}
// A folder git does not list: its files, skipping dependency, build and hidden folders. A
// repository met on the way is not walked: it goes to `repos`, to be listed by its own git.
async function walk(cwd) {
  const files = [], dirs = [], repos = [];
  let queue = [''];
  while (queue.length && files.length < WALK_MAX) {
    const next = [];
    await Promise.all(queue.splice(0, 64).map(async rel => {
      let ents; try { ents = await fs.promises.readdir(path.join(cwd, rel), { withFileTypes: true }); } catch { return; }
      if (rel && ents.some(e => e.name === '.git')) { repos.push(rel); return; }
      if (rel) dirs.push(rel);
      for (const e of ents) {
        const r = rel ? rel + '/' + e.name : e.name;
        if (e.isDirectory()) { if (!e.name.startsWith('.') && !SKIP.has(e.name) && r.split('/').length < 10) next.push(r); }
        else if (e.isFile() && !JUNK_FILE.test(e.name)) files.push(r);
      }
    }));
    queue = queue.concat(next);
  }
  return { files, dirs, repos };
}
// Repositories inside a folder, up to two levels down (a workspace of separate clones, each
// usually ignored by the outer repository, so its listing has nothing from inside them).
async function nestedRepos(cwd) {
  const found = [];
  const scan = async (rel, depth) => {
    let ents; try { ents = await fs.promises.readdir(path.join(cwd, rel), { withFileTypes: true }); } catch { return; }
    await Promise.all(ents.map(async e => {
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP.has(e.name)) return;
      const r = rel ? rel + '/' + e.name : e.name;
      if (await exists(path.join(cwd, r, '.git'))) found.push(r);
      if (depth < 2) await scan(r, depth + 1);
    }));
  };
  await scan('', 1);
  return found.sort();
}
const building = new Map(); // cwd -> the index being built
function index(cwd) {
  const c = cache.get(cwd), age = c ? Date.now() - c.at : Infinity;
  if (c && age < c.ttl) return Promise.resolve(c);
  let b = building.get(cwd);
  if (!b) {
    // Nothing yet: a quick index first (tracked files), so the first letters are answered at
    // once, and the full one right behind it.
    b = build(cwd, !c).finally(() => building.delete(cwd)); building.set(cwd, b);
    b.then(e => { if (e.quick) index(cwd); }, () => {});
  }
  // The index there is answers at once while the new one is built (a big workspace takes a
  // moment): what it shows is checked on disk, and busy() tells the window to ask again.
  return c ? Promise.resolve(c) : b;
}
const busy = () => building.size > 0 || late > 0;
/** Resolves when no index is being built and no file looked at any more (the tests wait for the full list). */
async function settled() { while (building.size || checking.size) await Promise.allSettled([...building.values(), ...checking.values()]); }
// Everything to search in a folder, each file listed by the git of the repository it is in:
// the folder's own repository (or a walk when it has none), then every repository found inside
// (untracked ones git names, ignored ones two levels down, the ones a walk meets), and theirs.
async function collect(cwd, quick) {
  const files = [], dirs = new Set(), have = new Set(), seenRepo = new Set();
  const add = p => { if (files.length < MAX_FILES && !have.has(p)) { have.add(p); files.push(p); } };
  let level = [];
  const root = await gitFiles(cwd, quick);
  const found = (base, subs, near) => { // repositories inside the one (or the folder) at base
    for (const s of subs.concat(near)) { const r = base ? base + '/' + s : s; if (!seenRepo.has(r) && seenRepo.size < MAX_REPOS) { seenRepo.add(r); level.push(r); } }
  };
  if (root) { for (let i = 0; i < root.files.length; i++) { if (!(i & 8191) && i) await tick(); add(root.files[i]); } found('', root.subs, await nestedRepos(cwd)); }
  else {
    const w = await walk(cwd);
    for (const f of w.files) add(f);
    for (const d of w.dirs) dirs.add(d);
    found('', w.repos, []);
  }
  while (level.length) {
    const now = level; level = [];
    const lists = await Promise.all(now.map(async r => { const [g, near] = await Promise.all([gitFiles(path.join(cwd, r), quick), nestedRepos(path.join(cwd, r))]); return { r, g, near }; }));
    for (const { r, g, near } of lists) {
      dirs.add(r); // shown even when empty: it is a place to go into
      for (const f of g ? g.files : []) { if (!(files.length & 8191)) await tick(); add(r + '/' + f); }
      found(r, g ? g.subs : [], near);
    }
  }
  for (let k = 0; k < files.length; k++) { if (!(k & 8191) && k) await tick(); const f = files[k]; let i = f.lastIndexOf('/'); while (i > 0) { const d = f.slice(0, i); if (dirs.has(d)) break; dirs.add(d); i = d.lastIndexOf('/'); } }
  for (const d of [...dirs]) { let i = d.lastIndexOf('/'); while (i > 0) { const up = d.slice(0, i); if (dirs.has(up)) break; dirs.add(up); i = up.lastIndexOf('/'); } }
  return { files, dirs: [...dirs] };
}
// The index: one row per file and folder with everything a keystroke needs worked out once
// (lower-cased path, where the name starts, the cost of its place), so a search is one pass of
// string compares. `narrow` keeps the rows that matched the last few queries: a longer query
// only looks at the rows its prefix matched. `gone`: rows found deleted when about to be shown.
async function build(cwd, quick) {
  const t0 = Date.now();
  const { files, dirs } = await collect(cwd, quick);
  const rows = [];
  const row = (p, dir) => {
    const l = p.toLowerCase();
    rows.push({ p, l, n: l.lastIndexOf('/') + 1, dir, hid: /(^|\/)\./.test(p) ? 10 : 0, side: SIDE_DIR.test(p), deep: Math.min(2, (p.split('/').length - 1) * 0.4) });
  };
  for (const d of dirs) row(d, true);
  for (let i = 0; i < files.length; i++) { if (!(i & 4095)) await tick(); row(files[i], false); }
  const took = Date.now() - t0;
  // Fresh for 5 s after a quick listing, longer after a slow one (a rebuild is never most of the time).
  const entry = { at: Date.now(), ttl: quick ? 0 : Math.max(MIN_TTL, took * 20), quick: !!quick, rows, narrow: new Map(), gone: new Set() };
  cache.set(cwd, entry);
  if (cache.size > 20) cache.delete(cache.keys().next().value);
  return entry;
}

// Lower is better; null = no match. Name matches beat path matches; contiguous beats scattered.
// l: the lower-cased path, n: where its name starts, from: where the part to match starts.
function rate(l, n, q, from) {
  const at = l.indexOf(q, n);
  if (at === n) {
    const end = n + q.length;
    if (end === l.length) return 0;
    if (l.lastIndexOf('.') === end) return 0.5; // "routes" -> routes.js before routes.test.js
    return 1;
  }
  if (at > n) return 2;
  if (l.startsWith(q, from)) return 3;
  if (l.indexOf(q, from) >= 0) return 4;
  for (let i = 0, k = from; i < q.length; i++) { k = l.indexOf(q[i], k) + 1; if (!k) return null; }
  return 6;
}
function score(rel, q) { const l = rel.toLowerCase(); return rate(l, l.lastIndexOf('/') + 1, q, 0); }

/** Browse a folder given as an absolute, ~ or ../ path: its entries matching the typed prefix. */
async function browse(q, cwd) {
  if (q === '' && cwd) return listDir(cwd, '', '');
  let raw = q.startsWith('~') ? path.join(os.homedir(), q.slice(1)) : q;
  if (!path.isAbsolute(raw)) { if (!cwd) return []; raw = path.resolve(cwd, raw); }
  const endsSlash = /[\\/]$/.test(q);
  const dir = endsSlash ? raw : path.dirname(raw), prefix = endsSlash ? '' : path.basename(raw).toLowerCase();
  return listDir(dir, prefix, q.replace(/[^\\/]*$/, '')); // shown: what was typed up to the last separator
}
// Dependency and build folders (node_modules, dist...) show once their name is being typed.
async function listDir(dir, prefix, shown) {
  let ents; try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return []; }
  return ents.filter(e => e.name.toLowerCase().startsWith(prefix) && (prefix.startsWith('.') || !e.name.startsWith('.')) && (prefix || !(SKIP.has(e.name) && e.isDirectory())))
    .map(e => ({ path: shown + e.name, dir: e.isDirectory() }))
    .sort((a, b) => b.dir - a.dir || a.path.localeCompare(b.path))
    .slice(0, LIMIT);
}

/** Ranked matches for q anywhere under base; paths come back with `shown` in front. */
async function ranked(base, q, shown = '') {
  const ix = await index(base), { rows, narrow, gone } = ix;
  const lq = q.toLowerCase();
  // "dir/sub/term": whatever matches "term" anywhere under dir/sub comes before the rest, so a
  // folder narrows the search instead of having to be the exact parent.
  const cut = lq.lastIndexOf('/'), under = cut > 0 ? lq.slice(0, cut + 1) : '', term = under ? lq.slice(cut + 1) : '';
  // Shallow and visible first: anything under a hidden folder (.claude, .github...) goes last,
  // each folder level down costs a little (up to a point: a deep exact name still beats a
  // shallow loose match).
  // Main code first: anything in a test or resources folder goes below every other result that
  // matches as well, however deep that one is (it gets a little more than the largest depth
  // cost), unless the query asks for one of those folders.
  const side = !SIDE_WORD.test(lq);
  // A row matches when the query's letters are in its path in order, so the rows a shorter
  // query matched hold every match of a longer one: start from the longest one remembered.
  let from = null;
  for (let k = lq.length; k > 0 && !from; k--) from = narrow.get(lq.slice(0, k));
  const n = from ? from.length : rows.length, matched = [];
  const before = (a, b) => a.s - b.s || a.r.p.length - b.r.p.length || a.r.p.localeCompare(b.r.p);
  const KEEP = LIMIT + 24, top = []; let worst = Infinity; // the best KEEP, in order (some may turn out deleted)
  for (let k = 0; k < n; k++) {
    const i = from ? from[k] : k, r = rows[i];
    let s = null;
    if (term && r.l.length > under.length && r.l.startsWith(under)) { s = rate(r.l, r.n, term, under.length); if (s != null) s -= 20; }
    if (s == null) s = rate(r.l, r.n, lq, 0);
    if (s == null) continue;
    matched.push(i);
    s += r.hid + (side && r.side ? 2.45 : r.deep) - (r.dir ? 0.05 : 0); // a folder before a file that matches as well
    if (s > worst || gone.has(r.p)) continue;
    const h = { r, s };
    if (top.length === KEEP && before(h, top[KEEP - 1]) >= 0) continue;
    let lo = 0, hi = top.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (before(h, top[mid]) < 0) hi = mid; else lo = mid + 1; }
    top.splice(lo, 0, h);
    if (top.length > KEEP) top.pop();
    if (top.length === KEEP) worst = top[KEEP - 1].s;
  }
  narrow.delete(lq); narrow.set(lq, Int32Array.from(matched));
  if (narrow.size > 16) narrow.delete(narrow.keys().next().value);
  const live = await present(ix, base, top.map(h => h.r));
  return live.slice(0, LIMIT).map(r => ({ path: shown + r.p, dir: r.dir }));
}
// The rows that are still on disk (the index may be a little old: a deleted or renamed file
// is not shown). The answer never waits long for the disk: on a busy one the list goes out as
// it is after CHECK_MS, the checks finish behind it and busy() has the window ask again.
let late = 0;
const checking = new Map(); // absolute path -> its check, shared by the requests that want it
async function present(ix, base, list) {
  const all = Promise.all(list.map(r => {
    const abs = path.join(base, r.p);
    let c = checking.get(abs);
    if (!c) { c = fs.promises.access(abs).then(() => {}, e => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') ix.gone.add(r.p); }).finally(() => checking.delete(abs)); checking.set(abs, c); }
    return c;
  }));
  let timer, waited = false;
  await Promise.race([all, new Promise(done => { timer = setTimeout(() => { waited = true; done(); }, CHECK_MS); })]);
  clearTimeout(timer);
  if (waited) { late++; all.finally(() => { late--; }); }
  return list.filter(r => !ix.gone.has(r.p));
}

/**
 * A typed path ("../repo/name", "~/code/repo/sub/na", "/abs/dir/na"): the entries of the folder
 * typed so far that start with the last part first, then a search for the rest inside the
 * deepest folder of the path that is a repository (so "../RoeLite/accountmanager" searches all
 * of RoeLite). A relative path with no repository on it searches its deepest existing folder;
 * an absolute or ~ path with none is only browsed, so "/" or the home folder is never walked.
 */
async function pathSearch(q, cwd) {
  const direct = await browse(q, cwd);
  if (/[\\/]$/.test(q)) return direct;
  const parts = q.split(/[\\/]/), isRel = /^\.\.?$/.test(parts[0]);
  if (isRel && !cwd) return direct;
  let pick = null, shown = '';
  for (let i = 0; i < parts.length - 1; i++) {
    shown += parts[i] + '/';
    const raw = shown.startsWith('~') ? path.join(os.homedir(), shown.slice(1)) : shown;
    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd || '/', raw);
    if (!await isDir(abs)) break;
    const repo = await exists(path.join(abs, '.git'));
    if (repo || (isRel && !(pick && pick.repo))) pick = { abs, shown, repo, rest: parts.slice(i + 1).join('/') };
  }
  if (!pick || !pick.rest) return direct;
  const deep = await ranked(pick.abs, pick.rest, pick.shown);
  const seen = new Set(direct.map(x => x.path));
  return direct.concat(deep.filter(x => !seen.has(x.path))).slice(0, LIMIT);
}

/** 'test' or 'resources' for anything inside such a folder (the menu marks those rows). */
function kindOf(p) {
  const m = SIDE_DIR.exec(p);
  return m ? (/^resources?$/i.test(m[2]) ? 'resources' : 'test') : null;
}
async function search(cwd, q) {
  // The menu just opened ("@" alone lists the folder): get the index ready for the first letter.
  const okCwd = typeof cwd === 'string' && path.isAbsolute(cwd) && await exists(cwd) ? cwd : null;
  if (!q && okCwd) index(okCwd).catch(() => {});
  const items = await find(okCwd, q);
  for (const it of items) { const k = kindOf(it.path); if (k) it.kind = k; }
  return items;
}
async function find(okCwd, q) {
  q = String(q || '');
  if (/^(\/|~|\.\.?[\\/]|[A-Za-z]:[\\/])/.test(q)) return pathSearch(q, okCwd);
  if (!okCwd) return browse('~/' + q, null);
  if (!q || /[\\/]$/.test(q)) return browse(q, okCwd); // a folder's own entries
  if (!/[\\/]/.test(q)) return ranked(okCwd, q);
  // "dir/sub/na": that folder's entries starting with "na" first (always complete, whatever the
  // index holds), then matches from anywhere.
  const direct = await browse(q, okCwd), seen = new Set(direct.map(x => x.path));
  return direct.concat((await ranked(okCwd, q.replace(/\\/g, '/'))).filter(x => !seen.has(x.path))).slice(0, LIMIT);
}

module.exports = { search, score, busy, settled };
