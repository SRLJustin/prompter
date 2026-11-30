'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createGate } = require('../src/server/security');

const gate = createGate({ token: 'secret-token', port: 5000 });
const req = (headers) => ({ headers: { host: '127.0.0.1:5000', ...headers } });

test('host header must name this server', () => {
  assert.deepStrictEqual(gate.check(req({ host: 'evil.example:5000' }))[0], 403);
  assert.strictEqual(gate.check(req({})), null);
  assert.strictEqual(gate.check(req({ host: 'localhost:5000' })), null);
});

test('other origins, including other localhost ports, are rejected', () => {
  assert.strictEqual(gate.check(req({ origin: 'http://localhost:3000' }))[0], 403);
  assert.strictEqual(gate.check(req({ origin: 'https://example.com' }))[0], 403);
  assert.strictEqual(gate.check(req({ origin: 'http://127.0.0.1:5000' })), null);
  assert.strictEqual(gate.check(req({ 'sec-fetch-site': 'same-site' }))[0], 403);
  assert.strictEqual(gate.check(req({ 'sec-fetch-site': 'same-origin' })), null);
});

test('token via cookie or header', () => {
  assert.strictEqual(gate.authorized(req({})), false);
  assert.strictEqual(gate.authorized(req({ 'x-prompter-token': 'secret-token' })), true);
  assert.strictEqual(gate.authorized(req({ 'x-prompter-token': 'wrong' })), false);
  assert.strictEqual(gate.authorized(req({ cookie: 'a=b; prompter_token_5000=secret-token' })), true);
  assert.strictEqual(gate.authorized(req({ cookie: 'prompter_token_5001=secret-token' })), false);
  assert.strictEqual(gate.authorized(req({ cookie: 'prompter_token_5000=%zz' })), false);
  assert.match(gate.setCookieHeader(), /HttpOnly; SameSite=Strict/);
});
