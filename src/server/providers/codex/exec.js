'use strict';
// Code-mode exec carries a JavaScript program. Read literal arguments only; never run
// transcript code. One outer call has one result, even for a batch of commands.
const { parse } = require('acorn');

function literal(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked;
}

function field(node, key) {
  if (node?.type !== 'ObjectExpression') return;
  let value;
  for (const p of node.properties) {
    if (p.type !== 'Property' || p.computed) return;
    if ((p.key.name ?? p.key.value) === key) value = p.value;
  }
  return value;
}

function callOf(node, stored) {
  if (node?.type === 'AwaitExpression') return callOf(node.argument, stored);
  if (node?.type === 'MemberExpression' && !node.computed && node.property.name === 'output') return callOf(node.object, stored);
  if (node?.type !== 'CallExpression') return;
  const fn = node.callee, arg = node.arguments[0];
  if (fn.type === 'Identifier' && ['text', 'image'].includes(fn.name) && node.arguments.length === 1) return callOf(arg, stored);
  // Codex commonly stores a shell helper and invokes it as await eval(load("..."))(`cmd`).
  if (fn.type === 'CallExpression' && fn.callee.name === 'eval' && fn.arguments[0]?.callee?.name === 'load') {
    const command = literal(arg) ?? (stored && arg?.callee?.name === 'load' && literal(arg.arguments[0]) === stored.key ? stored.command : undefined);
    const key = literal(fn.arguments[0].arguments[0]);
    if (command?.startsWith('*** Begin Patch')) return { name: 'apply_patch', input: { patch: command } };
    if (command && typeof key === 'string' && /^(?:sh|shell|cmd|run|exec|bash|host|[a-z]?)$/i.test(key)) return { name: 'Bash', input: { command } };
  }
  if (fn.type !== 'MemberExpression' || fn.computed || fn.object.name !== 'tools') return;
  switch (fn.property.name) {
    case 'exec_command': {
      const command = literal(field(arg, 'cmd'));
      if (command) return { name: 'Bash', input: { command } };
      break;
    }
    case 'write_stdin': {
      const chars = literal(field(arg, 'chars')), session = field(arg, 'session_id')?.value;
      if (chars !== undefined && Number.isInteger(session)) return { name: 'TerminalInput', input: { session, chars } };
      break;
    }
    case 'apply_patch': {
      const patch = literal(arg);
      if (patch) return { name: 'apply_patch', input: { patch } };
      break;
    }
    case 'view_image': {
      const path = literal(field(arg, 'path'));
      if (path) return { name: 'Read', input: { file_path: path } };
      break;
    }
    case 'web__run': {
      const queries = field(arg, 'search_query')?.elements?.map(q => literal(field(q, 'q')));
      if (queries?.length && queries.every(Boolean)) return { name: 'WebSearch', input: { query: queries.join(' | ') } };
      break;
    }
  }
}

function execStep(source) {
  try {
    const { body } = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
    // A common two-line form saves the result before printing it.
    if (body.length === 2 && body[0].declarations?.length === 1) {
      const { id, init } = body[0].declarations[0], print = body[1].expression;
      if (id.type === 'Identifier' && print?.callee?.name === 'text' && print.arguments.length === 1) {
        const out = print.arguments[0];
        if (out.name === id.name || (out.object?.name === id.name && out.property.name === 'output')) {
          const step = callOf(init);
          if (step) return step;
        }
      }
    }
    // A command may be stored and passed to a helper in the same script.
    const first = body[0]?.expression;
    if (body.length === 2 && first?.callee?.name === 'store') {
      const key = literal(first.arguments[0]), command = literal(first.arguments[1]);
      if (key && command) {
        const step = callOf(body[1].expression, { key, command });
        if (step?.input.command === command) return step;
      }
    }
    const calls = body.map(s => callOf(s.expression));
    if (calls.length === 2 && calls[0]?.name === 'TerminalInput' && !calls[0].input.chars && calls[1]?.name === 'Bash') {
      const { session } = calls[0].input, { command } = calls[1].input;
      return { name: 'Bash', input: { command, description: `${command} (after waiting for terminal ${session})` } };
    }
    if (calls.length === 1 && calls[0]) return calls[0];
    if (calls.length && calls.every(c => c?.name === 'Bash')) {
      return { name: 'Bash', input: { command: calls.map(c => c.input.command).join('\n') } };
    }
  } catch { /* Partial or unfamiliar JavaScript stays readable as source. */ }
  return { name: 'JavaScript', input: { script: source } };
}

function execResult(result, step) {
  const header = /^Script (completed|failed)\r?\nWall time [\d.]+ seconds?\r?\nOutput:\r?\n/.exec(result.content);
  if (header) {
    result.content = result.content.slice(header[0].length);
    if (header[1] === 'failed') result.is_error = true;
  }
  // A lone shell command prints the tool's own answer: { output, exit_code, ... } (seen with CLI 0.177).
  if (step && step.name === 'Bash' && /^\s*\{/.test(result.content)) {
    try {
      const j = JSON.parse(result.content);
      if (j && typeof j.output === 'string') {
        result.content = j.output;
        if (typeof j.exit_code === 'number' && j.exit_code !== 0) result.is_error = true;
      }
    } catch { /* not that answer: shown as printed */ }
  }
  return result;
}

module.exports = { execStep, execResult };
