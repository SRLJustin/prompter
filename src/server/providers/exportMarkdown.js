'use strict';
// Markdown export of a session, from the provider-neutral message shape every provider's
// transcript() returns (docs/PROVIDERS.md).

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

module.exports = { exportMarkdown };
