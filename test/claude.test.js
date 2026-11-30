'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createTurnParser } = require('../src/server/providers/claude/stream');
const { parseHelp } = require('../src/server/providers/claude/flags');
const { escapeCmdArg } = require('../src/server/providers/claude/bin');
const { createProviders } = require('../src/server/providers');

test('stream parser maps CLI events to UI events', () => {
  const parse = createTurnParser();
  const init = parse(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1', model: 'm', slash_commands: ['/x'] }));
  assert.strictEqual(init.sessionId, 's1');
  assert.deepStrictEqual(init.commands, ['/x']);
  assert.strictEqual(init.events[0].type, 'init');
  const d = parse(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } } }));
  assert.deepStrictEqual(d.events, [{ type: 'delta', kind: 'text', text: 'hi' }]);
  assert.deepStrictEqual(parse('not json').events, []);
  const rl = parse(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { a: 1 } }));
  assert.deepStrictEqual(rl.rateLimit, { a: 1 });
});

test('help parser finds flags and marks managed ones', () => {
  const help = 'Usage: claude\n\nOptions:\n  -d, --debug [filter]   Enable debug\n  --model <model>        Model\n  --add-dir <dirs...>    Extra dirs\n\nCommands:\n  auth\n';
  const flags = parseHelp(help);
  assert.strictEqual(flags.length, 3);
  assert.strictEqual(flags.find(f => f.flag === '--model').managed, true);
  assert.strictEqual(flags.find(f => f.flag === '--add-dir').variadic, true);
  assert.strictEqual(flags.find(f => f.flag === '--debug').takesValue, 'optional');
});

test('cmd.exe escaping quotes and carets metacharacters', () => {
  assert.strictEqual(escapeCmdArg('a b'), '^"a^ b^"');
  assert.strictEqual(escapeCmdArg('x&y'), '^"x^&y^"');
  assert.strictEqual(escapeCmdArg('say "hi"'), '^"say^ \\^"hi\\^"^"');
});

test('registry exposes the Claude provider with capabilities', () => {
  const store = { state: { modelStatus: {}, prefs: {} }, save() {} };
  const reg = createProviders({ dataDir: require('os').tmpdir(), store });
  const p = reg.default();
  assert.strictEqual(p.id, 'claude');
  assert.strictEqual(typeof p.buildTurn, 'function');
  assert.strictEqual(p.capabilities.terminal, true);
  assert.strictEqual(p.isValidSessionId('../etc'), false);
});

test('long system prompts go through a temp file that is removed afterwards', async () => {
  const fs = require('fs');
  const { settingArgs, removeTempFiles } = require('../src/server/providers/claude/args');
  const built = await settingArgs({ instructions: { mode: 'custom', text: 'x'.repeat(100001) } });
  assert.strictEqual(built.tempFiles.length, 1);
  assert.ok(built.args.includes('--system-prompt-file'));
  assert.ok(fs.existsSync(built.tempFiles[0]));
  removeTempFiles(built.tempFiles);
  await new Promise(r => setTimeout(r, 50));
  assert.ok(!fs.existsSync(built.tempFiles[0]));
});
