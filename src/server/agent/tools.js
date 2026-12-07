'use strict';
// The built-in agent's own tools: read, search, edit and run things in the session folder.
// Names and argument shapes follow Claude Code's (Read, Write, Edit, Bash, Glob, Grep, LS), so the
// chat view shows them the same way (diffs, commands, file links).
//
// Every argument comes from a model. What a tool may do depends on the session's permission mode:
//   plan               read only (Read, Glob, Grep, LS)
//   acceptEdits        also Write / Edit, inside the session folder (and attached folders) only,
//                      and Bash, started in the session folder
//   bypassPermissions  also Write / Edit anywhere
// The folder rule confines the file tools, not the shell: a command runs as the user and can
// reach whatever the user can. A turn started for another agent (agent_run) gets no shell.
// A call the mode doesn't allow is refused with a message the model can pass on. Most refusals
// are `askable`: the turn (./turn.js) puts the call to the user when it has a way to ask, and
// runs it once with `approved` when they allow it. What no approval opens: Prompter's own data,
// and a shell for a turn another agent started.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const MODES = ['plan', 'acceptEdits', 'bypassPermissions'];
const MODE_NAME = { plan: 'Read only', acceptEdits: 'Edit files', bypassPermissions: 'Full access' };
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_OUT = 30000;
const OUTPUT_MS = 400;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.hg', '.svn', 'dist', 'out', 'build', 'target', '.venv', 'venv', '__pycache__', '.next', '.cache']);

class Refused extends Error { constructor(msg, askable = false) { super(msg); this.askable = askable; } }

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const DEFS = [
  { name: 'Read', readOnly: true, description: 'Read a text file. Returns its lines numbered. Use offset and limit for large files.', parameters: obj({ file_path: { type: 'string', description: 'Absolute path, or relative to the working folder' }, offset: { type: 'integer', description: 'First line to read (1-based)' }, limit: { type: 'integer', description: 'Number of lines (default 2000)' } }, ['file_path']) },
  { name: 'LS', readOnly: true, description: 'List the files and folders in a folder.', parameters: obj({ path: { type: 'string', description: 'Folder (default: the working folder)' } }) },
  { name: 'Glob', readOnly: true, description: 'Find files by glob pattern (e.g. "src/**/*.ts"), newest first.', parameters: obj({ pattern: { type: 'string' }, path: { type: 'string', description: 'Folder to search (default: the working folder)' } }, ['pattern']) },
  { name: 'Grep', readOnly: true, description: 'Search file contents with a regular expression. Returns matching lines as path:line:text.', parameters: obj({ pattern: { type: 'string', description: 'Regular expression' }, path: { type: 'string', description: 'File or folder to search (default: the working folder)' }, glob: { type: 'string', description: 'Only files matching this glob, e.g. "*.js"' }, ignore_case: { type: 'boolean' } }, ['pattern']) },
  { name: 'Write', edit: true, description: 'Create a file or replace its whole content.', parameters: obj({ file_path: { type: 'string' }, content: { type: 'string' } }, ['file_path', 'content']) },
  { name: 'Edit', edit: true, description: 'Replace an exact string in a file. old_string must match the file exactly and be unique unless replace_all is true. Read the file first.', parameters: obj({ file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } }, ['file_path', 'old_string', 'new_string']) },
  { name: 'Bash', shell: true, description: 'Run a shell command in the working folder and return its output. Not interactive: commands that wait for input will time out.', parameters: obj({ command: { type: 'string' }, timeout: { type: 'integer', description: 'Seconds (default 120, at most 600)' } }, ['command']) },
];

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}
// The real path of a file that may not exist yet: its nearest existing ancestor resolved, the
// rest appended (so a symlink in the folder can't lead a write outside it).
function realTarget(p) {
  let cur = p; const rest = [];
  for (let hops = 0; ; ) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch {}
    // A symlink whose target doesn't exist yet: a write would create the target, so follow it.
    let link = null; try { if (fs.lstatSync(cur).isSymbolicLink()) link = fs.readlinkSync(cur); } catch {}
    if (link != null) { if (++hops > 40) return path.parse(p).root; cur = path.resolve(path.dirname(cur), link); continue; }
    const up = path.dirname(cur);
    if (up === cur) return p;
    rest.push(path.basename(cur)); cur = up;
  }
}
function clip(s, max = MAX_OUT) { s = String(s); return s.length > max ? `${s.slice(0, max)}\n... (${s.length - max} more characters not shown)` : s; }

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { i++; if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*'; }
      else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') { const j = glob.indexOf('}', i); if (j < 0) re += '\\{'; else { re += '(?:' + glob.slice(i + 1, j).split(',').map(x => x.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|') + ')'; i = j; } }
    else re += c.replace(/[.+^$()|[\]\\}]/g, '\\$&');
  }
  return new RegExp('^' + re + '$', process.platform === 'win32' ? 'i' : '');
}
/** Files under root (relative, forward slashes), skipping dependency and build folders. */
function walk(root, { max = 20000 } = {}) {
  const out = [], stack = [''];
  while (stack.length && out.length < max) {
    const rel = stack.pop();
    let ents; try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) stack.push(r); }
      else if (e.isFile()) { out.push(r); if (out.length >= max) break; }
    }
  }
  return out;
}

