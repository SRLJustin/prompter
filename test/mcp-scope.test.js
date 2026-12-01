'use strict';
// Who may use which built-in MCP tool (app_* input tools vs per-run grants), the socket's auth
// and folder rules, the stdio bridge's shutdown, and the MCP command shown in Settings.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const { createMcp, describeBridgeCommand, quoteArg } = require('../src/server/mcp');
const { listenMcpSocket, socketPathFor } = require('../src/server/mcp/socket');
const { mcpClient } = require('../src/server/mcp/client');
const { createDispatcher } = require('../src/server/dispatch');
const { createRouter } = require('../src/server/routes');
const { runBridge } = require('../electron/mcp-stdio');
const { mcpShimText } = require('../electron/squirrel');

const TOKEN = 'app-token-for-scope-tests-0123456789';
const BRIDGE = { command: process.execPath, args: ['--mcp'] };
const unix = process.platform !== 'win32';

function tmpSocket() {
  if (!unix) return `\\\\.\\pipe\\prompter-scope-${process.pid}-${Math.random().toString(36).slice(2)}`;
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pscope-')), 's.sock');
}

async function serve({ prefs = {}, appDelayMs = 0 } = {}) {
  const calls = [];
  const hooks = {
    app: async (op, a) => {
      calls.push([op, a]);
      if (appDelayMs) await new Promise(r => setTimeout(r, appDelayMs));
      if (op === 'screenshot') return { data: 'iVBORw0KGgo=', width: 1, height: 1 };
      if (op === 'dom') return { text: 'body', truncated: false };
      if (op === 'logs') return { lines: [], filtered: false };
      return { ok: true };
    },
  };
  const terms = { get: () => null, output: () => ({ buf: Buffer.alloc(0), end: 0 }), input() {} };
  const mcp = createMcp({
    matchesAppToken: t => t === TOKEN, hooks: () => hooks, terms, prefs: () => prefs,
    startShell: cwd => ({ termId: '00000000-0000-4000-8000-000000000001', cwd, shell: 'sh' }),
    app: { name: 'Prompter', version: 'test' },
  });
  const sock = await listenMcpSocket({ socketPath: tmpSocket(), authorize: t => mcp.authorize(t), protocol: mcp.protocol });
  mcp.setEndpoint({ socket: sock.path, bridge: BRIDGE });
  // The window's event stream, to see the toast each input action sends.
  const events = [];
  const { stream } = createDispatcher(async (req, res, url) => { if (url.pathname === '/api/mcp/events') mcp.ui.attach(req, res); });
  const stopEvents = stream('/api/mcp/events', d => events.push(JSON.parse(d)), () => {});
  const clients = [];
  const client = async token => { const c = await mcpClient({ socket: sock.path, token }); clients.push(c); return c; };
  const grantClient = async () => client(mcp.grant({ cwd: os.tmpdir() }).servers.prompter.env.PROMPTER_MCP_TOKEN);
  const close = async () => { stopEvents(); for (const c of clients) c.close(); mcp.close(); await sock.close(); };
  return { mcp, sock, calls, events, client, grantClient, close };
}
const callOf = c => (name, args = {}) => c.rpc('tools/call', { name, arguments: args });

const INPUT = [
  ['app_click', { selector: '#newBtn' }],
  ['app_type', { text: 'hi', selector: '#input' }],
  ['app_key', { key: 'Enter' }],
  ['app_navigate', { to: 'settings' }],
  ['app_reload', {}],
];

test('per-run grants get the read-only app tools but not the input tools', async () => {
  const s = await serve();
  try {
    const call = callOf(await s.grantClient());
    for (const [name, args] of INPUT) {
      const r = await call(name, args);
      assert.strictEqual(r.result.isError, true, name);
      assert.match(r.result.content[0].text, /only available to MCP clients you connect with `prompter --mcp`/, name);
    }
    assert.deepStrictEqual(s.calls, [], 'nothing reached the window');
    for (const name of ['app_state', 'app_logs', 'app_screenshot']) assert.ok(!(await call(name)).result.isError, name);
    // app_dom works, but asks the window to leave terminal contents out.
    assert.ok(!(await call('app_dom', { selector: '#side' })).result.isError);
    assert.deepStrictEqual(s.calls.at(-1), ['dom', { selector: '#side', maxChars: 20000, includeHidden: false, redact: true }]);
    await new Promise(r => setTimeout(r, 50));
    assert.deepStrictEqual(s.events, [], 'read-only tools send no notice');
  } finally { await s.close(); }
});

