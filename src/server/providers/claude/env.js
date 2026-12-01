'use strict';
// Environment for every `claude` process Prompter launches.
//
// When Prompter is started from inside another Claude session (e.g. the desktop app), that
// session's CLAUDE_* variables would leak into every CLI run and change its behaviour
// (entrypoint, effort, host session ids). Strip them so runs behave like a plain terminal.
// Prompter's own PROMPTER_* variables (e.g. PROMPTER_DATA_DIR, PROMPTER_MCP_TOKEN) never reach child processes.

const { stripAppImageEnv } = require('../../hostEnv');

const KEEP_CLAUDE_VARS = new Set(['CLAUDE_CONFIG_DIR']);
const STRIP_VARS = new Set([
  'CLAUDECODE', 'MCP_SERVER_CONNECTION_BATCH_SIZE', 'MCP_CONNECTION_NONBLOCKING',
  'DISABLE_MICROCOMPACT', 'DISABLE_AUTOUPDATER', 'CLAUDE_BIN', 'CLAUDE_ARGS',
  // Electron sets this for its own node mode; it must not leak into a node-based CLI shim.
  'ELECTRON_RUN_AS_NODE',
]);

function shouldStrip(k) {
  if (STRIP_VARS.has(k)) return true;
  if (k.startsWith('PROMPTER_')) return true;
  return k.startsWith('CLAUDE') && !KEEP_CLAUDE_VARS.has(k);
}

function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!shouldStrip(k)) env[k] = v;
  return Object.assign(stripAppImageEnv(env), extra || {});
}

/** Remove inherited Claude session variables from an env object (for plain shells). */
function scrubEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!shouldStrip(k)) out[k] = v;
  return out;
}

const strippedVars = Object.keys(process.env).filter(k => shouldStrip(k) && !k.startsWith('PROMPTER_'));

module.exports = { cleanEnv, scrubEnv, strippedVars };
