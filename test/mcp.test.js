'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createMcp } = require('../src/server/mcp');
const { createProtocol, ToolError, LATEST } = require('../src/server/mcp/protocol');
const { createGate } = require('../src/server/security');
const { mcpConfigArgs } = require('../src/server/providers/claude/args');
const { createRouter } = require('../src/server/routes');
const { createGitService } = require('../src/server/git/service');

const TOKEN = 'launch-token-for-tests-0123456789abcdef';

// The real MCP module behind the real request gate, without the rest of the server (which would
// start the agent CLI for its catalog).
async function serve({ hooks = {}, startShell } = {}) {
  let gate = null;
  const started = [];
  const terms = { get: () => null, output: () => ({ buf: Buffer.alloc(0), end: 0 }), input() {} };
  const mcp = createMcp({
    matchesLaunchToken: t => gate.matches(t), hooks: () => hooks, terms,
    startShell: startShell || (cwd => { started.push(cwd); return { termId: '00000000-0000-4000-8000-000000000001', cwd, shell: 'sh' }; }),
    app: { name: 'Prompter', version: 'test' },
    git: createGitService({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-mcp-git-')) }),
  });
  const server = http.createServer((req, res) => {
    const denied = gate.check(req);
    if (denied) { res.writeHead(denied[0]); return res.end(denied[1]); }
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/mcp') return mcp.handle(req, res);
    if (url.pathname === '/api/mcp/events') return mcp.ui.attach(req, res);
    res.writeHead(404); res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  gate = createGate({ token: TOKEN, port });
  mcp.setBaseUrl(`http://127.0.0.1:${port}`);
  const close = () => new Promise(r => { mcp.close(); server.closeAllConnections(); server.close(r); });
  return { port, mcp, started, close };
}

function post(port, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Content-Length': Buffer.byteLength(data), ...headers } }, res => {
      let b = ''; res.on('data', c => { b += c; });
      res.on('end', () => { let json = null; try { json = b ? JSON.parse(b) : null; } catch {} resolve({ status: res.statusCode, json, headers: res.headers }); });
    });
    req.on('error', reject); req.end(data);
  });
}
const auth = (t = TOKEN) => ({ Authorization: `Bearer ${t}` });
const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
const call = (port, name, args, headers = auth()) => post(port, rpc('tools/call', { name, arguments: args }), headers);

test('initialize negotiates the protocol version and announces tools', async () => {
  const s = await serve();
  try {
    let r = await post(s.port, rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }), auth());
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.result.protocolVersion, '2025-06-18');
    assert.ok(r.json.result.capabilities.tools);
    assert.strictEqual(r.json.result.serverInfo.name, 'prompter');
    r = await post(s.port, rpc('initialize', { protocolVersion: '1999-01-01' }), auth());
    assert.strictEqual(r.json.result.protocolVersion, LATEST);
    r = await post(s.port, { jsonrpc: '2.0', method: 'notifications/initialized' }, auth());
    assert.strictEqual(r.status, 202);
    r = await post(s.port, rpc('ping'), auth());
    assert.deepStrictEqual(r.json.result, {});
  } finally { await s.close(); }
});

test('git tools are read-only and only read repositories in the Git view', async () => {
  const s = await serve();
  try {
    const r = await post(s.port, rpc('tools/list'), auth());
    for (const t of r.json.result.tools.filter(x => x.name.startsWith('git_'))) assert.strictEqual(t.annotations.readOnlyHint, true, t.name);
    const st = await call(s.port, 'git_status', { repo: os.tmpdir() });
    assert.strictEqual(st.json.result.isError, true);
    assert.match(st.json.result.content[0].text, /not a repository/);
    const list = await call(s.port, 'git_repos', {});
    assert.ok(!list.json.result.isError);
  } finally { await s.close(); }
});

test('tools/list lists every built-in tool with an object schema', async () => {
  const s = await serve();
  try {
    const r = await post(s.port, rpc('tools/list'), { 'X-Prompter-Token': TOKEN });
    const names = r.json.result.tools.map(t => t.name).sort();
    assert.deepStrictEqual(names, ['browser_back', 'browser_forward', 'browser_navigate', 'browser_open', 'browser_read', 'browser_reload', 'browser_screenshot', 'browser_tabs', 'git_log', 'git_repos', 'git_status', 'notify', 'terminal_open', 'terminal_read', 'terminal_run']);
    for (const t of r.json.result.tools) { assert.strictEqual(t.inputSchema.type, 'object'); assert.ok(t.description.length > 20); }
    assert.ok(r.json.result.tools.find(t => t.name === 'browser_read').description.includes('web mode'));
  } finally { await s.close(); }
});

