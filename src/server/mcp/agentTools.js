'use strict';
// MCP tools that let a session hand work to an agent of another provider (Settings > Providers):
// a Claude Code session can ask Codex, a DeepSeek session can ask Claude, and so on. The work runs
// as an ordinary Prompter session of that provider, shown as a subchat of the session that asked:
// inside its agent_run step and under it in the sidebar, where the user can open it.
//
// Limits: the delegate works in the caller's session folder (or below it), never with full access
// ("read" = read-only, otherwise that provider's edit mode), and of the built-in tools gets only
// the permission prompt: it asks the user, in its own chat, for what its mode refuses (a shell
// command, say), and cannot delegate further. Several can run at the same time. A few run at a time. The user can turn this off in Settings.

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
        return list.map(p => `${p.id}${grant.provider === p.id ? ' (you)' : ''}: ${p.name}\n  default model: ${p.defaultModel || '(the provider\'s own default)'}\n  models: ${p.models.length ? p.models.join(', ') + (p.moreModels ? `, and ${p.moreModels} more` : '') : '(not listed; any model ID the provider accepts)'}`).join('\n\n');
      },
    },
    {
      name: 'agent_run',
      description: "Hand a task to an agent of another provider and wait for its answer: a second opinion, a review, a search, or a piece of work in a model that suits it better. Use it when the user asks for another model or provider (\"ask Codex\", \"have DeepSeek review this\"), or when a different model is clearly the better tool. The agent starts with no knowledge of this conversation, so the prompt must contain everything it needs: the goal, the relevant files and what to return. It works in this session's folder and can read files; unless mode is \"read\" it can also edit them. Whatever its mode does not cover (running a shell command such as ssh, for most providers) it asks the user for, in its own chat under this one: the call then waits for the user's answer, so say in your reply that an approval may be waiting, and never change the user's permission settings to get around it. It cannot ask you questions back. Up to 3 calls can run at the same time; each needs its own provider argument. This spends the user's quota or money with that provider, so don't use it for things you can do yourself. To continue with the same agent, pass the sessionId from its previous answer.",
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
        required: ['provider', 'prompt'],
      },
      annotations: { title: 'Run an agent of another provider', openWorldHint: true },
      // Takes as long as the other agent's whole turn: the caller's other calls (a second agent_run
      // among them) must not wait in line behind it.
      detached: true,
      async run(args, ctx) {
        const grant = (ctx && ctx.grant) || {};
        const a = api();
        const str = (k, max) => { const v = args[k]; if (v == null || v === '') return null; if (typeof v !== 'string' || v.length > max || v.includes('\0')) throw new ToolError(`${k} must be a string of at most ${max} characters`); return v; };
        let provider = str('provider', 40);
        const prompt = str('prompt', 200000), model = str('model', 200);
        // A call without a provider is a common slip (the model is named, the provider forgotten).
        // The model says which provider is meant when only one has it; otherwise the error names
        // what is missing and what can be given, so the caller does not go looking elsewhere.
        if (!provider) {
          const list = await a.list();
          const ids = list.map(p => p.id).join(', ') || '(none are turned on)';
          if (!model) throw new ToolError(`provider is missing: give the id of the provider to run, one of: ${ids}`);
          const has = list.filter(p => p.models.includes(model) || p.defaultModel === model);
          if (has.length !== 1) throw new ToolError(`provider is missing, and model "${model.slice(0, 80)}" ${has.length ? `is offered by several providers (${has.map(p => p.id).join(', ')})` : 'is not in the list of any provider'}: give provider as well, one of: ${ids}`);
          provider = has[0].id;
        }
        if (!/^[a-z][a-z0-9-]{1,39}$/.test(provider)) throw new ToolError(`provider "${provider.slice(0, 40)}" is not a provider id: use one from agents_list`);
        if (!prompt || !prompt.trim()) throw new ToolError('prompt is required');
        if (args.mode != null && !['read', 'edit'].includes(args.mode)) throw new ToolError('mode must be "read" or "edit"');
        let r;
        try { r = await a.run({ provider, prompt, model, cwd: folder(args.cwd, grant), sessionId: str('sessionId', 100), readOnly: args.mode === 'read', parent: { sessionId: grant.sessionId || null, runId: grant.turn || null } }); }
        catch (e) { throw new ToolError(String((e && e.message) || e)); }
        const foot = `\n\n[${r.providerName}${r.sessionId ? `, sessionId ${r.sessionId}` : ''}${r.isError ? ', ended with an error' : ''}]`;
        if (r.isError) throw new ToolError(r.text + foot);
        return r.text + foot;
      },
    },
  ];
}

module.exports = { createAgentTools };
