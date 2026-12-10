'use strict';
// Names the playbook skill the work at hand needs, so nobody has to invoke one by name.
//
//   UserPromptSubmit            by the typed words: RULES below (ordered regexes, first match leads);
//                               with no hit, the quoted phrases in each skill's description.
//   PostToolUse (Read|Edit|Write|MultiEdit)   --path: by the file touched, through the paths each
//                               SKILL.md names (the same map `atlas skill <path>` prints).
// A skill named once in a session is not named again. Three more notes come from the prompt:
// a lasting rule or a correction in it ("always", "never", "from now on") is to be written into
// the owning skill; a request no skill covers is logged, and a repeat of one asks for a skill;
// and when the last skill audit is older than AUDIT_DAYS, one line says it is due.
// Fails open: any error ends silently.   Try it: node .claude/tools/atlas.js route "<text>"

const path = require('path');
const lib = require('../tools/lib');

const AUDIT_DAYS = 14;
// Order = priority: tooling first, then the specific areas, the UI last (its words are everywhere).
const RULES = [
  ['skill-audit', /\bmy last \d+ prompts|\blast \d+ prompts\b|what do i keep (asking|repeating)|\b(audit|review|prune|clean ?up)\b[^.\n]{0,25}\b(skills?|playbooks?|tooling)\b|\bskills? (audit|review)\b/],
  ['skill-authoring', /\b(make|create|add|write|maintain|update|refine|fix|split|remove|retire|delete)\b[^.\n]{0,30}\b(skills?|playbooks?)\b|this should be a skill|we keep doing|wrong skill|skill (was|is) (wrong|not relevant)|\batlas\b|quick ?look ?ups?|lookup tools?/],
  // A chat that hangs often names what it waits for ("... the deploy run"): the symptom leads.
  ['chat-turns', /\bstuck\b|\bhang(s|ing)?\b|waiting for a|background (task|agent|command)s?|\bcancel(l?ed|s)? by\b|locked up/],
  ['release', /\b(release|deploy|promote|publish|ship)(s|d|ed|ing)?\b|pre-?release|build-all|version bump|\binstallers?\b|use:(local|live|status)|\b(install|relaunch)\b[^.\n]{0,20}\b(it|build|prompter|app|copy)\b|\bsigning\b|self-?hosted|\brunners?\b|\b(build|ci|github|actions?|release|yml) workflows?\b|\bworkflow runs?\b|\bci\b/],
  ['usage', /\busage\b|\bstats?\b|\bweekl(y|ies)\b|plan limits?|\blimits\b|reset timer|\bcosts?\b|progress bars?|\btokens\b/],
  ['mcp-tools', /\bmcp\b|\bapp_\w+|\bbrowser_\w+|\bterminal_\w+|\bwake_\w+|wake-?ups?|\bagent_run\b|built-?in tools?|\bpermissions?\b|prompted to allow|\brequest(s|ing)? (bash|access|to run)\b|\bgrants?\b/],
  ['providers', /\bproviders?\b|\bcodex\b|\bgemini\b|\bvenice\b|openrouter|deepseek|\bollama\b|\bapi keys?\b|\bmodels?\b|built-?in agent|openai-compatible/],
  ['chat-turns', /\bturns?\b|\brepl(y|ies)\b|\bqueue(d|s)?\b|send (now|faster)|\bstream(ing)?\b|status line|spinner|\bsubagents?\b|running agents?|\bcompact(ed|ion|s)?\b|prompt cache|\btranscripts?\b|\bsub-?(chats?|sessions?|prompts?)\b|\binterrupt|detached|\bresume(s|d)?\b|\brestart(s|ed|ing)?\b/],
  ['web-ui', /\bsidebar\b|\bui\b|\bcss\b|\bthemes?\b|\bbuttons?\b|tooltips?|context menus?|composer|message box|split view|\blayout\b|\bicons?\b|\bmodal\b|settings (page|window|view)|\bscroll|\bpanes?\b|\bbrowser\b|\bterminal\b|\btabs?\b|highlight|\bhover|mouse ?(over|hover)|git view|\bdiffs?\b|\bspac(ed|ing)\b|\bcent(er|re)|same line|cut off|flicker|typed text|\bclick(s|ing|ed)?\b|\bprompt history\b|up arrow|visual indicator/],
];
// "yes", "1. no", "go ahead": an answer inside a running conversation, whose playbook is loaded.
const REPLY = /^\s*(\d+[.:)]|yes\b|no\b|ok(ay)?\b|sure\b|go ahead\b|do it\b|continue\b|fix (it|these|them|that)\b)/i;
// The owner saying how work is to be done from now on, or correcting it.
const STANDING = /\b(from now on|going forward|in (the )?future|moving forward|don'?t ever|stop (doing|using|adding|restarting)|(you|we|agents?|claude|it|they|prompter) (should|must|need to) (always|never)|(always|never) (use|do|make|commit|push|pull|run|add|leave|start|check|test|write|put|keep|ask|build|deploy|edit|create|update|restart|install)\b|make sure (you|to|we) (always|never|don'?t)|remember (to|that)|i (told|asked) you|that'?s (wrong|not right|incorrect)|not what i (asked|wanted)|you (shouldn'?t|should not|keep) )/i;
const STOP = new Set('this that with from have will would should could they them then than what when where which there their about into just like make sure also need want your some more only been were does dont cant please prompter'.split(' '));

