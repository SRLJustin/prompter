'use strict';
// Language servers for the Code view: code completion, go to definition, find usages, rename,
// diagnostics and the rest come from the same servers other editors use (Language Server
// Protocol over the server's stdin/stdout). Prompter does not bundle any: it starts the ones
// found on this computer, looked for in the project's node_modules/.bin, Prompter's own
// <data dir>/lsp (where the ones npm has can be installed from Settings) and PATH. A command can
// also be set per server (prefs.codeLsp).
//
// One process per open editor session; the window talks JSON-RPC to it through
// /api/code/lsp/open (messages from the server) and /api/code/lsp/send (messages to it).
// A language server runs code of the project it analyses (build scripts, plugins), which is the
// trust a session's agent already has in that folder.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { childEnv } = require('../git/run');
const { which } = require('./service');

// languages: the editor's language ids. commands: tried in order, the first one found runs.
// npm: packages `npm install` puts in <data dir>/lsp to provide it.
const SERVERS = [
  { id: 'typescript', name: 'TypeScript and JavaScript', languages: ['typescript', 'javascript'], commands: [['typescript-language-server', '--stdio']], npm: ['typescript-language-server', 'typescript@5'] }, // TypeScript 5: later majors ship no tsserver.js, which this server drives
  { id: 'python', name: 'Python', languages: ['python'], commands: [['basedpyright-langserver', '--stdio'], ['pyright-langserver', '--stdio'], ['pylsp'], ['ruff', 'server']], npm: ['pyright'] },
  { id: 'go', name: 'Go', languages: ['go'], commands: [['gopls']], hint: 'go install golang.org/x/tools/gopls@latest' },
  { id: 'rust', name: 'Rust', languages: ['rust'], commands: [['rust-analyzer']], hint: 'rustup component add rust-analyzer' },
  { id: 'clangd', name: 'C, C++ and Objective-C', languages: ['c', 'cpp', 'objective-c'], commands: [['clangd', '--background-index']], hint: 'comes with Xcode and LLVM' },
  { id: 'swift', name: 'Swift', languages: ['swift'], commands: [['sourcekit-lsp']], hint: 'comes with Xcode and the Swift toolchain' },
  { id: 'java', name: 'Java', languages: ['java'], commands: [['jdtls']], hint: 'brew install jdtls' },
  { id: 'kotlin', name: 'Kotlin', languages: ['kotlin'], commands: [['kotlin-lsp', '--stdio'], ['kotlin-language-server']], hint: 'brew install JetBrains/utils/kotlin-lsp' },
  { id: 'csharp', name: 'C#', languages: ['csharp'], commands: [['csharp-ls'], ['OmniSharp', '-lsp']], hint: 'dotnet tool install --global csharp-ls' },
  { id: 'ruby', name: 'Ruby', languages: ['ruby'], commands: [['ruby-lsp'], ['solargraph', 'stdio']], hint: 'gem install ruby-lsp' },
  { id: 'php', name: 'PHP', languages: ['php'], commands: [['intelephense', '--stdio'], ['phpactor', 'language-server']], npm: ['intelephense'] },
  { id: 'lua', name: 'Lua', languages: ['lua'], commands: [['lua-language-server']], hint: 'brew install lua-language-server' },
  { id: 'bash', name: 'Shell script', languages: ['shell'], commands: [['bash-language-server', 'start']], npm: ['bash-language-server'] },
  { id: 'yaml', name: 'YAML', languages: ['yaml'], commands: [['yaml-language-server', '--stdio']], npm: ['yaml-language-server'] },
  { id: 'dart', name: 'Dart', languages: ['dart'], commands: [['dart', 'language-server']], hint: 'comes with the Dart SDK' },
  { id: 'zig', name: 'Zig', languages: ['zig'], commands: [['zls']], hint: 'brew install zls' },
  { id: 'elixir', name: 'Elixir', languages: ['elixir'], commands: [['expert'], ['elixir-ls']], hint: 'brew install elixir-ls' },
  { id: 'terraform', name: 'Terraform', languages: ['hcl'], commands: [['terraform-ls', 'serve']], hint: 'brew install hashicorp/tap/terraform-ls' },
  { id: 'docker', name: 'Dockerfile', languages: ['dockerfile'], commands: [['docker-langserver', '--stdio']], npm: ['dockerfile-language-server-nodejs'] },
];
const MAX_MESSAGE = 64 * 1024 * 1024;

