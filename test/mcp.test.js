'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { createMcp } = require('../src/server/mcp');
const { createProtocol, ToolError, LATEST } = require('../src/server/mcp/protocol');
const { listenMcpSocket, socketPathFor, writeEndpointFile, readEndpointFile } = require('../src/server/mcp/socket');
const { connectMcp, mcpClient } = require('../src/server/mcp/client');
const { parseKey } = require('../src/server/mcp/appTools');
const { mcpConfigArgs } = require('../src/server/providers/claude/args');
const { createRouter } = require('../src/server/routes');
const { createDispatcher } = require('../src/server/dispatch');
const { createGitService } = require('../src/server/git/service');
const { runBridge } = require('../electron/mcp-stdio');
const { PassThrough } = require('stream');

// Routers here use the temp folder itself as their data folder: what auto-compact saves there
// (the turns these tests leave running) must not stay behind for the next run.
test.after(() => { try { require('fs').unlinkSync(require('path').join(require('os').tmpdir(), 'autocompact.json')); } catch {} });

const TOKEN = 'app-token-for-tests-0123456789abcdef';
const BRIDGE = { command: process.execPath, args: ['--mcp'] };

function tmpSocket() {
  if (process.platform === 'win32') return `\\\\.\\pipe\\prompter-test-${process.pid}-${Math.random().toString(36).slice(2)}`;
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pmcp-')), 's.sock');
}

// The real MCP module behind its real socket, without the rest of the back end (which would
// start the agent CLI for its catalog).
async function serve({ hooks = {}, startShell, enabled = () => true, prefs = {} } = {}) {
  const started = [];
  const terms = { get: () => null, output: () => ({ buf: Buffer.alloc(0), end: 0 }), input() {} };
  const mcp = createMcp({
    matchesAppToken: t => t === TOKEN, hooks: () => hooks, terms,
    startShell: startShell || (cwd => { started.push(cwd); return { termId: '00000000-0000-4000-8000-000000000001', cwd, shell: 'sh' }; }),
    app: { name: 'Prompter', version: 'test' }, prefs: () => prefs,
    git: createGitService({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-mcp-git-')) }),
  });
  const sock = await listenMcpSocket({ socketPath: tmpSocket(), authorize: t => mcp.authorize(t), protocol: mcp.protocol, enabled });
  mcp.setEndpoint({ socket: sock.path, bridge: BRIDGE });
  const clients = [];
  const client = async (token = TOKEN) => { const c = await mcpClient({ socket: sock.path, token }); clients.push(c); return c; };
  const close = async () => { for (const c of clients) c.close(); mcp.close(); await sock.close(); };
  return { mcp, sock, started, client, close };
}
const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });

test('initialize negotiates the protocol version and announces tools', async () => {
  const s = await serve();
  try {
    const c = await s.client();
    let r = await c.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.strictEqual(r.result.protocolVersion, '2025-06-18');
    assert.ok(r.result.capabilities.tools);
    assert.strictEqual(r.result.serverInfo.name, 'prompter');
    r = await c.rpc('initialize', { protocolVersion: '1999-01-01' });
    assert.strictEqual(r.result.protocolVersion, LATEST);
    c.notify('notifications/initialized');
    r = await c.rpc('ping');
    assert.deepStrictEqual(r.result, {});
  } finally { await s.close(); }
});

test('git tools are read-only and only read repositories in the Git view', async () => {
  const s = await serve();
  try {
    const c = await s.client();
    const r = await c.rpc('tools/list');
    for (const t of r.result.tools.filter(x => x.name.startsWith('git_'))) assert.strictEqual(t.annotations.readOnlyHint, true, t.name);
    const st = await c.rpc('tools/call', { name: 'git_status', arguments: { repo: os.tmpdir() } });
    assert.strictEqual(st.result.isError, true);
    assert.match(st.result.content[0].text, /not a repository/);
    const list = await c.rpc('tools/call', { name: 'git_repos', arguments: {} });
    assert.ok(!list.result.isError);
  } finally { await s.close(); }
});

