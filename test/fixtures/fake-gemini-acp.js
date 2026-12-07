'use strict';
// Not a test file: `node --test` picks up every .js file under test/ and runs it; this one exits then.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
// A stand-in for `gemini --acp` (JSON-RPC 2.0 lines on stdio), playing scripted prompts the way
// the Gemini CLI's ACP code does (packages/cli/src/acp/ on the main branch, December 2026, and
// @agentclientprotocol/sdk). Used by test/bridges.test.js. In any mode but yolo the shell command
// waits for a permission request. Every message it received is logged as JSON lines to the file
// FAKE_LOG names, for the test to check.
//
// What it plays, as read in the source:
//  - tool call ids start with the tool's name and "__" (core/turn.ts);
//  - session/new and session/load answer with the account's models, and the commands follow as
//    an available_commands_update (acpSessionManager.ts);
//  - a prompt that is a command (/about) is answered with its output as a message and zero usage;
//  - write_todos and a sub-agent come as tool calls with a title and no content; what they did is
//    in the session file (GEMINI_CLI_HOME/.gemini/tmp/<project>/chats/), written right after the
//    `completed` update, and a sub-agent's own steps in chats/<session id>/<agent>.jsonl.
const fs = require('fs');
const path = require('path');
const log = x => { if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(x) + '\n'); };

const out = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const SID = 'c0ffee00-1111-4222-8333-444455556666';
const SHELL = 'run_shell_command__run_shell_command_1765188000000_0', EDIT = 'replace__replace_1765188000000_1';
const TODOS = 'write_todos__write_todos_1765188000000_2', AGENT = 'codebase_investigator__codebase_investigator_1765188000000_3', READ = 'read_file__read_file_1765188000000_4';
let mode = 'default', reqId = 500, current = null;
const answers = new Map();
const update = u => out({ method: 'session/update', params: { sessionId: SID, update: u } });
function ask(method, params) { const id = reqId++; out({ id, method, params }); return new Promise(r => answers.set(id, r)); }
const wait = ms => new Promise(r => setTimeout(r, ms));
const MODES = { currentModeId: 'default', availableModes: ['default', 'autoEdit', 'yolo', 'plan'].map(id => ({ id, name: id })) };
const MODELS = { currentModelId: 'auto', availableModels: [{ modelId: 'auto', name: 'Auto', description: 'Let Gemini CLI decide' }, { modelId: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro' }, { modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }, { modelId: 'bad id' }] };
const COMMANDS = [{ name: 'memory', description: 'Manage memory.' }, { name: 'about', description: 'Show version and environment info' }, { name: 'help', description: 'Show available commands' }];
const sendCommands = () => setTimeout(() => update({ sessionUpdate: 'available_commands_update', availableCommands: COMMANDS }), 0);

// The session file, as chatRecordingService.ts appends it.
const chats = process.env.GEMINI_CLI_HOME && process.env.FAKE_NO_FILE !== '1' ? path.join(process.env.GEMINI_CLI_HOME, '.gemini', 'tmp', 'proj', 'chats') : null;
const sessionFile = chats && path.join(chats, 'session-2026-12-08T10-00-c0ffee00.jsonl');
const now = () => new Date().toISOString();
function record(file, r) { if (!chats) return; fs.mkdirSync(path.dirname(file), { recursive: true }); if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ sessionId: file === sessionFile ? SID : 'agent-1', projectHash: 'h', startTime: now(), lastUpdated: now(), kind: file === sessionFile ? 'main' : 'subagent' }) + '\n'); fs.appendFileSync(file, JSON.stringify(r) + '\n'); }
const done = (id, usage, models) => out({ id, result: { stopReason: 'end_turn', usage, _meta: { quota: { token_count: { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens }, model_usage: models } } } });

