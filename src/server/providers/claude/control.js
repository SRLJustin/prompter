'use strict';
// CLI control channel: a short-lived `claude -p --input-format stream-json` process answering
// control requests (initialize, get_context_usage, get_usage, generate_session_title). Only
// generate_session_title sends anything to a model: the first prompt, to the CLI's title model.

const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawnClaude } = require('./bin');
const { cleanEnv, strippedVars } = require('./env');
const { readSettingsModel, readSpinnerVerbs } = require('./settings');
const { stopProcess } = require('../../proc');
const { commandList } = require('./info');

function claudeControl({ cwd, sessionId, requests, timeoutMs = 30000, extraArgs = [] }) {
  return new Promise((resolve) => {
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
    if (sessionId) args.push('--resume', sessionId);
    args.push(...extraArgs);
    const results = {};
    let proc;
    try { proc = spawnClaude(args, { cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(), env: cleanEnv(), stdio: ['pipe', 'pipe', 'ignore'] }); }
    catch { return resolve(results); }
    const all = [{ subtype: 'initialize' }, ...requests];
    let buf = '', finished = false;
    const finish = () => { if (finished) return; finished = true; clearTimeout(timer); stopProcess(proc); resolve(results); };
    const timer = setTimeout(finish, timeoutMs);
    proc.stdout.on('data', c => {
      buf += c.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'control_response' && ev.response) {
          const r = ev.response;
          const idx = Number(String(r.request_id).slice(1));
          if (!all[idx]) continue;
          results[all[idx].subtype] = r.subtype === 'success' ? r.response : { error: r.error || 'error' };
          if (Object.keys(results).length === all.length) finish();
        }
      }
    });
    proc.stdin.on('error', () => {});
    proc.on('error', finish);
    proc.on('close', finish);
    all.forEach((req, i) => proc.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'r' + i, request: req }) + '\n'));
  });
}

const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

let catalogCache = { at: 0, data: null, pending: null };
async function getCatalog(force) {
  if (!force && catalogCache.data && Date.now() - catalogCache.at < 2 * 60 * 1000) return catalogCache.data;
  if (catalogCache.pending) return catalogCache.pending;
  catalogCache.pending = (async () => {
    // Second read without user settings: a `model` in settings.json is added to the CLI's list
    // even when the account doesn't offer it, so this tells the account's own models apart.
    const [res, bare] = await Promise.all([claudeControl({ requests: [] }), claudeControl({ requests: [], extraArgs: ['--setting-sources', 'project'] })]);
    const init = res.initialize || {};
    const accountValues = bare.initialize && Array.isArray(bare.initialize.models) ? bare.initialize.models.map(m => m.value) : null;
    const data = {
      models: init.models || [],
      accountValues,
      outputStyles: init.available_output_styles || [],
      outputStyle: init.output_style || null,
      agents: (init.agents || []).map(a => ({ name: a.name, description: a.description, model: a.model })),
      commands: commandList((init.commands || []).map(c => ({ name: c.name, description: c.description, argumentHint: c.argumentHint }))),
      spinnerVerbs: readSpinnerVerbs(),
      // A cold reply against a cached one, for a model without price data: a cache write that lasts an hour costs 20 times a read, a 5-minute one 12.5 times.
      cacheWriteRatio: { long: 20, short: 12.5 },
      subscriptionType: init.account && init.account.subscriptionType,
      // Only a one-way hash, used to notice an account switch; the email itself is not kept.
      accountKey: init.account ? crypto.createHash('sha256').update(`${init.account.email}|${init.account.organization}`).digest('hex').slice(0, 16) : null,
      apiProvider: init.account && init.account.apiProvider,
      version: init.claude_code_version,
      permissionMode: init.current_permission_mode,
      fastModeState: init.fast_mode_state, fastModeDisabledReason: init.fast_mode_disabled_reason,
      permissionModes: PERMISSION_MODES,
      efforts: EFFORTS,
      strippedVars,
      settingsModel: readSettingsModel(),
    };
    catalogCache = { at: Date.now(), data, pending: null };
    return data;
  })();
  try { return await catalogCache.pending; } finally { catalogCache.pending = null; }
}
function invalidateCatalog() { catalogCache.at = 0; }

module.exports = { claudeControl, getCatalog, invalidateCatalog, PERMISSION_MODES, EFFORTS };
