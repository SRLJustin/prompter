'use strict';
// Back end of the Code view (src/web/code): the files of a project folder for its editor.
// Listing folders, reading and writing files, creating, renaming and deleting them, Find in
// Files (ripgrep, else git grep, else a plain scan), what git says about the folder (status for
// the project tree's colours, a file's committed text for the change markers, blame) and change
// notices while the view is open.
//
// Every path is absolute and checked here. Deleting moves to the system trash (or Prompter's own
// trash folder when there is no desktop shell), never unlinks.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { run, childEnv } = require('../git/run');
const { gitConfigFor } = require('../git/mounts');
const { parseStatusV2 } = require('../git/parse');
const { watchShared: watchRepo } = require('../git/watch');

const MAX_PATH = 4096;
const MAX_TEXT = 20 * 1024 * 1024;   // larger files are not opened in the editor
const MAX_IMAGE = 12 * 1024 * 1024;
const MAX_ENTRIES = 5000;            // per folder
const HIDDEN = new Set(['.git', '.DS_Store', 'Thumbs.db', 'desktop.ini']);
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif' };
// Folders a plain scan (no ripgrep, no git) does not descend into.
const SCAN_SKIP = new Set(['node_modules', '.git', 'dist', 'out', 'build', 'target', '__pycache__', '.venv', 'venv', '.next', '.cache', 'coverage', '.gradle', '.idea', 'Pods', 'DerivedData']);
const NATIVE_RECURSIVE = process.platform === 'darwin' || process.platform === 'win32';

class CodeError extends Error { constructor(message, status = 400, extra = null) { super(message); this.status = status; if (extra) Object.assign(this, extra); } }
const bad = (m, extra) => new CodeError(m, 400, extra);

/** An absolute path the window sent, normalized. Throws on anything else. */
function abs(p, what = 'path') {
  if (typeof p !== 'string' || !p || p.length > MAX_PATH || p.includes('\0')) throw bad(`${what} required`);
  if (!path.isAbsolute(p)) throw bad(`${what} must be absolute`);
  return path.normalize(p);
}
const posix = p => p.split(path.sep).join('/');
const byName = (a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });

/** How a text file is stored: its encoding (BOMs kept on save) and the text. null: binary. */
function decode(buf) {
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return { encoding: 'utf8bom', text: buf.toString('utf8', 3) };
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) return { encoding: 'utf16le', text: buf.toString('utf16le', 2) };
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) return { encoding: 'utf16be', text: Buffer.from(buf.subarray(2)).swap16().toString('utf16le') };
  if (buf.subarray(0, 8192).includes(0)) return null;
  return { encoding: 'utf8', text: buf.toString('utf8') };
}
function encode(text, encoding) {
  if (encoding === 'utf8bom') return Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(text, 'utf8')]);
  if (encoding === 'utf16le') return Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')]);
  if (encoding === 'utf16be') return Buffer.concat([Buffer.from([0xFE, 0xFF]), Buffer.from(text, 'utf16le').swap16()]);
  return Buffer.from(text, 'utf8');
}

/** `git blame --porcelain` to { commits: [{ sha, author, time, summary }], lines: [commit index per line] }. */
function parseBlame(out) {
  const commits = [], index = new Map(), lines = [];
  let cur = null;
  for (const l of String(out).split('\n')) {
    const m = /^([0-9a-f]{40}) \d+ (\d+)(?: \d+)?$/.exec(l);
    if (m) {
      if (!index.has(m[1])) { index.set(m[1], commits.length); commits.push({ sha: m[1], author: '', time: 0, summary: '' }); }
      cur = index.get(m[1]); lines[Number(m[2]) - 1] = cur;
    } else if (cur != null) {
      const c = commits[cur];
      if (l.startsWith('author ')) c.author = l.slice(7);
      else if (l.startsWith('author-time ')) c.time = Number(l.slice(12)) * 1000;
      else if (l.startsWith('summary ')) c.summary = l.slice(8);
    }
  }
  return { commits, lines };
}