const plain = p => !p.trimStart().startsWith('/') && !lib.notTyped(p) && !REPLY.test(p);
/** The skills a prompt needs by its typed words, the leading one first. */
function route(prompt) {
  if (!plain(prompt)) return [];
  const own = lib.ownWords(prompt).toLowerCase(), have = new Set(lib.skills().map(s => s.name)), out = [];
  for (const [name, rx] of RULES) if (have.has(name) && !out.includes(name) && rx.test(own)) out.push(name);
  return out;
}
/** With no rule hit: the skills whose description quotes a phrase found in the prompt. */
function descriptionRoutes(prompt) {
  const own = lib.ownWords(prompt).toLowerCase().replace(/\s+/g, ' '), scores = [];
  for (const s of lib.skills()) {
    if (s.head.disabled) continue;
    const hits = lib.phrases(s.head.description).filter(p => own.includes(p)).length;
    if (hits) scores.push([hits, s.name]);
  }
  return scores.sort((a, b) => b[0] - a[0] || a[1].localeCompare(b[1])).slice(0, 3).map(x => x[1]);
}
function standingRule(prompt) {
  if (lib.notTyped(prompt)) return null;
  const own = lib.ownWords(prompt).replace(/\s+/g, ' '), m = STANDING.exec(own);
  return m ? own.slice(Math.max(0, m.index - 80), m.index + m[0].length + 120) : null;
}
const words = text => [...new Set((text.toLowerCase().match(/[a-z0-9]{4,}/g) || []).filter(w => !STOP.has(w)))];
/** Log a prompt no skill covers and return the dates of earlier ones like it. */
function similarPast(prompt) {
  const mine = words(lib.ownWords(prompt)), past = [];
  for (const r of lib.readLog('unrouted', 400)) {
    const theirs = new Set(r.w || []), both = mine.filter(w => theirs.has(w)).length;
    if (mine.length && theirs.size && both / (mine.length + theirs.size - both) >= 0.35) past.push(r.d || '?');
  }
  lib.appendLog('unrouted', { d: lib.today(), w: mine.sort(), t: lib.ownWords(prompt).replace(/\s+/g, ' ').trim().slice(0, 200) });
  return past;
}
function auditDue() {
  const last = lib.readLog('audits', 5).pop();
  const days = last ? (Date.now() - Date.parse(last.d)) / 864e5 : Infinity;
  return days > AUDIT_DAYS ? (last ? Math.floor(days) + ' days ago' : 'never') : null;
}

function onPrompt(data) {
  const prompt = String(data.prompt || ''), sid = data.session_id, lines = [];
  const seen = lib.loadState('router', sid, { skills: [], audit: false });
  if (standingRule(prompt)) lines.push('Standing rule in this prompt: besides doing it, write it this turn where every later session reads it: the owning skill (.claude/skills/<skill>/SKILL.md, one line: the rule and its trap), AGENTS.md when it holds for the whole repo, the router RULES when a skill was misrouted, memory for a personal preference.');
  let skills = route(prompt), via = 'rule';
  if (!skills.length && plain(prompt)) { skills = descriptionRoutes(prompt); via = 'phrase'; }
  if (!skills.length && plain(prompt) && lib.ownWords(prompt).split(/\s+/).length >= 6) {
    const past = similarPast(prompt);
    lines.push(past.length
      ? `No playbook covers this, and a request like it came up ${past.length} time(s) before (${[...new Set(past)].slice(-3).join(', ')}): do the work, then capture it as a skill this turn (skill-authoring skill).`
      : 'No playbook covers this prompt. Orient with `node .claude/tools/atlas.js` (run it bare for the commands); if the work takes real discovery, capture it as a skill afterwards (skill-authoring skill).');
  }
  const fresh = skills.filter(s => !seen.skills.includes(s));
  if (fresh.length) {
    const also = skills.filter(s => s !== fresh[0]).slice(0, 3);
    lines.unshift(`Skill router: invoke the Skill tool with skill "${fresh[0]}" before any other tool${also.length ? '; also relevant: ' + also.join(', ') : ''}. The owner never types skill names; this hook picks them.`);
    seen.skills.push(fresh[0]);
    lib.appendLog('usage', { d: lib.today(), skill: fresh[0], via });
  }
  if (!seen.audit && plain(prompt)) {
    const due = auditDue();
    if (due) { lines.push(`The skills were last audited ${due}: when this task is done, run the skill-audit skill (short: \`node .claude/tools/atlas.js audit\`, act on what it lists).`); seen.audit = true; }
  }
  lib.saveState('router', sid, seen);
  lib.hookNote('UserPromptSubmit', lines.join(' '));
}

function onPath(data) {
  const ti = data.tool_input || {}, file = ti.file_path || ti.notebook_path;
  if (!file) return;
  const rel = path.relative(lib.REPO, path.resolve(data.cwd || lib.REPO, file)).replace(/\\/g, '/');
  if (rel.startsWith('..') || rel.startsWith('.claude/') || rel.startsWith('node_modules/')) return;
  const hits = lib.skillsFor(rel);
  if (!hits.length) return;
  const seen = lib.loadState('router', data.session_id, { skills: [], audit: false });
  const owner = hits.find(h => h.depth === hits[0].depth && !seen.skills.includes(h.name));
  if (!owner || seen.skills.includes(hits[0].name)) return;
  seen.skills.push(owner.name);
  lib.saveState('router', data.session_id, seen);
  lib.appendLog('usage', { d: lib.today(), skill: owner.name, via: 'path' });
  lib.hookNote('PostToolUse', `Skill router: ${rel} belongs to the "${owner.name}" playbook. If that skill is not loaded in this session, invoke it with the Skill tool before going on (paths, recipes and traps for this area).`);
}

if (require.main === module) {
  try { const data = lib.stdinJson(); if (process.argv[2] === '--path') onPath(data); else onPrompt(data); } catch {}
}
module.exports = { RULES, route, descriptionRoutes, standingRule, auditDue };
