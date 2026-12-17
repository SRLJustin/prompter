'use strict';
// Installing the command-line tools Prompter drives: the agent CLIs (Claude Code, Codex CLI,
// Gemini CLI), local model servers (Ollama, LM Studio) and what the Git view and npm installs
// need (Git, GitHub CLI, Node.js).
//
// Rules:
//  - Every command comes from the catalog below: the vendor's own documented installer, or the
//    system's package manager (Homebrew, winget, apt, dnf, pacman, zypper, npm). The window names
//    a tool and a method by id and never sends a command line.
//  - An install runs in a terminal the user watches, as the user. Nothing is run with
//    administrator rights unasked: where a package manager needs them the command says `sudo`
//    and the terminal asks for the password.
//  - Prompter only starts the installer. It downloads nothing itself and never touches what the
//    installed tool stores (sign-in stays inside each CLI).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { findOnPath, fallbackDirs } = require('./providers/bin');
const { cleanEnv } = require('./providers/cli');

// Linux package managers, in the order they are tried. `sudo` is part of the shown command.
const PKG = {
  apt: { bin: 'apt-get', label: 'apt', line: p => `sudo apt-get install -y ${p}` },
  dnf: { bin: 'dnf', label: 'dnf', line: p => `sudo dnf install -y ${p}` },
  pacman: { bin: 'pacman', label: 'pacman', line: p => `sudo pacman -S --needed ${p}` },
  zypper: { bin: 'zypper', label: 'zypper', line: p => `sudo zypper install -y ${p}` },
};
const UNIX = ['linux', 'darwin'];
const winget = id => ({ id: 'winget', label: 'winget', os: ['win32'], needs: ['winget'], line: `winget install --id ${id} -e --source winget` });
const brew = (pkg, o = {}) => ({ id: 'brew', label: 'Homebrew', os: o.cask ? ['darwin'] : UNIX, needs: ['brew'], line: `brew install ${o.cask ? '--cask ' : ''}${pkg}${o.then ? ' && ' + o.then : ''}` });
const npm = pkg => ({ id: 'npm', label: 'npm', needs: ['npm'], npm: pkg });
/** One method per Linux package manager that has the package: { apt: 'git', ... }. */
const linuxPkgs = names => Object.entries(names).map(([k, pkgs]) => ({ id: k, label: PKG[k].label, os: ['linux'], needs: [PKG[k].bin], line: PKG[k].line(pkgs), sudo: true }));

/**
 * @typedef {Object} Method
 * @property {string} id          Unique among the methods one platform can offer.
 * @property {string} label       Who installs it: "Anthropic's installer", "Homebrew", "npm".
 * @property {string[]} [os]      Platforms it is for; absent = all.
 * @property {string[]} [needs]   Programs that must be there (curl, brew, npm...).
 * @property {string} [line]      The command, as typed in a shell (sh, or PowerShell on Windows).
 * @property {string} [npm]       An npm package installed globally instead of `line`.
 * @property {boolean} [sudo]     Asks for the administrator password.
 * @property {string} [done]      Printed when the command succeeds, when that does not mean "installed".
 */
/**
 * @typedef {Object} Tool
 * @property {string} label
 * @property {string} bin         Command looked up to tell whether it is installed.
 * @property {string} [what]      One line: what Prompter uses it for (tools that are not providers).
 * @property {string} url         Where to get it by hand.
 * @property {string[]} [dirs]    More folders to look in (see extraDirs).
 * @property {boolean} [version]  `<bin> --version` is safe to run and its first line is shown.
 * @property {string} [after]     What to do once it is installed, shown after a successful install.
 * @property {Method[]} methods   Tried in this order; the first one this computer can run is the default.
 */
