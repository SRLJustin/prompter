'use strict';
// One chat turn of an agent CLI that speaks JSON-RPC on stdio (the Codex app-server, the Gemini
// CLI's ACP mode), run the way Prompter's own agent turn is (`prompter --agent-turn`, ./turn.js):
// a process of its own, detached from Prompter, that writes Prompter's UI events to stdout, one JSON
// object per line, so the turn survives a restart of Prompter like any other provider's turn.
//
// Its stdin carries the turn as the first line ({ bridge: 'codex' | 'gemini', command, ... }) and
// then, while the turn runs, live input from runs.js: { type: 'user', text, priority? } (a message
// sent into the running turn) and { type: 'mode', mode } (the permission mode changed). Stdin
// ending means nothing more will be sent: the bridge ends once the agent is done.
//
// What the agent asks for is answered here: approvals go to the user through Prompter's approve
// tool (the same card in the chat for every provider), when the turn has one.

const { spawn } = require('child_process');
const { createRpc } = require('./rpc');
const { connectAll } = require('./mcpClient');

const BRIDGES = { codex: () => require('../providers/codex/bridge'), gemini: () => require('../providers/gemini/bridge') };

/**
 * The approve tool's answer for a tool call: { allow, always, message } or null when nobody can be asked.
 * `o`: { scope ('session' unless the agent keeps the answer longer: 'provider'), rule (the agent's
 * own wording of what "Always allow" will cover), noAlways (it cannot keep one), toolUseId (the
 * step the card belongs to) }.
 */
async function askVia(mcp, tool, toolName, input, o = {}) {
  if (!mcp || !tool || !mcp.has(tool)) return null;
  const r = await mcp.run(tool, { tool_name: toolName, input, scope: o.scope || 'session', ...(o.rule ? { rule: String(o.rule) } : {}), ...(o.noAlways ? { always: false } : {}), ...(o.toolUseId ? { tool_use_id: String(o.toolUseId) } : {}) });
  let d = null; try { d = JSON.parse(r.text); } catch {}
  if (r.isError || !d || typeof d !== 'object') return null;
  if (d.behavior !== 'allow') return { allow: false, always: false, message: typeof d.message === 'string' && d.message ? d.message : 'The user denied this action.' };
  return { allow: true, always: Array.isArray(d.updatedPermissions) && d.updatedPermissions.length > 0, input: d.updatedInput };
}

/**
 * Runs a bridge turn. `lines` yields stdin's later lines; `emit` writes a UI event.
 * @returns {Promise<number>} The exit code.
 */