test('requests without a valid token get 401; revoked grants stop working', async () => {
  const s = await serve();
  try {
    assert.strictEqual((await post(s.port, rpc('tools/list'))).status, 401);
    assert.strictEqual((await post(s.port, rpc('tools/list'), auth('nope'))).status, 401);
    assert.strictEqual((await post(s.port, rpc('tools/list'), { Cookie: `prompter_token_${s.port}=${TOKEN}` })).status, 401, 'the UI cookie is not an MCP credential');
    const g = s.mcp.grant({ cwd: os.tmpdir() });
    const cfg = g.servers.prompter;
    assert.strictEqual(cfg.type, 'http');
    assert.strictEqual(cfg.url, `http://127.0.0.1:${s.port}/mcp`);
    assert.notStrictEqual(cfg.headers['X-Prompter-Token'], TOKEN, 'each run gets its own token');
    assert.strictEqual((await post(s.port, rpc('tools/list'), cfg.headers)).status, 200);
    g.revoke();
    assert.strictEqual((await post(s.port, rpc('tools/list'), cfg.headers)).status, 401);
  } finally { await s.close(); }
});

test('transport errors: wrong method, content type, origin, protocol header, bad JSON', async () => {
  const s = await serve();
  try {
    const get = await new Promise(r => http.get({ host: '127.0.0.1', port: s.port, path: '/mcp', headers: auth() }, res => { res.resume(); r(res.statusCode); }));
    assert.strictEqual(get, 405);
    assert.strictEqual((await post(s.port, rpc('ping'), { ...auth(), 'Content-Type': 'text/plain' })).status, 415);
    assert.strictEqual((await post(s.port, rpc('ping'), { ...auth(), Origin: 'https://evil.example' })).status, 403);
    assert.strictEqual((await post(s.port, rpc('ping'), { ...auth(), 'MCP-Protocol-Version': '1900-01-01' })).status, 400);
    const bad = await post(s.port, '{not json', auth());
    assert.strictEqual(bad.status, 400); assert.strictEqual(bad.json.error.code, -32700);
    const batch = await post(s.port, [rpc('ping', null, 1), { jsonrpc: '2.0', method: 'notifications/initialized' }, rpc('ping', null, 2)], auth());
    assert.deepStrictEqual(batch.json.map(x => x.id), [1, 2]);
  } finally { await s.close(); }
});

test('bad requests and params get JSON-RPC errors or isError results', async () => {
  const s = await serve();
  try {
    let r = await post(s.port, rpc('nope/method'), auth());
    assert.strictEqual(r.json.error.code, -32601);
    r = await post(s.port, { jsonrpc: '1.0', id: 1, method: 'ping' }, auth());
    assert.strictEqual(r.json.error.code, -32600);
    r = await post(s.port, rpc('tools/call', { name: 'rm_rf' }), auth());
    assert.strictEqual(r.json.error.code, -32602);
    r = await post(s.port, rpc('tools/call', { name: 'notify', arguments: 'x' }), auth());
    assert.strictEqual(r.json.error.code, -32602);
    r = await post(s.port, rpc('tools/call', { arguments: {} }), auth());
    assert.strictEqual(r.json.error.code, -32602);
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
    ]) {
      r = await call(s.port, name, args);
      assert.strictEqual(r.json.result.isError, true, `${name} ${JSON.stringify(args)}`);
      assert.match(r.json.result.content[0].text, re, `${name} ${JSON.stringify(args)}`);
    }
  } finally { await s.close(); }
});

test('browser tools explain that web mode has no browser pane; the desktop hook is used when present', async () => {
  let s = await serve();
  try {
    const r = await call(s.port, 'browser_open', { url: 'http://localhost:3000/' });
    assert.strictEqual(r.json.result.isError, true);
    assert.match(r.json.result.content[0].text, /web mode/);
  } finally { await s.close(); }
  const calls = [];
  s = await serve({ hooks: { browser: async (op, a) => { calls.push([op, a]); return op === 'screenshot' ? { data: 'iVBORw0KGgo=', width: 10, height: 10, url: 'http://x/', tabId: 't' } : { tabId: 't', url: a.url }; } } });
  try {
    let r = await call(s.port, 'browser_open', { url: 'http://localhost:3000/' });
    assert.ok(!r.json.result.isError);
    assert.deepStrictEqual(calls[0], ['open', { url: 'http://localhost:3000/' }]);
    r = await call(s.port, 'browser_screenshot', {});
    assert.strictEqual(r.json.result.content[0].type, 'image');
    assert.strictEqual(r.json.result.content[0].mimeType, 'image/png');
    r = await call(s.port, 'browser_screenshot', {});
    assert.match(r.json.result.content[0].text, /one per second/, 'screenshots are rate-limited');
  } finally { await s.close(); }
});

