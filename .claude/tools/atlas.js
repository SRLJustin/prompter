#!/usr/bin/env node
'use strict';
// Cheap lookups for working on Prompter: answers that otherwise cost a search of the tree.
// Run it bare for the list. Add a subcommand when a lookup was done by hand twice (COMMANDS below,
// one usage line each), and name it in the skill that needs it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const lib = require('./lib');

const REPO = lib.REPO;
const CODE_DIRS = ['src', 'electron', 'scripts'];
const MAX_SKILL_LINES = 150;      // a playbook longer than this moves depth to references/ or splits
const sh = (file, args, opts = {}) => { try { return execFileSync(file, args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, ...opts }).trim(); } catch (e) { return opts.orNull ? null : String((e.stdout || '') + (e.stderr || e.message)).trim(); } };
const clip = (s, n = 150) => { s = String(s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 3) + '...' : s; };
const ago = ms => { const s = Math.max(0, Math.round((Date.now() - ms) / 1000)); return s < 90 ? s + 's' : s < 5400 ? Math.round(s / 60) + 'm' : s < 172800 ? Math.round(s / 3600) + 'h' : Math.round(s / 86400) + 'd'; };

function walk(dir, out = []) {
  let list = [];
  try { list = fs.readdirSync(path.join(REPO, dir), { withFileTypes: true }); } catch { return out; }
  for (const e of list) {
    if (e.name === 'node_modules' || e.name === 'vendor') continue;
    const rel = dir + '/' + e.name;
    if (e.isDirectory()) walk(rel, out); else if (/\.(c|m)?js$/.test(e.name)) out.push(rel);
  }
  return out;
}
const codeFiles = () => CODE_DIRS.flatMap(d => walk(d));
function grepLines(files, test) {
  const out = [];
  for (const f of files) lib.read(path.join(REPO, f)).split('\n').forEach((line, i) => { const r = test(line, f); if (r) out.push({ file: f, line: i + 1, text: r === true ? line : r }); });
  return out;
}
const show = rows => { for (const r of rows) console.log(`${r.file}:${r.line}: ${clip(r.text)}`); if (!rows.length) console.log('(nothing)'); };