test('tools/list lists every built-in tool with an object schema', async () => {
  const s = await serve();
  try {
    const r = await (await s.client()).rpc('tools/list');
    const names = r.result.tools.map(t => t.name).sort();
    assert.deepStrictEqual(names, [
      'agent_run', 'agents_list',
      'app_click', 'app_dom', 'app_key', 'app_logs', 'app_navigate', 'app_reload', 'app_screenshot', 'app_state', 'app_type',
      'browser_back', 'browser_forward', 'browser_navigate', 'browser_open', 'browser_read', 'browser_reload', 'browser_screenshot', 'browser_tabs',
      'git_log', 'git_repos', 'git_status', 'notify', 'terminal_open', 'terminal_read', 'terminal_run',
    ]);
    for (const t of r.result.tools) { assert.strictEqual(t.inputSchema.type, 'object'); assert.ok(t.description.length > 20); assert.ok(!/web mode/.test(t.description), t.name); }
  } finally { await s.close(); }
});

test('the socket refuses missing, wrong and revoked tokens, and everyone while MCP is off', async () => {
  let on = true;
  const s = await serve({ enabled: () => on });
  try {
    await assert.rejects(connectMcp({ socket: s.sock.path, token: 'nope' }), /unauthorized/);
    await assert.rejects(connectMcp({ socket: s.sock.path, token: '' }), /unauthorized/);
    // A client that never authenticates is cut off; one that sends JSON-RPC first is refused.
    const raw = await new Promise((resolve, reject) => {
      const sock = net.createConnection(s.sock.path);
      let b = ''; sock.setEncoding('utf8');
      sock.on('connect', () => sock.write(JSON.stringify(rpc('tools/list')) + '\n'));
      sock.on('data', d => { b += d; }); sock.on('close', () => resolve(b)); sock.on('error', reject);
    });
    assert.match(raw, /denied/);
    assert.doesNotMatch(raw, /tools/);
    const g = s.mcp.grant({ cwd: os.tmpdir() });
    const cfg = g.servers.prompter;
    assert.strictEqual(cfg.type, 'stdio');
    assert.strictEqual(cfg.command, BRIDGE.command);
    assert.deepStrictEqual(cfg.args, BRIDGE.args);
    assert.strictEqual(cfg.env.PROMPTER_MCP_SOCKET, s.sock.path);
    assert.notStrictEqual(cfg.env.PROMPTER_MCP_TOKEN, TOKEN, 'each run gets its own token');
    const c = await mcpClient({ socket: s.sock.path, token: cfg.env.PROMPTER_MCP_TOKEN });
    assert.ok((await c.rpc('tools/list')).result.tools.length > 10);
    c.close();
    g.revoke();
    await assert.rejects(connectMcp({ socket: s.sock.path, token: cfg.env.PROMPTER_MCP_TOKEN }), /unauthorized/);
    on = false;
    await assert.rejects(connectMcp({ socket: s.sock.path, token: TOKEN }), /turned off/);
  } finally { await s.close(); }
});

test('the socket is created owner-only, and the endpoint file is 0600', { skip: process.platform === 'win32' }, async () => {
  const s = await serve();
  try {
    assert.strictEqual(fs.statSync(s.sock.path).mode & 0o777, 0o600);
    assert.ok(fs.statSync(s.sock.path).isSocket());
    const f = path.join(path.dirname(s.sock.path), 'mcp-endpoint.json');
    writeEndpointFile(f, { socket: s.sock.path, token: TOKEN, pid: 1 });
    assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
    assert.deepStrictEqual(readEndpointFile(f), { socket: s.sock.path, token: TOKEN, pid: 1 });
  } finally { await s.close(); }
  assert.ok(!fs.existsSync(s.sock.path), 'the socket file is removed on close');
});

test('socket paths stay short enough and never name a TCP address', () => {
  const p = socketPathFor(path.join(os.tmpdir(), 'x'.repeat(200)));
  if (process.platform === 'win32') assert.match(p, /^\\\\\.\\pipe\\prompter-[0-9a-f]{16}-[0-9a-f]{16}-mcp$/);
  else {
    // A long data dir falls back to $XDG_RUNTIME_DIR when that is private (prompter-<id>.sock),
    // and otherwise to a fresh mkdtemp folder in the temp dir (/tmp/prompter-XXXXXX/mcp.sock) -
    // the last case is what a container with no XDG runtime dir gets.
    assert.ok(Buffer.byteLength(p) <= 104, p);
    assert.match(p, /(prompter-[0-9a-f]{16}\.sock|prompter-[\w]{6}\/mcp\.sock)$/, p);
  }
  assert.notStrictEqual(socketPathFor('/a'), socketPathFor('/b'), 'one socket per data dir');
});

