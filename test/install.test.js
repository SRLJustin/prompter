'use strict';
// Installing command-line tools (src/server/install.js): which command a platform gets, and that
// the window can only name a tool and a method from the catalog.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createInstaller, TOOLS } = require('../src/server/install');
const { createRouter } = require('../src/server/routes');
const { createStore } = require('../src/server/store');
const { createProviders } = require('../src/server/providers');

/** An installer for a made-up computer: `have` is the programs on its PATH. */
function fake(platform, have, o = {}) {
  return createInstaller({
    platform, env: { ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', SystemRoot: 'C:\\Windows' },
    which: name => (have.includes(name) ? (platform === 'win32' ? `C:\\bin\\${name}.exe` : `/usr/bin/${name}`) : null),
    exec: async (file, args) => (args[0] === 'prefix' ? (o.npmPrefix || '/home/u/.npm-global') + '\n' : 'v1.2.3\n'),
    writable: dir => !String(dir).startsWith('/usr'), exists: () => false,
  });
}

test('each platform gets the vendor installer or its own package manager', async () => {
  const linux = fake('linux', ['curl', 'bash', 'npm', 'apt-get']);
  assert.strictEqual((await linux.state('claude')).methods[0].command, 'curl -fsSL https://claude.ai/install.sh | bash');
  assert.deepStrictEqual((await linux.state('claude')).methods.map(m => m.id), ['native', 'npm']);
  assert.strictEqual((await linux.state('codex')).methods[0].command, 'npm install -g @openai/codex');
  assert.strictEqual((await linux.state('gh')).methods[0].command, 'sudo apt-get install -y gh');
  assert.strictEqual((await linux.state('gh')).methods[0].sudo, true);
  assert.strictEqual((await linux.state('ollama')).methods[0].command, 'curl -fsSL https://ollama.com/install.sh | sh');

  const mac = fake('darwin', ['curl', 'bash', 'brew']);
  assert.deepStrictEqual((await mac.state('claude')).methods.map(m => m.id), ['native', 'brew']);
  assert.strictEqual((await mac.state('codex')).methods[0].command, 'brew install --cask codex');
  assert.strictEqual((await mac.state('git')).methods[0].id, 'xcode');

  const win = fake('win32', ['winget']);
  assert.strictEqual((await win.state('claude')).methods[0].command, 'irm https://claude.ai/install.ps1 | iex');
  assert.strictEqual((await win.state('git')).methods[0].command, 'winget install --id Git.Git -e --source winget');
  assert.deepStrictEqual((await win.state('gh')).methods.map(m => m.id), ['winget']);
});

test('a tool that is there offers nothing to install; a provider\'s own detect result wins', async () => {
  const i = fake('linux', ['git', 'npm']);
  const git = await i.state('git');
  assert.strictEqual(git.installed, true);
  assert.strictEqual(git.version, 'v1.2.3');
  assert.deepStrictEqual(git.methods, []);
  const codex = await i.state('codex', { installed: true, path: '/opt/codex', version: '9' });
  assert.deepStrictEqual([codex.installed, codex.path, codex.methods.length], [true, '/opt/codex', 0]);
  assert.strictEqual(await i.state('nope'), null);
});

test('npm installs go to ~/.local when npm\'s own folder needs root', async () => {
  const i = fake('linux', ['npm'], { npmPrefix: '/usr' });
  const m = (await i.state('gemini')).methods[0];
  assert.strictEqual(m.command, 'npm install -g --prefix "$HOME/.local" @google/gemini-cli');
  assert.ok(m.note);
});

test('Windows npm installs name the launcher so PowerShell cannot select npm.ps1', async () => {
  const win = createInstaller({
    platform: 'win32',
    which: name => name === 'npm' ? 'C:\\Program Files\\nodejs\\npm.cmd' : null,
  });
  for (const [id, pkg] of Object.entries({ codex: '@openai/codex', gemini: '@google/gemini-cli', claude: '@anthropic-ai/claude-code' })) {
    const expected = `npm.cmd install -g ${pkg}`;
    const method = (await win.state(id)).methods.find(m => m.id === 'npm');
    assert.strictEqual(method.command, expected);
    const term = await win.terminal(id, 'npm');
    assert.strictEqual(term.display, expected);
    assert.ok(term.command.args.at(-1).startsWith(expected + '; '));
  }
  const exe = await fake('win32', ['npm']).terminal('codex');
  assert.strictEqual(exe.display, 'npm.exe install -g @openai/codex');
});

test('without npm the answer is Node.js first, or a link when nothing can install it', async () => {
  const st = await fake('linux', ['apt-get']).state('codex');
  assert.deepStrictEqual([st.methods.length, st.needs && st.needs.id], [0, 'node']);
  const bare = await fake('linux', []).state('codex');
  assert.deepStrictEqual([bare.methods.length, bare.needs], [0, null]);
  assert.match(bare.url, /^https:\/\//);
  await assert.rejects(fake('linux', []).terminal('codex'), /can't be installed automatically/);
});

test('the terminal runs the catalog command through sh or PowerShell', async () => {
  const sh = await fake('linux', ['curl', 'bash']).terminal('claude');
  assert.strictEqual(sh.command.file, '/bin/sh');
  assert.strictEqual(sh.command.args[0], '-c');
  assert.ok(sh.command.args[1].startsWith('curl -fsSL https://claude.ai/install.sh | bash && '));
  assert.strictEqual(sh.display, 'curl -fsSL https://claude.ai/install.sh | bash');
  assert.ok(!Object.keys(sh.env).some(k => k.startsWith('PROMPTER_')));
  const ps = await fake('win32', ['winget']).terminal('gh', 'winget');
  assert.match(ps.command.file, /powershell\.exe$/i);
  assert.ok(ps.command.args.includes('-NoProfile'));
  assert.ok(ps.command.args.at(-1).startsWith('winget install --id GitHub.cli -e --source winget; '));
  // The folder of a program found outside PATH is added for the terminal.
  assert.ok(ps.env[Object.keys(ps.env).find(k => k.toUpperCase() === 'PATH')].split(';').includes('C:\\bin'));
});

test('only tools and methods from the catalog can be run', async () => {
  const i = fake('linux', ['curl', 'bash', 'npm']);
  for (const bad of ['constructor', '__proto__', 'rm -rf /', '', null, undefined, 42, 'claude; id']) await assert.rejects(i.terminal(bad), /unknown tool/);
  await assert.rejects(i.terminal('claude', 'brew'), /unknown install method/); // brew is not on this computer
  await assert.rejects(i.terminal('claude', 'curl evil | sh'), /unknown install method/);
  assert.strictEqual(i.has('toString'), false);
});

test('every catalog command is a fixed line: https only, nothing taken from outside', () => {
  for (const [id, t] of Object.entries(TOOLS)) {
    assert.match(t.url, /^https:\/\//, id);
    assert.ok(t.methods.length, id);
    for (const m of t.methods) {
      assert.ok(m.line || m.npm, `${id}/${m.id}`);
      if (m.line) { assert.ok(!/http:\/\//.test(m.line), m.line); assert.ok(!/[\r\n'$`]/.test(m.line), m.line); }
      if (m.npm) assert.match(m.npm, /^@?[a-z0-9-]+(\/[a-z0-9-]+)?$/);
    }
  }
});

test('routes: status says how to install, /api/term starts the catalog command only', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-inst-'));
  const store = createStore(dataDir);
  const providers = createProviders({ dataDir, store });
  const started = [];
  const terms = { start(o) { started.push(o); return 'term-1'; } };
  const route = createRouter({ providers, store, runs: {}, terms, activeBySession: new Map(), dataDir, platformHooks: {}, app: { name: 'Prompter', version: 'test' }, installer: fake('linux', ['curl', 'bash', 'npm']) });
  async function call(method, url, body) {
    const req = { method, headers: {}, on(ev, fn) { if (ev === 'data' && body) fn(JSON.stringify(body)); if (ev === 'end') fn(); return this; } };
    const res = { status: 0, body: '', writeHead(code) { this.status = code; }, end(s) { this.body = s || ''; } };
    await route(req, res, new URL(url, 'http://localhost'));
    return { status: res.status, json: res.body ? JSON.parse(res.body) : null };
  }
  const all = (await call('GET', '/api/install')).json.tools;
  assert.deepStrictEqual(all.map(t => t.id), Object.keys(TOOLS));
  assert.strictEqual((await call('GET', '/api/install/ollama')).json.methods[0].id, 'native');
  assert.strictEqual((await call('GET', '/api/install/nope')).status, 404);

  const ok = await call('POST', '/api/term', { kind: 'install', tool: 'codex', command: 'rm -rf ~' });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.json.command, 'npm install -g @openai/codex');
  assert.strictEqual(started.length, 1);
  assert.strictEqual(started[0].kind, 'install');
  assert.ok(!JSON.stringify(started[0].command).includes('rm -rf'));
  assert.strictEqual((await call('POST', '/api/term', { kind: 'install', tool: 'evil' })).status, 400);
  assert.strictEqual((await call('POST', '/api/term', { kind: 'install', tool: 'codex', method: 'brew' })).status, 400);
  assert.strictEqual(started.length, 1);
});
