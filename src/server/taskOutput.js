'use strict';
// What a running shell command has printed so far, while it runs.
//
// The CLI's stream says nothing about a command until it ends: then its whole output comes as the
// tool's result. The Claude CLI does write that output to a file as the command runs
// (<tmp>/claude-<uid>/<cwd as a slug>/<session id>/tasks/<task id>.output, removed when a command in
// the foreground ends), and names the task and its tool call in a task_started record. A turn
// follows each such file and passes its tail on to the window (a 'tooloutput' event: { tool, text,
// cut }), so a step shows what the command prints while it runs.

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
  let timer = null;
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
        if (t.text !== t.sent) { t.sent = t.text; send(run, { type: 'tooloutput', tool: t.tool, task: id, text: t.text, cut: !!t.cut }); }
      }
      if (!tasks.size) per.delete(run);
    }
    if (!per.size && timer) { clearInterval(timer); timer = null; }
  }
  /** Each event of a run, in order. */
  function onEvent(run, ev) {
    if (ev.type !== 'task' || !ev.id) return;
    if (ENDED.test(ev.status || '')) { const m = per.get(run); if (m) { m.delete(ev.id); if (!m.size) per.delete(run); } return; }
    if (ev.status !== 'started' || ev.kind !== 'local_bash' || !ev.tool) return;
    let m = per.get(run); if (!m) per.set(run, m = new Map());
    m.set(ev.id, { tool: ev.tool, file: null, off: 0, text: '', cut: false, sent: '', tries: 0 });
    if (!timer) { timer = setInterval(poll, pollMs); if (timer.unref) timer.unref(); }
  }
  /** The output so far of the run's commands that still run, for a window that opens the run. */
  function snapshot(run) {
    const m = per.get(run); if (!m) return [];
    return [...m].filter(([, t]) => t.sent).map(([id, t]) => ({ type: 'tooloutput', tool: t.tool, task: id, text: t.sent, cut: !!t.cut }));
  }
  function forget(run) { per.delete(run); }
  return { onEvent, snapshot, forget, poll };
}

module.exports = { createTaskTails, claudeTaskFile, claudeTaskRoots };
