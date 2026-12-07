'use strict';
// A minimal MCP client over stdio, for the built-in agent: it starts each server it was handed
// (in practice Prompter's own, `prompter --mcp`, with a token for this turn), lists its tools and
// calls them. Tools are offered to the model as mcp__<server>__<tool>, the naming the CLIs use.

const { spawn } = require('child_process');

const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

function connect(name, def, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(def.command, def.args || [], { env: { ...process.env, ...(def.env || {}) }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }); }
    catch (e) { return reject(e); }
    let buf = '', id = 0, closed = false;
    const pending = new Map();
    const fail = e => { for (const p of pending.values()) p.reject(e); pending.clear(); };
    child.on('error', e => { closed = true; fail(e); reject(e); });
    child.on('close', () => { closed = true; fail(new Error(`MCP server ${name} closed`)); });
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        const p = m && pending.get(m.id);
        if (!p) continue;
        pending.delete(m.id); clearTimeout(p.timer);
        if (m.error) p.reject(new Error(m.error.message || 'MCP error')); else p.resolve(m.result);
      }
    });
    const rpc = (method, params, ms = 120000) => new Promise((res, rej) => {
      if (closed) return rej(new Error(`MCP server ${name} is not running`));
      const n = ++id;
      const timer = setTimeout(() => { pending.delete(n); rej(new Error(`MCP server ${name} did not answer ${method}`)); }, ms);
      pending.set(n, { resolve: res, reject: rej, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, ...(params ? { params } : {}) }) + '\n');
    });
    const notify = method => { if (!closed) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n'); };
    (async () => {
      await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'prompter-agent', version: '1' } }, timeoutMs);
      notify('notifications/initialized');
      const list = await rpc('tools/list', null, timeoutMs);
      resolve({ name, tools: (list && list.tools) || [], call: (tool, args) => rpc('tools/call', { name: tool, arguments: args || {} }, 45 * 60 * 1000 /* agent_run waits for a whole turn */), close: () => { closed = true; try { child.stdin.end(); } catch {} try { child.kill(); } catch {} } });
    })().catch(e => { try { child.kill(); } catch {} reject(e); });
  });
}

/**
 * Connect to every server in `servers` ({ name: { command, args, env } }); ones that fail to
 * start are skipped. Returns { specs(), has(name), run(name, args), readOnly(name), close() }.
 */
async function connectAll(servers) {
  const conns = [], byTool = new Map();
  for (const [name, def] of Object.entries(servers || {})) {
    if (!NAME_RE.test(name) || !def || typeof def.command !== 'string') continue;
    try {
      const c = await connect(name, def);
      conns.push(c);
      for (const t of c.tools) if (t && NAME_RE.test(t.name)) byTool.set(`mcp__${name}__${t.name}`, { conn: c, tool: t });
    } catch {}
  }
  return {
    specs: () => [...byTool.entries()].map(([full, { tool }]) => ({ type: 'function', function: { name: full, description: String(tool.description || '').slice(0, 1024), parameters: tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object', properties: {} } } })),
    has: full => byTool.has(full),
    readOnly: full => !!(byTool.get(full) && byTool.get(full).tool.annotations && byTool.get(full).tool.annotations.readOnlyHint),
    toolName: full => (byTool.get(full) ? byTool.get(full).tool.name : null),
    async run(full, args) {
      const e = byTool.get(full);
      if (!e) return { text: `Unknown tool ${full}`, isError: true };
      try {
        const r = await e.conn.call(e.tool.name, args);
        const text = ((r && r.content) || []).map(c => (c.type === 'text' ? c.text : c.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n');
        // Images a tool returned (a screenshot): passed on as data, for the turn to show the model.
        const images = ((r && r.content) || []).filter(c => c && c.type === 'image' && typeof c.data === 'string' && c.data && typeof c.mimeType === 'string').map(c => ({ data: c.data, type: c.mimeType }));
        return { text: text || '(no output)', isError: !!(r && r.isError), ...(images.length ? { imageData: images } : {}) };
      } catch (err) { return { text: String(err.message || err), isError: true }; }
    },
    close() { for (const c of conns) c.close(); },
  };
}

module.exports = { connectAll };