test('the app token gets every input tool, unguarded, and each action shows a notice', async () => {
  const s = await serve();
  try {
    const call = callOf(await s.client(TOKEN));
    for (const [name, args] of INPUT) {
      const r = await call(name, args);
      assert.ok(!r.result.isError, `${name}: ${r.result.content[0].text}`);
      assert.strictEqual(s.calls.at(-1)[1].guard, false, name);
    }
    await call('app_dom', {});
    assert.strictEqual(s.calls.at(-1)[1].redact, false, 'the app token reads terminals');
    await new Promise(r => setTimeout(r, 50));
    const notices = s.events.filter(e => e.type === 'agent-input').map(e => e.text);
    assert.strictEqual(notices.length, INPUT.length);
    assert.match(notices[0], /^An agent clicked #newBtn/);
    assert.match(notices[1], /^An agent typed 2 characters into #input/);
    assert.match(notices[2], /^An agent pressed Enter/);
    assert.match(notices[4], /reloading/);
  } finally { await s.close(); }
});

test('with the window-control pref on, grants get the input tools, guarded against terminals', async () => {
  const prefs = { agentWindowControl: true };
  const s = await serve({ prefs });
  try {
    const call = callOf(await s.grantClient());
    for (const [name, args] of INPUT) {
      const r = await call(name, args);
      assert.ok(!r.result.isError, name);
      assert.strictEqual(s.calls.at(-1)[1].guard, true, name);
    }
    // Turning it off again applies to the next call, not only to new runs.
    prefs.agentWindowControl = false;
    assert.strictEqual((await call('app_key', { key: 'Enter' })).result.isError, true);
  } finally { await s.close(); }
});

test('a refused client is dropped: tokens after a denial are never read', async () => {
  const s = await serve();
  try {
    // A wrong token and then the right one, in one chunk: one denial, no second try.
    const raw = await new Promise((resolve, reject) => {
      const sock = net.createConnection(s.sock.path);
      let b = ''; sock.setEncoding('utf8');
      sock.on('connect', () => sock.write(`{"prompter-auth":"wrong"}\n{"prompter-auth":"${TOKEN}"}\n{"jsonrpc":"2.0","id":1,"method":"ping"}\n`));
      sock.on('data', d => { b += d; }); sock.on('close', () => resolve(b)); sock.on('error', reject);
    });
    const lines = raw.trim().split('\n').map(l => JSON.parse(l));
    assert.deepStrictEqual(lines, [{ 'prompter-auth': 'denied', error: 'unauthorized' }]);
  } finally { await s.close(); }
});

test('the socket lives in a private 0700 folder, tightened if left open', { skip: !unix }, async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-'));
  const p = socketPathFor(data);
  assert.strictEqual(p, path.join(data, 'run', 'mcp.sock'));
  const s = await listenMcpSocket({ socketPath: p, authorize: () => null, protocol: { handleMessage: async () => null } });
  try {
    assert.strictEqual(fs.statSync(path.dirname(p)).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(p).mode & 0o777, 0o600);
  } finally { await s.close(); }
  // A folder we own but left open is tightened; the process umask is never touched.
  fs.chmodSync(path.dirname(p), 0o755);
  const before = process.umask();
  const s2 = await listenMcpSocket({ socketPath: p, authorize: () => null, protocol: { handleMessage: async () => null } });
  assert.strictEqual(process.umask(), before);
  assert.strictEqual(fs.statSync(path.dirname(p)).mode & 0o777, 0o700);
  await s2.close();
});

test('the stdio bridge answers requests still in flight when stdin ends', async () => {
  const s = await serve({ appDelayMs: 400 });
  try {
    const input = new PassThrough(), output = new PassThrough();
    let out = '';
    output.on('data', d => { out += d; });
    const done = runBridge({ resolveEndpoint: () => ({ socket: s.sock.path, token: TOKEN }), input, output });
    input.end(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'app_state', arguments: {} } }) + '\n');
    await done;
    const m = JSON.parse(out.trim());
    assert.strictEqual(m.id, 9);
    assert.ok(m.result && !m.result.isError, out);
  } finally { await s.close(); }
});

test('the stdio bridge gives up waiting after its drain timeout', async () => {
  const s = await serve({ appDelayMs: 2000 });
  try {
    const input = new PassThrough(), output = new PassThrough();
    const logs = [];
    const t0 = Date.now();
    const done = runBridge({ resolveEndpoint: () => ({ socket: s.sock.path, token: TOKEN }), input, output, drainTimeoutMs: 200, log: m => logs.push(m) });
    input.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'app_state', arguments: {} } }) + '\n');
    await done;
    assert.ok(Date.now() - t0 < 1500);
    assert.match(logs.join('\n'), /1 request\(s\) unanswered/);
  } finally { await s.close(); }
});

