'use strict';
// Not a test file: `node --test` picks up every .js file under test/ and runs it; this one exits then.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
// A stand-in for Prompter's MCP server with only its approve tool, answering every permission
// question with FAKE_ANSWER (allow | always | deny), a question card with FAKE_ANSWERS (JSON:
// question text -> answer). Used by test/bridges.test.js; each question
// is logged to the file FAKE_LOG names.
const log = x => { if (process.env.FAKE_LOG) require('fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify(x) + '\n'); };

const out = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === 'initialize') out({ id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } });
    else if (m.method === 'tools/list') out({ id: m.id, result: { tools: [{ name: 'approve', description: 'approve', inputSchema: { type: 'object' } }] } });
    else if (m.method === 'tools/call') {
      log({ asked: m.params.arguments });
      const a = process.env.FAKE_ANSWER || 'allow';
      const given = process.env.FAKE_ANSWERS && m.params.arguments.tool_name === 'AskUserQuestion' ? { answers: JSON.parse(process.env.FAKE_ANSWERS) } : {};
      const answer = a === 'deny' ? { behavior: 'deny', message: process.env.FAKE_DENY || 'Not now.' } : { behavior: 'allow', updatedInput: { ...m.params.arguments.input, ...given }, ...(a === 'always' ? { updatedPermissions: [{ type: 'addRules', rules: [{ toolName: m.params.arguments.tool_name }], behavior: 'allow', destination: 'session' }] } : {}) };
      out({ id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(answer) }] } });
    } else if (m.id != null) out({ id: m.id, result: {} });
  }
});
process.stdin.on('end', () => process.exit(0));
