'use strict';
// native/mcp-relay.c (prompter-mcp, the macOS stdio bridge): compiled here and run against the
// real MCP socket. Skipped where there is no C compiler (and on Windows, which does not use it).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { createMcp } = require('../src/server/mcp');
const { listenMcpSocket } = require('../src/server/mcp/socket');

const TOKEN = 'app-token-for-relay-tests-0123456789';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prelay-'));
const bin = path.join(dir, 'prompter-mcp');
const built = process.platform !== 'win32' && spawnSync('cc', ['-O2', '-o', bin, path.join(__dirname, '..', 'native', 'mcp-relay.c')], { stdio: 'ignore' }).status === 0;
const skip = built ? false : 'no C compiler here';
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

async function server() {
  const mcp = createMcp({ matchesAppToken: t => t === TOKEN, hooks: () => ({}), terms: { get: () => null }, startShell: () => { throw new Error('no shell'); }, app: { name: 'Prompter', version: 'test' } });
  const sock = await listenMcpSocket({ socketPath: path.join(fs.mkdtempSync(path.join(dir, 's-')), 'm.sock'), authorize: t => mcp.authorize(t), protocol: mcp.protocol });
  return { mcp, sock, close: async () => { mcp.close(); await sock.close(); } };
}
/** Run the relay with these stdin lines; resolves with its stdout lines (parsed) and exit code. */
function relay(env, lines, { endAfterMs = 0, onStart } = {}) {
  return new Promise(resolve => {
    const p = spawn(bin, [], { env: { PATH: process.env.PATH, HOME: dir, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.on('close', code => resolve({ code, msgs: out.split('\n').filter(Boolean).map(l => JSON.parse(l)) }));
    for (const l of lines) p.stdin.write(JSON.stringify(l) + '\n');
    if (onStart) onStart(p);
    setTimeout(() => p.stdin.end(), endAfterMs);
  });
}
const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } };

test('prompter-mcp relays requests and answers, then exits when its input ends', { skip }, async () => {
  const s = await server();
  try {
    const r = await relay({ PROMPTER_MCP_SOCKET: s.sock.path, PROMPTER_MCP_TOKEN: TOKEN }, [init, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 'b', method: 'tools/list' }]);
    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(r.msgs.map(m => m.id), [1, 'b']);
    assert.strictEqual(r.msgs[0].result.serverInfo.name, 'prompter');
    assert.ok(r.msgs[1].result.tools.length > 0);
  } finally { await s.close(); }
});

test('prompter-mcp answers with an error instead of hanging: no app, a wrong token', { skip }, async () => {
  const gone = await relay({ PROMPTER_MCP_SOCKET: path.join(dir, 'nothing.sock'), PROMPTER_MCP_TOKEN: TOKEN }, [init]);
  assert.strictEqual(gone.msgs[0].id, 1);
  assert.strictEqual(gone.msgs[0].error.code, -32000);
  assert.match(gone.msgs[0].error.message, /not running/);
  const s = await server();
  try {
    const bad = await relay({ PROMPTER_MCP_SOCKET: s.sock.path, PROMPTER_MCP_TOKEN: 'wrong' }, [init]);
    assert.strictEqual(bad.msgs[0].error.code, -32000);
    assert.match(bad.msgs[0].error.message, /unauthorized|closed/);
  } finally { await s.close(); }
});

test('prompter-mcp fails a request whose answer is lost when the app goes away', { skip }, async () => {
  const s = await server();
  // A tool call the app never answers: the connection is cut while it waits.
  const r = await relay({ PROMPTER_MCP_SOCKET: s.sock.path, PROMPTER_MCP_TOKEN: TOKEN }, [init], {
    endAfterMs: 1500,
    onStart: p => setTimeout(async () => { p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'wake_after', arguments: {} } }) + '\n'); await s.close(); }, 300),
  });
  const seven = r.msgs.find(m => m.id === 7);
  assert.ok(seven, 'request 7 got an answer');
  assert.ok(seven.error || seven.result, 'answered or failed, not left hanging');
});
