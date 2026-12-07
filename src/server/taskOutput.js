'use strict';
// What a running shell command has printed so far, while it runs.
//
// The window gets it as 'tooloutput' events { tool, text, cut }: the tail of the output of the step
// with that tool_use id. They are not kept with the run's events; the latest of each step that has
// no result yet is sent to a window that opens the run. Where it comes from depends on the provider:
//   - a turn parser may emit { type: 'tooloutput', tool, append } with what was printed since the
//     last one (Prompter's own agent, which runs the commands itself: ./agent/turn.js);
//   - or the provider names the file its CLI writes a running command's output to
//     (provider.taskOutputFile), which is followed here. The Claude CLI's stream says nothing about
//     a command until it ends, but it writes its output to
//     <tmp>/claude-<uid>/<cwd as a slug>/<session id>/tasks/<task id>.output (removed when a command
//     in the foreground ends) and names the task and its tool call in task_started.
// The Codex and Gemini CLIs, as Prompter runs them (codex exec --json, gemini -o stream-json),
// report nothing of a command's output before it ends, and write it nowhere.

const fs = require('fs');
const os = require('os');
const path = require('path');

const TAIL = 16000; // characters of output a step shows
const READ_MAX = 256 * 1024; // bytes read from a file at a time; more than this new and only the end is read

const uniq = a => [...new Set(a.filter(Boolean))];
// Where the Claude CLI may keep its task files: CLAUDE_CODE_TMPDIR, else /tmp on macOS and Linux
// (not $TMPDIR), else the system temp dir. Each holds claude-<uid> (or claude) directories.
function claudeTaskRoots(env = process.env) {
  const tops = uniq([env.CLAUDE_CODE_TMPDIR, process.platform === 'win32' ? null : '/tmp', process.platform === 'darwin' ? '/private/tmp' : null, os.tmpdir()]);
  const out = [];
  for (const t of tops) {
    let names = []; try { names = fs.readdirSync(t); } catch { continue; }
    for (const n of names) if (/^claude(-\d+)?$/.test(n)) out.push(path.join(t, n));
  }
  return uniq(out.map(p => { try { return fs.realpathSync(p); } catch { return p; } }));
}
const TASK_ID_RE = /^[\w-]{1,64}$/;
/** The output file of a Claude CLI task of a session, or null while there is none (yet). */
function claudeTaskFile(sessionId, taskId, roots = claudeTaskRoots()) {
  if (!TASK_ID_RE.test(String(taskId || '')) || !TASK_ID_RE.test(String(sessionId || ''))) return null;
  for (const r of roots) {
    let slugs = []; try { slugs = fs.readdirSync(r); } catch { continue; }
    for (const s of slugs) {
      const f = path.join(r, s, sessionId, 'tasks', taskId + '.output');
      try { if (fs.statSync(f).isFile()) return f; } catch {}
    }
  }
  return null;
}

const ENDED = /^(completed|failed|stopped|killed|cancell?ed|error|timed_?out)$/;
/**
 * Follows the output files of a run's shell commands.
 * locate(run, taskId) -> file path or null; send(run, ev) passes an event to the run's windows.
 */
function createTaskTails({ locate, send, pollMs = 700 }) {
  const per = new Map(); // run -> Map(taskId -> { tool, file, off, text, cut, sent, tries })
  const latest = new Map(); // run -> Map(tool -> { text, cut }): what each step without a result showed last
  let timer = null;
  function show(run, tool, text, cut, task) {
    let m = latest.get(run); if (!m) latest.set(run, m = new Map());
    m.set(tool, { text, cut: !!cut });
    send(run, { type: 'tooloutput', tool, ...(task ? { task } : {}), text, cut: !!cut });
  }
  function poll() {
    for (const [run, tasks] of per) {
      if (run.replaying) continue;
      for (const [id, t] of tasks) {
        if (!t.file) {
          t.file = locate(run, id) || null;
          if (!t.file) { if (++t.tries > 40) tasks.delete(id); continue; } // none after ~30s: nothing to follow
        }
        let st; try { st = fs.statSync(t.file); } catch { continue; } // removed: the command has ended
        if (st.size < t.off) { t.off = 0; t.text = ''; }
        if (st.size === t.off) continue;
        let from = t.off;
        if (st.size - from > READ_MAX) { from = st.size - READ_MAX; t.text = ''; t.cut = true; }
        try {
          const fd = fs.openSync(t.file, 'r');
          try { const b = Buffer.alloc(st.size - from); const n = fs.readSync(fd, b, 0, b.length, from); t.text += b.subarray(0, n).toString('utf8'); t.off = from + n; } finally { fs.closeSync(fd); }
        } catch { continue; }
        if (t.text.length > TAIL) { t.text = t.text.slice(-TAIL); t.cut = true; }
        if (t.text !== t.sent) { t.sent = t.text; show(run, t.tool, t.text, t.cut, id); }
      }
      if (!tasks.size) per.delete(run);
    }
    if (!per.size && timer) { clearInterval(timer); timer = null; }
  }
  /** A turn parser's own { type: 'tooloutput', tool, append } (or `text`: all of it so far). */
  function onOutput(run, ev) {
    if (typeof ev.tool !== 'string' || !ev.tool) return;
    const prev = (latest.get(run) || new Map()).get(ev.tool);
    let text = typeof ev.text === 'string' ? ev.text : (prev ? prev.text : '') + (typeof ev.append === 'string' ? ev.append : '');
    let cut = !!(ev.cut || (prev && prev.cut && typeof ev.text !== 'string'));
    if (text.length > TAIL) { text = text.slice(-TAIL); cut = true; }
    if (!prev || prev.text !== text) show(run, ev.tool, text, cut);
  }
  /** Each event of a run, in order. */
  function onEvent(run, ev) {
    // A step's result is in: its output so far is no longer of use to a window that opens the run.
    if (ev.type === 'user' && latest.has(run)) {
      const c = ev.message && ev.message.content, m = latest.get(run);
      for (const b of Array.isArray(c) ? c : []) if (b && b.type === 'tool_result') m.delete(b.tool_use_id);
      if (!m.size) latest.delete(run);
    }
    if (ev.type !== 'task' || !ev.id) return;
    if (ENDED.test(ev.status || '')) {
      const m = per.get(run), t = m && m.get(ev.id), tool = (t && t.tool) || ev.tool;
      if (m) { m.delete(ev.id); if (!m.size) per.delete(run); }
      const l = latest.get(run); if (l && tool) { l.delete(tool); if (!l.size) latest.delete(run); }
      return;
    }
    if (ev.status !== 'started' || ev.kind !== 'local_bash' || !ev.tool) return;
    let m = per.get(run); if (!m) per.set(run, m = new Map());
    m.set(ev.id, { tool: ev.tool, file: null, off: 0, text: '', cut: false, sent: '', tries: 0 });
    if (!timer) { timer = setInterval(poll, pollMs); if (timer.unref) timer.unref(); }
  }
  /** The output so far of the run's commands that still run, for a window that opens the run. */
  function snapshot(run) {
    const m = latest.get(run); if (!m) return [];
    return [...m].map(([tool, t]) => ({ type: 'tooloutput', tool, text: t.text, cut: t.cut }));
  }
  function forget(run) { per.delete(run); latest.delete(run); }
  return { onEvent, onOutput, snapshot, forget, poll };
}

module.exports = { createTaskTails, claudeTaskFile, claudeTaskRoots };
