'use strict';
// Opening, revealing and checking local files for the UI's context menus (/api/open,
// /api/paths/stat). The server never returns file contents from here, only metadata.
//
// Safety rules:
//  - "Open with default app" never runs programs or scripts: anything executable (exec bit on
//    POSIX, or a launcher/script extension on any OS) is revealed in the file manager instead.
//  - Nothing goes through a shell; editor commands are split into argv and spawned directly.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// Extensions that launch something when "opened", whatever the OS. Kept broad on purpose.
const EXEC_EXT = new Set(['.exe', '.bat', '.cmd', '.com', '.ps1', '.psm1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.hta', '.msi', '.msp', '.lnk', '.scr',
  '.pif', '.cpl', '.msc', '.reg', '.jar', '.app', '.desktop', '.sh', '.bash', '.zsh', '.command', '.run', '.bin', '.appimage', '.py', '.pyw', '.pl', '.rb', '.url', '.scpt', '.terminal', '.workflow',
  // Windows installers and shell handlers that run code, macOS packages/launchers, Linux packages.
  '.wsc', '.ws', '.vb', '.ps1xml', '.psc1', '.mst', '.shb', '.scf', '.inf', '.ins', '.chm', '.xll', '.gadget', '.application', '.appref-ms',
  '.settingcontent-ms', '.library-ms', '.search-ms', '.diagcab', '.appx', '.appxbundle', '.msix', '.msixbundle', '.xbap',
  '.pkg', '.mpkg', '.webloc', '.inetloc', '.fileloc', '.action', '.prefpane', '.kext', '.deb', '.rpm', '.flatpakref', '.snap', '.csh', '.ksh', '.fish']);
const MAX_PATH = 4096;

function expandHome(p) { return p === '~' ? os.homedir() : /^~[\\/]/.test(p) ? path.join(os.homedir(), p.slice(2)) : p; }

/** "src/a.js:12:3" -> { file: 'src/a.js', line: 12, col: 3 }. Windows drive letters are kept. */
function splitLineCol(s) {
  const m = String(s).match(/^(.*?)(?::(\d+))?(?::(\d+))?$/);
  if (!m || !m[1] || (m[2] && /^[A-Za-z]$/.test(m[1]))) return { file: String(s), line: null, col: null };
  return { file: m[1], line: m[2] ? Number(m[2]) : null, col: m[3] ? Number(m[3]) : null };
}

function isDirSync(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }

/** Resolve a path the UI shows (absolute, ~/..., or relative to the session folder). */
function resolveUserPath(p, cwd) {
  if (typeof p !== 'string' || !p || p.length > MAX_PATH || p.includes('\0')) return null;
  const e = expandHome(p.trim());
  if (path.isAbsolute(e)) return path.normalize(e);
  if (typeof cwd === 'string' && path.isAbsolute(cwd) && isDirSync(cwd)) return path.resolve(cwd, e);
  return null;
}

function isExecutable(p, st) {
  try { st = st || fs.statSync(p); } catch { return false; }
  // A symlink named notes.txt can point at a script; the OS may go by either name, so check both.
  let real = p; try { real = fs.realpathSync(p); } catch {}
  if (EXEC_EXT.has(path.extname(p).toLowerCase()) || EXEC_EXT.has(path.extname(real).toLowerCase())) return true; // includes macOS .app bundles, which are directories
  if (st.isDirectory()) return false;
  if (process.platform === 'win32') return false;
  return (st.mode & 0o111) !== 0;
}

