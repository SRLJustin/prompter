'use strict';
// Minimal MCP server core: JSON-RPC 2.0 messages in, JSON-RPC responses out. Transport-free so
// it can be unit-tested without HTTP (the Streamable HTTP part is in ./index.js).
//
// Implemented directly instead of with @modelcontextprotocol/sdk: Prompter only needs the
// tools subset (initialize, tools/list, tools/call, ping), which is a few dozen lines, and the
// project avoids runtime dependencies (see CONTRIBUTING.md). See docs/MCP.md.

// Newest first. A client asking for one of these gets it back; anything else gets the newest
// we speak, and the client decides whether it can continue (MCP version negotiation).
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const LATEST = PROTOCOL_VERSIONS[0];

const ERR = { PARSE: -32700, INVALID_REQUEST: -32600, METHOD_NOT_FOUND: -32601, INVALID_PARAMS: -32602, INTERNAL: -32603 };

/** An error the model should see as a failed tool call (isError result), not a protocol error. */
class ToolError extends Error {}

const isObj = v => v != null && typeof v === 'object' && !Array.isArray(v);
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } });

/**
 * @param {Object} o
 * @param {{ name: string, version: string }} o.serverInfo
 * @param {string} [o.instructions]
 * @param {Array<{ name, description, inputSchema, annotations?, visible?: (ctx) => boolean, detached?: boolean, run: (args, ctx) => Promise<object|string> }>} o.tools
 *   run() returns a string (text content), an MCP CallToolResult ({ content, isError? }), or throws
 *   a ToolError (shown to the model as an isError result). visible(ctx) false leaves the tool out
 *   of that caller's tools/list. detached marks a call that waits for a person: the transport
 *   answers it whenever it is ready instead of holding the caller's later messages back.
 */
function createProtocol({ serverInfo, instructions, tools }) {
  const byName = new Map(tools.map(t => [t.name, t]));

  // A grant can be limited to some tools (grant.only): a delegated agent gets the approve tool
  // and nothing else, so it can ask the user but cannot delegate further or drive the app.
  const allowed = (t, ctx) => (!t.visible || t.visible(ctx)) && !(ctx && ctx.grant && Array.isArray(ctx.grant.only) && !ctx.grant.only.includes(t.name));
  async function callTool(params, ctx) {
    if (!isObj(params) || typeof params.name !== 'string') return { error: [ERR.INVALID_PARAMS, 'params.name must be a tool name'] };
    const tool = byName.get(params.name);
    if (!tool || (ctx && ctx.grant && Array.isArray(ctx.grant.only) && !ctx.grant.only.includes(tool.name))) return { error: [ERR.INVALID_PARAMS, `unknown tool: ${params.name.slice(0, 80)}`] };
    const args = params.arguments == null ? {} : params.arguments;
    if (!isObj(args)) return { error: [ERR.INVALID_PARAMS, 'params.arguments must be an object'] };
    try {
      const r = await tool.run(args, ctx);
      if (typeof r === 'string') return { result: { content: [{ type: 'text', text: r }] } };
      return { result: r };
    } catch (e) {
      // Bad arguments and failures are reported to the model so it can correct itself.
      const msg = e instanceof ToolError ? e.message : `${tool.name} failed: ${(e && e.message) || e}`;
      return { result: { content: [{ type: 'text', text: msg }], isError: true } };
    }
  }

  /** Handle one parsed JSON-RPC message. Resolves with a response object, or null for notifications. */
  async function handleMessage(msg, ctx = {}) {
    if (!isObj(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      // A response or garbage. Responses from the client (we never send requests) are ignored.
      if (isObj(msg) && msg.jsonrpc === '2.0' && msg.method === undefined && ('result' in msg || 'error' in msg)) return null;
      return rpcError(isObj(msg) ? msg.id : null, ERR.INVALID_REQUEST, 'invalid JSON-RPC request');
    }
    const isNotification = !('id' in msg);
    const id = msg.id;
    if (!isNotification && !(typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id)))) return rpcError(null, ERR.INVALID_REQUEST, 'id must be a string or number');
    const params = msg.params;
    if (params !== undefined && !isObj(params)) return isNotification ? null : rpcError(id, ERR.INVALID_PARAMS, 'params must be an object');
    const ok = result => (isNotification ? null : { jsonrpc: '2.0', id, result });
    const fail = (code, message) => (isNotification ? null : rpcError(id, code, message));

    switch (msg.method) {
      case 'initialize': {
        const asked = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : null;
        return ok({
          protocolVersion: asked && PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST,
          capabilities: { tools: { listChanged: false } },
          serverInfo,
          ...(instructions ? { instructions } : {}),
        });
      }
      case 'notifications/initialized':
        return null;
      // The client gave up on one of its calls (the CLI does when a message of the user's ends the
      // step that was waiting): a call that waits for a person stops waiting, so its prompt closes.
      case 'notifications/cancelled': {
        const c = ctx && ctx.calls && params ? ctx.calls.get(params.requestId) : null;
        if (c) c.abort('cancelled');
        return null;
      }
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: tools.filter(t => allowed(t, ctx)).map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, ...(t.annotations ? { annotations: t.annotations } : {}) })) });
      case 'tools/call': {
        // ctx.calls (the transport's, one per client): this call can be cancelled by its id.
        const calls = ctx && ctx.calls, ac = calls ? new AbortController() : null;
        if (ac) {
          if (ctx.signal) { if (ctx.signal.aborted) ac.abort(ctx.signal.reason); else ctx.signal.addEventListener('abort', () => ac.abort(ctx.signal.reason), { once: true }); }
          calls.set(id, ac);
        }
        let r;
        try { r = await callTool(params, ac ? { ...ctx, signal: ac.signal } : ctx); } finally { if (ac && calls.get(id) === ac) calls.delete(id); }
        return r.error ? fail(r.error[0], r.error[1]) : ok(r.result);
      }
      default:
        return isNotification ? null : fail(ERR.METHOD_NOT_FOUND, `method not found: ${msg.method.slice(0, 80)}`);
    }
  }

  /** True for a tools/call of a detached tool. */
  function isDetached(msg) {
    const t = isObj(msg) && msg.method === 'tools/call' && isObj(msg.params) ? byName.get(msg.params.name) : null;
    return !!(t && t.detached);
  }

  return { handleMessage, isDetached, tools: byName };
}

module.exports = { createProtocol, ToolError, PROTOCOL_VERSIONS, LATEST, ERR, rpcError };
