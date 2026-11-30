'use strict';
// Forking a session (copy its transcript, optionally only up to one message) and exporting it.
//
// Fork works on the transcript file itself, so it needs no CLI run and can fork without sending
// anything. The CLI's transcript format is not a public contract, so the copy is conservative:
//  - With atUuid: keep the records on the parentUuid chain from that message back to the root.
//    A compact boundary has no parentUuid, so the walk stops there, exactly like the CLI's own
//    resume does. Records without a uuid are kept only when they clearly belong to the kept part
//    (file-history snapshots of kept messages) or describe the session (summaries).
//  - Without atUuid: every record is copied.
//  - Unknown record types are copied verbatim; only sessionId is rewritten.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readRecords, ID_RE, forget } = require('./transcripts');

const TITLE_TYPES = new Set(['custom-title', 'ai-title']);

function chainOf(recs, atUuid) {
  const byUuid = new Map();
  for (const r of recs) if (r && r.uuid) byUuid.set(r.uuid, r);
  if (!byUuid.has(atUuid)) throw new Error('message not found in this session');
  const keep = new Set();
  for (let u = atUuid, guard = 0; u && byUuid.has(u) && !keep.has(u) && guard < 1e6; guard++) {
    keep.add(u);
    u = byUuid.get(u).parentUuid;
  }
  return keep;
}

/**
 * @param {string} file     Source transcript.
 * @param {{ atUuid?: string, title?: string }} o
 * @returns {{ sessionId: string, file: string, records: number }}
 */
function forkSession(file, { atUuid, title } = {}) {
  const recs = readRecords(file);
  const oldId = path.basename(file, '.jsonl');
  const newId = crypto.randomUUID();
  let kept;
  if (atUuid) {
    if (typeof atUuid !== 'string' || atUuid.length > 100) throw new Error('bad message id');
    const keep = chainOf(recs, atUuid);
    kept = recs.filter(r => {
      if (r.uuid) return keep.has(r.uuid) && !r.isSidechain;
      if (r.type === 'file-history-snapshot') return keep.has(r.messageId);
      return r.type === 'summary';
    });
  } else {
    kept = recs.filter(r => !TITLE_TYPES.has(r.type));
  }
  if (!kept.some(r => r.type === 'user' || r.type === 'assistant')) throw new Error('nothing to fork before this message');
  const lines = kept.map(r => JSON.stringify(r.sessionId === oldId ? { ...r, sessionId: newId } : r));
  if (title) lines.push(JSON.stringify({ type: 'custom-title', customTitle: String(title).replace(/\s+/g, ' ').trim().slice(0, 200), sessionId: newId }));
  const dest = path.join(path.dirname(file), newId + '.jsonl');
  if (!ID_RE.test(newId) || fs.existsSync(dest)) throw new Error('could not pick a new session id');
  fs.writeFileSync(dest, lines.join('\n') + '\n', { flag: 'wx' });
  forget(dest);
  return { sessionId: newId, file: dest, records: kept.length };
}

function blockText(c) {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.filter(b => b && b.type === 'text').map(b => b.text).join('\n\n');
}

function toolLine(b) {
  const i = b.input || {};
  const arg = i.command || i.file_path || i.notebook_path || i.pattern || i.url || i.query || i.description || '';
  return `- ${b.name}${arg ? ': `' + String(arg).split('\n')[0].slice(0, 200).replace(/`/g, "'") + '`' : ''}`;
}

/** Markdown export: user and assistant text plus one line per tool call. */
function exportMarkdown(messages, meta) {
  const out = [`# ${meta.title || 'Session'}`, '', `- Session: \`${meta.id}\``];
  if (meta.cwd) out.push(`- Folder: \`${meta.cwd}\``);
  out.push('');
  let lastRole = null;
  for (const m of messages) {
    if (m.type === 'divider') { out.push('---', '', `*${m.text}*`, ''); lastRole = null; continue; }
    const c = m.message && m.message.content;
    if (m.type === 'user') {
      const t = blockText(c);
      if (!t || /^\s*<(system-reminder|local-command|command-|bash-|task-notification)/.test(t)) continue;
      out.push('## You', '', t, ''); lastRole = 'user';
    } else if (m.type === 'assistant') {
      if (lastRole !== 'assistant') { out.push('## Assistant', ''); lastRole = 'assistant'; }
      for (const b of Array.isArray(c) ? c : []) {
        if (b.type === 'text' && b.text.trim()) out.push(b.text, '');
        else if (b.type === 'tool_use') out.push(toolLine(b), '');
      }
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

module.exports = { forkSession, exportMarkdown, chainOf };
