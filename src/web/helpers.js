// Pure helpers shared by the UI (app.js) and the unit tests: sidebar ordering, the
// conversation-cost chip's plan-limit share and the rows of a diff. No DOM access here.
'use strict';

// UI glyphs, built from their code points. Source files stay plain ASCII (the commit hooks in
// .githooks reject other bytes and their escape or entity spellings), so a glyph the UI really
// shows is written as GL.<name> here and used from every other UI script.
var GL = (() => {
  const cp = Object.entries({
    dot: 0xB7, approx: 0x2248, times: 0xD7, minus: 0x2212, hdots: 0x22EF, vdots: 0x22EE, check: 0x2713,
    cross: 0x2715, starOn: 0x2605, starOff: 0x2606, ge: 0x2265, warn: 0x26A0, submenu: 0x25B8,
    bullet: 0x2022, right: 0x2192, left: 0x2190, up: 0x2191, down: 0x2193,
    shift: 0x21E7, cmd: 0x2318, opt: 0x2325, ctrl: 0x2303, enter: 0x21A9, backspace: 0x232B,
  });
  return Object.freeze(Object.fromEntries(cp.map(([k, v]) => [k, String.fromCodePoint(v)])));
})();

var PLogic = (() => {
  // ---------------------------------------------------------------- sidebar order
  /**
   * Order `natural` (ids/keys in their default order) by a saved order. Items the saved order
   * doesn't know yet go first, keeping their natural order (new sessions by recency), except
   * those in `tail`, which go last (e.g. the Archived group). Saved entries no longer present
   * are skipped.
   */
  function mergeOrder(saved, natural, tail) {
    const have = new Set(natural), known = new Set(Array.isArray(saved) ? saved : []);
    const t = new Set(tail || []);
    const head = natural.filter(x => !known.has(x) && !t.has(x));
    const mid = (Array.isArray(saved) ? saved : []).filter((x, i, a) => have.has(x) && a.indexOf(x) === i);
    const end = natural.filter(x => !known.has(x) && t.has(x));
    return [...head, ...mid, ...end];
  }
  /** `list` with `item` moved to index `to` (counted in the list without the item); adds it if absent. */
  function moveTo(list, item, to) {
    const out = list.filter(x => x !== item);
    out.splice(Math.max(0, Math.min(to, out.length)), 0, item);
    return out;
  }
  /**
   * The order to save after a move: the visible order, plus saved entries that aren't visible
   * right now (an empty Pinned group, a folder whose sessions are archived) kept after them,
   * so their place isn't forgotten. Capped at `max` entries.
   */
  function nextSaved(visible, saved, max = 1000) {
    const v = new Set(visible);
    return [...visible, ...(Array.isArray(saved) ? saved : []).filter(x => !v.has(x))].slice(0, max);
  }

  // ---------------------------------------------------------------- plan-limit share
  /** Does a plan window count usage of this model? Scoped windows name a part of the model id. */
  function countsAgainst(limit, modelId) {
    if (!limit.scopeMatch) return true;
    return String(modelId || '').toLowerCase().split(/[^a-z0-9]+/).includes(limit.scopeMatch);
  }
  /**
   * Share of a plan window that `usdByModel` ({ modelId: API-priced USD }) used. Of the
   * calibrated windows, picks the one this usage moves the most (each window counts only the
   * models it applies to). null when there is no calibrated window or no cost.
   */
  function planShare(limits, usdByModel) {
    let best = null;
    for (const l of limits || []) {
      if (!l.usdPerPercent) continue;
      let usd = 0;
      for (const [m, v] of Object.entries(usdByModel || {})) if (v > 0 && countsAgainst(l, m)) usd += v;
      if (!(usd > 0)) continue;
      const pct = usd / l.usdPerPercent;
      if (!best || pct > best.pct) best = { pct, label: l.short || l.label, limit: l };
    }
    return best;
  }
  /** "0.034%", "<0.001%", "12.345%": three decimals, for the conversation-cost chip. */
  const fmtPct3 = x => !(x >= 0.001) ? '<0.001%' : x.toFixed(3) + '%';
  /** "$0.42", "$123.45". */
  const usd2 = n => '$' + (Number(n) || 0).toFixed(2);
  /**
   * Text and tooltip of the conversation-cost chip. mode: 'both' (% then $ in brackets), 'pct',
   * 'usd', 'off'. share: planShare() result or null (API billing, or still calibrating), in
   * which case it falls back to dollars.
   */
  function costChip({ mode = 'both', usd, share, billing }) {
    if (mode === 'off' || !(usd > 0)) return null;
    const api = 'What this conversation would cost with API billing';
    if (!share || mode === 'usd') {
      const calibrating = !share && billing !== 'api' && mode !== 'usd';
      return { text: usd2(usd), title: calibrating ? `${api}. Share of your plan limit: still calibrating (needs a few percent of use in a window).` : api };
    }
    const pct = fmtPct3(share.pct);
    const title = `${GL.approx}${pct} of your ${share.label} limit; ${usd2(usd)} at API prices. Estimated from your own replies since the window started.`;
    return { text: mode === 'pct' ? pct : `${pct} (${usd2(usd)})`, title };
  }

  return { mergeOrder, moveTo, nextSaved, countsAgainst, planShare, fmtPct3, usd2, costChip };
})();