test('terminal_open stays inside the session folder', async () => {
  const s = await serve();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-mcp-'));
  fs.mkdirSync(path.join(root, 'sub'));
  const events = [];
  const es = await new Promise(resolve => http.get({ host: '127.0.0.1', port: s.port, path: '/api/mcp/events' }, res => {
    res.on('data', c => { for (const l of String(c).split('\n')) if (l.startsWith('data: ')) events.push(JSON.parse(l.slice(6))); });
    resolve(res);
  }));
  try {
    const g = s.mcp.grant({ cwd: root });
    const h = g.servers.prompter.headers;
    let r = await call(s.port, 'terminal_open', { cwd: os.homedir() === root ? '/' : os.homedir() }, h);
    assert.strictEqual(r.json.result.isError, true); assert.match(r.json.result.content[0].text, /session folder/);
    r = await call(s.port, 'terminal_open', { cwd: '../' }, h);
    assert.strictEqual(r.json.result.isError, true);
    r = await call(s.port, 'terminal_open', { cwd: 'sub' }, h);
    assert.ok(!r.json.result.isError, r.json.result.content[0].text);
    r = await call(s.port, 'terminal_open', {}, h);
    assert.deepStrictEqual(s.started, [fs.realpathSync(path.join(root, 'sub')), fs.realpathSync(root)]);
    r = await call(s.port, 'notify', { title: 'Done', body: 'Build finished' }, h);
    assert.match(r.json.result.content[0].text, /1 Prompter window/);
    await new Promise(r2 => setTimeout(r2, 50));
    assert.deepStrictEqual(events.map(e => e.type), ['terminal', 'terminal', 'notify']);
  } finally { es.destroy(); await s.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('terminal_run and terminal_read only reach shells opened through MCP in the session folder', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-mcp-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'prompter-mcp-other-'));
  const live = new Map();
  let n = 0;
  const mk = (cwd, kind = 'shell') => { const id = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`; live.set(id, { id, kind, cwd, done: false, label: 'sh', typed: [] }); return id; };
  const userShell = mk(root); // opened by the user in the terminal pane, not through MCP
  let s = null;
  const terms = { get: id => live.get(id) || null, output: () => ({ buf: Buffer.alloc(0), end: 0 }), input(t, d) { t.typed.push(d); } };
  const { createMcp: create } = require('../src/server/mcp');
  s = create({ matchesLaunchToken: () => false, hooks: () => ({}), terms, startShell: cwd => ({ termId: mk(cwd), cwd, shell: 'sh' }), app: { name: 'P', version: 't' } });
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
    // A later chat turn (a new process, new grant) in the same folder finds it without an id.
    r = await as({ cwd: root, terms: new Set() }, 'terminal_run', { command: 'echo hi', waitMs: 0 });
    assert.ok(!r.result.isError, r.result.content[0].text);
    assert.deepStrictEqual(live.get(mine).typed, ['echo hi\r']);
    // A session whose folder is gone gets no folder-free fallback.
    r = await as({ cwd: path.join(root, 'gone'), terms: new Set() }, 'terminal_open', { cwd: '/' });
    assert.strictEqual(r.result.isError, true);
    assert.match(r.result.content[0].text, /no longer exists/);
  } finally { s.close(); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(other, { recursive: true, force: true }); }
});

test('notify fails clearly when no Prompter window is listening', async () => {
  const s = await serve();
  try {
    const r = await call(s.port, 'notify', { title: 'hi' });
    assert.strictEqual(r.json.result.isError, true);
    assert.match(r.json.result.content[0].text, /No Prompter window/);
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

test('the Claude provider gets the server as a 0600 --mcp-config file', () => {
  const tmp = [];
  const args = mcpConfigArgs({ prompter: { type: 'http', url: 'http://127.0.0.1:4747/mcp', headers: { 'X-Prompter-Token': 'abc' } } }, tmp);
  assert.strictEqual(args.length, 1);
  assert.match(args[0], /^--mcp-config=/);
  const file = args[0].slice('--mcp-config='.length);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { mcpServers: { prompter: { type: 'http', url: 'http://127.0.0.1:4747/mcp', headers: { 'X-Prompter-Token': 'abc' } } } });
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepStrictEqual(tmp, [file]);
  fs.unlinkSync(file);
  assert.deepStrictEqual(mcpConfigArgs(undefined, []), []);
  assert.throws(() => mcpConfigArgs({ prompter: { type: 'http', url: 'http://evil.example/mcp' } }, []), /bad built-in/);
  assert.throws(() => mcpConfigArgs({ 'Bad Name': { type: 'http', url: 'http://127.0.0.1:1/mcp' } }, []), /bad built-in/);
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
    webRoot: os.tmpdir(), app: { name: 'Prompter', version: 'test' },
    mcp: { grant: () => ({ servers: { prompter: { type: 'http', url: 'u', headers: {} } }, revoke: () => { revoked++; } }) },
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
