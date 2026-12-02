'use strict';
// "@" file references in the message box: find files and folders to mention, like the CLI.
// Inside a session folder: every file git knows (tracked + untracked, .gitignore respected),
// including the files of repositories nested in it (each listed by its own git),
// else a bounded walk that skips dependency/build folders; cached for a short while per folder.
// A query that is a path ("../", "/", "~/") browses the folder typed so far and searches inside
// the repository on that path (pathSearch).
// Only names are returned, never file contents.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const SKIP = new Set(['node_modules', '.git', 'dist', 'out', 'build', 'target', 'vendor', '__pycache__', '.venv', 'venv', '.next', '.cache', 'coverage']);
const TTL = 20000, MAX_FILES = 200000, WALK_MAX = 60000, LIMIT = 40;
const SIDE_DIR = /(^|\/)(tests?|__tests__|specs?|resources?|testfixtures|fixtures|testdata|test-data|__mocks__|mocks)(\/|$)/i;
const SIDE_WORD = /test|spec|resource|fixture|mock/;
const cache = new Map(); // cwd -> { at, files: [rel], dirs: [rel] }

function gitFiles(cwd) {
  return new Promise(resolve => {
    execFile('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd, maxBuffer: 64 * 1024 * 1024, timeout: 8000, windowsHide: true }, (err, out) => {
      if (err) return resolve(null);
      resolve(String(out).split('\0').filter(Boolean).slice(0, MAX_FILES));
    });
  });
}
async function walk(cwd) {
  const files = [];
  let queue = [''];
  while (queue.length && files.length < WALK_MAX) {
    const next = [];
    await Promise.all(queue.splice(0, 64).map(async rel => {
      let ents; try { ents = await fs.promises.readdir(path.join(cwd, rel), { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const r = rel ? rel + '/' + e.name : e.name;
        if (e.isDirectory()) { if (!e.name.startsWith('.') && !SKIP.has(e.name) && r.split('/').length < 10) next.push(r); }
        else if (e.isFile()) files.push(r);
      }
    }));
    queue = queue.concat(next);
  }
  return files;
}
// Repositories inside the folder, up to two levels down (a workspace of separate clones, each
// usually ignored by the outer repository, so its listing has nothing from inside them).
async function nestedRepos(cwd) {
  const found = [];
  const scan = async (rel, depth) => {
    let ents; try { ents = await fs.promises.readdir(path.join(cwd, rel), { withFileTypes: true }); } catch { return; }
    await Promise.all(ents.map(async e => {
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP.has(e.name)) return;
      const r = rel ? rel + '/' + e.name : e.name;
      if (fs.existsSync(path.join(cwd, r, '.git'))) found.push(r);
      if (depth < 2) await scan(r, depth + 1);
    }));
  };
  await scan('', 1);
  return found.sort();
}
const building = new Map(); // cwd -> the index being built
function index(cwd) {
  const c = cache.get(cwd);
  if (c && Date.now() - c.at < TTL) return Promise.resolve(c);
  let b = building.get(cwd);
  if (!b) { b = build(cwd).finally(() => building.delete(cwd)); building.set(cwd, b); b.catch(() => {}); }
  // A recent index answers at once while the new one is built (big workspaces take a moment).
  return c && Date.now() - c.at < 15 * 60000 ? Promise.resolve(c) : b;
}
async function build(cwd) {
  let files = await gitFiles(cwd);
  if (files) {
    files = files.filter(f => !f.endsWith('/')); // an untracked nested repository is listed as "dir/"
    const have = new Set(files);
    for (const sub of await Promise.all((await nestedRepos(cwd)).slice(0, 60).map(async r => ({ r, list: await gitFiles(path.join(cwd, r)) })))) {
      for (const f of sub.list || []) { if (files.length >= MAX_FILES) break; const p = sub.r + '/' + f; if (!f.endsWith('/') && !have.has(p)) { have.add(p); files.push(p); } }
    }
  } else files = await walk(cwd);
  // Folders right in the session folder (and one level down) from disk: git lists nothing inside
  // nested repositories (e.g. RoeLite/plugins is its own repo), so they'd otherwise never show.
  const near = new Set(), seen = new Set(files);
  try {
    for (const e of await fs.promises.readdir(cwd, { withFileTypes: true })) {
      if (e.name.startsWith('.') || SKIP.has(e.name)) continue;
      if (e.isDirectory()) {
        near.add(e.name);
        try { for (const c of await fs.promises.readdir(path.join(cwd, e.name), { withFileTypes: true })) if (!c.name.startsWith('.') && !SKIP.has(c.name)) { const r = e.name + '/' + c.name; if (c.isDirectory()) near.add(r); else if (!seen.has(r)) files.push(r); } } catch {}
      } else if (e.isFile() && !seen.has(e.name)) files.push(e.name);
    }
  } catch {}
  const dirs = new Set(near);
  for (const f of files) { let i = f.lastIndexOf('/'); while (i > 0) { const d = f.slice(0, i); if (dirs.has(d)) break; dirs.add(d); i = d.lastIndexOf('/'); } }
  const entry = { at: Date.now(), files, dirs: [...dirs] };
  cache.set(cwd, entry);
  if (cache.size > 20) cache.delete(cache.keys().next().value);
  return entry;
}

// Lower is better; null = no match. Name matches beat path matches; contiguous beats scattered.
function score(rel, q) {
  const p = rel.toLowerCase(), name = p.slice(p.lastIndexOf('/') + 1);
  if (name === q) return 0;
  if (name.replace(/\.[^.]*$/, '') === q) return 0.5; // "routes" -> routes.js before routes.test.js
  if (name.startsWith(q)) return 1;
  if (name.includes(q)) return 2;
  if (p.startsWith(q)) return 3;
  if (p.includes(q)) return 4;
  let i = 0; for (const ch of p) if (ch === q[i]) i++;
  return i === q.length ? 6 : null;
}

/** Browse a folder given as an absolute, ~ or ../ path: its entries matching the typed prefix. */
async function browse(q, cwd) {
  if (q === '' && cwd) return listDir(cwd, '', '');
  let raw = q.startsWith('~') ? path.join(os.homedir(), q.slice(1)) : q;
  if (!path.isAbsolute(raw)) { if (!cwd) return []; raw = path.resolve(cwd, raw); }
  const endsSlash = /[\\/]$/.test(q);
  const dir = endsSlash ? raw : path.dirname(raw), prefix = endsSlash ? '' : path.basename(raw).toLowerCase();
  return listDir(dir, prefix, q.replace(/[^\\/]*$/, '')); // shown: what was typed up to the last separator
}
async function listDir(dir, prefix, shown) {
  let ents; try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return []; }
  return ents.filter(e => e.name.toLowerCase().startsWith(prefix) && (prefix.startsWith('.') || !e.name.startsWith('.')))
    .map(e => ({ path: shown + e.name, dir: e.isDirectory() }))
    .sort((a, b) => b.dir - a.dir || a.path.localeCompare(b.path))
    .slice(0, LIMIT);
}