function within(child, parent) {
  const rel = path.relative(parent, child);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Metadata for up to 200 paths: no contents, no listing. Never blocks: the window asks for every
 * path a chat shows as soon as the chat is opened, and on a slow drive each answer takes
 * milliseconds, in the process that also carries the window's keystrokes.
 */
async function statPaths(cwd, paths) {
  const fsp = fs.promises;
  let base = typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : null;
  // A relative path needs the session folder to be there (resolveUserPath): looked at once.
  let baseIsDir = false;
  if (base) { try { baseIsDir = (await fsp.stat(base)).isDirectory(); } catch {} }
  const list = paths.slice(0, 200), out = new Array(list.length);
  async function one(raw) {
    const { file, line, col } = splitLineCol(String(raw || ''));
    let abs = null;
    if (typeof file === 'string' && file && file.length <= MAX_PATH && !file.includes('\0')) {
      const e = expandHome(file.trim());
      abs = path.isAbsolute(e) ? path.normalize(e) : baseIsDir ? path.resolve(base, e) : null;
    }
    const r = { path: String(raw || ''), abs, exists: false, isDir: false, isExec: false, underCwd: false, line, col };
    if (!abs) return r;
    try {
      const st = await fsp.stat(abs);
      r.exists = true; r.isDir = st.isDirectory();
      // As isExecutable: by either name of a symlink, then by the exec bit.
      let real = abs; try { real = await fsp.realpath(abs); } catch {}
      r.isExec = EXEC_EXT.has(path.extname(abs).toLowerCase()) || EXEC_EXT.has(path.extname(real).toLowerCase())
        || (!st.isDirectory() && process.platform !== 'win32' && (st.mode & 0o111) !== 0);
    } catch {}
    r.underCwd = !!base && within(abs, base);
    if (r.underCwd) r.rel = path.relative(base, abs).split(path.sep).join('/');
    return r;
  }
  let i = 0;
  const work = async () => { while (i < list.length) { const k = i++; out[k] = await one(list[k]); } };
  await Promise.all(Array.from({ length: Math.min(16, list.length) }, work));
  return out;
}

function detached(file, args) {
  return new Promise((resolve, reject) => {
    let p;
    try { p = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true, shell: false }); } catch (e) { reject(e); return; }
    p.once('error', reject);
    p.once('spawn', () => { p.unref(); resolve(); });
  });
}

function onPath(name) {
  const exts = process.platform === 'win32' ? String(process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').map(x => x.toLowerCase()) : [''];
  for (const dir of String(process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const f = path.join(dir, name + ext);
      try { if (fs.statSync(f).isFile()) return f; } catch {}
    }
  }
  return null;
}

/** Split an editor command template into argv, honouring "double" and 'single' quotes. */
function splitArgs(s) {
  const out = []; let cur = '', q = null, any = false;
  for (const ch of String(s)) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; any = true; continue; }
    if (/\s/.test(ch)) { if (cur || any) out.push(cur); cur = ''; any = false; continue; }
    cur += ch;
  }
  if (cur || any) out.push(cur);
  return out;
}

/** Default openers, for when no platform hooks are passed (unit tests); the app passes its own. */
const native = {
  open(p) {
    if (process.platform === 'darwin') return detached('open', [p]);
    if (process.platform === 'win32') return detached('explorer.exe', [p]);
    return detached('xdg-open', [p]);
  },
  reveal(p) {
    if (process.platform === 'darwin') return detached('open', ['-R', p]);
    if (process.platform === 'win32') return detached('explorer.exe', ['/select,' + p]);
    return detached('xdg-open', [isDirSync(p) ? p : path.dirname(p)]);
  },
};

/**
 * Open a file in the user's editor. `template` is the editorCommand pref, e.g.
 * `code -g {path}:{line}`. Without one, VS Code is used when `code` is on PATH.
 * Returns false when no editor is configured or found.
 */
async function openInEditor(abs, line, col, template) {
  let argv = template ? splitArgs(template) : null;
  if (!argv || !argv.length) {
    if (!onPath('code')) return false;
    argv = ['code', '-g', '{path}:{line}:{col}'];
  }
  const sub = a => a.replace(/\{path\}/g, abs).replace(/\{line\}/g, String(line || 1)).replace(/\{col\}/g, String(col || 1));
  const [cmd, ...rest] = argv;
  const file = path.isAbsolute(cmd) ? cmd : onPath(cmd);
  if (!file) throw new Error(`Editor not found: ${cmd}`);
  // Windows .cmd/.bat shims need cmd.exe, which re-parses the line; only allow plain paths there.
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    if (!/^[\w\s.:\\/()-]+$/.test(abs)) throw new Error('This path needs an editor .exe; set the editor command in settings');
    await detached(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', [file, ...rest.map(sub)].map(a => `"${a}"`).join(' ')]);
    return true;
  }
  await detached(file, rest.map(sub));
  return true;
}

module.exports = { EXEC_EXT, expandHome, splitLineCol, resolveUserPath, isExecutable, within, statPaths, openInEditor, splitArgs, native, isDirSync };