// ---------------------------------------------------------------- diffs
var PDiff = (() => {
  /**
   * Patch hunks ({ oldStart, newStart, lines: [' same', '-gone', '+new'], header? }) -> the rows
   * of a diff: { t: ' ' | 'a' | 'd', text, no }. `no` is the line's number in the new file (in the
   * old one for a removed line); a hunk without start lines gives rows without it. A { gap: true }
   * row parts two hunks and carries a hunk's header, if it has one.
   */
  function hunkRows(hunks) {
    const rows = []; let add = 0, del = 0;
    (hunks || []).forEach((h, k) => {
      if (k || h.header) rows.push({ gap: true, ...(h.header ? { label: h.header } : {}) });
      const numbered = Number.isFinite(h.oldStart) && Number.isFinite(h.newStart);
      let o = h.oldStart, n = h.newStart;
      for (const raw of h.lines || []) {
        const line = String(raw), c = line[0], text = line.slice(1);
        if (c === '\\') continue; // "\ No newline at end of file"
        if (c === '+') { rows.push({ t: 'a', text, ...(numbered ? { no: n } : {}) }); n++; add++; }
        else if (c === '-') { rows.push({ t: 'd', text, ...(numbered ? { no: o } : {}) }); o++; del++; }
        else { rows.push({ t: ' ', text, ...(numbered ? { no: n } : {}) }); o++; n++; }
      }
    });
    return { rows, add, del };
  }
  /**
   * Codex's apply_patch text ("*** Begin Patch", "*** Add | Update | Delete File: <path>",
   * "*** Move to: <path>", "@@ <context>", then lines starting with a space, + or -) -> files
   * { path, kind: 'add' | 'update' | 'delete', moveTo?, hunks }. The format has no line numbers.
   */
  function parseApplyPatch(text) {
    const files = []; let file = null, hunk = null;
    for (const line of String(text || '').split('\n')) {
      const m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
      if (m) { file = { path: m[2].trim(), kind: m[1].toLowerCase(), hunks: [] }; files.push(file); hunk = null; continue; }
      if (/^\*\*\* End Patch\s*$/.test(line)) { file = null; continue; }
      if (!file || /^\*\*\* (Begin Patch|End of File)\s*$/.test(line)) continue;
      const mv = /^\*\*\* Move to: (.+)$/.exec(line);
      if (mv) { file.moveTo = mv[1].trim(); continue; }
      if (line.startsWith('@@')) { const header = line.replace(/^@@\s?/, '').trim(); hunk = { ...(header ? { header } : {}), lines: [] }; file.hunks.push(hunk); continue; }
      if (!hunk) { hunk = { lines: [] }; file.hunks.push(hunk); }
      hunk.lines.push(line);
    }
    // The text ends with a line break: not a line of the last file.
    for (const f of files) for (const h of f.hunks) while (h.lines.length && h.lines[h.lines.length - 1] === '') h.lines.pop();
    return files;
  }
  return { hunkRows, parseApplyPatch };
})();
// A shell command that waits: how long, so the status line can count down instead of only saying
// that the command runs.
const PWait = (() => {
  const UNIT = { s: 1, m: 60, h: 3600, d: 86400 };
  /**
   * Seconds a command spends in `sleep` (or PowerShell's Start-Sleep) before anything after it
   * runs: every sleep that is a command of its own, added up. 0 when that is not known: a sleep
   * in a loop (how often is not in the text), one sent to the background, one with a variable.
   */
  function sleepSeconds(command) {
    const cmd = String(command || '');
    if (/(^|[;&|\n({]\s*)(while|until|for)\b/.test(cmd) || /\b(foreach|ForEach-Object)\b/i.test(cmd)) return 0;
    let total = 0;
    for (const m of cmd.matchAll(/(?:^|[;&|\n({'"`])\s*sleep((?:[ \t]+\d+(?:\.\d+)?[smhd]?)+)[ \t]*(?=$|[;&|\n)}'"`])(?!&(?!&))/g)) {
      for (const a of m[1].trim().split(/[ \t]+/)) total += parseFloat(a) * (UNIT[a.slice(-1)] || 1);
    }
    for (const m of cmd.matchAll(/(?:^|[;&|\n({'"`])\s*Start-Sleep[ \t]+(?:-(Seconds|s|Milliseconds|ms)[ \t]+)?(\d+(?:\.\d+)?)/gi)) {
      total += parseFloat(m[2]) / (/^m/i.test(m[1] || '') ? 1000 : 1);
    }
    return Math.round(total);
  }
  /** "45s", "9m 12s", "2h 5m": the status line's way of writing a number of seconds. */
  function duration(secs) {
    secs = Math.max(0, Math.round(secs));
    return secs < 60 ? `${secs}s` : secs < 3600 ? `${Math.floor(secs / 60)}m ${secs % 60}s` : `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m`;
  }
  /**
   * The runs a command waits for as a set: `gh run list` narrowed to a commit, a branch or a
   * workflow, or a pull request's checks (`gh pr checks`). { id: null, slug, commit | branch |
   * workflow | pr }: commit is a hash or "HEAD", pr a number or branch ("" for the folder's own
   * branch). null when the command names no such set.
   */
  // "owner/name" from a repository as gh takes it: also a URL or "host/owner/name".
  const slugOf = v => { const m = String(v || '').replace(/\.git$/, '').match(/^(?:https?:\/\/)?(?:[\w-]+(?:\.[\w-]+)+\/)?([\w.-]+\/[\w.-]+)\/?$/); return m ? m[1] : null; };
  /**
   * The command with the variables it sets itself filled in: `RUN=123; gh run watch $RUN` and
   * PowerShell's `$run = 123; gh run watch $run`. Only plain values (no spaces, no substitutions).
   */
  function expand(cmd) {
    const vars = new Map();
    for (const m of cmd.matchAll(/(?:^|[\s;&|(])(?:export\s+|local\s+|readonly\s+)?([A-Za-z_]\w*)=(["']?)([\w./:@#-]+)\2(?=$|[\s;&|)])/g)) vars.set(m[1], m[3]);
    for (const m of cmd.matchAll(/\$([A-Za-z_]\w*)\s*=\s*(["']?)([\w./:@#-]+)\2(?=$|[\s;&|)])/g)) vars.set(m[1], m[3]);
    cmd = cmd.replace(/\$\(\s*git\s+rev-parse\s+(?:--verify\s+)?HEAD\s*\)(?=\/)/g, 'HEAD');
    if (!vars.size) return cmd;
    return cmd.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))(?!\s*=[^=])/g, (all, a, b) => (vars.has(a || b) ? vars.get(a || b) : all));
  }
  // Whether a command waits (a loop, a sleep, `gh run watch`) and does not merely look once.
  const waits = cmd => /(^|[\s;&|(])(while|until|for|sleep|Start-Sleep)\b|\bgh(?:\.exe)?\s+run\s+watch\b/i.test(cmd);
  /** The runs asked from the REST API as a list: a commit's or branch's, a workflow's, a commit's checks. */
  function apiSet(cmd) {
    const SLUG = '([\\w.-]+\\/[\\w.-]+|\\{owner\\}\\/\\{repo\\}|:owner\\/:repo)';
    const slug = v => (/^[\w.-]+\/[\w.-]+$/.test(v) ? v : null);
    let m = cmd.match(new RegExp(`\\brepos\\/${SLUG}\\/commits\\/([\\w./-]+?)\\/(?:check-runs|check-suites|status|statuses)\\b`));
    if (m) return /^(HEAD|[0-9a-f]{7,40})$/i.test(m[2]) ? { id: null, slug: slug(m[1]), commit: m[2] } : { id: null, slug: slug(m[1]), branch: m[2] };
    m = cmd.match(new RegExp(`\\brepos\\/${SLUG}\\/actions\\/workflows\\/([\\w.-]+)\\/runs\\b`));
    if (m) return { id: null, slug: slug(m[1]), workflow: m[2] };
    m = cmd.match(new RegExp(`\\brepos\\/${SLUG}\\/actions\\/runs(?![\\w/-])`));
    if (!m) return null;
    const sha = (cmd.match(/\bhead_sha=["']?([0-9a-f]{7,40})\b/i) || [])[1], branch = (cmd.match(/\bbranch=["']?([\w./-]+)/) || [])[1];
    if (!sha && !branch && !waits(cmd)) return null; // a plain look at the list
    return { id: null, slug: slug(m[1]), ...(sha ? { commit: sha } : branch ? { branch } : {}) };
  }
  function ghRunSet(cmd) {
    const WORD = /"(?:[^"\\]|\\.)*"|'[^']*'|[;&|]|(?:\$\([^)]*\)|[^\s;&|])+/g;
    // A flag's value as written: a variable set earlier in the command and `git rev-parse HEAD` are followed.
    const val = (t, deep) => {
      if (t == null) return null;
      t = t.replace(/^(["'])([\s\S]*)\1$/, '$2');
      if (/^\$\(\s*git\s+rev-parse\s+(?:--verify\s+)?HEAD\s*\)$/.test(t)) return 'HEAD';
      const v = t.match(/^\$\{?(\w+)\}?$/);
      if (v && !deep) return val((cmd.match(new RegExp(`(?:^|[\\s;&|(])${v[1]}=("[^"]*"|'[^']*'|\\$\\([^)]*\\)|[^\\s;&|]+)`)) || [])[1], true);
      return /[$`]/.test(t) || !t ? null : t;
    };
    // The command's own words (up to the next separator): flags with their values, and the rest.
    const parse = (rest, valued) => {
      const flags = {}, args = [], toks = rest.match(WORD) || [];
      for (let i = 0; i < toks.length && !/^[;&|]$/.test(toks[i]); i++) {
        const t = toks[i];
        if (!t.startsWith('-')) { args.push(t); continue; }
        const eq = t.indexOf('=');
        if (eq > 0) flags[t.slice(0, eq)] = t.slice(eq + 1);
        else if (valued.includes(t)) flags[t] = toks[++i];
        else flags[t] = '';
      }
      return { flags, args };
    };
    const repo = f => { const s = slugOf(val(f['-R'] ?? f['--repo'])) || (cmd.match(/\bGH_REPO=["']?([\w.-]+\/[\w.-]+)/) || [])[1] || null; return s && /^[\w.-]+\/[\w.-]+$/.test(s) ? s : null; };
    const list = cmd.match(/\bgh(?:\.exe)?\s+run\s+(?:list|ls)\b([^\n]*)/);
    if (list) {
      const { flags: f } = parse(list[1], ['-c', '--commit', '-b', '--branch', '-w', '--workflow', '-R', '--repo', '-L', '--limit', '-e', '--event', '-s', '--status', '-u', '--user', '--json', '-q', '--jq', '-t', '--template', '--created']);
      const commit = val(f['-c'] ?? f['--commit']), branch = val(f['-b'] ?? f['--branch']), workflow = val(f['-w'] ?? f['--workflow']);
      const set = { id: null, slug: repo(f) };
      if (commit && /^(HEAD|[0-9a-f]{7,40})$/i.test(commit)) set.commit = commit;
      if (branch) set.branch = branch;
      if (workflow) set.workflow = workflow;
      // No filter the text gives: the newest run (the server looks for one still going, made
      // since this reply began), when the command waits for it. A plain look at the list is not
      // about any one run.
      if (!set.commit && !set.branch && !set.workflow && !waits(cmd)) return null;
      return set;
    }
    const wf = cmd.match(/\bgh(?:\.exe)?\s+workflow\s+view\b([^\n]*)/);
    if (wf) {
      const { flags: f, args } = parse(wf[1], ['-R', '--repo', '-r', '--ref']);
      const w = args.length ? val(args[0]) : null;
      if (w) return { id: null, slug: repo(f), workflow: w };
    }
    // A pull request's checks: `gh pr checks`, or `gh pr view --json statusCheckRollup`.
    const pr = cmd.match(/\bgh(?:\.exe)?\s+pr\s+checks\b([^\n]*)/) || cmd.match(/\bgh(?:\.exe)?\s+pr\s+view\b([^\n]*statusCheckRollup[^\n]*)/);
    if (pr) {
      const { flags: f, args } = parse(pr[1], ['-R', '--repo', '-i', '--interval', '--json', '-q', '--jq', '-t', '--template']);
      const a = args.length ? val(args[0]) : '';
      if (a == null) return null;
      const url = a.match(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/);
      return url ? { id: null, slug: url[1], pr: url[2] } : { id: null, slug: repo(f), pr: a };
    }
    return null;
  }
  /**
   * The GitHub Actions run a command watches or reads (`gh run watch`, `gh run view`, a run's URL):
   * { id, slug }, each null when the text does not say it (an id from a variable, the folder's own
   * repository). A command that waits for several runs at once gives the set instead (ghRunSet).
   * null for a command that is not about a run.
   */
  function ghRun(command) {
    const r = runOf(command);
    // The folder the command went to first (`cd plugins && gh run watch`): the repository is that
    // one's, unless the command names one.
    const cd = r && !r.slug ? String(command || '').match(/^\s*cd\s+(?:"([^"$`]+)"|'([^']+)'|([^\s;&|"'$`]+))\s*(?:&&|;|\n)/) : null;
    return cd ? { ...r, dir: cd[1] || cd[2] || cd[3] } : r;
  }
  function runOf(command) {
    const cmd = expand(String(command || ''));
    // A run's page, or the REST API (through `gh api`, curl or a script): `repos/<owner>/<repo>/
    // actions/runs/<id>` or `.../jobs/<id>` (a job: the server finds its run).
    const url = cmd.match(/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)/);
    if (url) return { id: url[2], slug: url[1] };
    const api = cmd.match(/\brepos\/([\w.-]+\/[\w.-]+|\{owner\}\/\{repo\}|:owner\/:repo)\/actions\/(runs|jobs)\/(\d+)/);
    if (api) { const slug = /^[\w.-]+\/[\w.-]+$/.test(api[1]) ? api[1] : null; return api[2] === 'runs' ? { id: api[3], slug } : { id: null, slug, job: api[3] }; }
    const m = cmd.match(/\bgh(?:\.exe)?\s+run\s+(?:watch|view|rerun|download)\b([^\n;&|]*)/);
    if (!m) return apiSet(cmd) || ghRunSet(cmd);
    const job = (m[1].match(/(?:--job|-j)[ =]+["']?(\d{5,20})/) || [])[1];
    const slug = slugOf((m[1].match(/(?:-R|--repo)[ =]+["']?([^\s"']+)/) || [])[1]) || (cmd.match(/\bGH_REPO=["']?([\w.-]+\/[\w.-]+)/) || [])[1] || null;
    // Numbers that belong to a flag are not the run.
    const rest = m[1].replace(/(?:--job|--interval|--attempt|-i|-a|-j)[ =]+\S+/g, ' ');
    const id = (rest.match(/(?:^|\s)["']?(\d{5,20})["']?(?=\s|$)/) || [])[1] || null;
    if (job && !id) return { id, slug, job };
    // The id comes from somewhere else in the command (`gh run watch $(gh run list -w build.yml ...)`):
    // the runs that list is narrowed to.
    if (!id) { const set = apiSet(cmd) || ghRunSet(cmd); if (set && (set.commit || set.branch || set.workflow || set.pr != null)) return slug && !set.slug ? { ...set, slug } : set; }
    return { id, slug };
  }
  /**
   * The run a tool call is about, from its input: a command (any tool that takes one: Bash,
   * PowerShell, Monitor, a terminal), a GitHub MCP server's run_id / job_id with owner and repo,
   * or a URL (a fetch, a browser). null when it is about none.
   */
  function ghRunInput(input) {
    const inp = input && typeof input === 'object' ? input : {};
    if (typeof inp.command === 'string') return ghRun(inp.command);
    const num = v => (/^\d{5,20}$/.test(String(v ?? '')) ? String(v) : null);
    const slug = typeof inp.owner === 'string' && typeof inp.repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(`${inp.owner}/${inp.repo}`) ? `${inp.owner}/${inp.repo}` : null;
    const id = num(inp.run_id ?? inp.runId ?? inp.workflow_run_id), job = num(inp.job_id ?? inp.jobId);
    if (id) return { id, slug };
    if (job) return { id: null, slug, job };
    return typeof inp.url === 'string' && /\/actions\/(runs|jobs)\/\d/.test(inp.url) ? ghRun(inp.url) : null;
  }
  return { sleepSeconds, duration, ghRun, ghRunInput };
})();
// ---------- links to files on this computer ----------
// A reply's Markdown link may name a local file instead of a web page: `[notes](docs/notes.md)`,
// `[a.js](/p/a.js#L12)`, `file:///p/a.js`, and `sandbox:/p/a.patch` (Codex CLI, as ChatGPT writes
// a file it made). The window opens those itself; a web link goes the usual way.
const PLink = (() => {
  const LOCAL = /^(?:sandbox:|file:\/\/(?:localhost)?)(?=\/)/i;
  /** A link's href -> { path, line } when it names a local file, else null. */
  function localHref(href) {
    let h = String(href == null ? '' : href).trim();
    if (!h || h[0] === '#') return null;
    const m = LOCAL.exec(h);
    if (m) h = h.slice(m[0].length);
    else if (h.startsWith('//') || (/^[a-z][a-z0-9+.-]+:/i.test(h) && !/^[a-z]:[\\/]/i.test(h))) return null; // a web address, mailto: ...
    if (/^\/[a-z]:[\\/]/i.test(h)) h = h.slice(1); // file:///C:/x
    let line = null;
    const f = /#L(\d+)(?:C\d+)?(?:-L?\d+)?$/i.exec(h) || /:(\d+)(?::\d+)?$/.exec(h);
    if (f) { line = Number(f[1]); h = h.slice(0, f.index); }
    try { h = decodeURIComponent(h); } catch {}
    return h ? { path: h, line } : null;
  }
  /** Rendered Markdown, before it is sanitized: file: and sandbox: links become plain paths, which the sanitizer keeps. */
  const keepLocal = html => String(html).replace(/(<a\b[^>]*?\shref=")(?:sandbox:|file:\/\/(?:localhost)?)(\/[^"]*")/gi, '$1$2');
  return { localHref, keepLocal };
})();
if (typeof module !== 'undefined') module.exports = Object.assign(PLogic, PDiff, PWait, PLink);