/** @type {Object<string, Tool>} */
const TOOLS = {
  claude: {
    label: 'Claude Code', bin: 'claude', url: 'https://docs.claude.com/en/docs/claude-code/setup',
    methods: [
      { id: 'native', label: "Anthropic's installer", os: UNIX, needs: ['curl', 'bash'], line: 'curl -fsSL https://claude.ai/install.sh | bash' },
      { id: 'native', label: "Anthropic's installer", os: ['win32'], line: 'irm https://claude.ai/install.ps1 | iex' },
      brew('claude-code', { cask: true }),
      winget('Anthropic.ClaudeCode'),
      npm('@anthropic-ai/claude-code'),
    ],
  },
  codex: {
    label: 'Codex CLI', bin: 'codex', url: 'https://developers.openai.com/codex/cli',
    methods: [npm('@openai/codex'), brew('codex', { cask: true })],
  },
  gemini: {
    label: 'Gemini CLI', bin: 'gemini', url: 'https://github.com/google-gemini/gemini-cli#readme',
    after: 'Open a new Gemini session in the Terminal view to sign in.',
    methods: [npm('@google/gemini-cli'), brew('gemini-cli')],
  },
  ollama: {
    label: 'Ollama', bin: 'ollama', url: 'https://ollama.com/download', dirs: ['ollama'], version: true,
    after: 'Then download a model, for example `ollama pull qwen3`.',
    methods: [
      { id: 'native', label: "Ollama's installer", os: ['linux'], needs: ['curl'], line: 'curl -fsSL https://ollama.com/install.sh | sh', sudo: true },
      brew('ollama', { then: 'brew services start ollama' }),
      winget('Ollama.Ollama'),
    ],
  },
  lmstudio: {
    label: 'LM Studio', bin: 'lms', url: 'https://lmstudio.ai/download', dirs: ['lmstudio'],
    after: 'Open LM Studio, download a model and start its local server (Developer tab).',
    methods: [brew('lm-studio', { cask: true }), winget('ElementLabs.LMStudio')],
  },
  git: {
    label: 'Git', bin: 'git', what: 'The Git view, and commits made by sessions.', url: 'https://git-scm.com/downloads', dirs: ['git'], version: true,
    methods: [
      winget('Git.Git'),
      { id: 'xcode', label: "Apple's command line tools", os: ['darwin'], line: 'xcode-select --install', done: 'Finish the installation in the window that opened.' },
      brew('git'),
      ...linuxPkgs({ apt: 'git', dnf: 'git', pacman: 'git', zypper: 'git' }),
    ],
  },
  gh: {
    label: 'GitHub CLI', bin: 'gh', what: 'GitHub sign-in, pull requests and Actions in the Git view.', url: 'https://cli.github.com/', dirs: ['gh'], version: true,
    after: 'Sign in to GitHub from the Git view.',
    methods: [winget('GitHub.cli'), brew('gh'), ...linuxPkgs({ apt: 'gh', dnf: 'gh', pacman: 'github-cli', zypper: 'gh' })],
  },
  node: {
    label: 'Node.js', bin: 'node', what: 'npm, which installs Codex CLI and Gemini CLI.', url: 'https://nodejs.org/en/download', dirs: ['node'], version: true,
    methods: [winget('OpenJS.NodeJS.LTS'), brew('node'), ...linuxPkgs({ apt: 'nodejs npm', dnf: 'nodejs npm', pacman: 'nodejs npm' })],
  },
};

/**
 * Where an installer puts a tool when that folder is not on Prompter's PATH. On Windows a running
 * program keeps the PATH it started with, so a tool installed a moment ago is only found here.
 */
function extraDirs(key, { platform, env }) {
  if (key === 'lmstudio') return [path.join(os.homedir(), '.lmstudio', 'bin')];
  if (platform !== 'win32') return [];
  const pf = env.ProgramFiles || 'C:\\Program Files', local = env.LOCALAPPDATA || '';
  const j = (...p) => path.win32.join(...p);
  return {
    node: [j(pf, 'nodejs')],
    npm: [j(pf, 'nodejs')],
    git: [j(pf, 'Git', 'cmd')],
    gh: [j(pf, 'GitHub CLI')],
    ollama: local ? [j(local, 'Programs', 'Ollama')] : [],
    winget: local ? [j(local, 'Microsoft', 'WindowsApps')] : [],
  }[key] || [];
}
/** Desktop apps with no command on PATH until they have been opened once: where the app itself is. */
function appPaths(key, { platform, env }) {
  if (key !== 'lmstudio') return [];
  if (platform === 'darwin') return ['/Applications/LM Studio.app', path.join(os.homedir(), 'Applications', 'LM Studio.app')];
  if (platform === 'win32' && env.LOCALAPPDATA) return [path.win32.join(env.LOCALAPPDATA, 'Programs', 'LM Studio', 'LM Studio.exe')];
  return [];
}

