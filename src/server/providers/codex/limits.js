'use strict';
// The Codex plan's usage windows (the five-hour and weekly limits of a ChatGPT plan) and its
// credits, in the shape the sidebar shows (../claude/limits.js makeWindow).
//
// Two sources, both written from the CLI's source (codex-rs/protocol/src/protocol.rs
// RateLimitSnapshot; app-server-protocol v2 account/rateLimits/read):
//  - the app-server's account/rateLimits/read (camelCase: usedPercent, windowDurationMins,
//    resetsAt), asked by starting `codex app-server` for a moment: no model call, nothing billed;
//  - the rollout files: every token_count event of a session carries the snapshot of that moment
//    (snake_case: used_percent, window_minutes, resets_at; resets_in_seconds before resets_at
//    existed). Works with any CLI version and without starting anything, but is only as recent as
//    the last reply.
// Credentials are never read: the CLI asks its own server.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { makeWindow } = require('../claude/limits');
const { createRpc } = require('../../agent/rpc');

const DOT = String.fromCharCode(0xB7); // middle dot; source files stay ASCII
const num = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const pick = (o, ...keys) => { for (const k of keys) if (o && o[k] != null) return o[k]; return undefined; };

/** One RateLimitWindow (either spelling) -> a window, or null. `at`: when it was recorded (ms). */
function windowOf(w, key, scope, at) {
  if (!w || typeof w !== 'object') return null;
  const percent = num(pick(w, 'usedPercent', 'used_percent'));
  if (percent == null) return null;
  const mins = num(pick(w, 'windowDurationMins', 'window_minutes', 'windowMinutes'));
  let resets = num(pick(w, 'resetsAt', 'resets_at'));
  if (resets != null) resets = resets > 1e12 ? resets : resets * 1000;
  else { const inSec = num(pick(w, 'resetsInSeconds', 'resets_in_seconds')); if (inSec != null) resets = (at || Date.now()) + inSec * 1000; }
  const scopeModel = scope || null;
  // A ChatGPT plan has a five-hour and a weekly window; other lengths are named by their hours.
  if (mins != null && Math.abs(mins - 300) <= 30) return makeWindow({ key, group: 'session', percent, resetsAt: resets, scopeModel });
  if (mins == null || mins >= 6 * 1440) return makeWindow({ key, group: 'weekly', percent, resetsAt: resets, scopeModel });
  const h = mins >= 1440 ? `${Math.round(mins / 1440)}-day` : `${Math.round(mins / 60) || 1}-hour`;
  const label = `${h[0].toUpperCase()}${h.slice(1)}${scopeModel ? ` ${DOT} ${scopeModel}` : ''}`;
  return { key, group: 'other', label, short: h + (scopeModel ? ` ${scopeModel}` : ''), percent: Math.max(0, percent), resetsAt: resets, startedAt: resets ? resets - mins * 60000 : null, scopeModel, scopeMatch: null, active: false, severity: null };
}

/**
 * A RateLimitSnapshot (and the app-server's per-limit list) -> { limits: [windows..., balance?] }.
 * The default limit ("codex") is the plan's own; others (a model with a quota of its own) are
 * named by their limit name.
 */
function limitsOf(snapshot, byId, at) {
  const out = [];
  const snaps = [];
  if (snapshot && typeof snapshot === 'object') snaps.push(snapshot);
  if (byId && typeof byId === 'object') for (const s of Object.values(byId)) if (s && typeof s === 'object' && !snaps.some(x => (pick(x, 'limitId', 'limit_id') || 'codex') === (pick(s, 'limitId', 'limit_id') || 'codex'))) snaps.push(s);
  let credits = null;
  for (const s of snaps) {
    const id = String(pick(s, 'limitId', 'limit_id') || 'codex');
    const scope = id === 'codex' ? null : String(pick(s, 'limitName', 'limit_name') || id);
    for (const [k, w] of [['primary', s.primary], ['secondary', s.secondary]]) { const x = windowOf(w, `${id}:${k}`, scope, at); if (x) out.push(x); }
    if (!credits && s.credits && typeof s.credits === 'object') credits = s.credits;
  }
  // The one closest to its limit is the one that applies.
  const top = out.reduce((a, w) => (!a || w.percent > a.percent ? w : a), null);
  if (top && top.percent > 0) top.active = true;
  out.sort((a, b) => (a.group === 'weekly' ? 0 : 1) - (b.group === 'weekly' ? 0 : 1) || (a.scopeModel ? 1 : 0) - (b.scopeModel ? 1 : 0));
  const bal = credits && pick(credits, 'hasCredits', 'has_credits') && !credits.unlimited ? num(credits.balance) : null;
  if (bal != null) out.push({ label: 'Credits', amount: bal, currency: 'credits' });
  return out;
}

/** The newest rate-limit snapshot in the rollouts, as { limits, at }, or null. */
function fromRollouts(listFiles, { maxFiles = 6, tail = 256 * 1024 } = {}) {
  const files = listFiles().map(f => { let m = 0; try { m = fs.statSync(f.file).mtimeMs; } catch {} return { ...f, m }; }).sort((a, b) => b.m - a.m).slice(0, maxFiles);
  for (const f of files) {
    let text = '';
    try {
      if (f.file.endsWith('.zst')) text = zlib.zstdDecompressSync(fs.readFileSync(f.file)).toString('utf8');
      else { const size = fs.statSync(f.file).size, start = Math.max(0, size - tail), fd = fs.openSync(f.file, 'r'); try { const b = Buffer.alloc(size - start); fs.readSync(fd, b, 0, b.length, start); text = b.toString('utf8'); } finally { fs.closeSync(fd); } }
    } catch { continue; }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"rate_limits"')) continue;
      let r; try { r = JSON.parse(lines[i]); } catch { continue; }
      const p = r && r.payload, rl = p && p.type === 'token_count' ? p.rate_limits : null;
      if (!rl) continue;
      const at = Date.parse(r.timestamp) || f.m;
      const limits = limitsOf(rl, null, at);
      if (limits.length) return { limits, at };
    }
  }
  return null;
}

/** account/rateLimits/read from a short-lived `codex app-server`, as { limits, at }, or null. */
function fromAppServer(command, { env = process.env, timeoutMs = 15000 } = {}) {
  return new Promise(resolve => {
    let child, done = false;
    const finish = v => { if (done) return; done = true; clearTimeout(timer); try { child.stdin.end(); } catch {} setTimeout(() => { try { child.kill(); } catch {} }, 500).unref(); resolve(v); };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try { child = spawn(command.file, command.args, { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, windowsVerbatimArguments: !!command.verbatim }); }
    catch { return finish(null); }
    child.on('error', () => finish(null));
    child.on('exit', () => finish(null));
    child.stdin.on('error', () => {});
    const rpc = createRpc({ write: s => child.stdin.write(s) }, { version: false, onRequest: () => Promise.reject(Object.assign(new Error('not supported'), { code: -32601 })) });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => rpc.feed(d));
    (async () => {
      await rpc.request('initialize', { clientInfo: { name: 'prompter', title: 'Prompter', version: '' }, capabilities: { experimentalApi: false, requestAttestation: false } });
      rpc.notify('initialized');
      const r = await rpc.request('account/rateLimits/read');
      const limits = limitsOf(r && r.rateLimits, r && r.rateLimitsByLimitId, Date.now());
      finish(limits.length ? { limits, at: Date.now() } : null);
    })().catch(() => finish(null));
  });
}

module.exports = { limitsOf, windowOf, fromRollouts, fromAppServer };
