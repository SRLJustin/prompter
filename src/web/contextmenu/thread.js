// Context menus for the conversation: user messages, replies, code blocks, inline code and
// paths, tool rows, step groups, diffs, thinking cards, notices, errors and turn footers.
// Also the reply-details dialog, inline "Edit and resend" and keyboard access to messages.
'use strict';

(() => {
  const A = () => PROV().assistantName;
  const caps = () => PROV().capabilities || {};
  const idle = () => !S.runId && !(S.sessions.find(s => s.id === S.current)?.running);
  const busyHint = 'Wait for the reply to finish';
  const expandables = el => [...el.querySelectorAll('.steps, .tool, .thinking')];
  const setOpen = (els, open) => els.forEach(x => x.classList.toggle('open', open));

  // ---------------------------------------------------------------- reply text
  const mdBlocks = el => [...el.querySelectorAll(':scope > .md')];
  const replyMarkdown = el => mdBlocks(el).map(b => MDSRC.get(b) ?? b.innerText).join('\n\n').trim();
  const replyPlain = el => mdBlocks(el).map(b => b.innerText).join('\n\n').trim();
  const replyHtml = el => mdBlocks(el).map(b => b.innerHTML).join('\n');
  const prevUser = el => { for (let x = el.previousElementSibling; x; x = x.previousElementSibling) if (x.matches('.msg.user')) return x; return null; };
  const isLastReply = el => { for (let x = el.nextElementSibling; x; x = x.nextElementSibling) if (x.matches('.msg.user, .msg.assistant')) return false; return true; };
  function stepLine(t) {
    const d = TOOL.get(t); if (!d) return null;
    const info = toolInfo(d.name, d.input);
    const arg = d.name === 'Bash' ? d.input.command : info.arg;
    return `- ${info.verb}${arg ? ': `' + String(arg).split('\n')[0].slice(0, 160).replace(/`/g, "'") + '`' : ''}`;
  }
  function wholeTurn(el) {
    const u = prevUser(el);
    const steps = [...el.querySelectorAll('.tool')].map(stepLine).filter(Boolean);
    return [u ? '**You:**\n\n' + (META.get(u)?.text || u.innerText) : '', `**${A()}:**\n\n` + replyMarkdown(el), steps.length ? '**Steps:**\n\n' + steps.join('\n') : ''].filter(Boolean).join('\n\n');
  }

  // ---------------------------------------------------------------- S11 user message
  function startEdit(el) {
    const m = META.get(el) || {};
    if (el.querySelector('.editbox')) return;
    const b = el.querySelector('.bubble');
    const box = document.createElement('div'); box.className = 'editbox';
    box.innerHTML = `<textarea class="fi" rows="3" aria-label="Edit message"></textarea><div class="editbar"><span class="note">Sends in a new session forked before this message; this one is kept.</span><span class="sp"></span><button class="linkbtn" data-ecancel>Cancel</button><button class="pill" data-esend>Send</button></div>`;
    const ta = box.querySelector('textarea'); ta.value = m.text || b.innerText;
    b.hidden = true; el.appendChild(box);
    const fit = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, innerHeight * 0.5) + 'px'; };
    fit(); ta.oninput = fit; ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
    const cancel = () => { box.remove(); b.hidden = false; el.focus(); };
    const go = async () => { const t = ta.value; if (!t.trim()) return; try { await CMA.resendFrom(el, t); } catch (e) { toast(e.message); cancel(); } };
    box.querySelector('[data-ecancel]').onclick = cancel;
    box.querySelector('[data-esend]').onclick = go;
    ta.onkeydown = e => { if (e.key === 'Escape') { e.stopPropagation(); cancel(); } if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); go(); } };
  }
  function userItems(el) {
    const m = META.get(el) || {};
    const text = m.text ?? el.innerText;
    const forkable = !!caps().fork && !!S.current;
    return [
      { id: 'copy', label: 'Copy', icon: 'copy', accel: 'Mod+C', run: () => copyText(text) },
      { id: 'copyas', label: 'Copy as', icon: 'copy', submenu: [
        { id: 'quote', label: 'Markdown quote', run: () => copyText(CMA.quoteLines(text), 'quote') },
        { id: 'id', label: 'Message ID', visible: !!S.current, run: async () => copyText((await CMA.idsForUser(el)).uuid, 'message ID') },
      ] },
      { id: 'reply', label: 'Quote in reply', icon: 'spark', run: () => CMA.quoteIntoComposer(text) },
      CM.sep(),
      { id: 'edit', label: 'Edit and resend...', icon: 'edit', accel: 'E', visible: forkable, enabled: idle(), hint: busyHint, run: () => startEdit(el) },
      { id: 'resend', label: 'Resend', icon: 'refresh', visible: forkable, enabled: idle(), hint: busyHint, title: 'Creates a new session; this one is kept', run: () => CMA.resendFrom(el, text) },
      { id: 'fork', label: 'Fork from here', icon: 'plus', visible: forkable, enabled: idle(), hint: busyHint, run: async () => CMA.fork(S.current, (await CMA.idsForUser(el)).uuid) },
      { id: 'rewind', label: 'Rewind to here (terminal)', icon: 'terminal', visible: !!S.current && caps().terminal !== false && hasCommand('rewind'), enabled: idle(), hint: busyHint, title: `${PROV().cliName}'s own /rewind, which can also restore files`, run: () => openTerminal({ then: '/rewind' }) },
    ];
  }
  CM.register('user', { priority: 40, match: t => t.closest('#thread .msg.user'), label: 'Message', build: ctx => userItems(ctx.el) });

  // ---------------------------------------------------------------- S12 assistant reply
  async function retry(el) {
    const u = prevUser(el); if (!u) throw new Error('No message to retry');
    await CMA.resendFrom(u, META.get(u)?.text || u.innerText);
  }
  function replyItems(el, asAncestor) {
    const text = replyMarkdown(el), has = !!text;
    const exp = expandables(el), anyClosed = exp.some(x => !x.classList.contains('open'));
    const ids = (META.get(el)?.records || []).map(r => r.id);
    return [
      { id: 'copy', label: 'Copy', icon: 'copy', accel: asAncestor ? undefined : 'Mod+C', visible: has, run: () => copyRich({ text, html: replyHtml(el) }) },
      { id: 'copyas', label: 'Copy as', icon: 'copy', submenu: [
        { id: 'copymd', label: 'Markdown', visible: has, run: () => copyText(text, 'Markdown') },
        { id: 'copyplain', label: 'Plain text', visible: has, run: () => copyText(replyPlain(el), 'text') },
        { id: 'turn', label: 'Whole turn, with your message', run: () => copyText(wholeTurn(el), 'turn') },
        { id: 'id', label: 'Message ID', visible: ids.length > 0, run: () => copyText(ids[ids.length - 1], 'message ID') },
      ] },
      { id: 'reply', label: 'Quote in reply', icon: 'spark', visible: has, run: () => CMA.quoteIntoComposer(text) },
      CM.sep(),
      { id: 'retry', label: 'Retry', icon: 'refresh', visible: !!caps().fork && !!S.current && isLastReply(el) && !!prevUser(el), enabled: idle(), hint: busyHint, title: 'Creates a new session; this one is kept', run: () => retry(el) },
      { id: 'fork', label: 'Fork from here', icon: 'plus', visible: !!caps().fork && !!S.current, enabled: idle(), hint: busyHint, run: async () => CMA.fork(S.current, await CMA.lastUuidOfReply(el)) },
      CM.sep(),
      { id: 'expand', label: anyClosed ? 'Expand all steps' : 'Collapse all steps', icon: 'chev', visible: exp.length > 0, run: () => setOpen(expandables(el), anyClosed) },
      { id: 'details', label: 'Reply details...', icon: 'list', run: () => showDetails(el) },
    ];
  }
  CM.register('assistant', { priority: 40, match: t => t.closest('#thread .msg.assistant'), label: 'Message', build: ctx => replyItems(ctx.el, ctx.asAncestor) });

  function showDetails(el) {
    const recs = META.get(el)?.records || [];
    const sum = k => recs.reduce((n, r) => n + ((r.usage && r.usage[k]) || 0), 0);
    const cost = recs.reduce((n, r) => n + ((S.costMap && S.costMap[r.id]) || 0), 0);
    const models = [...new Set(recs.map(r => r.model).filter(Boolean))];
    const ts = recs.map(r => r.ts).filter(Boolean);
    const rows = [
      ['Model', models.map(m => `${prettyModel(m)} (${m})`).join(', ') || '-'],
      ['Message IDs', recs.map(r => r.id).join('\n') || '-'],
      ['Request IDs', recs.map(r => r.requestId).filter(Boolean).join('\n') || '-'],
      ['Stop reason', [...new Set(recs.map(r => r.stop).filter(Boolean))].join(', ') || '-'],
      ['Time', ts.length ? new Date(ts[0]).toLocaleString() + (ts.length > 1 ? ' to ' + new Date(ts[ts.length - 1]).toLocaleTimeString() : '') : '-'],
      ['Input tokens', fmtK(sum('input_tokens'))],
      ['Cache write', fmtK(sum('cache_creation_input_tokens'))],
      ['Cache read', fmtK(sum('cache_read_input_tokens'))],
      ['Output tokens', fmtK(sum('output_tokens'))],
      ['API-equivalent cost', cost ? money(cost) : '-'],
    ];
    $('#detailsBody').innerHTML = `<table class="ctab details">${rows.map(([k, v], i) => `<tr><td>${esc(k)}</td><td class="mono">${esc(v).replace(/\n/g, '<br>')}</td><td>${v && v !== '-' ? `<button class="copy" data-dcopy="${i}" title="Copy">${icon('copy')}</button>` : ''}</td></tr>`).join('')}</table>`;
    $('#detailsBody').onclick = e => { const b = e.target.closest('[data-dcopy]'); if (b) copyText(rows[+b.dataset.dcopy][1]); };
    $('#detailsModal').classList.add('on');
    $('#detailsModal [data-close]').focus();
  }

  // ---------------------------------------------------------------- S15 code blocks
  const EXT = { javascript: 'js', js: 'js', typescript: 'ts', ts: 'ts', tsx: 'tsx', jsx: 'jsx', python: 'py', py: 'py', bash: 'sh', sh: 'sh', shell: 'sh', zsh: 'sh', powershell: 'ps1', ps1: 'ps1', json: 'json', yaml: 'yml', yml: 'yml', html: 'html', xml: 'xml', css: 'css', scss: 'scss', markdown: 'md', md: 'md', rust: 'rs', go: 'go', java: 'java', c: 'c', cpp: 'cpp', csharp: 'cs', cs: 'cs', ruby: 'rb', php: 'php', sql: 'sql', swift: 'swift', kotlin: 'kt', toml: 'toml', ini: 'ini', dockerfile: 'Dockerfile', diff: 'diff', svg: 'svg' };
  function codeItems(pre) {
    const d = CODE.get(pre) || { src: pre.innerText, lang: '' };
    const n = d.src.split('\n').length, lang = (d.lang || '').toLowerCase();
    const shell = CMA.SHELL_LANGS.has(lang);
    const cmd = () => (lang === 'console' || lang === 'shellsession' ? CMA.stripPrompts(d.src) : d.src);
    const more = pre.querySelector('.cmore');
    const wrapBtn = pre.querySelector('[data-wrap]');
    return [
      { id: 'copy', label: 'Copy code', icon: 'copy', run: () => copyText(d.src, 'code') },
      { id: 'copyas', label: 'Copy as', icon: 'copy', submenu: [
        { id: 'copyn', label: 'With line numbers', visible: n > 1, run: () => copyText(d.src.split('\n').map((l, i) => String(i + 1).padStart(4) + '  ' + l).join('\n'), 'code') },
        { id: 'copymd', label: 'Markdown block', run: () => copyText(CMA.fence(d.src, d.lang), 'Markdown') },
      ] },
      CM.sep(),
      { id: 'wrap', type: 'checkbox', label: 'Wrap long lines', checked: pre.classList.contains('wrap'), run: () => wrapBtn ? wrapBtn.click() : pre.classList.toggle('wrap') },
      { id: 'fold', label: pre.classList.contains('folded') ? `Show all ${n} lines` : 'Show less', visible: !!more, run: () => more.click() },
      CM.sep(),
      { id: 'save', label: 'Save to file...', icon: 'file', run: () => saveTextFile('snippet.' + (EXT[lang] || 'txt'), d.src) },
      { id: 'paste', label: 'Paste into terminal', icon: 'terminal', visible: shell && !!window.Panes, run: () => CMA.pasteToShell(cmd()) },
      { id: 'run', label: 'Run in terminal...', icon: 'terminal', visible: shell && !!window.Panes, confirm: () => CMA.runConfirm(cmd()), run: () => CMA.pasteToShell(cmd(), { enter: true }) },
      CM.sep(),
      { id: 'ask', label: `Ask ${A()} about this code`, icon: 'spark', visible: CMA.composerVisible(), run: () => CMA.quoteIntoComposer(d.src, 'code', d.lang) },
    ];
  }
  CM.register('codeblock', { priority: 60, match: t => t.closest('#thread pre.codeblock'), label: 'Code block', build: ctx => codeItems(ctx.el) });

  // ---------------------------------------------------------------- S16 inline code / paths
  CM.register('inlinecode', {
    kind: 'overlay', priority: 20,
    match: t => { const c = t.closest('#thread .md code'); return c && !c.closest('pre') ? c : null; },
    build: ctx => {
      const s = ctx.el.textContent.trim();
      if (CMA.isPathLike(s)) return CMA.pathItems(s, { ask: true });
      const su = s.length <= 500 ? CMA.searchUrl(s) : null;
      return [
        { id: 'copy', label: 'Copy', icon: 'copy', run: () => copyText(s) },
        { id: 'search', label: `Search the web for "${CMA.short(s)}"`, icon: 'search', visible: !!su, run: () => CMA.openUrl(su) },
        { id: 'ask', label: `Ask ${A()} about this`, icon: 'spark', visible: CMA.composerVisible(), run: () => CMA.quoteIntoComposer('`' + s + '`', 'raw') },
      ];
    },
  });

  // ---------------------------------------------------------------- S17 tools, S19 diffs
  function unifiedDiff(file, a, b, ctx = 3) {
    const rows = lineDiff(a, b);
    let oi = 1, ni = 1;
    const marked = rows.map(([t, l]) => { const r = { t, l, o: oi, n: ni }; if (t !== 'a') oi++; if (t !== 'd') ni++; return r; });
    const keep = marked.map(() => false);
    marked.forEach((r, k) => { if (r.t !== ' ') for (let x = Math.max(0, k - ctx); x <= Math.min(marked.length - 1, k + ctx); x++) keep[x] = true; });
    const out = [`--- a/${file}`, `+++ b/${file}`];
    for (let k = 0; k < marked.length;) {
      if (!keep[k]) { k++; continue; }
      let e = k; while (e < marked.length && keep[e]) e++;
      const h = marked.slice(k, e);
      const ol = h.filter(r => r.t !== 'a').length, nl = h.filter(r => r.t !== 'd').length;
      out.push(`@@ -${h[0].o},${ol} +${h[0].n},${nl} @@`, ...h.map(r => (r.t === 'a' ? '+' : r.t === 'd' ? '-' : ' ') + r.l));
      k = e;
    }
    return out.join('\n') + '\n';
  }
  const edits = d => (d.name === 'MultiEdit' ? d.input.edits || [] : d.name === 'Edit' ? [d.input] : []);
  function fileItems(d, p) {
    const line = d.name === 'Read' && d.input.offset ? Number(d.input.offset) : null;
    return CMA.pathItems(p, { line }).filter(x => x.type === 'separator' || ['path-edit', 'path-open', 'path-reveal', 'path-copy', 'path-rel', 'path-at', 'path-insert'].includes(x.id));
  }
  function toolSpecific(t, d) {
    const i = d.input || {}, out = d.output || '', p = CMA.toolPath(t);
    const relp = p ? rel(p) : '';
    switch (d.name) {
      case 'Bash': {
        const cmd = String(i.command || '');
        return [
          { id: 'cmd', label: 'Copy command', icon: 'copy', run: () => copyText(cmd, 'command') },
          { id: 'out', label: 'Copy output', icon: 'copy', visible: !!out, run: () => copyText(out, 'output') },
          { id: 'both', label: 'Copy command and output', icon: 'copy', visible: !!out, run: () => copyText(`$ ${cmd}\n${out}`) },
          CM.sep(),
          { id: 'paste', label: 'Paste into terminal', icon: 'terminal', visible: !!window.Panes, run: () => CMA.pasteToShell(cmd) },
          { id: 'run', label: 'Run again in terminal...', icon: 'terminal', visible: !!window.Panes, confirm: () => CMA.runConfirm(cmd), run: () => CMA.pasteToShell(cmd, { enter: true }) },
          { id: 'ask', label: `Ask ${A()} about this output`, icon: 'spark', visible: !!out && CMA.composerVisible(), run: () => CMA.quoteIntoComposer(`$ ${cmd}\n${out}`, 'code', 'console') },
        ];
      }
      case 'Read': return p ? fileItems(d, p) : [];
      case 'Edit': case 'MultiEdit': return [...(p ? fileItems(d, p) : []), CM.sep(),
        { id: 'old', label: 'Copy old text', icon: 'copy', run: () => copyText(edits(d).map(e => e.old_string || '').join('\n---\n')) },
        { id: 'new', label: 'Copy new text', icon: 'copy', run: () => copyText(edits(d).map(e => e.new_string || '').join('\n---\n')) },
        { id: 'udiff', label: 'Copy as unified diff', icon: 'copy', run: () => copyText(edits(d).map(e => unifiedDiff(relp, e.old_string || '', e.new_string || '')).join(''), 'diff') }];
      case 'Write': return [...(p ? fileItems(d, p) : []), CM.sep(), { id: 'content', label: 'Copy written content', icon: 'copy', run: () => copyText(String(i.content || '')) }];
      case 'NotebookEdit': return p ? fileItems(d, p) : [];
      case 'Grep': case 'Glob': {
        const first = String(out).split('\n').map(s => s.trim()).find(s => CMA.isPathLike(s.split(':')[0]));
        return [
          { id: 'pattern', label: 'Copy pattern', icon: 'copy', run: () => copyText(i.pattern || '') },
          { id: 'results', label: 'Copy results', icon: 'copy', visible: !!out, run: () => copyText(out) },
          { id: 'first', label: 'Open first match', icon: 'edit', visible: !!first, run: () => CMA.openPath(first.replace(/:(\d+):.*$/, ':$1'), 'editor', { cwd: S.cwd }) },
        ];
      }
      case 'WebFetch': return [
        { id: 'open', label: 'Open URL', icon: 'open', visible: CMA.isWeb(i.url || ''), run: () => CMA.openUrl(i.url) },
        { id: 'ext', label: 'Open in default browser', icon: 'globe', visible: CMA.isWeb(i.url || ''), run: () => CMA.openUrl(i.url, { external: true }) },
        { id: 'url', label: 'Copy URL', icon: 'copy', run: () => copyText(i.url || '', 'URL') },
        { id: 'text', label: 'Copy fetched text', icon: 'copy', visible: !!out, run: () => copyText(out) },
      ];
      case 'WebSearch': return [
        { id: 'search', label: 'Search in browser', icon: 'search', visible: !!CMA.searchUrl(i.query || ''), run: () => CMA.openUrl(CMA.searchUrl(i.query)) },
        { id: 'query', label: 'Copy query', icon: 'copy', run: () => copyText(i.query || '') },
        { id: 'results', label: 'Copy results', icon: 'copy', visible: !!out, run: () => copyText(out) },
      ];
      case 'Task': case 'Agent': return [
        { id: 'prompt', label: 'Copy prompt', icon: 'copy', run: () => copyText(i.prompt || '') },
        { id: 'result', label: 'Copy result', icon: 'copy', visible: !!out, run: () => copyText(out) },
      ];
      case 'TodoWrite': return [{ id: 'todos', label: 'Copy as Markdown checklist', icon: 'copy', run: () => copyText((i.todos || []).map(x => `- [${x.status === 'completed' ? 'x' : ' '}] ${x.content}`).join('\n'), 'checklist') }];
      case 'Skill': return [{ id: 'skill', label: 'Copy skill name', icon: 'copy', run: () => copyText(i.skill || i.name || '') }];
      default:
        if (d.name.startsWith('mcp__')) { const [, server, ...tool] = d.name.split('__'); return [
          { id: 'server', label: 'Copy server name', icon: 'copy', run: () => copyText(server) },
          { id: 'tool', label: 'Copy tool name', icon: 'copy', run: () => copyText(tool.join('__')) },
        ]; }
        return [];
    }
  }
  function toolItems(t) {
    const d = TOOL.get(t); if (!d) return [];
    const pending = !!t.querySelector('.pending');
    const reply = t.closest('.msg.assistant');
    const tools = reply ? [...reply.querySelectorAll('.tool')] : [t];
    const anyClosed = tools.some(x => !x.classList.contains('open'));
    const common = [
      { id: 'toggle', label: t.classList.contains('open') ? 'Collapse' : 'Expand', icon: 'chev', run: () => t.classList.toggle('open') },
      { id: 'all', label: anyClosed ? 'Expand all tools in this reply' : 'Collapse all tools in this reply', visible: tools.length > 1, run: () => setOpen(tools, anyClosed) },
      { id: 'json', label: 'Copy input as JSON', icon: 'copy', run: () => copyText(JSON.stringify(d.input, null, 2), 'input') },
      { id: 'output', label: 'Copy output', icon: 'copy', visible: !!d.output && d.name !== 'Bash', run: () => copyText(d.output, 'output') },
      { id: 'tid', label: 'Copy tool use ID', icon: 'id', visible: !!d.id, run: () => copyText(d.id, 'tool use ID') },
    ];
    if (pending) return [common[2]]; // still running: only the input is final
    const spec = toolSpecific(t, d);
    return [...spec, ...(spec.length ? [CM.sep()] : []), ...common];
  }
  CM.register('tool', { priority: 60, match: t => t.closest('#thread .tool[data-name]'), label: el => 'Tool: ' + el.dataset.name, build: ctx => toolItems(ctx.el) });

  function rerenderDiff(t, full) {
    const d = TOOL.get(t), diff = t.querySelector('.diff');
    if (!d || !diff || !(d.name === 'Edit' || d.name === 'MultiEdit')) return;
    diff.innerHTML = edits(d).map(e => diffHtml(lineDiff(e.old_string || '', e.new_string || ''), full ? Infinity : 3)).join('');
    t.dataset.full = full ? '1' : '';
  }
  CM.register('diff', {
    priority: 70, match: t => t.closest('#thread .tool .diff'), label: 'Diff',
    build: ctx => {
      const t = ctx.el.closest('.tool'), d = TOOL.get(t); if (!d) return [];
      const ln = ctx.target.closest('.ln'), p = CMA.toolPath(t), isEdit = d.name === 'Edit' || d.name === 'MultiEdit';
      const info = p ? CMA.pathInfo(p) : null, exists = !info || info.exists;
      return [
        { id: 'line', label: 'Copy line', icon: 'copy', visible: !!ln, run: () => copyText(ln.querySelector('.c').textContent) },
        { id: 'old', label: 'Copy old text', icon: 'copy', visible: isEdit, run: () => copyText(edits(d).map(e => e.old_string || '').join('\n---\n')) },
        { id: 'new', label: 'Copy new text', icon: 'copy', visible: isEdit || d.name === 'Write', run: () => copyText(isEdit ? edits(d).map(e => e.new_string || '').join('\n---\n') : String(d.input.content || '')) },
        { id: 'udiff', label: 'Copy as unified diff', icon: 'copy', visible: isEdit, run: () => copyText(edits(d).map(e => unifiedDiff(rel(p || 'file'), e.old_string || '', e.new_string || '')).join(''), 'diff') },
        CM.sep(),
        { id: 'ctx', label: t.dataset.full ? 'Show changes only' : 'Show full context', visible: isEdit, run: () => rerenderDiff(t, !t.dataset.full) },
        CM.sep(),
        { id: 'edit', label: 'Open file in editor', icon: 'edit', visible: !!p, enabled: exists, hint: 'File not found', run: () => CMA.openPath(p, 'editor') },
        { id: 'reveal', label: 'Reveal in folder', icon: 'folder', visible: !!p, enabled: exists, hint: 'File not found', run: () => CMA.openPath(p, 'reveal') },
      ];
    },
  });

  // ---------------------------------------------------------------- S18 steps, S20 thinking
  CM.register('steps', {
    priority: 50, match: t => t.closest('#thread .steps'), label: 'Step group',
    build: ctx => {
      const g = ctx.el, tools = [...g.querySelectorAll('.sbody > .tool')];
      const cmds = tools.map(TOOL.get.bind(TOOL)).filter(d => d && d.name === 'Bash').map(d => d.input.command);
      const files = [...new Set(tools.map(TOOL.get.bind(TOOL)).filter(d => d && ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'].includes(d.name)).map(d => d.input.file_path || d.input.notebook_path).filter(Boolean))];
      const all = [...thread().querySelectorAll('.steps, .tool')], anyAll = all.some(x => !x.classList.contains('open'));
      const anyIn = tools.some(x => !x.classList.contains('open'));
      return [
        { id: 'toggle', label: g.classList.contains('open') ? 'Collapse group' : 'Expand group', icon: 'chev', run: () => g.classList.toggle('open') },
        { id: 'in', label: anyIn ? 'Expand all steps in group' : 'Collapse all steps in group', run: () => { g.classList.add('open'); setOpen(tools, anyIn); } },
        { id: 'conv', label: anyAll ? 'Expand all in conversation' : 'Collapse all in conversation', run: () => setOpen([...thread().querySelectorAll('.steps, .tool')], anyAll) },
        CM.sep(),
        { id: 'summary', label: 'Copy summary', icon: 'copy', run: () => copyText(g.querySelector('.stitle').textContent) },
        { id: 'cmds', label: 'Copy all commands', icon: 'copy', visible: cmds.length > 0, run: () => copyText(cmds.join('\n'), 'commands') },
        { id: 'files', label: 'Copy all edited file paths', icon: 'copy', visible: files.length > 0, run: () => copyText(files.join('\n'), 'paths') },
      ];
    },
  });
  CM.register('thinking', {
    priority: 50, match: t => t.closest('#thread .thinking'), label: 'Thinking',
    build: ctx => {
      const el = ctx.el, txt = el.querySelector('.body').textContent;
      const all = [...thread().querySelectorAll('.thinking')], anyClosed = all.some(x => !x.classList.contains('open'));
      return [
        { id: 'toggle', label: el.classList.contains('open') ? 'Collapse' : 'Expand', icon: 'chev', run: () => el.classList.toggle('open') },
        { id: 'copy', label: 'Copy thinking', icon: 'copy', visible: !!txt.trim(), run: () => copyText(txt, 'thinking') },
        { id: 'all', label: anyClosed ? 'Expand all thinking' : 'Collapse all thinking', run: () => setOpen(all, anyClosed) },
        CM.sep(),
        { id: 'defopen', type: 'checkbox', label: 'Expand thinking by default', checked: CFG.thinkingOpen !== false, run: () => setThinkingDefault(CFG.thinkingOpen === false) },
        { id: 'show', type: 'checkbox', label: 'Show thinking in transcript', checked: CFG.showThinking !== false, run: () => { CFG.showThinking = CFG.showThinking === false; saveCfg(); document.body.classList.toggle('hidethinking', CFG.showThinking === false); } },
      ];
    },
  });

  // ---------------------------------------------------------------- S22 notices, errors, footers
  CM.register('sysnote', {
    priority: 50, match: t => t.closest('#thread .sysnote'), label: 'Notice',
    build: ctx => {
      const sm = ctx.el.querySelector('.sm');
      return [
        { id: 'copy', label: 'Copy summary', icon: 'copy', run: () => copyText(sm.title || sm.textContent) },
        { id: 'expand', label: 'Expand full summary', visible: !!sm.title && sm.title !== sm.textContent, run: () => { sm.textContent = sm.title; ctx.el.classList.add('full'); } },
      ];
    },
  });
  CM.register('divider', { priority: 50, match: t => t.closest('#thread .divider'), build: ctx => [{ id: 'copy', label: 'Copy', icon: 'copy', run: () => copyText(ctx.el.textContent) }] });
  CM.register('errbox', {
    priority: 50, match: t => t.closest('#thread .errbox'), label: 'Error',
    build: ctx => {
      const el = ctx.el, last = !el.nextElementSibling || el.nextElementSibling.id === 'working';
      const reply = [...thread().querySelectorAll('.msg.assistant')].pop();
      const modelErr = /model/i.test(el.textContent) && /not (available|found|supported|allowed)|unavailable|does not exist|no access|invalid model|not enabled/i.test(el.textContent);
      return [
        { id: 'copy', label: 'Copy error', icon: 'copy', run: () => copyText(el.textContent, 'error') },
        { id: 'retry', label: 'Retry last message', icon: 'refresh', visible: last && !!caps().fork && !!S.current && !!$$('#thread > .msg.user').length, enabled: idle(), hint: busyHint, run: () => { const u = $$('#thread > .msg.user').pop(); return CMA.resendFrom(u, META.get(u)?.text || u.innerText); } },
        { id: 'term', label: 'Open in terminal', icon: 'terminal', visible: !!S.current && caps().terminal !== false, run: () => openTerminal() },
        { id: 'models', label: 'Check model access', icon: 'refresh', visible: modelErr, run: () => loadModels({ recheck: true }) },
        { id: 'reply', label: 'Reply details...', icon: 'list', visible: !!reply && false, run: () => showDetails(reply) },
      ];
    },
  });
  CM.register('turnmeta', {
    priority: 55, match: t => t.closest('#thread .turnmeta, #thread .bfoot'), label: 'Reply footer',
    build: ctx => {
      const reply = ctx.el.closest('.msg.assistant') || [...thread().querySelectorAll('.msg.assistant')].filter(m => m.compareDocumentPosition(ctx.el) & Node.DOCUMENT_POSITION_FOLLOWING).pop();
      const meta = ctx.el.querySelector('.bmeta') || ctx.el;
      return [
        { id: 'copy', label: 'Copy', icon: 'copy', visible: !!meta.textContent.trim(), run: () => copyText(meta.textContent.trim()) },
        { id: 'details', label: 'Reply details...', icon: 'list', visible: !!reply, run: () => showDetails(reply) },
      ];
    },
  });

  // ---------------------------------------------------------------- keyboard access to messages
  $('#thread').addEventListener('keydown', e => {
    const m = e.target.closest && e.target.matches('.msg') ? e.target : null;
    if (!m) return;
    const list = $$('#thread > .msg'), i = list.indexOf(m), mod = e.ctrlKey || e.metaKey;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); list[Math.max(0, Math.min(list.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))]?.focus(); }
    else if (mod && e.key.toLowerCase() === 'c' && !String(window.getSelection())) { e.preventDefault(); copyText(m.matches('.user') ? (META.get(m)?.text || m.innerText) : replyMarkdown(m)); }
    else if (e.key.toLowerCase() === 'e' && !mod && !e.altKey && m.matches('.user') && caps().fork && idle()) { e.preventDefault(); startEdit(m); }
  });
  // Up/Down from the thread's scroll area enters the message list.
  $('#msgs').addEventListener('keydown', e => {
    if (e.target !== $('#msgs') || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || !e.altKey) return;
    e.preventDefault(); const l = $$('#thread > .msg'); (e.key === 'ArrowUp' ? l[l.length - 1] : l[0])?.focus();
  });
})();