/**
 * @param {Object} [o]              Everything is injectable for tests.
 * @param {string} [o.platform]
 * @param {Object} [o.env]
 * @param {(name:string, dirs:string[]) => string|null} [o.which]  Full path of a program, or null.
 * @param {(file:string, args:string[]) => Promise<string|null>} [o.exec]  stdout of a short command, or null.
 * @param {(dir:string) => boolean} [o.writable]
 * @param {(p:string) => boolean} [o.exists]
 */
function createInstaller(o = {}) {
  const platform = o.platform || process.platform;
  const env = o.env || process.env;
  const IS_WIN = platform === 'win32';
  const which = o.which || ((name, dirs) => findOnPath(name, dirs) || aliasOnPath(name, dirs));
  const exec = o.exec || ((file, args) => new Promise(res => {
    try { execFile(file, args, { timeout: 8000, windowsHide: true, env: cleanEnv() }, (err, stdout) => res(err ? null : String(stdout || ''))); } catch { res(null); }
  }));
  const writable = o.writable || (dir => { try { fs.accessSync(dir, fs.constants.W_OK); return true; } catch { return false; } });

  // winget is an "app execution alias": a link some Node versions cannot stat as a file.
  function aliasOnPath(name, dirs) {
    if (!IS_WIN) return null;
    for (const d of dirs) { const p = path.win32.join(d, name + '.exe'); try { fs.lstatSync(p); return p; } catch {} }
    return null;
  }
  const exists = o.exists || (p => fs.existsSync(p));
  const find = (name, key = name) => which(name, [...fallbackDirs(), ...extraDirs(key, { platform, env })]) || appPaths(key, { platform, env }).find(exists) || null;
  const UNIX_HOME_PREFIX = '"$HOME/.local"';

  // A system-wide Node keeps npm's global folder where only root can write, and `npm install -g`
  // fails there. Those installs go to ~/.local instead (its bin folder is one Prompter looks in).
  let prefixCache = null; // { npm, at, ok }
  async function npmNeedsUserPrefix(npmPath) {
    if (IS_WIN) return false; // %APPDATA%\npm is the user's own
    if (prefixCache && prefixCache.npm === npmPath && Date.now() - prefixCache.at < 60000) return !prefixCache.ok;
    const out = await exec(npmPath, ['prefix', '-g']);
    const prefix = out && out.trim().split('\n').pop().trim();
    let ok = true; // unknown: let npm say so itself
    if (prefix && path.isAbsolute(prefix)) {
      const lib = path.join(prefix, 'lib', 'node_modules');
      ok = writable(fs.existsSync(lib) ? lib : prefix) && writable(fs.existsSync(path.join(prefix, 'bin')) ? path.join(prefix, 'bin') : prefix);
    }
    prefixCache = { npm: npmPath, at: Date.now(), ok };
    return !ok;
  }

  /** The methods this computer can run for a tool, default first: [{ id, label, command, sudo, note }]. */
  async function methodsFor(id) {
    const tool = TOOLS[id], out = [];
    for (const m of tool.methods) {
      if (m.os && !m.os.includes(platform)) continue;
      if (out.some(x => x.id === m.id)) continue;
      const needs = (m.needs || []).map(n => find(n));
      if (needs.some(p => !p)) continue;
      let command = m.line, note = null;
      if (m.npm) {
        const [npmPath] = needs;
        // Bare npm can select npm.ps1 in PowerShell even when scripts are disabled.
        const ext = path.win32.extname(npmPath).toLowerCase();
        const launcher = IS_WIN ? 'npm' + (['.exe', '.bat', '.com'].includes(ext) ? ext : '.cmd') : 'npm';
        const userPrefix = await npmNeedsUserPrefix(npmPath);
        command = `${launcher} install -g ${userPrefix ? `--prefix ${UNIX_HOME_PREFIX} ` : ''}${m.npm}`;
        if (userPrefix) note = "npm's own folder needs administrator rights on this computer, so this installs into ~/.local instead.";
      }
      out.push({ id: m.id, label: m.label, command, sudo: !!m.sudo, note, done: m.done || null, dirs: [...new Set(needs.map(p => (IS_WIN ? path.win32 : path.posix).dirname(p)))] });
    }
    return out;
  }

  /**
   * What the window shows for one tool.
   * @param {string} id
   * @param {{ installed?:boolean, path?:string, version?:string }} [known]  A provider's own detect() result, which wins.
   */
  async function state(id, known = null) {
    const tool = TOOLS[id];
    if (!tool) return null;
    const out = { id, label: tool.label, what: tool.what || null, url: tool.url, after: tool.after || null, installed: false, path: null, version: null, methods: [], needs: null };
    if (known) Object.assign(out, { installed: !!known.installed, path: known.path || null, version: known.version || null });
    else {
      const p = find(tool.bin, id);
      out.installed = !!p; out.path = p;
      // Only real programs are run for a version; a Windows .cmd shim needs a shell.
      if (p && tool.version && !/\.(cmd|bat)$/i.test(p)) { const v = await exec(p, ['--version']); out.version = v ? v.trim().split('\n')[0].slice(0, 80) : null; }
    }
    if (out.installed) return out;
    out.methods = (await methodsFor(id)).map(({ id: mid, label, command, sudo, note }) => ({ id: mid, label, command, sudo, note }));
    // Nothing to run it with, but npm would do: say that Node.js comes first.
    if (!out.methods.length && id !== 'node' && tool.methods.some(m => m.npm) && !find('npm')) {
      const node = await methodsFor('node');
      if (node.length) out.needs = { id: 'node', label: TOOLS.node.label };
    }
    return out;
  }

  /** Every tool in the catalog (Settings > Command-line tools). */
  const all = () => Promise.all(Object.keys(TOOLS).map(id => state(id)));

  /**
   * The terminal that installs a tool: { command: { file, args }, env, cwd, display, label }.
   * Throws when the tool or method is unknown or can't run here.
   */
  async function terminal(id, methodId) {
    if (typeof id !== 'string' || !Object.hasOwn(TOOLS, id)) throw new Error('unknown tool');
    const methods = await methodsFor(id);
    const m = methodId == null || methodId === '' ? methods[0] : methods.find(x => x.id === methodId);
    if (!m) throw new Error(methods.length ? 'unknown install method' : `${TOOLS[id].label} can't be installed automatically on this computer. Get it from ${TOOLS[id].url}`);
    const done = m.done || `${TOOLS[id].label} is installed.`;
    // The programs the command needs may be in a folder that is not on PATH (found in a known
    // install location instead): the terminal gets those folders too.
    const tenv = cleanEnv({ TERM: 'xterm-256color', COLORTERM: 'truecolor' });
    const pathKey = Object.keys(tenv).find(k => k.toUpperCase() === 'PATH') || 'PATH';
    const sep = IS_WIN ? ';' : ':';
    const have = String(tenv[pathKey] || '').split(sep);
    const add = m.dirs.filter(d => !have.includes(d));
    if (add.length) tenv[pathKey] = [...have.filter(Boolean), ...add].join(sep);
    let command;
    if (IS_WIN) {
      const ps = find('pwsh') || path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      // $LASTEXITCODE is only set by programs; a failing PowerShell command sets $? instead.
      command = { file: ps, args: ['-NoLogo', '-NoProfile', '-Command', `${m.command}; $ok = $? -and -not $LASTEXITCODE; if ($ok) { Write-Host ''; Write-Host '${done}' } else { exit 1 }`] };
    } else {
      command = { file: '/bin/sh', args: ['-c', `${m.command} && printf '\\n%s\\n' '${done}'`] };
    }
    return { command, env: tenv, cwd: os.homedir(), display: m.command, label: `Install ${TOOLS[id].label}`, method: m.id };
  }

  return { has: id => typeof id === 'string' && Object.hasOwn(TOOLS, id), state, all, terminal, methodsFor };
}

module.exports = { createInstaller, TOOLS };