/**
 * @param {Object} o
 * @param {string} o.cwd            The session's working folder.
 * @param {string} o.mode           plan | acceptEdits | bypassPermissions.
 * @param {string[]} [o.addDirs]    More folders edits are allowed in (pasted attachments).
 * @param {AbortSignal} [o.signal]  Stops a running command.
 * @param {string[]} [o.deny]       Folders no file tool may read or write (Prompter's data dir: keys, other sessions).
 * @param {boolean} [o.shell]       False: no Bash in any mode (a turn another agent started).
 */
function createTools({ cwd, mode, addDirs = [], signal = null, deny = [], shell = true }) {
  if (!MODES.includes(mode)) mode = 'acceptEdits';
  const full = mode === 'bypassPermissions';
  const roots = [cwd, ...addDirs].map(d => { try { return fs.realpathSync(d); } catch { return null; } }).filter(Boolean);
  const denied = deny.map(d => { try { return fs.realpathSync(d); } catch { return path.resolve(d); } });
  const abs = p => {
    p = String(p || ''); if (p.startsWith('~/') || p === '~') p = path.join(os.homedir(), p.slice(1));
    p = path.resolve(cwd, p);
    const real = realTarget(p);
    // Never Prompter's own data (API keys), nor another process's environment or memory.
    if (denied.some(d => isInside(real, d)) || /^\/proc\/[^/]+\/(environ|mem|cmdline|auxv|fd|task)(\/|$)/.test(real)) throw new Refused(`${p} is not available to the agent.`);
    return p;
  };
  // Denied folders below a search root, relative to it (searches skip them).
  const deniedUnder = root => { let r = root; try { r = fs.realpathSync(root); } catch {} return denied.filter(d => d !== r && isInside(d, r)).map(d => path.relative(r, d).split(path.sep).join('/')); };
  const str = (a, k, max = 2e6) => { const v = a[k]; if (typeof v !== 'string' || !v) throw new Error(`${k} is required (a string)`); if (v.length > max) throw new Error(`${k} is too long`); if (v.includes('\0')) throw new Error(`${k} must not contain NUL characters`); return v; };

  // `approved`: the user allowed this one call, whatever the mode.
  function writable(p, approved) {
    const real = realTarget(p);
    if (approved || full) return real;
    if (mode === 'plan') throw new Refused(`This session is in ${MODE_NAME.plan} mode, so files can't be changed. Describe the change instead; the user can switch the mode to "${MODE_NAME.acceptEdits}".`, true);
    if (/(^|[\\/])\.git([\\/]|$)/.test(path.relative(cwd, real))) throw new Refused(`${p} is inside .git, which can make git run commands. Changing it needs the "${MODE_NAME.bypassPermissions}" mode.`, true);
    if (!roots.some(r => isInside(real, r))) throw new Refused(`${p} is outside the session folder (${cwd}). In "${MODE_NAME.acceptEdits}" mode only files inside it can be changed; the user can switch the mode to "${MODE_NAME.bypassPermissions}".`, true);
    return real;
  }

  const impl = {
    Read(a) {
      const p = abs(str(a, 'file_path', 4096));
      const st = fs.statSync(p);
      if (st.isDirectory()) throw new Error(`${p} is a folder; use LS`);
      if (!st.isFile()) throw new Error(`${p} is not a regular file`);
      if (st.size > 50 * 1024 * 1024) throw new Error(`${p} is ${st.size} bytes, too large to read; search it with Grep`);
      if (st.size > MAX_READ_BYTES && a.offset == null && a.limit == null) throw new Error(`${p} is ${st.size} bytes; read it in parts with offset and limit, or search it with Grep`);
      const buf = fs.readFileSync(p);
      if (buf.subarray(0, 8000).includes(0)) throw new Error(`${p} looks like a binary file`);
      const lines = buf.toString('utf8').split('\n');
      const from = Math.max(1, Number.isInteger(a.offset) ? a.offset : 1), n = Math.min(Math.max(1, Number.isInteger(a.limit) ? a.limit : 2000), 5000);
      const part = lines.slice(from - 1, from - 1 + n);
      if (!part.length) return lines.length ? `(the file has ${lines.length} lines; nothing at line ${from})` : '(empty file)';
      const more = lines.length > from - 1 + n ? `\n... (${lines.length - (from - 1 + n)} more lines; continue with offset ${from + n})` : '';
      return clip(part.map((l, i) => `${String(from + i).padStart(6)}\t${l.length > 2000 ? l.slice(0, 2000) + '...' : l}`).join('\n'), 200000) + more;
    },
    LS(a) {
      const p = abs(a.path || '.');
      const ents = fs.readdirSync(p, { withFileTypes: true }).sort((x, y) => (y.isDirectory() - x.isDirectory()) || x.name.localeCompare(y.name));
      if (!ents.length) return '(empty folder)';
      return clip(ents.slice(0, 1000).map(e => e.name + (e.isDirectory() ? '/' : '')).join('\n') + (ents.length > 1000 ? `\n... (${ents.length - 1000} more)` : ''));
    },
    Glob(a) {
      const root = abs(a.path || '.'), re = globToRegExp(str(a, 'pattern', 1000).replace(/^\.\//, ''));
      const anyDir = !a.pattern.includes('/');
      const skip = deniedUnder(root);
      const hits = walk(root).filter(f => !skip.some(d => f.startsWith(d + '/')) && (re.test(f) || (anyDir && re.test(f.split('/').pop()))));
      if (!hits.length) return 'No files match.';
      const withTime = hits.map(f => { let t = 0; try { t = fs.statSync(path.join(root, f)).mtimeMs; } catch {} return [f, t]; }).sort((x, y) => y[1] - x[1]);
      return withTime.slice(0, 300).map(x => x[0]).join('\n') + (hits.length > 300 ? `\n... (${hits.length - 300} more; narrow the pattern)` : '');
    },
    async Grep(a) {
      const pattern = str(a, 'pattern', 2000), target = abs(a.path || '.');
      const viaRg = await ripgrep(pattern, target, a);
      if (viaRg != null) return viaRg;
      let re; try { re = new RegExp(pattern, a.ignore_case ? 'i' : ''); } catch (e) { throw new Error(`bad regular expression: ${e.message}`); }
      const only = a.glob ? globToRegExp(String(a.glob)) : null;
      const isFile = fs.statSync(target).isFile();
      const skip = isFile ? [] : deniedUnder(target);
      const files = isFile ? [''] : walk(target, { max: 8000 }).filter(f => !skip.some(d => f.startsWith(d + '/')));
      const out = [];
      for (const f of files) {
        if (only && !only.test(f) && !only.test(f.split('/').pop())) continue;
        const p = isFile ? target : path.join(target, f);
        let text; try { if (fs.statSync(p).size > MAX_READ_BYTES) continue; const b = fs.readFileSync(p); if (b.subarray(0, 4000).includes(0)) continue; text = b.toString('utf8'); } catch { continue; }
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) { out.push(`${isFile ? path.basename(target) : f}:${i + 1}:${lines[i].slice(0, 300)}`); if (out.length >= 300) break; }
        if (out.length >= 300) break;
      }
      return out.length ? out.join('\n') + (out.length >= 300 ? '\n... (more matches; narrow the search)' : '') : 'No matches.';
    },
    Write(a, approved) {
      const p = writable(abs(str(a, 'file_path', 4096)), approved);
      if (typeof a.content !== 'string') throw new Error('content is required (a string)');
      const existed = fs.existsSync(p);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, a.content);
      return `${existed ? 'Replaced' : 'Created'} ${p} (${a.content.split('\n').length} lines)`;
    },
    Edit(a, approved) {
      const p = writable(abs(str(a, 'file_path', 4096)), approved);
      if (typeof a.old_string !== 'string' || typeof a.new_string !== 'string') throw new Error('old_string and new_string are required (strings)');
      if (a.old_string === a.new_string) throw new Error('old_string and new_string are the same');
      if (a.old_string === '') {
        if (fs.existsSync(p) && fs.statSync(p).size) throw new Error('old_string is empty but the file has content; give the text to replace');
        fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, a.new_string);
        return `Created ${p}`;
      }
      const text = fs.readFileSync(p, 'utf8');
      const n = text.split(a.old_string).length - 1;
      if (!n) throw new Error('old_string was not found in the file (it must match exactly, including whitespace). Read the file again.');
      if (n > 1 && !a.replace_all) throw new Error(`old_string appears ${n} times; add surrounding lines to make it unique, or set replace_all`);
      fs.writeFileSync(p, a.replace_all ? text.split(a.old_string).join(a.new_string) : text.replace(a.old_string, () => a.new_string));
      return `Edited ${p} (${n} replacement${n > 1 ? 's' : ''})`;
    },
    Bash(a, approved, onOutput) {
      if (!shell) throw new Refused('Shell commands are not available to an agent another agent started. Say in your answer which command you wanted to run.');
      if (mode === 'plan' && !approved) throw new Refused(`Shell commands need the "${MODE_NAME.acceptEdits}" permission mode; this session is in "${MODE_NAME.plan}". Tell the user which command you wanted to run (they can run it in the terminal pane) or ask them to switch the mode.`, true);
      const command = str(a, 'command', 100000);
      const secs = Math.min(Math.max(1, Number.isInteger(a.timeout) ? a.timeout : 120), 600);
      return runShell(command, secs, onOutput);
    },
  };

  function ripgrep(pattern, target, a) {
    return new Promise(resolve => {
      const args = ['--line-number', '--no-heading', '--color', 'never', '--max-columns', '300', '--max-count', '50'];
      if (a.ignore_case) args.push('-i');
      if (a.glob) args.push('--glob', String(a.glob));
      for (const d of deniedUnder(target)) args.push('--glob', `!${d}/**`);
      args.push('-e', pattern, '--', target);
      let child;
      try { child = spawn('rg', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch { return resolve(null); }
      let out = '', err = '';
      child.on('error', () => resolve(null)); // not installed: the caller searches itself
      const stopRg = () => { try { child.kill('SIGKILL'); } catch {} };
      const rgTimer = setTimeout(stopRg, 60000);
      if (signal) signal.addEventListener('abort', stopRg, { once: true });
      child.on('close', () => { clearTimeout(rgTimer); if (signal) signal.removeEventListener('abort', stopRg); });
      child.stdout.on('data', d => { if (out.length < MAX_OUT * 2) out += d; });
      child.stderr.on('data', d => { if (err.length < 2000) err += d; });
      child.on('close', code => {
        if (code === 1 && !out) return resolve('No matches.');
        if (code > 1) return resolve(null);
        const rel = out.split('\n').map(l => (l.startsWith(target + path.sep) ? l.slice(target.length + 1) : l)).join('\n').trim();
        resolve(clip(rel) || 'No matches.');
      });
    });
  }

  // onOutput(text): what the command printed since the last call, while it runs (at most every
  // OUTPUT_MS), so the chat can show it before the result.
  function runShell(command, secs, onOutput) {
    return new Promise(resolve => {
      let fresh = '', flushT = null;
      const flush = () => { flushT = null; if (!fresh || !onOutput) return; const s = fresh; fresh = ''; try { onOutput(s); } catch {} };
      const win = process.platform === 'win32';
      const child = win
        ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${command}"`], { cwd, windowsVerbatimArguments: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        : spawn('/bin/sh', ['-c', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      // The start and the end of the output are kept; a long middle is dropped.
      let out = '', tail = '', dropped = 0, done = false, timedOut = false;
      const add = d => {
        const s = d.toString('utf8');
        if (onOutput) { fresh += s; if (fresh.length > MAX_OUT) fresh = fresh.slice(-MAX_OUT); if (!flushT) flushT = setTimeout(flush, OUTPUT_MS); }
        if (out.length < MAX_OUT / 2) { out += s; return; }
        tail += s;
        if (tail.length > MAX_OUT) { dropped += tail.length - MAX_OUT / 2; tail = tail.slice(-MAX_OUT / 2); }
      };
      const kill = () => {
        if (win) { const k = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); k.on('error', () => {}); }
        else { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } }
      };
      const timer = setTimeout(() => { timedOut = true; kill(); }, secs * 1000);
      const onAbort = () => kill();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', add); child.stderr.on('data', add);
      const end = (code, sig) => {
        if (done) return; done = true;
        clearTimeout(timer); clearTimeout(flushT); flushT = null; fresh = ''; if (signal) signal.removeEventListener('abort', onAbort);
        try { child.stdout.destroy(); child.stderr.destroy(); } catch {}
        let text = dropped ? `${out}\n... (${dropped} characters not shown) ...\n${tail}` : out + tail;
        text = text.replace(/\s+$/, '');
        const note = timedOut ? `Timed out after ${secs}s and was stopped.` : code ? `Exit code ${code}` : sig ? `Stopped by ${sig}` : '';
        resolve({ text: [text, note].filter(Boolean).join('\n') || '(no output)', isError: timedOut || !!code || !!sig });
      };
      child.on('error', e => { out += String(e.message || e); end(1, null); });
      child.on('close', end);
      // A background process the command left behind may hold the pipes open: don't wait for it.
      child.on('exit', (code, sig) => setTimeout(() => end(code, sig), 300));
    });
  }

  // As chat-completions `tools`. Tools the mode refuses stay listed, so the model learns why a
  // call was refused and can tell the user instead of working around it.
  const specs = () => DEFS.map(d => ({ type: 'function', function: { name: d.name, description: d.description, parameters: d.parameters } }));

  /**
   * Run one tool call. Never throws: { text, isError }, with `askable: true` when the mode refused
   * a call the user could allow. `approved`: they did, so the mode's limits don't apply to it.
   */
  async function run(name, args, { approved = false, onOutput = null } = {}) {
    const fn = Object.hasOwn(impl, name) ? impl[name] : null;
    if (!fn) return { text: `Unknown tool ${name}`, isError: true };
    try {
      const r = await fn(args && typeof args === 'object' ? args : {}, approved, onOutput);
      return typeof r === 'string' ? { text: r, isError: false } : r;
    } catch (e) {
      const msg = e instanceof Refused ? e.message : e.code === 'ENOENT' ? `No such file or folder: ${e.path || ''}`.trim() : String(e.message || e);
      return { text: msg, isError: true, ...(e instanceof Refused && e.askable ? { askable: true } : {}) };
    }
  }

  return { specs, run, has: name => Object.hasOwn(impl, name), mode };
}

module.exports = { createTools, globToRegExp, walk, MODES, MODE_NAME, DEFS };