test('Settings gets the MCP status and a ready-to-paste command', async () => {
  assert.strictEqual(quoteArg('/opt/Prompter/prompter', 'linux'), '/opt/Prompter/prompter');
  assert.strictEqual(quoteArg('/home/a b/x', 'linux'), "'/home/a b/x'");
  assert.strictEqual(quoteArg("it's", 'linux'), "'it'\\''s'");
  assert.strictEqual(quoteArg('C:\\Users\\A B\\Prompter.exe', 'win32'), '"C:\\Users\\A B\\Prompter.exe"');
  let d = describeBridgeCommand({ command: '/home/u/.local/opt/Prompter/prompter', args: ['--no-sandbox', '--mcp'] }, 'linux');
  assert.strictEqual(d.line, '/home/u/.local/opt/Prompter/prompter --no-sandbox --mcp');
  assert.strictEqual(d.claudeAdd, 'claude mcp add --scope user prompter -- /home/u/.local/opt/Prompter/prompter --no-sandbox --mcp');
  d = describeBridgeCommand({ command: 'C:\\Users\\A B\\AppData\\Local\\Prompter\\prompter-mcp.cmd', args: [] }, 'win32');
  assert.strictEqual(d.line, 'cmd /c "C:\\Users\\A B\\AppData\\Local\\Prompter\\prompter-mcp.cmd"', 'a .cmd shim runs through cmd /c');

  const prefs = { mcpServer: true };
  let status = { state: 'failed', error: 'EACCES', socket: null, bridge: BRIDGE, command: null };
  const route = createRouter({
    providers: { default: () => ({ id: 'p', capabilities: { mcp: true } }), list: [] },
    store: { state: { pins: [], archived: [], prefs }, save() {} },
    runs: {}, terms: {}, activeBySession: new Map(), dataDir: os.tmpdir(), platformHooks: {},
    app: { name: 'Prompter', version: 'test' }, mcpStatus: () => status,
    mcp: { grant: () => { throw new Error('MCP socket not listening yet'); } },
  });
  const { request } = createDispatcher(route);
  let r = JSON.parse((await request('GET', '/api/mcp/info')).body);
  assert.strictEqual(r.state, 'failed');
  assert.strictEqual(r.error, 'EACCES');
  assert.strictEqual(r.command.stable, false);
  status = { state: 'listening', error: null, socket: '/s', bridge: BRIDGE, command: { command: 'C:\\P\\prompter-mcp.cmd', args: [], stable: true } };
  r = JSON.parse((await request('GET', '/api/mcp/info')).body);
  assert.strictEqual(r.command.stable, true);
  assert.match(r.command.line, /prompter-mcp\.cmd/);
  // The window-control pref is saved like the others.
  r = await request('POST', '/api/prefs', { agentWindowControl: true });
  assert.strictEqual(JSON.parse(r.body).agentWindowControl, true);
});

test('the Windows MCP shim runs the current app-x.y.z exe with --mcp and passes the exit code on', () => {
  const text = mcpShimText('C:\\Users\\u\\AppData\\Local\\Prompter\\app-1.2.3\\Prompter.exe');
  assert.match(text, /^@echo off\r\n/);
  assert.match(text, /"%~dp0app-1\.2\.3\\Prompter\.exe" --mcp %\*\r\n/);
  assert.match(text, /exit \/b %ERRORLEVEL%/);
  assert.ok(/^[\x00-\x7f]*$/.test(text), 'plain ASCII');
});

test('the UI stream shim reconnects long-lived streams like EventSource, others stay closed', async () => {
  const vm = require('vm');
  const opened = [];
  const ctx = { window: { prompter: { stream: (p, onData, onEnd) => { const s = { p, onData, onEnd, closed: false }; opened.push(s); return () => { s.closed = true; }; } } }, setTimeout, clearTimeout, Promise };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'web', 'transport.js'), 'utf8') + '\nthis.openStream = openStream;', ctx);
  const tick = ms => new Promise(r => setTimeout(r, ms));
  // A run stream: ends CLOSED, never reopened.
  const run = ctx.openStream('/api/run/x');
  let runErr = 0; run.onerror = () => { runErr++; };
  opened[0].onEnd({ status: 500 });
  assert.strictEqual(run.readyState, 2);
  await tick(30);
  assert.strictEqual(opened.length, 1);
  assert.strictEqual(runErr, 1);
  // The MCP event stream: onerror with CONNECTING, then opened again, onopen says reconnected.
  const ev = ctx.openStream('/api/mcp/events', { reconnectMs: 10 });
  const seen = [];
  ev.onmessage = e => seen.push(e.data);
  ev.onerror = () => seen.push('error:' + ev.readyState);
  ev.onopen = e => seen.push('open:' + e.reconnected);
  await tick(0);
  opened[1].onData('a');
  opened[1].onEnd({ status: 403 });
  await tick(40);
  assert.strictEqual(opened.length, 3);
  assert.strictEqual(opened[2].p, '/api/mcp/events');
  opened[2].onData('b');
  assert.deepStrictEqual(seen, ['open:false', 'a', 'error:0', 'open:true', 'b']);
  ev.close();
  assert.ok(opened[2].closed);
  assert.strictEqual(ev.readyState, 2);
});
