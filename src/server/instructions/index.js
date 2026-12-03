'use strict';
// Prompter's instruction sets: system prompts that are not tied to one provider, so every agent
// (Claude Code, Codex CLI, Gemini CLI, the built-in agent for API and local models) can run under
// the same working rules. "Prompter" is the default for new sessions of every provider.
//
// A set is one or more text files from ./sets joined together: most are the shared core plus a
// short working mode; "Minimal" and "General assistant" stand alone. The texts name no tools and
// no vendor, since each agent has its own. .txt, not .md: the packaged app leaves .md files out.
//
// How a provider applies a set is its own business (see each provider's args): Claude Code and
// the built-in agent take it as the system prompt, Gemini CLI as its system prompt file, Codex CLI
// as developer instructions on top of its own base prompt.

const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, 'sets');
const DEFAULT_SET = 'prompter';

/** @type {{ id:string, name:string, description:string, parts:string[] }[]} */
const SETS = [
  { id: 'prompter', name: 'Prompter', description: 'Balanced coding agent: reads first, stays in scope, checks its work', parts: ['core'] },
  { id: 'autonomous', name: 'Autonomous', description: 'Hand over a task and get finished work back; decides for itself, asks at the end', parts: ['core', 'autonomous'] },
  { id: 'collaborative', name: 'Collaborative', description: 'Plans with you, works in small steps and offers choices before deciding', parts: ['core', 'collaborative'] },
  { id: 'architect', name: 'Plan first', description: 'Investigates and writes a plan to follow; changes nothing', parts: ['core', 'architect'] },
  { id: 'reviewer', name: 'Code review', description: 'Reviews changes for bugs and risks, most serious first; edits only when asked', parts: ['core', 'reviewer'] },
  { id: 'debugger', name: 'Debugging', description: 'Finds the cause with evidence before touching code, then the smallest fix', parts: ['core', 'debugger'] },
  { id: 'teacher', name: 'Explain as you go', description: 'Does the work and teaches it: the why, the trade-offs, what to read next', parts: ['core', 'teacher'] },
  { id: 'venice', name: 'Venice rules', description: 'The rules Venice gives its own models: full answers, the language of the prompt, no links it was not given', parts: ['core', 'venice'] },
  { id: 'minimal', name: 'Minimal', description: 'A few lines of rules, for small or local models with little context', parts: ['minimal'] },
  { id: 'assistant', name: 'General assistant', description: 'For work that is not programming: writing, research, files, data', parts: ['assistant'] },
];

const cache = new Map();
const part = name => { if (!cache.has(name)) cache.set(name, fs.readFileSync(path.join(DIR, name + '.txt'), 'utf8').trim()); return cache.get(name); };
const find = id => (typeof id === 'string' ? SETS.find(s => s.id === id) : null) || null;

/** The set's own text, without the environment section. Null for an unknown id. */
function text(id) {
  const s = find(id);
  return s ? s.parts.map(part).join('\n\n') : null;
}

/** For the picker: [{ id, name, description, chars, isDefault }]. */
const list = () => SETS.map(s => ({ id: s.id, name: s.name, description: s.description, chars: text(s.id).length, isDefault: s.id === DEFAULT_SET }));

/**
 * The system prompt for one run: the set plus what the agent should know about where it runs.
 * @param {string} id
 * @param {{ cwd?:string, provider?:string, model?:string, permissions?:string, platform?:string, date?:Date }} [ctx]
 * @returns {string|null} Null for an unknown id.
 */
function render(id, ctx = {}) {
  const body = text(id);
  if (body == null) return null;
  const one = v => String(v).replace(/[\r\n]+/g, ' ').trim();
  const env = [];
  if (ctx.cwd) env.push(`- Working folder: ${one(ctx.cwd)}`);
  env.push(`- Platform: ${one(ctx.platform || process.platform)}`);
  const d = ctx.date || new Date(), two = n => String(n).padStart(2, '0');
  env.push(`- Date: ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`);
  if (ctx.provider) env.push(`- You run as: ${one(ctx.provider)}${ctx.model ? `, model ${one(ctx.model)}` : ''}`);
  if (ctx.permissions) env.push(`- Permissions: ${one(ctx.permissions)}`);
  return `${body}\n\n# Environment\n\n${env.join('\n')}`;
}

const MAX_CUSTOM = 200000;
/**
 * The instructions choice of a request (`instructions` in POST /api/send, untrusted) as text, for
 * providers that take any system prompt: { mode: 'set', id } or { mode: 'custom', text }.
 * Null when the request picks neither (no choice, or the provider's own prompt). Throws on a bad one.
 */
function resolve(ins, ctx) {
  if (!ins || typeof ins !== 'object' || !ins.mode || ins.mode === 'fresh') return null;
  if (ins.mode === 'set') {
    const t = render(ins.id, ctx);
    if (t == null) throw new Error('unknown instruction set');
    return t;
  }
  if (ins.mode === 'custom') {
    if (typeof ins.text !== 'string' || !ins.text.trim()) throw new Error('custom instructions are empty');
    if (ins.text.length > MAX_CUSTOM) throw new Error('custom instructions are too long');
    return ins.text;
  }
  throw new Error('bad instructions mode');
}

module.exports = { SETS, DEFAULT_SET, list, text, render, resolve, has: id => !!find(id) };