/** Split a command line into argv, honouring quotes (the per-server command in prefs). */
function splitCommand(s) {
  const out = []; let cur = '', q = null, any = false;
  for (const ch of String(s || '')) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; any = true; continue; }
    if (/\s/.test(ch)) { if (cur || any) out.push(cur); cur = ''; any = false; continue; }
    cur += ch;
  }
  if (cur || any) out.push(cur);
  return out;
}

/**
 * Reads LSP frames ("Content-Length: n\r\n\r\n" + n bytes of JSON) from a byte stream.
 * push(chunk) calls onMessage(object) for every complete message.
 */
function frameReader(onMessage, onError = () => {}) {
  let buf = Buffer.alloc(0);
  return function push(chunk) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      const head = buf.indexOf('\r\n\r\n');
      if (head < 0) { if (buf.length > 65536) { onError(new Error('no header')); buf = Buffer.alloc(0); } return; }
      const m = /content-length:\s*(\d+)/i.exec(buf.toString('ascii', 0, head));
      if (!m) { buf = buf.subarray(head + 4); continue; }
      const len = Number(m[1]);
      if (len > MAX_MESSAGE) { onError(new Error('message too large')); buf = Buffer.alloc(0); return; }
      if (buf.length < head + 4 + len) return;
      const body = buf.toString('utf8', head + 4, head + 4 + len);
      buf = buf.subarray(head + 4 + len);
      try { onMessage(JSON.parse(body)); } catch (e) { onError(e); }
    }
  };
}
function frame(msg) { const body = Buffer.from(JSON.stringify(msg), 'utf8'); return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]); }

/**
 * @param {Object} o
 * @param {string} o.dataDir
 * @param {() => object} [o.prefs]  prefs.codeLsp: { [serverId]: { command?: string, off?: boolean } }
 */