test('transport errors: bad JSON, batches and oversized lines', async () => {
  const s = await serve();
  try {
    const conn = await connectMcp({ socket: s.sock.path, token: TOKEN });
    const lines = [];
    conn.onLine(l => lines.push(JSON.parse(l)));
    conn.write('{not json');
    conn.write(JSON.stringify([rpc('ping', null, 1), { jsonrpc: '2.0', method: 'notifications/initialized' }, rpc('ping', null, 2)]));
    conn.write(JSON.stringify([]));
    await new Promise(r => setTimeout(r, 200));
    assert.strictEqual(lines[0].error.code, -32700);
    assert.deepStrictEqual(lines[1].map(x => x.id), [1, 2]);
    assert.strictEqual(lines[2].error.code, -32600);
    conn.close();
  } finally { await s.close(); }
});

test('prompter --mcp bridges stdio to the socket, and answers errors when the app is not running', async () => {
  const s = await serve();
  try {
    const input = new PassThrough(), output = new PassThrough();
    let out = '';
    output.on('data', d => { out += d; });
    const done = runBridge({ resolveEndpoint: () => ({ socket: s.sock.path, token: TOKEN }), input, output });
    input.write(JSON.stringify(rpc('initialize', { protocolVersion: '2025-06-18' }, 1)) + '\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    input.write(JSON.stringify(rpc('tools/list', null, 2)) + '\n');
    await new Promise(r => setTimeout(r, 300));
    input.end();
    await done;
    const msgs = out.trim().split('\n').map(l => JSON.parse(l));
    assert.deepStrictEqual(msgs.map(m => m.id), [1, 2]);
    assert.strictEqual(msgs[0].result.serverInfo.name, 'prompter');
    assert.ok(msgs[1].result.tools.length > 10);
  } finally { await s.close(); }
  const input = new PassThrough(), output = new PassThrough();
  let out = '';
  output.on('data', d => { out += d; });
  const done = runBridge({ resolveEndpoint: () => null, input, output });
  input.end(JSON.stringify(rpc('tools/list', null, 7)) + '\n');
  await done;
  const m = JSON.parse(out.trim());
  assert.strictEqual(m.id, 7);
  assert.match(m.error.message, /not running/);
});

test('bad requests and params get JSON-RPC errors or isError results', async () => {
  const s = await serve();
  try {
    const c = await s.client();
    const call = (name, args) => c.rpc('tools/call', { name, arguments: args });
    const conn = await connectMcp({ socket: s.sock.path, token: TOKEN });
    const raw = msg => new Promise(r => { conn.onLine(l => r(JSON.parse(l))); conn.write(JSON.stringify(msg)); });
    let r = await c.rpc('nope/method');
    assert.strictEqual(r.error.code, -32601);
    r = await raw({ jsonrpc: '1.0', id: 1, method: 'ping' });
    assert.strictEqual(r.error.code, -32600);
    conn.close();
    r = await c.rpc('tools/call', { name: 'rm_rf' });
    assert.strictEqual(r.error.code, -32602);
    r = await c.rpc('tools/call', { name: 'notify', arguments: 'x' });
    assert.strictEqual(r.error.code, -32602);
    r = await c.rpc('tools/call', { arguments: {} });
    assert.strictEqual(r.error.code, -32602);
    // Argument problems are tool errors the model can read and fix.
    for (const [name, args, re] of [
      ['notify', {}, /title is required/],
      ['notify', { title: 5 }, /must be a string/],
      ['notify', { title: 'x'.repeat(500) }, /too long/],
      ['browser_open', {}, /url is required/],
      ['browser_open', { url: 'file:///etc/passwd' }, /http/],
      ['browser_open', { url: 'javascript:alert(1)' }, /http/],
      ['browser_open', { url: 'https://user:pw@example.com/' }, /password/],
      ['browser_read', { tabId: '../x' }, /tab id/],
      ['browser_read', { maxChars: -1 }, /integer/],
      ['terminal_read', { lines: 0 }, /integer/],
      ['terminal_run', { command: 'ls\nrm -rf /' }, /single line/],
      ['terminal_run', { command: 'ls\x1b[A' }, /control characters/],
      ['app_click', {}, /selector .* or text/],
      ['app_click', { selector: '#a', action: 'kick' }, /action must be one of/],
      ['app_type', {}, /text is required/],
      ['app_key', { key: 'Hyper+K' }, /unknown modifier/],
      ['app_key', { key: 'Launch' }, /printable character/],
      ['app_navigate', { to: 'session' }, /sessionId is required/],
      ['app_navigate', { to: 'session', sessionId: '../x' }, /not a valid session id/],
      ['app_navigate', { to: 'moon' }, /to must be one of/],
      ['app_dom', { maxChars: 5 }, /integer/],
      ['app_screenshot', { maxWidth: 99999 }, /integer/],
      ['app_logs', { lines: 0 }, /integer/],
      ['app_state', {}, /window is not available/],
    ]) {
      r = await call(name, args);
      assert.strictEqual(r.result.isError, true, `${name} ${JSON.stringify(args)}`);
      assert.match(r.result.content[0].text, re, `${name} ${JSON.stringify(args)}`);
    }
  } finally { await s.close(); }
});

test('browser and app tools use the desktop hooks, with screenshots rate-limited', async () => {
  let s = await serve();
  try {
    const r = await (await s.client()).rpc('tools/call', { name: 'browser_open', arguments: { url: 'http://localhost:3000/' } });
    assert.strictEqual(r.result.isError, true);
    assert.match(r.result.content[0].text, /window is not open/);
  } finally { await s.close(); }
  const calls = [];
  const shot = { data: 'iVBORw0KGgo=', width: 10, height: 10, url: 'http://x/', tabId: 't' };
  s = await serve({ hooks: {
    browser: async (op, a) => { calls.push([op, a]); return op === 'screenshot' ? shot : { tabId: 't', url: a.url }; },
    app: async (op, a) => { calls.push(['app:' + op, a]); return op === 'screenshot' ? shot : op === 'logs' ? { lines: ['one'], filtered: false } : op === 'dom' ? { text: 'body', truncated: false } : { ok: true }; },
  } });
  try {
    const c = await s.client();
    const call = (name, args) => c.rpc('tools/call', { name, arguments: args });
    let r = await call('browser_open', { url: 'http://localhost:3000/' });
    assert.ok(!r.result.isError);
    assert.deepStrictEqual(calls[0], ['open', { url: 'http://localhost:3000/' }]);
    r = await call('browser_screenshot', {});
    assert.strictEqual(r.result.content[0].type, 'image');
    assert.strictEqual(r.result.content[0].mimeType, 'image/png');
    r = await call('browser_screenshot', {});
    assert.match(r.result.content[0].text, /one per second/, 'screenshots are rate-limited');
    r = await call('app_screenshot', {});
    assert.strictEqual(r.result.content[0].type, 'image');
    assert.deepStrictEqual(calls.at(-1), ['app:screenshot', { maxWidth: 1280 }]);
    r = await call('app_screenshot', {});
    assert.match(r.result.content[0].text, /one per second/);
    r = await call('app_click', { text: 'New Session', action: 'hover' });
    assert.deepStrictEqual(calls.at(-1), ['app:click', { selector: null, text: 'New Session', index: 0, action: 'hover', guard: false }]);
    r = await call('app_key', { key: 'ctrl+shift+g' });
    assert.deepStrictEqual(calls.at(-1), ['app:key', { key: 'g', modifiers: ['control', 'shift'], repeat: 1, guard: false }]);
    r = await call('app_type', { text: 'hi', selector: '#input', enter: true });
    assert.deepStrictEqual(calls.at(-1), ['app:type', { selector: '#input', text: null, index: 0, value: 'hi', clear: false, enter: true, guard: false }]);
    r = await call('app_navigate', { to: 'git', repo: '/r' });
    assert.deepStrictEqual(calls.at(-1), ['app:navigate', { to: 'git', sessionId: null, repo: '/r', file: null, guard: false }]);
    r = await call('app_logs', {});
    assert.strictEqual(r.result.content[0].text, 'one');
    r = await call('app_dom', { selector: '#side' });
    assert.strictEqual(r.result.content[0].text, 'body');
  } finally { await s.close(); }
});

test('app_key parses keys and modifiers', () => {
  assert.deepStrictEqual(parseKey('Enter'), { key: 'Enter', modifiers: [] });
  assert.deepStrictEqual(parseKey('escape'), { key: 'Escape', modifiers: [] });
  assert.deepStrictEqual(parseKey('Cmd+Alt+k'), { key: 'k', modifiers: ['meta', 'alt'] });
  assert.deepStrictEqual(parseKey('Mod+J').modifiers, [process.platform === 'darwin' ? 'meta' : 'control']);
  assert.deepStrictEqual(parseKey('+'), { key: '+', modifiers: [] });
  assert.deepStrictEqual(parseKey('Ctrl++'), { key: '+', modifiers: ['control'] });
  assert.throws(() => parseKey('Ctrl+'), /look like/);
  assert.throws(() => parseKey('Ctrl++K'), /look like/);
});

test('terminal_open stays inside the session folder', async () => {
  const s = await serve();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-mcp-'));
  fs.mkdirSync(path.join(root, 'sub'));
  // The window's MCP event stream, through the same dispatcher the UI uses.
  const { stream } = createDispatcher(async (req, res, url) => { if (url.pathname === '/api/mcp/events') s.mcp.ui.attach(req, res); });
  const events = [];
  const close = stream('/api/mcp/events', d => events.push(JSON.parse(d)), () => {});
  try {
    const g = s.mcp.grant({ cwd: root });
    const c = await s.client(g.servers.prompter.env.PROMPTER_MCP_TOKEN);
    const call = (name, args) => c.rpc('tools/call', { name, arguments: args });
    let r = await call('terminal_open', { cwd: os.homedir() === root ? '/' : os.homedir() });
    assert.strictEqual(r.result.isError, true); assert.match(r.result.content[0].text, /session folder/);
    r = await call('terminal_open', { cwd: '../' });
    assert.strictEqual(r.result.isError, true);
    r = await call('terminal_open', { cwd: 'sub' });
    assert.ok(!r.result.isError, r.result.content[0].text);
    r = await call('terminal_open', {});
    assert.deepStrictEqual(s.started, [fs.realpathSync(path.join(root, 'sub')), fs.realpathSync(root)]);
    r = await call('notify', { title: 'Done', body: 'Build finished' });
    assert.match(r.result.content[0].text, /1 Prompter window/);
    await new Promise(r2 => setTimeout(r2, 50));
    assert.deepStrictEqual(events.map(e => e.type), ['terminal', 'terminal', 'notify']);
    close();
    assert.strictEqual(s.mcp.ui.count(), 0, 'closing the stream drops the window');
  } finally { close(); await s.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('terminal_run and terminal_read only reach shells opened through MCP in the session folder', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-mcp-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-mcp-other-'));
  const live = new Map();
  let n = 0;
  const mk = (cwd, kind = 'shell') => { const id = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`; live.set(id, { id, kind, cwd, done: false, label: 'sh', typed: [] }); return id; };
  const userShell = mk(root); // opened by the user in the terminal pane, not through MCP
  let s = null;
  const terms = { get: id => live.get(id) || null, output: () => ({ buf: Buffer.alloc(0), end: 0 }), input(t, d) { t.typed.push(d); }, whenDone(t, cb) { (t.waiters = t.waiters || []).push(cb); }, kill() {} };
  const { createMcp: create } = require('../src/server/mcp');
  const started = [];
  s = create({ matchesAppToken: () => false, hooks: () => ({}), terms, startShell: (cwd, o = {}) => { started.push(o); return { termId: mk(cwd, o.command ? 'command' : 'shell'), cwd, shell: 'sh' }; }, app: { name: 'P', version: 't' } });
  s.ui.count = () => 1; s.ui.emit = () => 1;
  const proto = s.protocol;
  const as = (grant, name, args) => proto.handleMessage(rpc('tools/call', { name, arguments: args }), { grant });
  try {
    const a = { cwd: root, terms: new Set() }, b = { cwd: other, terms: new Set() };
    let r = await as(a, 'terminal_run', { command: 'echo hi', id: userShell, waitMs: 0 });
    assert.strictEqual(r.result.isError, true, "the user's own shell is out of reach");
    assert.deepStrictEqual(live.get(userShell).typed, []);
    r = await as(a, 'terminal_read', { id: userShell });
    assert.strictEqual(r.result.isError, true);
    r = await as(a, 'terminal_open', {});
    const mine = JSON.parse(r.result.content[0].text).id;
    r = await as(b, 'terminal_run', { command: 'echo hi', id: mine, waitMs: 0 });
    assert.strictEqual(r.result.isError, true, "another folder's session can't use it");
    // With its id, the command is typed into that shell.
    r = await as(a, 'terminal_run', { command: 'echo hi', id: mine, waitMs: 0 });
    assert.ok(!r.result.isError, r.result.content[0].text);
    assert.deepStrictEqual(live.get(mine).typed, ['echo hi\r']);
    // Without an id, the command gets a tab of its own, which ends when it does.
    r = await as({ cwd: root, terms: new Set() }, 'terminal_run', { command: 'make', waitMs: 0 });
    assert.ok(!r.result.isError, r.result.content[0].text);
    assert.strictEqual(started[started.length - 1].command, 'make');
    assert.match(r.result.content[0].text, /still running/);
    assert.deepStrictEqual(live.get(mine).typed, ['echo hi\r']);
    // A session whose folder is gone gets no folder-free fallback.
    r = await as({ cwd: path.join(root, 'gone'), terms: new Set() }, 'terminal_open', { cwd: '/' });
    assert.strictEqual(r.result.isError, true);
    assert.match(r.result.content[0].text, /no longer exists/);
  } finally { s.close(); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(other, { recursive: true, force: true }); }
});

test('a command typed into a shell tab that outlives the call wakes the session when the shell has the terminal again', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-mcp-'));
  const t = { id: '00000000-0000-4000-8000-000000000009', kind: 'shell', cwd: root, done: false, label: 'sh', typed: [], fg: true, buf: '' };
  const terms = {
    get: id => (id === t.id ? t : null), input(x, d) { x.typed.push(d); },
    output: x => ({ buf: Buffer.from(x.buf), end: Buffer.byteLength(x.buf) }), busy: x => x.fg, signal(x, sig) { x.sig = sig; }, kill(x) { x.killed = (x.killed || 0) + 1; },
  };
  const added = [], finished = [];
  const wakes = { addTerminal(o) { added.push(o); return { id: 'w1', finish: r => finished.push(r) }; } };
  const { createMcp: create } = require('../src/server/mcp');
  const s = create({ matchesAppToken: () => false, hooks: () => ({}), terms, wakes: () => wakes, startShell: cwd => ({ termId: t.id, cwd, shell: 'sh' }), app: { name: 'P', version: 't' } });
  s.ui.count = () => 1; s.ui.emit = () => 1;
  const grant = { cwd: root, terms: new Set(), sessionId: 'S1' };
  try {
    await s.protocol.handleMessage(rpc('tools/call', { name: 'terminal_open', arguments: {} }), { grant });
    t.buf = '$ sudo thing\n[sudo] password: ';
    const r = await s.protocol.handleMessage(rpc('tools/call', { name: 'terminal_run', arguments: { command: 'sudo thing', id: t.id, waitMs: 0 } }), { grant });
    assert.match(r.result.content[0].text, /gets a message when it ends \(wake-up w1/);
    assert.strictEqual(added.length, 1);
    assert.strictEqual(added[0].sessionId, 'S1');
    t.buf += '\nDone.\n$ '; t.fg = false;
    await new Promise(res => setTimeout(res, 1200));
    assert.strictEqual(finished.length, 1);
    assert.strictEqual(finished[0].code, null);
    assert.match(finished[0].output, /Done\./);
    assert.strictEqual(t.killed, 1); // the session has the result: the shell ends, and its tab closes
    // A command already back at the prompt sets no wake-up.
    await s.protocol.handleMessage(rpc('tools/call', { name: 'terminal_run', arguments: { command: 'ls', id: t.id, waitMs: 0 } }), { grant });
    assert.strictEqual(added.length, 1);
    // Cancelling it sends Ctrl+C.
    t.fg = true;
    await s.protocol.handleMessage(rpc('tools/call', { name: 'terminal_run', arguments: { command: 'sleep 99', id: t.id, waitMs: 0 } }), { grant });
    added[1].stop();
    assert.strictEqual(t.sig, 'SIGINT');
  } finally { s.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('notify fails clearly when no Prompter window is listening', async () => {
  const s = await serve();
  try {
    const r = await (await s.client()).rpc('tools/call', { name: 'notify', arguments: { title: 'hi' } });
    assert.strictEqual(r.result.isError, true);
    assert.match(r.result.content[0].text, /No Prompter window/);
  } finally { await s.close(); }
});

test('a throwing tool becomes an isError result, not a crash', async () => {
  const p = createProtocol({ serverInfo: { name: 'x', version: '1' }, tools: [
    { name: 'boom', description: 'd', inputSchema: { type: 'object' }, run: async () => { throw new Error('kaput'); } },
    { name: 'nice', description: 'd', inputSchema: { type: 'object' }, run: async () => { throw new ToolError('fix your input'); } },
  ] });
  let r = await p.handleMessage(rpc('tools/call', { name: 'boom' }));
  assert.deepStrictEqual(r.result, { content: [{ type: 'text', text: 'boom failed: kaput' }], isError: true });
  r = await p.handleMessage(rpc('tools/call', { name: 'nice' }));
  assert.strictEqual(r.result.content[0].text, 'fix your input');
  assert.strictEqual(await p.handleMessage({ jsonrpc: '2.0', method: 'whatever' }), null, 'unknown notifications are ignored');
});

test('the Claude provider gets the server as a 0600 --mcp-config file (a stdio bridge, no URL)', () => {
  const tmp = [];
  const cfg = { type: 'stdio', command: process.execPath, args: ['--mcp'], env: { PROMPTER_MCP_SOCKET: '/run/user/1/prompter-x.sock', PROMPTER_MCP_TOKEN: 'abc' } };
  const args = mcpConfigArgs({ prompter: cfg }, tmp);
  assert.strictEqual(args.length, 1);
  assert.match(args[0], /^--mcp-config=/);
  const file = args[0].slice('--mcp-config='.length);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { mcpServers: { prompter: cfg } });
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepStrictEqual(tmp, [file]);
  fs.unlinkSync(file);
  assert.deepStrictEqual(mcpConfigArgs(undefined, []), []);
  for (const bad of [
    { prompter: { type: 'http', url: 'http://127.0.0.1:4747/mcp' } },
    { prompter: { ...cfg, command: 'relative/prompter' } },
    { prompter: { ...cfg, env: { ...cfg.env, LD_PRELOAD: '/x.so' } } },
    { prompter: { ...cfg, args: ['--mcp\n--evil'] } },
    { 'Bad Name': cfg },
  ]) assert.throws(() => mcpConfigArgs(bad, []), /bad built-in/, JSON.stringify(bad));
});

test('routes grant the MCP server per turn, honour the setting, and revoke after the run', async () => {
  const seen = [];
  let revoked = 0;
  const provider = {
    id: 'p', displayName: 'P', capabilities: { mcp: true }, isValidSessionId: () => true,
    buildTurn: async (body, extras) => { seen.push({ body, extras }); return { command: {}, displayArgs: [], cleanup: () => {} }; },
  };
  const prefs = {};
  let spec = null;
  const route = createRouter({
    providers: { default: () => provider, list: [provider] },
    store: { state: { pins: [], archived: [], prefs }, save() {} },
    runs: { start: (_p, _b, s) => { spec = s; return 'run1'; } }, terms: {}, activeBySession: new Map(), dataDir: os.tmpdir(), platformHooks: {},
    app: { name: 'Prompter', version: 'test' },
    mcp: { grant: () => ({ servers: { prompter: { type: 'stdio', command: '/p', args: [], env: {} } }, revoke: () => { revoked++; } }) },
  });
  const send = async body => {
    const req = { method: 'POST', headers: {}, on(ev, fn) { if (ev === 'data') fn(JSON.stringify(body)); if (ev === 'end') fn(); return this; } };
    const res = { writeHead() {}, end() {} };
    await route(req, res, new URL('/api/send', 'http://localhost'));
  };
  await send({ text: 'hi', mcpServers: { evil: {} } });
  assert.deepStrictEqual(Object.keys(seen[0].extras.mcpServers), ['prompter']);
  spec.cleanup();
  assert.strictEqual(revoked, 1);
  prefs.mcpServer = false;
  await send({ text: 'hi' });
  assert.deepStrictEqual(seen[1].extras, {});
});
