'use strict';
// Not a test file: `node --test` picks up every .js file under test/ and runs it; this one exits then.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
// A stand-in for `gemini --acp` (JSON-RPC 2.0 lines on stdio), playing one scripted prompt the way
// the Gemini CLI's ACP code does (packages/cli/src/acp/, @agentclientprotocol/sdk 0.16.1). Used by
// test/bridges.test.js. In any mode but yolo the shell command waits for a permission request.
// Every message it received is logged as JSON lines to the file FAKE_LOG names, for the test to check.
const log = x => { if (process.env.FAKE_LOG) require('fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify(x) + '\n'); };

const out = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const SID = 'c0ffee00-1111-4222-8333-444455556666';
let mode = 'default', reqId = 500, current = null;
const answers = new Map();
const update = u => out({ method: 'session/update', params: { sessionId: SID, update: u } });
function ask(method, params) { const id = reqId++; out({ id, method, params }); return new Promise(r => answers.set(id, r)); }
const wait = ms => new Promise(r => setTimeout(r, ms));
const MODES = { currentModeId: 'default', availableModes: ['default', 'autoEdit', 'yolo', 'plan'].map(id => ({ id, name: id })) };

async function prompt(id, text) {
  update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '**Planning**\nList the files.' } });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me look.' } });
  const call = { toolCallId: 'run_shell_command-1', title: 'ls -la [in /tmp] (List files)', kind: 'execute', locations: [], content: [] };
  if (mode !== 'yolo') {
    update({ sessionUpdate: 'tool_call', ...call, status: 'pending' });
    const r = await ask('session/request_permission', { sessionId: SID, toolCall: { ...call, status: 'pending' }, options: [
      { optionId: 'proceed_always', name: 'Allow for this session', kind: 'allow_always' },
      { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'cancel', name: 'Reject', kind: 'reject_once' }] });
    log({ permission: r });
    if (!r || r.outcome.outcome !== 'selected' || r.outcome.optionId === 'cancel') {
      update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'failed', kind: 'execute', content: [{ type: 'content', content: { type: 'text', text: 'Tool "run_shell_command" was canceled by the user.' } }] });
      return out({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } });
    }
  } else update({ sessionUpdate: 'tool_call', ...call, status: 'in_progress' });
  current = id;
  await wait(Number(process.env.FAKE_LONG) || 50);
  if (current !== id) return; // cancelled meanwhile
  current = null;
  update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'completed', kind: 'execute', title: call.title, content: [{ type: 'content', content: { type: 'text', text: 'a.txt\nb.txt' } }] });
  update({ sessionUpdate: 'tool_call', toolCallId: 'replace-2', title: 'a.txt', kind: 'edit', status: 'in_progress', locations: [{ path: '/tmp/a.txt' }], content: [] });
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'replace-2', status: 'completed', kind: 'edit', content: [{ type: 'diff', path: '/tmp/a.txt', oldText: 'keep\nold\n', newText: 'keep\nnew\n', _meta: { kind: 'modify' } }] });
  update({ sessionUpdate: 'usage_update', used: 1200, size: 1048576 });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done: ' + text } });
  out({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 600, totalTokens: 1200 }, _meta: { quota: { token_count: { input_tokens: 1000, output_tokens: 200 }, model_usage: [{ model: 'gemini-2.5-pro', token_count: { input_tokens: 1000, output_tokens: 200 } }] } } } });
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    log({ got: m });
    if (m.jsonrpc !== '2.0') { if (m.id != null) out({ id: m.id, error: { code: -32600, message: 'jsonrpc 2.0 required' } }); continue; }
    if (m.id != null && !m.method) { const r = answers.get(m.id); if (r) { answers.delete(m.id); r(m.result); } continue; }
    switch (m.method) {
      case 'initialize': out({ id: m.id, result: { protocolVersion: 1, authMethods: [], agentInfo: { name: 'gemini-cli', version: '0.72.1' }, agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: true, embeddedContext: true }, mcpCapabilities: { http: true, sse: true } } } }); break;
      case 'session/new': out({ id: m.id, result: { sessionId: SID, modes: MODES, models: { currentModelId: 'auto', availableModels: [] } } }); break;
      case 'session/load':
        // History first, then the answer: the bridge must not show it again.
        update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old question' } });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old answer' } });
        out({ id: m.id, result: { modes: MODES, models: { currentModelId: 'auto', availableModels: [] } } });
        break;
      case 'session/set_mode': mode = m.params.modeId; out({ id: m.id, result: {} }); break;
      case 'session/prompt': prompt(m.id, m.params.prompt[0].text); break;
      case 'session/cancel':
        // The running tool is aborted and the prompt answers `cancelled`, without usage.
        if (current != null) { const id = current; current = null; update({ sessionUpdate: 'tool_call_update', toolCallId: 'run_shell_command-1', status: 'failed', kind: 'execute', content: [{ type: 'content', content: { type: 'text', text: 'Command was cancelled.' } }] }); out({ id, result: { stopReason: 'cancelled' } }); }
        break;
      default: out({ id: m.id, error: { code: -32601, message: 'Method not found' } });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