/** Ranked matches for q anywhere under base; paths come back with `shown` in front. */
async function ranked(base, q, shown = '') {
  const { files, dirs } = await index(base);
  const lq = q.toLowerCase(), hits = [];
  // "dir/sub/term": whatever matches "term" anywhere under dir/sub comes before the rest, so a
  // folder narrows the search instead of having to be the exact parent.
  const cut = lq.lastIndexOf('/'), under = cut > 0 ? lq.slice(0, cut + 1) : '', term = under ? lq.slice(cut + 1) : '';
  const rate = p => {
    if (term && p.length > under.length && p.toLowerCase().startsWith(under)) { const s = score(p.slice(under.length), term); if (s != null) return s - 20; }
    return score(p, lq);
  };
  for (const d of dirs) { const s = rate(d); if (s != null) hits.push({ path: d, dir: true, s: s - 0.05 }); } // a folder before a file that matches as well
  for (const f of files) { const s = rate(f); if (s != null) hits.push({ path: f, dir: false, s }); }
  // Shallow and visible first: anything under a hidden folder (.claude, .github...) goes last,
  // each folder level down costs a little (up to a point: a deep exact name still beats a
  // shallow loose match).
  // Main code first: anything in a test or resources folder goes below every other result that
  // matches as well, however deep that one is (it gets a little more than the largest depth
  // cost), unless the query asks for one of those folders.
  const side = !SIDE_WORD.test(lq);
  for (const h of hits) h.s += (/(^|\/)\./.test(h.path) ? 10 : 0) + (side && SIDE_DIR.test(h.path) ? 2.45 : Math.min(2, (h.path.split('/').length - 1) * 0.4));
  hits.sort((a, b) => a.s - b.s || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return hits.slice(0, LIMIT).map(({ path: p, dir }) => ({ path: shown + p, dir }));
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
    let st; try { st = fs.statSync(abs); } catch { break; }
    if (!st.isDirectory()) break;
    const repo = fs.existsSync(path.join(abs, '.git'));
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
  const items = await find(cwd, q);
  for (const it of items) { const k = kindOf(it.path); if (k) it.kind = k; }
  return items;
}
async function find(cwd, q) {
  q = String(q || '');
  const okCwd = typeof cwd === 'string' && path.isAbsolute(cwd) && fs.existsSync(cwd) ? cwd : null;
  if (/^(\/|~|\.\.?[\\/]|[A-Za-z]:[\\/])/.test(q)) return pathSearch(q, okCwd);
  if (!okCwd) return browse('~/' + q, null);
  if (!q || /[\\/]$/.test(q)) return browse(q, okCwd); // a folder's own entries
  if (!/[\\/]/.test(q)) return ranked(okCwd, q);
  // "dir/sub/na": that folder's entries starting with "na" first (always complete, whatever the
  // index holds), then matches from anywhere.
  const direct = await browse(q, okCwd), seen = new Set(direct.map(x => x.path));
  return direct.concat((await ranked(okCwd, q.replace(/\\/g, '/'))).filter(x => !seen.has(x.path))).slice(0, LIMIT);
}

module.exports = { search, score };