/** The pattern Find in Files looks for, as a JavaScript RegExp (the plain scan and its tests). */
function searchRegExp({ query, regex = false, matchCase = false, wholeWord = false }) {
  let src = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (wholeWord) src = `\\b(?:${src})\\b`;
  return new RegExp(src, matchCase ? 'g' : 'gi');
}
/** "*.js, src/" to glob lists for ripgrep; a bare name matches anywhere. */
function globs(s) {
  return String(s || '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 20).map(g => (g.endsWith('/') ? g + '**' : g));
}

function which(name) {
  const exts = process.platform === 'win32' ? String(process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of String(process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) { const f = path.join(dir, name + ext); try { if (fs.statSync(f).isFile()) return f; } catch {} }
  }
  return null;
}

/**
 * @param {Object} o
 * @param {string} o.dataDir
 * @param {() => object} [o.hooks]  the desktop shell's hooks ({ trashItem?(p) })
 */
function createCodeService({ dataDir, hooks = () => ({}) }) {
  const git = (cwd, args, o = {}) => run('git', ['--no-optional-locks', ...gitConfigFor(cwd), ...args], { cwd, ...o });

  // ---------------------------------------------------------------- folders and files
  /** One folder's entries, folders first. `ignored` marks what git ignores. */
  async function list(dirPath) {
    const dir = abs(dirPath, 'dir');
    let ents;
    try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); }
    catch (e) { throw new CodeError(e.code === 'ENOENT' ? 'folder not found' : e.code === 'ENOTDIR' ? 'not a folder' : `cannot read folder: ${e.code || e.message}`, e.code === 'ENOENT' ? 404 : 400); }
    const truncated = ents.length > MAX_ENTRIES;
    const entries = [];
    for (const e of ents.slice(0, MAX_ENTRIES)) {
      if (HIDDEN.has(e.name)) continue;
      let dirLike = e.isDirectory(), link = e.isSymbolicLink();
      if (link) { try { dirLike = fs.statSync(path.join(dir, e.name)).isDirectory(); } catch {} }
      else if (!dirLike && !e.isFile()) continue; // sockets, devices
      entries.push({ name: e.name, dir: dirLike, link });
    }
    entries.sort(byName);
    if (entries.length) {
      const r = await git(dir, ['check-ignore', '-z', '--stdin'], { input: entries.map(e => e.name).join('\0'), okCodes: [0, 1, 128], timeout: 8000 }).catch(() => null);
      if (r && r.code === 0) { const ig = new Set(r.stdout.split('\0')); for (const e of entries) if (ig.has(e.name)) e.ignored = true; }
    }
    return { dir, entries, truncated };
  }

  /** A file for the editor: its text, or what it is when it cannot be edited as text. */
  async function read(filePath) {
    const file = abs(filePath);
    let st;
    try { st = await fs.promises.stat(file); } catch (e) { throw new CodeError(e.code === 'ENOENT' ? 'file not found' : `cannot open: ${e.code || e.message}`, e.code === 'ENOENT' ? 404 : 400); }
    if (st.isDirectory()) throw bad('that is a folder');
    const base = { path: file, mtime: st.mtimeMs, size: st.size };
    const mime = IMAGE_TYPES[path.extname(file).toLowerCase()];
    if (mime) {
      if (st.size > MAX_IMAGE) return { ...base, binary: true, tooLarge: true };
      return { ...base, binary: true, image: `data:${mime};base64,${(await fs.promises.readFile(file)).toString('base64')}` };
    }
    if (st.size > MAX_TEXT) return { ...base, tooLarge: true };
    const d = decode(await fs.promises.readFile(file));
    if (!d) return { ...base, binary: true };
    let readonly = false; try { await fs.promises.access(file, fs.constants.W_OK); } catch { readonly = true; }
    return { ...base, text: d.text, encoding: d.encoding, readonly };
  }

  /**
   * Save a file. `mtime` is the modification time the editor last saw: when the file changed on
   * disk since (an agent, another editor), nothing is written and the answer is a 409 with
   * `conflict`, unless `force`. Written in place, so the file keeps its mode, owner and links.
   */
  async function write({ path: filePath, text, mtime = null, force = false, encoding = 'utf8', create = false }) {
    const file = abs(filePath);
    if (typeof text !== 'string') throw bad('text required');
    let st = null;
    try { st = await fs.promises.stat(file); } catch (e) { if (e.code !== 'ENOENT') throw bad(`cannot save: ${e.code || e.message}`); }
    if (st && st.isDirectory()) throw bad('that is a folder');
    if (!st && !create) throw new CodeError('the file no longer exists', 409, { conflict: 'deleted' });
    if (st && !force && mtime != null && Math.abs(st.mtimeMs - Number(mtime)) > 1) throw new CodeError('the file changed on disk', 409, { conflict: 'changed', mtime: st.mtimeMs });
    if (!st) await fs.promises.mkdir(path.dirname(file), { recursive: true });
    try { await fs.promises.writeFile(file, encode(text, encoding)); }
    catch (e) { throw new CodeError(`cannot save: ${e.code === 'EACCES' || e.code === 'EPERM' ? 'the file is read-only' : e.code || e.message}`, 403); }
    const now = await fs.promises.stat(file);
    return { path: file, mtime: now.mtimeMs, size: now.size };
  }

  /** Modification times of open files (the editor's fallback when no change notices arrive). */
  async function stat(paths) {
    if (!Array.isArray(paths) || paths.length > 500) throw bad('paths must be a list of at most 500');
    return Promise.all(paths.map(async p => {
      try { const f = abs(String(p)); const st = await fs.promises.stat(f); return { path: f, exists: true, dir: st.isDirectory(), mtime: st.mtimeMs, size: st.size }; }
      catch { return { path: String(p), exists: false }; }
    }));
  }

  async function exists(p) { try { await fs.promises.lstat(p); return true; } catch { return false; } }
  function checkName(p) {
    const name = path.basename(p);
    if (!name || name === '.' || name === '..' || /[\0/]/.test(name) || (process.platform === 'win32' && /[<>:"|?*\\]/.test(name))) throw bad('that name is not allowed');
  }
  /** A new empty file, or a new folder. Missing parent folders are made. */
  async function create({ path: p, dir = false }) {
    const target = abs(p); checkName(target);
    if (await exists(target)) throw new CodeError(`${path.basename(target)} already exists`, 409);
    if (dir) await fs.promises.mkdir(target, { recursive: true });
    else { await fs.promises.mkdir(path.dirname(target), { recursive: true }); await fs.promises.writeFile(target, '', { flag: 'wx' }); }
    return { path: target, dir: !!dir };
  }
  /** Rename or move. Never replaces something that is already there. */
  async function rename({ from, to }) {
    const a = abs(from, 'from'), b = abs(to, 'to'); checkName(b);
    if (!(await exists(a))) throw new CodeError('not found', 404);
    const caseOnly = a !== b && a.toLowerCase() === b.toLowerCase();
    if (a === b) return { path: b };
    if (!caseOnly && await exists(b)) throw new CodeError(`${path.basename(b)} already exists`, 409);
    if (b.startsWith(a + path.sep)) throw bad('a folder cannot be moved into itself');
    await fs.promises.mkdir(path.dirname(b), { recursive: true });
    await fs.promises.rename(a, b);
    return { path: b };
  }
  /** A copy next to the original ("name copy.ext"), or at `to`. */
  async function copy({ from, to = null }) {
    const a = abs(from, 'from');
    let b = to ? abs(to, 'to') : null;
    if (!b) {
      const ext = path.extname(a), stem = path.basename(a, ext), dir = path.dirname(a);
      for (let i = 1; i < 1000; i++) { b = path.join(dir, `${stem} copy${i > 1 ? ' ' + i : ''}${ext}`); if (!(await exists(b))) break; }
    } else if (await exists(b)) throw new CodeError(`${path.basename(b)} already exists`, 409);
    checkName(b);
    await fs.promises.cp(a, b, { recursive: true, errorOnExist: true, force: false });
    return { path: b };
  }
  /** Delete: to the system trash, or to Prompter's trash folder when there is no desktop shell. */
  async function remove(paths) {
    if (!Array.isArray(paths) || !paths.length || paths.length > 200) throw bad('paths must be a list of at most 200');
    const h = hooks() || {};
    let own = null;
    const out = [];
    for (const raw of paths) {
      const p = abs(String(raw));
      if (path.dirname(p) === p) throw bad('refusing to delete a drive or the root folder');
      if (p === os.homedir()) throw bad('refusing to delete the home folder');
      if (!(await exists(p))) continue;
      if (typeof h.trashItem === 'function') await h.trashItem(p);
      else {
        if (!own) { own = path.join(dataDir, 'trash', 'code-deleted', new Date().toISOString().replace(/[:.]/g, '-')); await fs.promises.mkdir(own, { recursive: true }); }
        const dest = path.join(own, `${out.length}-${path.basename(p)}`);
        try { await fs.promises.rename(p, dest); }
        catch (e) { if (e.code !== 'EXDEV') throw e; await fs.promises.cp(p, dest, { recursive: true }); await fs.promises.rm(p, { recursive: true, force: true }); }
      }
      out.push(p);
    }
    return { removed: out, trash: own };
  }

  // ---------------------------------------------------------------- git
  const tops = new Map(); // folder -> { at, top } (null: not in a repository)
  async function topOf(dir) {
    const c = tops.get(dir);
    if (c && Date.now() - c.at < 30000) return c.top;
    const r = await git(dir, ['rev-parse', '--show-toplevel'], { okCodes: [0, 128], timeout: 8000 }).catch(() => null);
    const top = r && r.code === 0 && r.stdout.trim() ? path.normalize(r.stdout.trim()) : null;
    if (tops.size > 200) tops.clear();
    tops.set(dir, { at: Date.now(), top });
    return top;
  }
  /**
   * What git says about a project folder: its repository, branch and the changed files, as
   * [absolute path, kind]. An untracked folder is one entry ending in "/".
   */
  const statusRuns = new Map(); // top -> Promise<stdout> in flight
  async function gitInfo(rootPath) {
    const root = abs(rootPath, 'root');
    const top = await topOf(root);
    if (!top) return { top: null, branch: null, files: [] };
    // Callers asking at once (the tree, the tabs, a focus) share one status.
    let p = statusRuns.get(top);
    if (!p) {
      p = git(top, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'], { timeout: 60000, walk: 'high' }).then(r => r.stdout);
      statusRuns.set(top, p);
      p.finally(() => statusRuns.delete(top)).catch(() => {});
    }
    const raw = await p;
    const s = parseStatusV2(raw);
    return {
      top, branch: s.branch.head || (s.branch.oid ? s.branch.oid.slice(0, 7) : null), detached: s.branch.detached, ahead: s.branch.ahead, behind: s.branch.behind,
      files: s.files.map(f => [path.join(top, f.path), f.kind]),
    };
  }
  /** A file's text in the last commit; { text: null } when it is new, untracked or outside a repository. */
  async function head(filePath) {
    const file = abs(filePath);
    const r = await git(path.dirname(file), ['show', `HEAD:./${path.basename(file)}`], { okCodes: [0, 128], maxBuffer: MAX_TEXT * 2, timeout: 15000 }).catch(() => null);
    return { path: file, text: r && r.code === 0 ? r.stdout : null };
  }
  async function blame(filePath) {
    const file = abs(filePath);
    const r = await git(path.dirname(file), ['blame', '--porcelain', '--', path.basename(file)], { okCodes: [0, 128], maxBuffer: 64 * 1024 * 1024, timeout: 30000 });
    if (r.code !== 0) throw bad('git has no history for this file');
    return { path: file, ...parseBlame(r.stdout) };
  }

  // ---------------------------------------------------------------- Find in Files
  /**
   * Search a folder. onEvent gets { matches: [{ file, line, col, text, ranges }] } batches and,
   * last, { done, count, files, truncated, engine }. Returns cancel().
   */
  function search(rootPath, o, onEvent) {
    const root = abs(rootPath, 'root');
    const query = String(o.query || '');
    if (!query || query.length > 2000) throw bad('query required');
    const max = Math.max(1, Math.min(Number(o.max) || 2000, 10000));
    let re; try { re = searchRegExp({ ...o, query }); } catch (e) { throw bad(`bad regular expression: ${e.message}`); }
    let count = 0, done = false, child = null, batch = [], timer = null;
    const files = new Set();
    const flush = () => { clearTimeout(timer); timer = null; if (batch.length) { const m = batch; batch = []; onEvent({ matches: m }); } };
    const finish = (engine, extra = {}) => { if (done) return; done = true; flush(); onEvent({ done: true, count, files: files.size, truncated: count >= max, engine, ...extra }); };
    const add = (file, line, text, ranges) => {
      if (done || count >= max) return false;
      count++; files.add(file);
      // Long lines are cut around the first match, the ranges moved with them.
      let t = text.replace(/\r?\n$/, ''), shift = 0;
      if (t.length > 400) { shift = Math.max(0, (ranges[0] ? ranges[0][0] : 0) - 80); t = t.slice(shift, shift + 400); }
      batch.push({ file, line, col: ranges[0] ? ranges[0][0] + 1 : 1, text: t, ranges: ranges.map(([s, e]) => [s - shift, e - shift]).filter(([s, e]) => e > 0 && s < t.length) });
      if (!timer) timer = setTimeout(flush, 30);
      if (count >= max) { if (child) { try { child.kill(); } catch {} } return false; }
      return true;
    };
    const lineRanges = text => { const out = []; re.lastIndex = 0; let m; while ((m = re.exec(text)) && out.length < 20) { if (!m[0]) { re.lastIndex++; continue; } out.push([m.index, m.index + m[0].length]); } return out; };

    const lines = (stream, onLine) => { let buf = ''; stream.setEncoding('utf8'); stream.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); } }); stream.on('end', () => { if (buf) onLine(buf); }); };
    const include = globs(o.include), exclude = globs(o.exclude);

    const rg = o.engine === 'scan' || o.engine === 'git' ? null : which('rg');
    if (rg) {
      const args = ['--json', '--max-columns', '2000', '--max-filesize', '8M', o.matchCase ? '-s' : '-i'];
      if (o.wholeWord) args.push('-w');
      if (!o.regex) args.push('-F');
      for (const g of include) args.push('-g', g);
      for (const g of exclude) args.push('-g', '!' + g);
      args.push('-e', query, '.');
      let err = '';
      child = spawn(rg, args, { cwd: root, env: childEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stderr.on('data', d => { if (err.length < 2000) err += d; });
      lines(child.stdout, l => {
        if (done) return;
        let ev; try { ev = JSON.parse(l); } catch { return; }
        if (ev.type !== 'match' || !ev.data.path || ev.data.path.text == null || ev.data.lines.text == null) return;
        const text = ev.data.lines.text, ascii = text.length === Buffer.byteLength(text);
        const b = ascii ? null : Buffer.from(text);
        const ch = n => (ascii ? n : b.subarray(0, n).toString().length);
        add(path.join(root, ev.data.path.text), ev.data.line_number, text, (ev.data.submatches || []).slice(0, 20).map(s => [ch(s.start), ch(s.end)]));
      });
      child.on('error', e => finish('ripgrep', { error: e.message }));
      child.on('close', code => finish('ripgrep', code === 2 && !count ? { error: err.trim().split('\n')[0] || 'search failed' } : {}));
    } else {
      // git grep where git knows the folder (tracked and untracked files, .gitignore respected),
      // else every file under it.
      (async () => {
        const top = o.engine === 'scan' ? null : await topOf(root);
        if (done) return;
        if (top) {
          const args = ['grep', '-n', '-I', '-z', '--untracked', '--no-color', o.matchCase ? '--no-ignore-case' : '-i'];
          if (o.wholeWord) args.push('-w');
          args.push(o.regex ? '-E' : '-F', '-e', query, '--', ...(include.length ? include.map(g => `:(glob)**/${g}`) : ['.']), ...exclude.map(g => `:(exclude,glob)**/${g}`));
          child = spawn('git', args, { cwd: root, env: childEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
          lines(child.stdout, l => {
            const m = /^([^\0]+)\0(\d+)\0(.*)$/.exec(l);
            if (m) add(path.join(root, m[1]), Number(m[2]), m[3], lineRanges(m[3]));
          });
          child.on('error', e => finish('git grep', { error: e.message }));
          child.on('close', () => finish('git grep'));
          return;
        }
        const queue = [root];
        const globRe = g => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\0/g, '.*').replace(/\?/g, '.') + '$', 'i');
        const inc = include.map(globRe), exc = exclude.map(globRe);
        const hit = (list, rel) => list.some(r => r.test(rel) || r.test(path.posix.basename(rel)));
        while (queue.length && !done && count < max) {
          const dir = queue.shift();
          let ents; try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
          for (const e of ents) {
            if (done || count >= max) break;
            const p = path.join(dir, e.name), rel = posix(path.relative(root, p));
            if (e.isDirectory()) { if (!SCAN_SKIP.has(e.name) && !hit(exc, rel + '/x')) queue.push(p); continue; }
            if (!e.isFile() || (inc.length && !hit(inc, rel)) || hit(exc, rel)) continue;
            let buf; try { if ((await fs.promises.stat(p)).size > 2 * 1024 * 1024) continue; buf = await fs.promises.readFile(p); } catch { continue; }
            const d = decode(buf); if (!d) continue;
            const ls = d.text.split('\n');
            for (let i = 0; i < ls.length; i++) { const r = lineRanges(ls[i]); if (r.length && !add(p, i + 1, ls[i], r)) break; }
          }
        }
        finish('scan');
      })().catch(e => finish('scan', { error: e.message }));
    }
    return function cancel() { if (done) return; done = true; clearTimeout(timer); if (child) { try { child.kill(); } catch {} } };
  }

  // ---------------------------------------------------------------- change notices
  // One watcher per repository (or plain folder), shared by everyone subscribed to it.
  const live = new Map(); // key -> { subs: Set, close() }
  /**
   * Subscribe to changes under a project folder. fn gets { ready, partial } once, then
   * { kinds: ['worktree'|'index'|'refs'|...], paths: [absolute...] | null } per burst
   * (null: too many to list). Returns { close() }.
   */
  async function subscribe(rootPath, fn) {
    const root = abs(rootPath, 'root');
    try { if (!(await fs.promises.stat(root)).isDirectory()) throw 0; } catch { throw new CodeError('folder not found', 404); }
    const top = await topOf(root);
    const key = top || root;
    let e = live.get(key);
    if (!e) {
      e = { subs: new Set(), partial: false, started: Promise.resolve() };
      const emit = ev => { for (const f of e.subs) { try { f(ev); } catch {} } };
      if (top) {
        const [gd, common] = (await git(top, ['rev-parse', '--git-dir', '--git-common-dir'])).stdout.trim().split(/\r?\n/);
        const w = watchRepo(top, { gd: path.resolve(top, gd), common: path.resolve(top, common || gd) }, ev => emit({ kinds: ev.kinds, paths: ev.paths ? ev.paths.map(p => path.join(top, p)) : null }));
        e.close = () => w.close(); e.started = w.started.then(() => { e.partial = !!w.info().partial; });
      } else if (NATIVE_RECURSIVE) {
        let pending = new Set(), overflow = false, timer = null, w = null;
        const flush = () => { timer = null; const paths = overflow ? null : [...pending]; pending = new Set(); overflow = false; emit({ kinds: ['worktree'], paths }); };
        try {
          w = fs.watch(root, { recursive: true, persistent: false }, (_t, name) => {
            if (name) { const rel = posix(String(name)); if (/(^|\/)(node_modules|\.git)(\/|$)/.test(rel)) return; if (pending.size < 40) pending.add(path.join(root, String(name))); else overflow = true; } else overflow = true;
            if (!timer) timer = setTimeout(flush, 120);
          });
          w.on('error', () => {});
        } catch { e.partial = true; }
        e.close = () => { clearTimeout(timer); if (w) { try { w.close(); } catch {} } };
      } else { e.partial = true; e.close = () => {}; }
      live.set(key, e);
    }
    e.subs.add(fn);
    e.started.then(() => { if (e.subs.has(fn)) fn({ ready: true, partial: e.partial, top }); }, () => { if (e.subs.has(fn)) fn({ ready: true, partial: true, top }); });
    let open = true;
    return { close() { if (!open) return; open = false; e.subs.delete(fn); if (!e.subs.size && live.get(key) === e) { e.close(); live.delete(key); } } };
  }
  function closeAll() { for (const e of live.values()) { try { e.close(); } catch {} } live.clear(); }

  return { list, read, write, stat, create, rename, copy, remove, gitInfo, head, blame, search, subscribe, closeAll, watching: () => [...live.keys()] };
}

module.exports = { createCodeService, CodeError, decode, encode, parseBlame, searchRegExp, globs, which };
