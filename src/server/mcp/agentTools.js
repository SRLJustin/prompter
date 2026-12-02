'use strict';
// MCP tools that let a session hand work to an agent of another provider (Settings > Providers):
// a Claude Code session can ask Codex, a DeepSeek session can ask Claude, and so on. The work runs
// as an ordinary Prompter session of that provider, so the user can open it in the sidebar and see
// exactly what was done.
//
// Limits: the delegate works in the caller's session folder (or below it), never with full access
// ("read" = read-only, otherwise that provider's edit mode), and gets no built-in tools of its
// own, so it cannot delegate further. A few run at a time. The user can turn this off in Settings.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ToolError } = require('./protocol');

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}
function realDir(p) { try { const r = fs.realpathSync(p); return fs.statSync(r).isDirectory() ? r : null; } catch { return null; } }

/**
 * @param {Object} deps
 * @param {() => ({ enabled:() => boolean, list:() => Promise<Object[]>, run:(o:Object) => Promise<Object> } | null)} deps.agents
 *        Set once the router exists (src/server/routes.js: route.agents).
 */
function createAgentTools({ agents }) {
  const api = () => {
    const a = agents();
    if (!a) throw new ToolError('Agents of other providers are not available.');
    if (!a.enabled()) throw new ToolError('The user turned off handing work to other providers (Settings > Prompter).');
    return a;
  };
  function folder(raw, grant) {
    const base = grant.cwd ? realDir(grant.cwd) : null;
    if (grant.cwd && !base) throw new ToolError(`the session folder no longer exists: ${grant.cwd}`);
    if (raw == null || raw === '') return base || os.homedir();
    if (typeof raw !== 'string' || raw.length > 4096 || raw.includes('\0')) throw new ToolError('cwd must be a path');
    const dir = realDir(path.isAbsolute(raw) ? raw : path.join(base || os.homedir(), raw));
    if (!dir) throw new ToolError(`cwd is not an existing folder: ${raw}`);
    if (base && !isInside(dir, base)) throw new ToolError(`cwd must be the session folder (${base}) or a folder inside it`);
    return dir;
  }

  return [
    {
      name: 'agents_list',
      description: "List the AI providers the user has set up in Prompter (Claude Code, Codex CLI, Gemini CLI, DeepSeek, Ollama, OpenAI...) with their models. Use it before agent_run to see which providers and model IDs exist. The entry marked \"you\" is the provider running this session.",
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: 'List agents of other providers', readOnlyHint: true },
      async run(args, ctx) {
        const grant = (ctx && ctx.grant) || {};
        const list = await api().list();
        if (!list.length) return 'No providers are turned on.';
        return list.map(p => `${p.id}${grant.provider === p.id ? ' (you)' : ''}: ${p.name}${p.confirmed ? '' : ' [unconfirmed integration]'}\n  default model: ${p.defaultModel || '(the provider\'s own default)'}\n  models: ${p.models.length ? p.models.join(', ') + (p.moreModels ? `, and ${p.moreModels} more` : '') : '(not listed; any model ID the provider accepts)'}`).join('\n\n');
      },
    },
    {
      name: 'agent_run',
      description: "Hand a task to an agent of another provider and wait for its answer: a second opinion, a review, a search, or a piece of work in a model that suits it better. Use it when the user asks for another model or provider (\"ask Codex\", \"have DeepSeek review this\"), or when a different model is clearly the better tool. The agent starts with no knowledge of this conversation, so the prompt must contain everything it needs: the goal, the relevant files and what to return. It works in this session's folder and can read files; unless mode is \"read\" it can also edit them. It cannot ask questions back. This spends the user's quota or money with that provider, so don't use it for things you can do yourself. To continue with the same agent, pass the sessionId from its previous answer.",
      inputSchema: {
        type: 'object',
        properties: {
          provider: { type: 'string', description: 'Provider id from agents_list, e.g. "codex", "claude", "deepseek", "ollama".' },
          prompt: { type: 'string', description: 'The complete task, self-contained.' },
          model: { type: 'string', description: "Model ID from agents_list. Default: the provider's default model." },
          mode: { type: 'string', enum: ['read', 'edit'], description: '"read": may only read and search (reviews, questions). "edit" (default): may also change files in the folder.' },
          cwd: { type: 'string', description: 'Folder to work in: the session folder (default) or a folder inside it.' },
          sessionId: { type: 'string', description: 'Continue an earlier agent_run conversation with this provider.' },
        },
        required: ['provider', 'prompt'], additionalProperties: false,
      },
      annotations: { title: 'Run an agent of another provider', openWorldHint: true },
      async run(args, ctx) {
        const grant = (ctx && ctx.grant) || {};
        const a = api();
        const str = (k, max) => { const v = args[k]; if (v == null || v === '') return null; if (typeof v !== 'string' || v.length > max || v.includes('\0')) throw new ToolError(`${k} must be a string of at most ${max} characters`); return v; };
        const provider = str('provider', 40), prompt = str('prompt', 200000);
        if (!provider || !/^[a-z][a-z0-9-]{1,39}$/.test(provider)) throw new ToolError('provider must be a provider id from agents_list');
        if (!prompt || !prompt.trim()) throw new ToolError('prompt is required');
        if (args.mode != null && !['read', 'edit'].includes(args.mode)) throw new ToolError('mode must be "read" or "edit"');
        let r;
        try { r = await a.run({ provider, prompt, model: str('model', 200), cwd: folder(args.cwd, grant), sessionId: str('sessionId', 100), readOnly: args.mode === 'read' }); }
        catch (e) { throw new ToolError(String((e && e.message) || e)); }
        const foot = `\n\n[${r.providerName}${r.sessionId ? `, sessionId ${r.sessionId}` : ''}${r.isError ? ', ended with an error' : ''}]`;
        if (r.isError) throw new ToolError(r.text + foot);
        return r.text + foot;
      },
    },
  ];
}

module.exports = { createAgentTools };
