'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createProtocol } = require('../src/server/mcp/protocol');

// A call that waits for a person (a permission prompt, a question) stops waiting when the client
// cancels it: the CLI does when a message of the user's ends the step that was waiting.
test('notifications/cancelled aborts the signal of that call only', async () => {
  const seen = [];
  const protocol = createProtocol({
    serverInfo: { name: 't', version: '0' },
    tools: [{ name: 'wait', description: 'w', inputSchema: { type: 'object' }, detached: true,
      run: (args, ctx) => new Promise(resolve => ctx.signal.addEventListener('abort', () => { seen.push([args.n, ctx.signal.reason]); resolve('stopped'); }, { once: true })) }],
  });
  const gone = new AbortController(), calls = new Map();
  const ctx = { grant: {}, signal: gone.signal, calls };
  const call = (id, n) => protocol.handleMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'wait', arguments: { n } } }, ctx);
  const a = call(1, 'a'), b = call(2, 'b');
  assert.strictEqual(calls.size, 2);
  assert.strictEqual(await protocol.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }, ctx), null);
  assert.strictEqual((await a).result.content[0].text, 'stopped');
  assert.deepStrictEqual(seen, [['a', 'cancelled']]);
  assert.strictEqual(calls.size, 1);
  // The client going away still ends the rest, with its own reason.
  gone.abort('gone');
  await b;
  assert.deepStrictEqual(seen, [['a', 'cancelled'], ['b', 'gone']]);
  assert.strictEqual(calls.size, 0);
  // Cancelling an id that is not running is a no-op.
  assert.strictEqual(await protocol.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9 } }, ctx), null);
});
