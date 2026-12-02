'use strict';
// The model picker's list: the models the CLI reports for the signed-in account (its /model
// catalog), priced from the CLI's own price data. Optional access checks send one tiny request
// per model (no tools, a one-line system prompt, nothing saved) and are cached for 24h.

const os = require('os');
const { spawnClaude } = require('./bin');
const { cleanEnv } = require('./env');
const { getCatalog } = require('./control');
const { priceTable } = require('./globalConfig');
const { listSessionFiles, sessionMeta } = require('./transcripts');
const { readSettingsModel } = require('./settings');
const { stopProcess } = require('../../proc');
const { createModelCatalog } = require('./modelCatalog');

const FAMILY_ORDER = ['fable', 'mythos', 'opus', 'sonnet', 'haiku'];
// The CLI separates a model's name from its blurb with " <middle dot> "; built from the code
// point because source files stay ASCII (see .githooks).
const SEP = ` ${String.fromCharCode(0xB7)} `;
function modelKey(id) {
  const m = String(id).match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-(\d{8}))?/);
  if (!m) return [99, 0, 0];
  const fam = FAMILY_ORDER.indexOf(m[1]);
  const minor = m[3] && m[3].length <= 2 ? Number(m[3]) : 0;
  return [fam < 0 ? 98 : fam, -Number(m[2]), -minor];
}
function prettyId(id) {
  const m = String(id).match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-(\d{8}))?/);
  if (!m) return id;
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? '.' + m[3] : ''}`;
}

/** @param {{ state: object, save: () => void }} store  Prompter's persisted state. */
function createModels(store, dataDir = null) {
  const st = () => store.state;
  const builtIn = createModelCatalog(dataDir);
  const probing = new Map();
  const probeQueue = [];
  let probeActive = 0;

  function probeModel(value) {
    if (probing.has(value)) return probing.get(value);
    const pr = new Promise(resolve => {
      const done = (status) => { st().modelStatus[value] = status; store.save(); probing.delete(value); resolve(status); };
      const args = ['-p', '--model', value, '--output-format', 'json', '--no-session-persistence', '--tools', '', '--system-prompt', 'Reply with OK.', '--setting-sources', ''];
      let proc;
      try { proc = spawnClaude(args, { cwd: os.tmpdir(), env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch (e) { return done({ ok: false, at: Date.now(), resolved: null, error: e.message }); }
      let out = '', err = '';
      const t = setTimeout(() => stopProcess(proc), 90000);
      proc.stdout.on('data', c => { out += c; });
      proc.stderr.on('data', c => { err += c; });
      proc.on('error', () => {});
      proc.on('close', () => {
        clearTimeout(t);
        let r; try { r = JSON.parse(out); } catch { r = null; }
        const ok = !!r && !r.is_error;
        done({ ok, at: Date.now(), resolved: r && r.modelUsage ? Object.keys(r.modelUsage)[0] : null, error: ok ? null : String((r && r.result) || err || out || 'no response').slice(0, 300) });
      });
      proc.stdin.on('error', () => {});
      proc.stdin.end('Reply with exactly: OK');
    });
    probing.set(value, pr);
    return pr;
  }
  // Background checks, a few at a time; they never block the list.
  function queueProbe(value) {
    if (probing.has(value) || probeQueue.includes(value)) return;
    probeQueue.push(value); pumpProbes();
  }
  function pumpProbes() {
    while (probeActive < 3 && probeQueue.length) {
      const v = probeQueue.shift(); probeActive++;
      probeModel(v).finally(() => { probeActive--; pumpProbes(); });
    }
  }

  function markUnavailable(id, error) {
    st().modelStatus[id] = { ok: false, at: Date.now(), resolved: null, error: String(error || 'Reply failed: model not available').slice(0, 300) };
    store.save();
  }

  async function listModels({ recheck, probe }) {
    const cat = await getCatalog().catch(() => ({ models: [] }));
    const s = st();
    if (cat.accountKey && s.modelStatusAccount !== cat.accountKey) {
      s.modelStatus = {}; s.modelStatusAccount = cat.accountKey; store.save();
    }
    const costs = priceTable();
    const rows = new Map();
    const offered = cat.accountValues ? new Set(cat.accountValues) : null;
    for (const m of cat.models || []) {
      if (m.value === 'default') continue;
      if (offered && !offered.has(m.value)) continue; // added from settings.json, not offered by the account
      const id = String(m.resolvedModel || m.value).replace(/\[1m\]$/, '');
      if (!rows.has(id)) rows.set(id, { id, label: prettyId(id), blurb: '', aliases: [], catalog: null, has1m: false, sessions: 0, usedAt: null });
      const r = rows.get(id);
      if (/\[1m\]$/.test(m.value)) r.has1m = true;
      if (!/^claude-/.test(m.value)) r.aliases.push(m.value);
      if (!r.catalog || /\[1m\]$/.test(r.catalog.value)) r.catalog = m;
      const d = m.description || '';
      if (m.displayName && !/default|custom/i.test(m.displayName)) r.label = m.displayName;
      else if (d.includes(SEP)) r.label = d.split(SEP)[0];
      if (!/\d/.test(r.label)) r.label = prettyId(id); // "Opus" alone is ambiguous next to older Opus versions
      const blurb = d.includes(SEP) ? d.split(SEP).slice(1).join(SEP) : (/custom model/i.test(d) ? '' : d);
      if (blurb && !r.blurb) r.blurb = blurb;
    }
    // Every other model the CLI knows (its price table) and any a session used: the /model menu
    // only lists the newest of each family, but older and other models can be picked too.
    const known = id => rows.has(id) || [...rows.values()].some(r => r.aliases.includes(id));
    const extra = id => { if (/^claude-[a-z]+-\d/.test(id) && !known(id)) rows.set(id, { id, label: prettyId(id), blurb: '', aliases: [], catalog: null, has1m: false, sessions: 0, usedAt: null, extra: true }); };
    for (const id of Object.keys(costs)) extra(id);
    const metas = [];
    for (const f of listSessionFiles()) { let meta; try { meta = sessionMeta(f); } catch { continue; } metas.push(meta); if (meta.model) extra(String(meta.model).replace(/\[1m\]$/, '')); }
    const limits = s.modelLimits || {};
    const builtInModels = await builtIn.get().catch(() => ({}));
    const builtInFor = id => builtInModels[id] || builtInModels[String(id).replace(/-\d{8}$/, '')] || null;
    for (const r of rows.values()) {
      r.pricing = costs[r.id] || null;
      // Context window: what the CLI reported for this model, else 1M when it offers a 1M variant.
      // Context window: what the CLI reported for this model in a reply, else its built-in catalog
      // (the larger window when a 1M variant is offered), else 1M when the menu has a 1M variant.
      // Standard window, and the larger one where the model has a 1M variant ("[1m]"): e.g. Opus
      // 4.6 is 200K unless 1M is picked; 4.7 and later are 1M natively (no choice to make).
      const l = limits[r.id] || r.aliases.map(a => limits[a]).find(Boolean);
      const l1m = limits[r.id + '[1m]'];
      const b = builtInFor(r.id);
      r.contextWindow = l?.contextWindow || b?.window || null;
      const big = l1m?.contextWindow || b?.maxWindow || (r.has1m && !b ? 1000000 : null);
      r.window1m = big && (!r.contextWindow || big > r.contextWindow) ? big : null;
      r.has1m = !!r.window1m;
      if (!r.contextWindow && !r.window1m && r.catalog && /\[1m\]$/.test(r.catalog.value)) r.contextWindow = 1000000;
      r.maxOutputTokens = l?.maxOutputTokens || b?.maxOutput || null;
      r.cutoff = b?.cutoff || null;
      const fm = r.id.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/);
      r.family = fm ? fm[1] : 'other';
      r.version = fm ? Number(fm[2]) * 100 + Number(fm[3] || 0) : 0;
    }
    for (const meta of metas) {
      const r = meta.model && rows.get(String(meta.model).replace(/\[1m\]$/, ''));
      if (!r) continue;
      r.sessions++;
      if (!r.usedAt || meta.mtime > r.usedAt) r.usedAt = meta.mtime;
    }
    const list = [...rows.values()].sort((a, b) => { const x = modelKey(a.id), y = modelKey(b.id); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || a.id.localeCompare(b.id); });
    // newest version of each family
    const latest = {};
    for (const r of list) if (r.family !== 'other' && (!latest[r.family] || r.version > latest[r.family].version)) latest[r.family] = r;
    for (const r of list) {
      r.latest = latest[r.family] === r;
      r.status = s.modelStatus[r.id] || r.aliases.map(x => s.modelStatus[x]).find(Boolean) || null;
      r.checking = probing.has(r.id) || probeQueue.includes(r.id);
      const fresh = r.status && Date.now() - r.status.at < 24 * 3600e3;
      if ((recheck || (probe && !fresh)) && !r.checking) { queueProbe(r.id); r.checking = true; }
    }
    const sm = readSettingsModel();
    const smId = sm ? String(sm).replace(/\[1m\]$/, '') : null;
    const settingsModelOffered = !sm || list.some(r => r.id === smId || r.aliases.includes(smId));
    return { models: list, settingsModel: sm, settingsModelOffered, defaultModel: (cat.models || []).find(m => m.value === 'default') || null, account: cat.subscriptionType || null };
  }

  return { listModels, queueProbe, markUnavailable };
}

module.exports = { createModels };