// ---- code
function fn(name) {
  if (!name) return usage('fn');
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const def = new RegExp(`(?:function\\*?\\s+${n}\\b|(?:const|let|var)\\s+${n}\\s*=|^\\s*(?:async\\s+)?${n}\\s*\\([^)]*\\)\\s*\\{|\\b${n}\\s*:\\s*(?:async\\s*)?(?:function|\\(|\\w+\\s*=>)|exports\\.${n}\\s*=)`);
  let rows = grepLines(codeFiles(), l => def.test(l));
  if (!rows.length) { const loose = new RegExp(`(?:function\\*?\\s+|(?:const|let|var)\\s+)(\\w*${n}\\w*)`, 'i'); rows = grepLines(codeFiles(), l => loose.test(l)); }
  show(rows);
}
function sections(filter = '') {
  const mark = /^\s*\/\/ -{2,} (.+?)(?: -+)?\s*$/;
  show(grepLines(codeFiles(), (l, f) => { const m = mark.exec(l); return m && (f + ' ' + m[1]).toLowerCase().includes(filter.toLowerCase()) ? m[1] : null; }));
}
function routes(filter = '') {
  show(grepLines(['src/server/routes.js'], l => (/req\.method [!=]== '/.test(l) || /p === '\/api\//.test(l) || /startsWith\('\/api\//.test(l)) && l.toLowerCase().includes(filter.toLowerCase()) ? l.replace(/\s*\{?\s*$/, '') : null));
}
function mcp(filter = '') {
  const files = walk('src/server/mcp').concat('src/server/git/mcpTools.js');
  show(grepLines(files, l => { const m = /^\s*name: ('[^']+'(?: \+ \w+)?)/.exec(l); return m && m[1].toLowerCase().includes(filter.toLowerCase()) ? m[1] : null; }));
}

// ---- the running app's turns (the data dir of the installed copy unless PROMPTER_DATA_DIR is set)
function dataDir() {
  if (process.env.PROMPTER_DATA_DIR) return process.env.PROMPTER_DATA_DIR;
  if (process.platform === 'win32') return path.join(process.env.APPDATA || '', 'Prompter');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Prompter');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'Prompter');
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
/** The last `bytes` of a file as parsed JSON lines. */
function tailJson(file, bytes = 3e6) {
  let fd; try { fd = fs.openSync(file, 'r'); } catch { return []; }
  try {
    const size = fs.fstatSync(fd).size, n = Math.min(size, bytes), b = Buffer.alloc(n);
    fs.readSync(fd, b, 0, n, size - n);
    return b.toString('utf8').split('\n').slice(n < size ? 1 : 0).filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } finally { fs.closeSync(fd); }
}
function runs() {
  const dir = path.join(dataDir(), 'runs');
  let metas = [];
  try { metas = fs.readdirSync(dir).filter(f => f.endsWith('.json')); } catch {}
  if (!metas.length) return console.log(`no runs in ${dir}`);
  for (const f of metas) {
    let m; try { m = JSON.parse(lib.read(path.join(dir, f))); } catch { continue; }
    const out = path.join(dir, m.runId + '.out'), evs = tailJson(out);
    let bg = null, result = null;
    for (const e of evs) { if (e.type === 'system' && e.subtype === 'background_tasks_changed') bg = e.tasks || []; if (e.type === 'result') result = e; else if (e.type === 'assistant' || e.type === 'stream_event') result = null; }
    let wrote = 0; try { wrote = fs.statSync(out).mtimeMs; } catch {}
    console.log(`${m.runId.slice(0, 8)}  ${m.provider}  pid ${m.pid} ${alive(m.pid) ? 'alive' : 'GONE'}  started ${ago(m.startedAt)} ago  last output ${wrote ? ago(wrote) + ' ago' : '-'}  session ${String(m.sessionId || '-').slice(0, 8)}  ${m.cwd}`);
    console.log(`          ${result ? 'reply ended (' + (result.subtype || '') + ')' : 'reply in progress'}${bg ? `; background tasks: ${bg.length}${bg.length ? ' (' + bg.map(t => clip(t.description || t.task_id, 50)).join(' | ') + ')' : ''}` : ''}${m.stopped ? '; stopped' : ''}`);
  }
}
function run(prefix, count = '40') {
  if (!prefix) return usage('run');
  const dir = path.join(dataDir(), 'runs');
  let f = null; try { f = fs.readdirSync(dir).find(x => x.startsWith(prefix) && x.endsWith('.out')); } catch {}
  if (!f) return console.log(`no run ${prefix}* in ${dir}`);
  const rows = [];
  let quiet = 0;
  for (const e of tailJson(path.join(dir, f), 8e6)) {
    if (e.type === 'stream_event' || e.type === 'keep_alive' || (e.type === 'system' && e.subtype === 'thinking_tokens')) { quiet++; continue; }
    const at = String(e.written_at || e.timestamp || '').slice(11, 19) || '        ';
    let s = e.type + (e.subtype ? ':' + e.subtype : '') + (e.parent_tool_use_id ? ' [sub]' : '');
    const c = e.message && e.message.content;
    if (e.type === 'assistant') s += ' ' + (c || []).map(b => (b.type === 'tool_use' ? `TOOL ${b.name} ${JSON.stringify(b.input)}` : `${b.type}: ${b.text || ''}`)).join(' | ');
    else if (e.type === 'user') s += (e.isReplay ? ' (replay)' : '') + ' ' + (typeof c === 'string' ? c : JSON.stringify(c));
    else if (e.type === 'result') s += ' ' + (e.stop_reason || '') + (e.is_error ? ' ERROR ' + clip(e.result, 200) : '');
    else if (e.type === 'system' && e.subtype !== 'init') s += ' ' + JSON.stringify({ ...e, type: undefined, subtype: undefined, session_id: undefined, uuid: undefined, written_at: undefined, commands: undefined });
    rows.push(`${at} ${clip(s, 260)}`);
  }
  console.log(rows.slice(-Number(count)).join('\n'));
  console.log(`(${quiet} stream, keep-alive and token lines left out; ${f})`);
}

// ---- release state: everything "where are we with the release" needs, in one call
function release() {
  const pkg = JSON.parse(lib.read(path.join(REPO, 'package.json')));
  sh('git', ['fetch', '-q', 'origin'], { timeout: 20000 });
  const counts = (sh('git', ['rev-list', '--left-right', '--count', 'HEAD...origin/main'], { orNull: true }) || '? ?').split(/\s+/);
  const log = lib.read(path.join(REPO, 'CHANGELOG.md')), un = log.slice(log.indexOf('## [Unreleased]'), log.indexOf('\n## [', log.indexOf('## [Unreleased]') + 5));
  console.log(`package.json ${pkg.version}   branch ${sh('git', ['branch', '--show-current'])}: ${counts[0]} ahead, ${counts[1]} behind origin/main   uncommitted files: ${sh('git', ['status', '--porcelain']).split('\n').filter(Boolean).length}`);
  console.log(`CHANGELOG Unreleased entries: ${(un.match(/^- /gm) || []).length}`);
  const slug = (sh('git', ['remote', 'get-url', 'origin']).match(/github\.com[:/](.+?)(?:\.git)?$/) || [])[1];
  console.log('\nreleases:\n' + sh('gh', ['release', 'list', '-R', slug, '-L', '4']));
  console.log('\nbuild-all runs:\n' + sh('gh', ['run', 'list', '-R', slug, '--workflow', 'build-all.yml', '-L', '4', '--json', 'databaseId,status,conclusion,headSha,event,createdAt', '--jq', '.[]|[.databaseId,.status,.conclusion,.headSha[0:7],.event,.createdAt]|@tsv']));
  console.log('\ninstalled copy:\n' + sh('node', ['scripts/use-build.js', 'status']));
}

// ---- skills: who owns a path, lint, audit, the owner's prompts
function skillCmd(file) {
  if (!file) return usage('skill');
  const rel = path.relative(REPO, path.resolve(file)).replace(/\\/g, '/'), hits = lib.skillsFor(rel);
  console.log(hits.length ? hits.map(h => `${h.name} (names ${h.depth} path level${h.depth > 1 ? 's' : ''})`).join('\n') : `no skill names ${rel}`);
}
function map() { for (const [name, paths] of lib.skillPaths()) console.log(`${name}: ${paths.join(', ') || '(no paths)'}`); }
function lintProblems() {
  const out = [], agents = lib.read(path.join(REPO, 'AGENTS.md')), ruled = new Set(require('../hooks/skill_router').RULES.map(r => r[0]));
  for (const s of lib.skills()) {
    const p = m => out.push(`${s.name}: ${m}`);
    if (s.head.name !== s.name) p(`front matter name "${s.head.name}" is not the folder name`);
    if (!s.head.description) p('no description');
    if (s.head.description.length > 900) p(`description is ${s.head.description.length} characters (900 at most: it loads into every session)`);
    if (!s.head.disabled && lib.phrases(s.head.description).length < 2) p('description needs 2+ quoted phrases of 2+ words (what the owner types): the router matches them');
    if (s.lines > MAX_SKILL_LINES) p(`${s.lines} lines (${MAX_SKILL_LINES} at most): move depth to references/ or split it`);
    for (const t of lib.pathTokens(s.text)) if (!t.ok) p(`names \`${t.token}\`, which does not exist`);
    if (!/^## Keep this current/m.test(s.text)) p('no "## Keep this current" footer');
    if (/[^\x00-\x7f]/.test(s.text)) p('non-ASCII characters');
    if (!agents.includes('`' + s.name + '`')) p('no row in the AGENTS.md routing table');
    if (!ruled.has(s.name) && !s.head.disabled) p('no RULES entry in .claude/hooks/skill_router.js (only its quoted phrases route to it)');
    if (!lib.skillPaths().get(s.name).length && !/^skill-/.test(s.name)) p('names no repo path, so no file leads to it');
  }
  for (const [name] of require('../hooks/skill_router').RULES) if (!fs.existsSync(path.join(lib.SKILLS, name, 'SKILL.md'))) out.push(`router RULES names "${name}", which is not a skill`);
  return out;
}
function lint() { const out = lintProblems(); console.log(out.length ? out.join('\n') : `${lib.skills().length} skills OK`); process.exitCode = out.length ? 1 : 0; }
function gapGroups() {
  const rows = lib.readLog('unrouted', 400), groups = [];
  for (const r of rows) {
    const w = new Set(r.w || []);
    const g = groups.find(x => { const both = [...w].filter(y => x.w.has(y)).length; return w.size && both / (w.size + x.w.size - both) >= 0.35; });
    if (g) { g.rows.push(r); for (const y of w) g.w.add(y); } else groups.push({ w, rows: [r] });
  }
  return groups.sort((a, b) => b.rows.length - a.rows.length);
}
function gaps() {
  const groups = gapGroups();
  if (!groups.length) return console.log('no prompt went unrouted yet');
  for (const g of groups.slice(0, 25)) console.log(`${g.rows.length}x  ${g.rows[g.rows.length - 1].d}  ${clip(g.rows[g.rows.length - 1].t, 130)}`);
}
function audit(flag) {
  if (flag === '--done') { lib.appendLog('audits', { d: new Date().toISOString() }); return console.log('audit recorded'); }
  const problems = lintProblems();
  console.log('== lint\n' + (problems.join('\n') || 'clean'));
  const usage30 = {}, since = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  for (const r of lib.readLog('usage', 5000)) if (r.d >= since) usage30[r.skill] = (usage30[r.skill] || 0) + 1;
  const map = lib.skillPaths();
  console.log('\n== skills (lines, last edited, times the router named it in 30 days, commits to its paths since that edit)');
  for (const s of lib.skills()) {
    const paths = map.get(s.name);
    const commits = paths.length ? sh('git', ['log', '--oneline', `--since=@${Math.floor(s.mtime / 1000)}`, '--', ...paths], { orNull: true }) : '';
    const n = commits ? commits.split('\n').filter(Boolean).length : 0, used = usage30[s.name] || 0;
    const notes = [n >= 5 && 'check it against the code', !used && Date.now() - s.mtime > 30 * 864e5 && 'unused: retire or fix its triggers', s.lines > MAX_SKILL_LINES * 0.8 && 'near the size limit'].filter(Boolean);
    console.log(`${s.name.padEnd(18)} ${String(s.lines).padStart(4)}  ${ago(s.mtime).padStart(4)}  ${String(used).padStart(3)}  ${String(n).padStart(3)}${notes.length ? '   <- ' + notes.join('; ') : ''}`);
  }
  const groups = gapGroups().filter(g => g.rows.length >= 2);
  console.log('\n== requests no skill covered, 2+ times (each is a skill to write or a trigger to add)\n' + (groups.map(g => `${g.rows.length}x  ${clip(g.rows[g.rows.length - 1].t, 130)}`).join('\n') || 'none'));
  const dirs = {};
  for (const f of sh('git', ['ls-files', ...CODE_DIRS]).split('\n').filter(Boolean)) if (!lib.skillsFor(f, map).length) { const d = path.dirname(f); dirs[d] = (dirs[d] || 0) + 1; }
  console.log('\n== shipped code no skill names (files per folder)\n' + (Object.entries(dirs).sort((a, b) => b[1] - a[1]).map(([d, n]) => `${String(n).padStart(3)}  ${d}`).join('\n') || 'none'));
  const last = lib.readLog('audits', 5).pop();
  console.log(`\nlast audit: ${last ? last.d.slice(0, 10) : 'never'}   (record this one when its findings are dealt with: atlas audit --done)`);
}
function promptsCmd(...args) {
  const opt = { n: 60 };
  for (let i = 0; i < args.length; i++) { if (args[i] === '-n') opt.n = Number(args[++i]); else if (args[i] === '--since') opt.since = args[++i]; else if (args[i] === '--grep') opt.grep = args[++i]; else if (args[i] === '--full') opt.full = true; }
  for (const r of lib.prompts(opt).slice(-opt.n)) console.log(`${r.ts.slice(0, 16)} ${r.session}  ${opt.full ? r.text.slice(0, 1500) : clip(r.text, 220)}`);
}
function routeCmd(...text) {
  const router = require('../hooks/skill_router'), t = text.join(' ');
  const r = router.route(t), d = r.length ? [] : router.descriptionRoutes(t);
  console.log((r.join(', ') || (d.length ? d.map(x => '~' + x).join(', ') : '-')) + (router.standingRule(t) ? '   [standing rule]' : ''));
}
function evalCmd(n = '60') {
  const router = require('../hooks/skill_router');
  for (const r of lib.prompts().slice(-Number(n))) {
    const s = router.route(r.text), d = s.length ? [] : router.descriptionRoutes(r.text).map(x => '~' + x);
    console.log(`${(s.concat(d).join(', ') || '-').padEnd(34)} | ${router.standingRule(r.text) ? 'RULE ' : ''}${clip(r.text, 110)}`);
  }
}

const COMMANDS = {
  fn: [fn, 'fn <name>            where a function or constant is defined (falls back to names containing it)'],
  sections: [sections, 'sections [text]      the "// ---------- x ----------" section markers, with lines (src/web/app.js is 4600 lines)'],
  routes: [routes, 'routes [text]        the back end API routes in src/server/routes.js'],
  mcp: [mcp, 'mcp [text]           the built-in MCP tools and where each is declared'],
  runs: [runs, 'runs                 the turns running in the installed app: process, reply state, background tasks'],
  run: [run, 'run <id> [n]         the last n events of a turn\'s log, condensed (id: the first characters shown by runs)'],
  release: [release, 'release              version, branch against origin, releases, build-all runs, the installed build'],
  skill: [skillCmd, 'skill <path>         the playbook skill(s) that own a file'],
  map: [map, 'map                  every skill and the paths it names'],
  lint: [lint, 'lint                 check the skills (format, size, paths that exist, routing)'],
  audit: [audit, 'audit [--done]       lint, stale and unused skills, uncovered requests and code; --done records the audit'],
  gaps: [gaps, 'gaps                 requests no skill covered, grouped'],
  prompts: [promptsCmd, 'prompts [-n N] [--since YYYY-MM-DD] [--grep text] [--full]   the owner\'s typed prompts on this computer'],
  route: [routeCmd, 'route <text>         the skill(s) the router would name for a prompt'],
  eval: [evalCmd, 'eval [N]             route the last N typed prompts (check a RULES change against real ones)'],
};
function usage(only) { console.log(Object.entries(COMMANDS).filter(([k]) => !only || k === only).map(([, v]) => 'node .claude/tools/atlas.js ' + v[1]).join('\n')); }

const [cmd, ...rest] = process.argv.slice(2);
if (COMMANDS[cmd]) COMMANDS[cmd][0](...rest); else usage();