/** write_todos, a file read without display text, and a sub-agent: all three say what they did only in the session file. */
async function planned(id) {
  record(sessionFile, { id: 'u1', timestamp: now(), type: 'user', content: [{ text: 'plan it' }] });
  const todos = [{ description: 'Read the code', status: 'completed' }, { description: 'Write the fix', status: 'in_progress' }];
  update({ sessionUpdate: 'tool_call', toolCallId: TODOS, status: 'in_progress', title: 'Set 2 todo(s)', content: [], locations: [], kind: 'other' });
  update({ sessionUpdate: 'tool_call_update', toolCallId: TODOS, status: 'completed', title: 'Set 2 todo(s)', content: [], locations: [], kind: 'other' });
  await wait(60); // the record follows the update
  const calls = [{ id: TODOS, name: 'write_todos', args: { todos }, status: 'success', timestamp: now(), result: [{ functionResponse: { id: TODOS, name: 'write_todos', response: { output: 'Successfully updated the todo list.' } } }], resultDisplay: { todos } }];
  record(sessionFile, { id: 'g1', timestamp: now(), type: 'gemini', model: 'gemini-3.1-flash-lite', content: '', toolCalls: calls });

  update({ sessionUpdate: 'tool_call', toolCallId: READ, status: 'in_progress', title: 'a.txt', content: [], locations: [{ path: '/tmp/a.txt' }], kind: 'read' });
  update({ sessionUpdate: 'tool_call_update', toolCallId: READ, status: 'completed', title: 'a.txt', content: [], locations: [{ path: '/tmp/a.txt' }], kind: 'read' });
  calls.push({ id: READ, name: 'read_file', args: { file_path: '/tmp/a.txt' }, status: 'success', timestamp: now(), result: [{ functionResponse: { id: READ, name: 'read_file', response: { output: 'keep\nold\n' } } }], resultDisplay: '' });
  record(sessionFile, { id: 'g1', timestamp: now(), type: 'gemini', model: 'gemini-3.1-flash-lite', content: '', toolCalls: calls });

  update({ sessionUpdate: 'tool_call', toolCallId: AGENT, status: 'in_progress', title: 'Find where the bug is', content: [], locations: [], kind: 'think' });
  const subFile = chats && path.join(chats, SID, 'agent-1.jsonl');
  record(subFile, { id: 's1', timestamp: now(), type: 'gemini', model: 'gemini-3.1-flash-lite', content: 'Looking at b.js.', tokens: { input: 100, output: 10, cached: 0, total: 110 },
    toolCalls: [{ id: 'grep_search__1', name: 'grep_search', args: { pattern: 'bug' }, status: 'success', timestamp: now(), result: [{ functionResponse: { response: { output: 'b.js:3' } } }] }] });
  await wait(Number(process.env.FAKE_AGENT_MS) || 60);
  update({ sessionUpdate: 'tool_call_update', toolCallId: AGENT, status: 'completed', title: 'Find where the bug is', content: [], locations: [], kind: 'think' });
  calls.push({ id: AGENT, name: 'codebase_investigator', args: { objective: 'Find where the bug is' }, status: 'success', timestamp: now(), agentId: 'agent-1', result: [{ functionResponse: { id: AGENT, name: 'codebase_investigator', response: { output: 'The bug is in b.js line 3.' } } }] });
  record(sessionFile, { id: 'g1', timestamp: now(), type: 'gemini', model: 'gemini-3.1-flash-lite', content: '', toolCalls: calls });

  update({ sessionUpdate: 'usage_update', used: 2100, size: 1048576 });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Planned.' } });
  done(id, { inputTokens: 2000, outputTokens: 100, cachedReadTokens: 1000, thoughtTokens: 50, totalTokens: 2100 }, [{ model: 'gemini-3.1-flash-lite', token_count: { input_tokens: 2000, output_tokens: 100 } }]);
}

async function prompt(id, text) {
  // A command of the ACP registry: its output is a message, the turn ends without usage (acpSession.ts).
  if (/^\/about\b/.test(text.trim())) {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Gemini CLI 0.72.1' } });
    return done(id, { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, []);
  }
  if (/^\/init\b/.test(text.trim())) return done(id, { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, []); // a command that prints nothing
  if (/plan it/.test(text)) return planned(id);
  update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '**Planning**\nList the files.' } });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me look.' } });
  const call = { toolCallId: SHELL, title: 'ls -la [in /tmp] (List files)', kind: 'execute', locations: [], content: [] };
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
  update({ sessionUpdate: 'tool_call', toolCallId: EDIT, title: 'a.txt', kind: 'edit', status: 'in_progress', locations: [{ path: '/tmp/a.txt' }], content: [] });
  update({ sessionUpdate: 'tool_call_update', toolCallId: EDIT, status: 'completed', kind: 'edit', content: [{ type: 'diff', path: '/tmp/a.txt', oldText: 'keep\nold\n', newText: 'keep\nnew\n', _meta: { kind: 'modify' } }] });
  update({ sessionUpdate: 'usage_update', used: 1200, size: 1048576 });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done: ' + text } });
  done(id, { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 600, totalTokens: 1200 }, [{ model: 'gemini-2.5-pro', token_count: { input_tokens: 1000, output_tokens: 200 } }]);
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
      case 'initialize': out({ id: m.id, result: { protocolVersion: 1, authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }, { id: 'gemini-api-key', name: 'Gemini API key' }], agentInfo: { name: 'gemini-cli', version: '0.72.1' },
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} }, promptCapabilities: { image: process.env.FAKE_NO_IMAGES !== '1', audio: true, embeddedContext: true }, mcpCapabilities: { http: true, sse: true } } } }); break;
      case 'session/new': out({ id: m.id, result: { sessionId: SID, modes: MODES, models: MODELS } }); sendCommands(); break;
      case 'session/load':
        // History first, then the answer: the bridge must not show it again.
        update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old question' } });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old answer' } });
        out({ id: m.id, result: { modes: MODES, models: MODELS } });
        sendCommands();
        break;
      case 'session/set_mode': mode = m.params.modeId; out({ id: m.id, result: {} }); break;
      case 'session/prompt': prompt(m.id, m.params.prompt[0].text); break;
      case 'session/cancel':
        // The running tool is aborted and the prompt answers `cancelled`, without usage.
        if (current != null) { const id = current; current = null; update({ sessionUpdate: 'tool_call_update', toolCallId: SHELL, status: 'failed', kind: 'execute', content: [{ type: 'content', content: { type: 'text', text: 'Command was cancelled.' } }] }); out({ id, result: { stopReason: 'cancelled' } }); }
        break;
      default: out({ id: m.id, error: { code: -32601, message: 'Method not found' } });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