async function runBridge(spec, { emit, lines, signal }) {
  const impl = Object.hasOwn(BRIDGES, spec.bridge) ? BRIDGES[spec.bridge]() : null;
  if (!impl) throw new Error(`unknown bridge ${spec.bridge}`);
  if (!spec.command || typeof spec.command.file !== 'string') throw new Error('bad turn: command missing');

  const child = spawn(spec.command.file, Array.isArray(spec.command.args) ? spec.command.args : [], {
    cwd: spec.cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: !!spec.command.verbatim,
    // Its own process group: Stop (SIGINT to the turn's group) reaches the bridge, which asks the
    // agent to stop its turn; the agent itself is ended when its stdin closes.
    detached: process.platform !== 'win32',
  });
  let stderr = '', exited = null;
  const gone = new Promise(res => {
    child.on('exit', (code, sig) => { exited = { code, sig }; res(exited); });
    child.on('error', e => { stderr += String(e.message || e); exited = { code: 127 }; res(exited); });
  });
  child.stderr.on('data', d => { stderr = (stderr + d).slice(-20000); });
  child.stdin.on('error', () => {});

  const mcp = spec.approveTool && spec.mcpServers ? await connectAll(spec.mcpServers).catch(() => null) : null;
  const ask = (toolName, input, o) => askVia(mcp, spec.approveTool, toolName, input, o).catch(() => null);

  let session = null;
  const rpc = createRpc({ write: s => child.stdin.write(s) }, {
    version: impl.jsonrpcVersion !== false,
    onNotification: (m, p) => session && session.onNotification(m, p),
    onRequest: (m, p, id) => (session ? session.onRequest(m, p, id) : Promise.reject(new Error('not ready'))),
    onBadLine: line => { stderr = (stderr + line + '\n').slice(-20000); },
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', d => rpc.feed(d));
  gone.then(() => rpc.close(exited && exited.code === 127 ? `could not start ${spec.command.file}` : 'the agent process ended'));

  const stopAgent = () => {
    try { child.stdin.end(); } catch {}
    if (process.platform === 'win32') { const k = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); k.on('error', () => {}); }
    else setTimeout(() => { if (!exited) { try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} } } }, 3000).unref();
  };

  // First line: the turn's output is Prompter's UI events (createBridgeParser), not the CLI's own format.
  emit({ type: 'bridge', name: spec.bridge });
  try {
    session = impl.createSession({ spec, rpc, emit, ask, signal, stderr: () => stderr, exited: () => exited });
    // Live input, while the turn runs.
    (async () => {
      for await (const line of lines) {
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m && m.type === 'user' && typeof m.text === 'string') session.push(m.text, m.priority === 'now', m.id);
        // Taken back before the agent took it up: only a message that still waits here can be.
        else if (m && m.type === 'retract' && typeof m.id === 'string') emit({ type: 'retracted', id: m.id, ok: !!(session.retract && session.retract(m.id)) });
        else if (m && m.type === 'mode' && typeof m.mode === 'string') session.setMode && session.setMode(m.mode);
      }
      session.inputEnded();
    })().catch(() => session.inputEnded());
    const code = await Promise.race([session.run(), gone.then(x => { throw Object.assign(new Error(agentGone(spec, x, stderr)), { agentGone: true }); })]);
    return code;
  } catch (e) {
    const aborted = signal.aborted;
    emit({ type: 'result', isError: true, subtype: aborted ? 'interrupted' : 'error', result: aborted ? 'Interrupted' : String((e && e.message) || e), sessionId: session && session.id ? session.id() : undefined });
    return aborted ? 130 : 1;
  } finally {
    if (mcp) mcp.close();
    stopAgent();
    await Promise.race([gone, new Promise(r => setTimeout(r, 3500))]);
  }
}

function agentGone(spec, x, stderr) {
  const tail = String(stderr || '').trim().split('\n').slice(-12).join('\n');
  const how = x && x.code === 127 ? `could not be started` : `ended unexpectedly${x && x.code != null ? ` (exit code ${x.code})` : x && x.sig ? ` (${x.sig})` : ''}`;
  return `${spec.label || spec.bridge} ${how}.${tail ? '\n\n' + tail : ''}`;
}

/** Async iterator over the lines of a readable stream. */
async function* readLines(stream) {
  let buf = '';
  for await (const chunk of stream) {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) yield l; }
  }
  if (buf.trim()) yield buf;
}

/**
 * The turn parser of a provider whose turns may run through a bridge: the bridge's lines are
 * Prompter's UI events already (they start with { type: 'bridge' }); anything else goes to the
 * provider's own parser (`fallback`, for turns run the old way, by an older CLI).
 */
function createBridgeParser(fallback) {
  let mode = null, inner = null;
  return line => {
    if (mode === null) {
      let ev = null; try { ev = JSON.parse(line); } catch {}
      if (ev && ev.type === 'bridge') { mode = 'bridge'; return { events: [] }; }
      mode = 'cli'; inner = fallback();
    }
    if (mode === 'cli') return inner(line);
    let ev; try { ev = JSON.parse(line); } catch { return { events: [] }; }
    if (!ev || typeof ev.type !== 'string') return { events: [] };
    // A provider's plan windows ({ type: 'ratelimits', windows, source }): stored by runs.js, per provider.
    if (ev.type === 'ratelimits') return { events: [], ...(Array.isArray(ev.windows) && ev.windows.length ? { rateLimit: { windows: ev.windows, source: String(ev.source || 'bridge') } } : {}) };
    // The slash commands the CLI runs in a chat turn ({ type: 'commands', commands: [name | { name, description, argumentHint }] }): for GET /api/commands.
    if (ev.type === 'commands') return { events: [], commands: Array.isArray(ev.commands) ? ev.commands : [] };
    return { events: [ev], ...(ev.type === 'init' && ev.sessionId ? { sessionId: ev.sessionId } : {}) };
  };
}

module.exports = { runBridge, readLines, askVia, createBridgeParser };
