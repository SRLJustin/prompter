'use strict';
// API-equivalent cost per reply.
// Prices come from the CLI's own price data (global config additionalModelCostsCache, USD per
// million tokens). Each reply is written once per content block with the same usage, so replies
// are counted once by message id. Subagent transcripts (<session>/subagents/*.jsonl) are included.

const fs = require('fs');
const path = require('path');
const { readRecords } = require('./transcripts');
const { priceTable } = require('./globalConfig');
const { dayOf } = require('../../stats');

function replyCost(model, u, table) {
  const id = String(model || '').replace(/\[1m\]$/, '');
  let p = table[id];
  if (!p || !u) return null;
  const cr = u.cache_read_input_tokens || 0, cc = u.cache_creation || {};
  const w1h = cc.ephemeral_1h_input_tokens || 0;
  const w5m = cc.ephemeral_5m_input_tokens != null ? cc.ephemeral_5m_input_tokens : Math.max(0, (u.cache_creation_input_tokens || 0) - w1h);
  const inp = u.input_tokens || 0, out = u.output_tokens || 0;
  if (u.speed === 'fast' && p.fast) p = { ...p, ...p.fast };
  if (p.longPrompt && inp + cr + w5m + w1h > p.longPrompt.abovePromptTokens) p = { ...p, ...p.longPrompt };
  const web = (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
  const usd = (inp * p.inputTokens + out * p.outputTokens + w5m * p.promptCacheWriteTokens + w1h * (p.promptCacheWrite1hTokens ?? p.promptCacheWriteTokens * 1.6) + cr * p.promptCacheReadTokens) / 1e6 + web * (p.webSearchRequests || 0);
  return { usd, inp, out, cr, cw: w5m + w1h };
}
function costFromRecords(recs, table, into, bucket) {
  const seen = new Map();
  for (const r of recs) if (r.type === 'assistant' && r.message && r.message.id && r.message.usage && r.message.model !== '<synthetic>') seen.set(r.message.id, r);
  for (const [mid, r] of seen) {
    const c = replyCost(r.message.model, r.message.usage, table);
    const m = r.message.model;
    const b = into.byModel[m] || (into.byModel[m] = { usd: 0, replies: 0, inp: 0, out: 0, cr: 0, cw: 0, priced: !!c });
    b.replies++;
    // The same figures by the day of the reply, for the lifetime stats ('?': no time recorded).
    const t = Date.parse(r.timestamp), day = into.byDay[t ? dayOf(t) : '?'] || (into.byDay[t ? dayOf(t) : '?'] = {});
    const db = day[m] || (day[m] = { usd: 0, replies: 0, inp: 0, out: 0, cr: 0, cw: 0 });
    db.replies++;
    if (!c) { into.unpriced.add(m); continue; }
    b.usd += c.usd; b.inp += c.inp; b.out += c.out; b.cr += c.cr; b.cw += c.cw;
    db.usd += c.usd; db.inp += c.inp; db.out += c.out; db.cr += c.cr; db.cw += c.cw;
    into.total += c.usd; into[bucket] += c.usd;
    if (bucket === 'main') into.perReply[mid] = c.usd;
  }
}
function sessionCost(file, recs) {
  const table = priceTable();
  const into = { total: 0, main: 0, subagents: 0, byModel: {}, byDay: {}, unpriced: new Set(), perReply: {} };
  costFromRecords(recs || readRecords(file), table, into, 'main');
  const subDir = path.join(path.dirname(file), path.basename(file, '.jsonl'), 'subagents');
  let subs = [];
  try { subs = fs.readdirSync(subDir).filter(f => f.endsWith('.jsonl')); } catch {}
  for (const f of subs) { try { costFromRecords(readRecords(path.join(subDir, f)), table, into, 'subagents'); } catch {} }
  return { total: into.total, main: into.main, subagents: into.subagents, subagentFiles: subs.length, byModel: into.byModel, byDay: into.byDay, unpriced: [...into.unpriced], perReply: into.perReply };
}

module.exports = { sessionCost, replyCost };
