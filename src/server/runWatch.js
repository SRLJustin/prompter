'use strict';
// Workflow runs a reply started and then left alone. An agent that starts a GitHub Actions run
// (`gh workflow run`, `gh run rerun`) should wait for it with wake_when_done, so the chat shows
// what it is waiting for and the agent carries on when the run ends. When a reply ends without
// doing that, Prompter sets the wait itself: the same command wake-up the tool would have set,
// listed in the chat like any other, and the agent is woken with the run's result.
//
// Not watched: a run something already waits for (a wake-up or a background command naming it),
// a run that has finished, and anything while the agent still has background work going (it
// may be watching the run itself).

const { execFile } = require('child_process');
const { ghRun } = require('../web/helpers');
const { cleanEnv } = require('./providers/cli');

const RUN_URL_RE = /github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d{5,20})/;

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(b => (b && typeof b.text === 'string' ? b.text : '')).join('\n');
  return '';
}
const flag = (cmd, re) => (cmd.match(re) || [])[1] || null;
// Flags of `gh workflow run` / `gh run rerun` that take a value (the value is not the argument).
const VALUE_FLAGS = new Set(['-R', '--repo', '-r', '--ref', '-f', '--field', '-F', '--raw-field', '--json', '-j', '--job']);
/** The first positional argument of a gh command line's rest ("--ref main build.yml" -> "build.yml"). */
function firstArg(rest) {
  const toks = String(rest).trim().match(/"[^"]*"|'[^']*'|\S+/g) || [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.startsWith('-')) { if (!t.includes('=') && VALUE_FLAGS.has(t)) i++; continue; }
    return t.replace(/^["']|["']$/g, '') || null;
  }
  return null;
}

/**
 * The command line with heredoc bodies and quoted text blanked out (same length, so positions
 * still match): "gh workflow run" written into a file, searched for with grep or echoed is not a
 * run being started.
 */
function mask(cmd) {
  const blank = t => t.replace(/[^\n]/g, ' ');
  let m = cmd.replace(/<<-?[ \t]*(['"]?)(\w+)\1[^\n]*\n([\s\S]*?)(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g, all => {
    const nl = all.indexOf('\n');
    return all.slice(0, nl + 1) + blank(all.slice(nl + 1));
  });
  m = m.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, q => q[0] + blank(q.slice(1, -1)) + q[q.length - 1]);
  return m;
}
/** Where a `gh workflow run` / `gh run rerun` is run as a command in this line, or -1. */
function commandAt(cmd) {
  const m = mask(cmd);
  // At the start, or after a separator, optionally behind VAR=value assignments.
  const re = /(^|[;&|\n(]|\$\()[ \t]*(?:[A-Za-z_]\w*=\S*[ \t]+)*(gh[ \t]+(?:workflow[ \t]+run|run[ \t]+rerun)\b)/g;
  const hit = re.exec(m);
  return hit ? hit.index + hit[0].length - hit[2].length : -1;
}

/**
 * The workflow runs this reply's commands started: [{ id, slug, workflow, at }] (id null when the
 * output did not show it; workflow is the file or name given to `gh workflow run`).
 * Background calls are left out (the agent waits for those itself), and so are failed calls.
 */
function startedRuns(events) {
  const calls = new Map();
  const found = [];
  for (const ev of events || []) {
    const c = ev && ev.message && ev.message.content;
    if (!Array.isArray(c)) continue;
    if (ev.type === 'assistant') {
      for (const b of c) {
        if (!b || b.type !== 'tool_use' || !b.input || typeof b.input.command !== 'string') continue;
        const cmd = b.input.command;
        if (b.input.run_in_background === true) continue;
        const at = commandAt(cmd);
        if (at < 0) continue;
        const seg = cmd.slice(at).split(/&&|\|\||;|\n|\|/)[0];
        calls.set(b.id, {
          slug: flag(seg, /(?:-R|--repo)[ =]+["']?([\w.-]+\/[\w.-]+)/) || flag(cmd, /\bGH_REPO=["']?([\w.-]+\/[\w.-]+)/),
          workflow: /\bworkflow\s+run\b/.test(seg) ? firstArg(seg.replace(/^.*?\bworkflow\s+run\b/, '')) : null,
          rerun: /\brun\s+rerun\b/.test(seg) ? (firstArg(seg.replace(/^.*?\brun\s+rerun\b/, '')) || '').match(/^\d{5,20}$/)?.[0] || null : null,
          at: (ev.at || (ev.ts && Date.parse(ev.ts))) || Date.now(),
        });
      }
    } else if (ev.type === 'user') {
      for (const b of c) {
        if (!b || b.type !== 'tool_result' || !calls.has(b.tool_use_id)) continue;
        const call = calls.get(b.tool_use_id); calls.delete(b.tool_use_id);
        if (b.is_error) continue;
        const url = textOf(b.content).match(RUN_URL_RE);
        found.push({ id: url ? url[2] : call.rerun, slug: url ? url[1] : call.slug, workflow: call.workflow, at: call.at });
      }
    }
  }
  return found;
}

/** Whether a command (a wake-up's or a background call's) waits on or reads this run. */
function watches(command, run) {
  const r = ghRun(command);
  if (!r) return false;
  // `gh run watch` with no id watches the folder's newest run: count it as this one.
  return r.id == null || String(r.id) === String(run.id);
}

/**
 * @param {Object} o
 * @param {{ addCommand: Function, list: Function }} o.wakes  routes.js's wakeApi.
 * @param {(args:string[], cwd:string) => Promise<string>} [o.gh]  Runs gh, resolves with stdout.
 * @param {string} [o.platform] @param {(msg:string) => void} [o.log]
 */
function createRunWatch({ wakes, gh = runGh, platform = process.platform, log = () => {} }) {
  const done = new Set(); // "<session>:<run id>" already handled
  const R = slug => (slug ? ['-R', slug] : []);

  async function resolveId(run, cwd) {
    if (run.id) return run.id;
    if (!run.workflow) return null;
    const list = JSON.parse(await gh(['run', 'list', '--workflow', run.workflow, '-L', '5', '--json', 'databaseId,createdAt', ...R(run.slug)], cwd) || '[]');
    // The dispatch shows up a few seconds after the command; allow for clocks a little apart.
    const pick = list.filter(r => Date.parse(r.createdAt) >= run.at - 120000).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    return pick ? String(pick.databaseId) : null;
  }

  function watchCommand(id, slug) {
    const r = slug ? ` -R ${slug}` : '';
    return platform === 'win32'
      ? `gh run watch ${id}${r} --exit-status --interval 30; $s = $LASTEXITCODE; gh run view ${id}${r}; exit $s`
      : `gh run watch ${id}${r} --exit-status --interval 30 2>&1; s=$?; gh run view ${id}${r}; exit $s`;
  }

  /** A reply ended: { sessionId, runId, cwd, events, outBg }. Resolves with the wake-ups it set. */
  async function onReply({ sessionId, runId, cwd, events, outBg = 0 }) {
    if (!sessionId || outBg > 0) return [];
    const set = [];
    for (const run of startedRuns(events)) {
      try {
        const id = await resolveId(run, cwd);
        if (!id) continue;
        const key = `${sessionId}:${id}`;
        if (done.has(key)) continue;
        const target = { ...run, id };
        if (wakes.list(sessionId).some(w => w.kind === 'command' && watches(w.command, target))) { done.add(key); continue; }
        const info = JSON.parse(await gh(['run', 'view', id, '--json', 'status,workflowName,displayTitle,url', ...R(run.slug)], cwd) || '{}');
        if (info.status === 'completed') { done.add(key); continue; }
        const slug = run.slug || ((info.url || '').match(RUN_URL_RE) || [])[1] || null;
        const name = info.workflowName || run.workflow || 'Workflow';
        const w = wakes.addCommand({
          sessionId, runId, cwd,
          command: watchCommand(id, slug),
          reason: `${name} run ${id}${slug ? ` (${slug})` : ''}`,
          prompt: `Prompter set this wait itself: your reply started this workflow run (${info.url || id}) and ended without waiting for it. Check the result, tell the user, and carry on with what the run was for. Next time, call wake_when_done in the same reply that starts a run.`,
          timeoutMinutes: 90,
        });
        done.add(key);
        set.push(w);
        log(`[prompter] watching workflow run ${id} for session ${sessionId}: its reply started it without a wait`);
      } catch (e) { log(`[prompter] could not watch a workflow run: ${e.message}`); }
    }
    return set;
  }
  return { onReply };
}

function runGh(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile('gh', args, { cwd: cwd || undefined, env: cleanEnv({ GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }), timeout: 30000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).trim().split('\n').pop()));
      else resolve(String(stdout));
    });
  });
}

module.exports = { createRunWatch, startedRuns, watches, commandAt };
