'use strict';
// Not a test file: `node --test` picks up every .js file under test/ and runs it; this one exits then.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
// A stand-in for Prompter's approve tool answering a question card (AskUserQuestion): the user's
// answers go back as `answers` in the allowed input, by question text (FAKE_ANSWERS, JSON), the
// way src/server/mcp/permissionTools.js questionResult gives them. FAKE_ANSWERS=skip: the user
// skipped the card. Each question is logged to the file FAKE_LOG names.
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
      const a = process.env.FAKE_ANSWERS || '{}';
      const answer = a === 'skip' ? { behavior: 'deny', message: 'The user skipped your questions without answering.' } : { behavior: 'allow', updatedInput: { ...m.params.arguments.input, answers: JSON.parse(a) } };
      out({ id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(answer) }] } });
    } else if (m.id != null) out({ id: m.id, result: {} });
  }
});
process.stdin.on('end', () => process.exit(0));
