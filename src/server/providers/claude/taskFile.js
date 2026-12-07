'use strict';
// Where the Claude CLI writes a running shell command's output: its stream says nothing about a
// command until it ends, but the output goes to
// <tmp>/claude-<uid>/<cwd as a slug>/<session id>/tasks/<task id>.output (removed when a command
// in the foreground ends), and task_started names the task and its tool call. Followed by
// src/server/taskOutput.js through the provider's taskOutputFile.

const fs = require('fs');
const os = require('os');
const path = require('path');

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

module.exports = { claudeTaskFile, claudeTaskRoots };
