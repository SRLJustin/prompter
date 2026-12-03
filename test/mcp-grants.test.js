'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMcp } = require('../src/server/mcp');

const make = file => {
  const mcp = createMcp({ matchesAppToken: () => false, hooks: () => null, terms: { get: () => null }, startShell: () => null, app: { name: 'Prompter', version: 'test' }, grantsFile: file });
  mcp.setEndpoint({ socket: '/tmp/none.sock', bridge: { command: 'prompter', args: ['--mcp'] } });
  return mcp;
};
const tokenOf = g => g.servers.prompter.env.PROMPTER_MCP_TOKEN;

test('mcp grants: a chat turn keeps its tools across a restart of the app', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pgrants-')), 'run', 'mcp-grants.json');
  const a = make(file);
  const turn = a.grant({ cwd: '/w', sessionId: 's1', provider: 'venice' }), other = a.grant({ cwd: '/w' }), gone = a.grant({ cwd: '/w' });
  turn.attach('run-1'); turn.bind('run-1'); gone.attach('run-2');
  // On disk: hashes, never the tokens; only grants of chat turns.
  const disk = fs.readFileSync(file, 'utf8');
  assert.ok(!disk.includes(tokenOf(turn)));
  assert.strictEqual(Object.keys(JSON.parse(disk)).length, 2);
  a.close(); // the app quits: the turns carry on

  const b = make(file);
  const g = b.authorize(tokenOf(turn));
  assert.deepStrictEqual([g.cwd, g.sessionId, g.provider, g.turn, g.runId], ['/w', 's1', 'venice', 'run-1', 'run-1']);
  assert.strictEqual(b.authorize(tokenOf(other)), null); // not a chat turn's: gone with the app
  b.keepTurns(['run-1']); // run-2 ended while the app was closed
  assert.strictEqual(b.authorize(tokenOf(gone)), null);
  assert.ok(b.authorize(tokenOf(turn)));
  b.revokeTurn('run-1'); // the turn ended
  assert.strictEqual(b.authorize(tokenOf(turn)), null);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
});

test('mcp grants: a grant limited to the approve tool sees and reaches nothing else', async () => {
  const mcp = make(null);
  const ctx = { grant: { cwd: os.tmpdir(), only: ['approve'], runId: 'run-9', terms: new Set() } };
  const list = await mcp.protocol.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, ctx);
  assert.deepStrictEqual(list.result.tools.map(t => t.name), ['approve']);
  const call = await mcp.protocol.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agents_list', arguments: {} } }, ctx);
  assert.match(call.error.message, /unknown tool/);
  const all = await mcp.protocol.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { grant: { cwd: os.tmpdir(), terms: new Set() } });
  assert.ok(all.result.tools.length > 5);
});

test('agent_run: a missing provider is taken from the model, or the error says what to give', async () => {
  const ran = [];
  const agents = {
    enabled: () => true,
    list: async () => [{ id: 'claude', name: 'Claude Code', models: ['claude-sonnet-5-5'], defaultModel: 'claude-opus-5-5' }, { id: 'venice', name: 'Venice', models: ['llama', 'shared'], defaultModel: null }, { id: 'deepseek', name: 'DeepSeek', models: ['shared'], defaultModel: null }],
    run: async o => { ran.push([o.provider, o.model]); return { text: 'ok', isError: false, sessionId: null, providerName: o.provider }; },
  };
  const mcp = createMcp({ matchesAppToken: () => false, hooks: () => null, terms: { get: () => null }, startShell: () => null, app: { name: 'Prompter', version: 'test' }, agents: () => agents });
  const call = async args => { const r = await mcp.protocol.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'agent_run', arguments: args } }, { grant: { cwd: os.tmpdir(), terms: new Set() } }); return r.result; };
  assert.strictEqual((await call({ prompt: 'x', model: 'claude-sonnet-5-5', reason: 'extra arguments are ignored' })).isError, undefined);
  assert.deepStrictEqual(ran, [['claude', 'claude-sonnet-5-5']]);
  const none = await call({ prompt: 'x' });
  assert.ok(none.isError); assert.match(none.content[0].text, /provider is missing.*claude, venice, deepseek/);
  const two = await call({ prompt: 'x', model: 'shared' });
  assert.match(two.content[0].text, /several providers \(venice, deepseek\)/);
  assert.match((await call({ prompt: 'x', model: 'nope' })).content[0].text, /not in the list of any provider/);
  assert.strictEqual(ran.length, 1);
});