function createLsp({ dataDir, prefs = () => ({}) }) {
  const ownDir = path.join(dataDir, 'lsp');
  const ownBin = path.join(ownDir, 'node_modules', '.bin');
  const sessions = new Map(); // sid -> { child, id, root }
  const conf = id => ((prefs() || {}).codeLsp || {})[id] || {};
  const binIn = (dir, name) => {
    for (const ext of process.platform === 'win32' ? ['.cmd', '.exe', ''] : ['']) { const f = path.join(dir, name + ext); try { if (fs.statSync(f).isFile()) return f; } catch {} }
    return null;
  };

  /** The command that would start a server for this project: { file, args, from } or null. */
  function resolve(def, root) {
    const c = conf(def.id);
    if (c.command) {
      const [cmd, ...args] = splitCommand(c.command);
      const file = cmd && (path.isAbsolute(cmd) ? (fs.existsSync(cmd) ? cmd : null) : which(cmd));
      return file ? { file, args, from: 'settings' } : null;
    }
    for (const [cmd, ...args] of def.commands) {
      const local = root ? binIn(path.join(root, 'node_modules', '.bin'), cmd) : null;
      if (local) return { file: local, args, from: 'project' };
      const own = binIn(ownBin, cmd);
      if (own) return { file: own, args, from: 'prompter' };
      const onPath = which(cmd);
      if (onPath) return { file: onPath, args, from: 'path' };
    }
    return null;
  }

  /** Every known server and whether it can run here. */
  function servers(root) {
    return SERVERS.map(def => {
      const r = conf(def.id).off ? null : resolve(def, root || null);
      return {
        id: def.id, name: def.name, languages: def.languages, off: !!conf(def.id).off, command: conf(def.id).command || '',
        found: r ? r.file : null, from: r ? r.from : null, args: r ? r.args : [],
        installable: !!def.npm, hint: def.hint || (def.npm ? `npm install -g ${def.npm.join(' ')}` : ''),
        running: [...sessions.values()].filter(s => s.id === def.id).length,
      };
    });
  }

  /**
   * Start a server for a project. onEvent gets { sid, server, command } first, then { msg } for
   * every message of the server and { exit, code, stderr } when it ends. Returns { sid, close() }.
   */
  function open(root, id, onEvent) {
    const def = SERVERS.find(s => s.id === id);
    if (!def) throw Object.assign(new Error('unknown language server'), { status: 404 });
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw Object.assign(new Error('root must be absolute'), { status: 400 });
    if (conf(id).off) throw Object.assign(new Error(`${def.name}: turned off in Settings`), { status: 409 });
    const cmd = resolve(def, root);
    if (!cmd) throw Object.assign(new Error(`${def.name}: no language server found (${def.commands.map(c => c[0]).join(', ')})`), { status: 404 });
    const sid = crypto.randomBytes(9).toString('base64url');
    // A .cmd shim (npm on Windows) needs the shell; its path and arguments are ours, not user text.
    const viaShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd.file);
    const child = spawn(viaShell ? `"${cmd.file}"` : cmd.file, cmd.args, { cwd: root, env: childEnv(), windowsHide: true, shell: viaShell, stdio: ['pipe', 'pipe', 'pipe'] });
    const s = { child, id, root, closed: false };
    sessions.set(sid, s);
    let stderr = '';
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); });
    child.stdout.on('data', frameReader(msg => { if (!s.closed) onEvent({ msg }); }));
    child.stdin.on('error', () => {});
    const ended = (code, error) => { if (!sessions.has(sid)) return; sessions.delete(sid); if (!s.closed) onEvent({ exit: true, code, error: error || null, stderr: stderr.trim().slice(-1500) }); };
    child.on('error', e => ended(null, e.message));
    child.on('close', code => ended(code));
    // typescript-language-server needs a TypeScript to run: the project's own, else the one next to
    // the server (Prompter installs both together), named in its initialization options.
    let init = null;
    if (def.id === 'typescript' && !fs.existsSync(path.join(root, 'node_modules', 'typescript', 'lib', 'tsserver.js'))) {
      let real = cmd.file; try { real = fs.realpathSync(cmd.file); } catch {}
      for (const base of [path.dirname(cmd.file), path.dirname(real)]) {
        for (let d = base, i = 0; i < 6; i++, d = path.dirname(d)) {
          const lib = path.join(d, path.basename(d) === 'node_modules' ? '' : 'node_modules', 'typescript', 'lib');
          if (fs.existsSync(path.join(lib, 'tsserver.js'))) { init = { tsserver: { path: path.join(lib, 'tsserver.js') } }; break; }
        }
        if (init) break;
      }
    }
    onEvent({ sid, server: def.id, name: def.name, command: [cmd.file, ...cmd.args].join(' '), from: cmd.from, init });
    return {
      sid,
      close() {
        if (s.closed) return; s.closed = true; sessions.delete(sid);
        // Ask politely (shutdown, exit), then make sure it is gone.
        try { child.stdin.write(frame({ jsonrpc: '2.0', id: 'prompter-shutdown', method: 'shutdown' })); child.stdin.write(frame({ jsonrpc: '2.0', method: 'exit' })); child.stdin.end(); } catch {}
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1500); t.unref();
      },
    };
  }
  /** Messages for a server, written in the order given. */
  function send(sid, msgs) {
    const s = sessions.get(String(sid));
    if (!s) throw Object.assign(new Error('that language server is not running'), { status: 404 });
    if (!Array.isArray(msgs) || msgs.some(m => !m || typeof m !== 'object' || m.jsonrpc !== '2.0')) throw Object.assign(new Error('msgs must be JSON-RPC 2.0 messages'), { status: 400 });
    for (const m of msgs) s.child.stdin.write(frame(m));
    return { ok: true };
  }

  /** npm install a server's packages into <data dir>/lsp. */
  function install(id) {
    const def = SERVERS.find(s => s.id === id);
    if (!def || !def.npm) return Promise.reject(Object.assign(new Error('this language server is not installed through npm'), { status: 400 }));
    const npm = which('npm');
    if (!npm) return Promise.reject(Object.assign(new Error('npm was not found on PATH (install Node.js)'), { status: 501 }));
    fs.mkdirSync(ownDir, { recursive: true });
    const pj = path.join(ownDir, 'package.json');
    if (!fs.existsSync(pj)) fs.writeFileSync(pj, JSON.stringify({ name: 'prompter-language-servers', private: true, description: 'Language servers installed by Prompter for its Code view' }, null, 2));
    return new Promise((resolve, reject) => {
      const viaShell = process.platform === 'win32';
      execFile(viaShell ? `"${npm}"` : npm, ['install', '--no-audit', '--no-fund', '--loglevel=error', ...def.npm], { cwd: ownDir, env: childEnv(), windowsHide: true, shell: viaShell, timeout: 600000, maxBuffer: 8 * 1024 * 1024 }, (err, _out, stderr) => {
        if (err) return reject(Object.assign(new Error(`npm install failed: ${String(stderr || err.message).trim().split('\n').slice(-3).join(' ')}`.slice(0, 600)), { status: 500 }));
        resolve({ ok: true, id, dir: ownDir });
      });
    });
  }

  function closeAll() { for (const s of sessions.values()) { s.closed = true; try { s.child.kill(); } catch {} } sessions.clear(); }
  return { servers, open, send, install, closeAll, running: () => sessions.size, _resolve: resolve };
}

module.exports = { createLsp, SERVERS, frameReader, frame, splitCommand };
