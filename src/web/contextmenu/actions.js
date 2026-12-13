// Shared context-menu actions and item groups: selection (G-SEL), links (G-LINK), file paths
// (G-PATH), quoting into the composer, forking, opening files, and the path-existence cache.
// Uses helpers from app.js and CM from menu.js.
'use strict';

const CMA = (() => {
  const desktop = !!window.prompter;
  const prefs = () => S.prefs || {};

  // ------------------------------------------------------------------ text helpers
  const short = (s, n = 28) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '...' : s; };
  const fence = (text, lang = '') => { const t = String(text).replace(/\n$/, ''); const f = /```/.test(t) ? '~~~~' : '```'; return `${f}${lang}\n${t}\n${f}`; };
  const quoteLines = text => String(text).replace(/\n$/, '').split('\n').map(l => '> ' + l).join('\n');
  const SHELL_LANGS = new Set(['bash', 'sh', 'zsh', 'shell', 'console', 'powershell', 'ps1', 'pwsh', 'cmd', 'bat', 'fish', 'shellsession']);
  // Commands that get a red confirmation before running in a terminal.
  const RISKY = /\brm\s+-[a-z]*[rf]|\bsudo\b|\bmkfs|\bdd\s+if=|git\s+push\s+.*(--force|-f\b)|git\s+reset\s+--hard|curl[^|]*\|\s*(ba|z)?sh|wget[^|]*\|\s*(ba|z)?sh|Remove-Item[^\n]*-Recurse|\bformat\s+[a-z]:|>\s*\/dev\/(sd|nvme|disk)/i;
  const stripPrompts = text => String(text).split('\n').map(l => l.replace(/^(\$|PS[^>]*>|>)\s/, '')).join('\n');

  /** Small DOM -> Markdown converter for copying a selection out of rendered replies. */
  function toMd(node) {
    const kids = n => [...n.childNodes].map(toMd).join('');
    if (node.nodeType === 3) return node.nodeValue;
    if (node.nodeType !== 1 && node.nodeType !== 11) return '';
    if (node.nodeType === 11) return kids(node);
    const tag = node.tagName.toLowerCase();
    if (node.classList.contains('bar') || node.classList.contains('gutter') || node.classList.contains('cmore')) return '';
    switch (tag) {
      case 'br': return '\n';
      case 'p': return kids(node).trim() + '\n\n';
      case 'strong': case 'b': return `**${kids(node)}**`;
      case 'em': case 'i': return `*${kids(node)}*`;
      case 'del': case 's': return `~~${kids(node)}~~`;
      case 'code': return node.closest('pre') ? node.textContent : '`' + node.textContent + '`';
      case 'pre': { const c = node.querySelector('code'); const d = CODE.get(node); return fence(c ? c.textContent : node.textContent, d ? d.lang : '') + '\n\n'; }
      case 'a': return `[${kids(node)}](${node.getAttribute('href') || ''})`;
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': return '#'.repeat(+tag[1]) + ' ' + kids(node).trim() + '\n\n';
      case 'blockquote': return quoteLines(kids(node).trim()) + '\n\n';
      case 'li': { const ol = node.parentElement && node.parentElement.tagName === 'OL'; const i = [...node.parentElement.children].indexOf(node) + 1; return (ol ? `${i}. ` : '- ') + kids(node).trim().replace(/\n/g, '\n  ') + '\n'; }
      case 'ul': case 'ol': return kids(node) + '\n';
      case 'hr': return '---\n\n';
      case 'table': return node.innerText + '\n\n';
      default: return kids(node);
    }
  }
  function selectionMarkdown(sel) {
    const r = sel.range;
    // Whole .md blocks selected: use the stored source, exactly as written.
    const blocks = [...thread().querySelectorAll('.md')].filter(b => r.intersectsNode(b));
    if (blocks.length && blocks.every(b => { const br = document.createRange(); br.selectNodeContents(b); return r.compareBoundaryPoints(Range.START_TO_START, br) <= 0 && r.compareBoundaryPoints(Range.END_TO_END, br) >= 0; }) && blocks.every(b => MDSRC.has(b))) {
      return blocks.map(b => MDSRC.get(b)).join('\n\n');
    }
    return toMd(r.cloneContents()).replace(/\n{3,}/g, '\n\n').trim();
  }

  /** Put text into the composer at the caret: a quote (> lines) or a fenced block. */
  function quoteIntoComposer(text, kind = 'quote', lang = '') {
    if (S.view === 'term') setView('chat');
    const inp = $('#input');
    const block = kind === 'code' ? fence(text, lang) : kind === 'raw' ? String(text) : quoteLines(text);
    const v = inp.value, at = inp.selectionStart ?? v.length, end = inp.selectionEnd ?? at;
    const before = v.slice(0, at), after = v.slice(end);
    const pre = before && !before.endsWith('\n\n') ? (before.endsWith('\n') ? '\n' : '\n\n') : '';
    const ins = pre + block + '\n\n';
    inp.value = before + ins + after.replace(/^\n+/, '');
    inp.focus();
    const caret = (before + ins).length;
    inp.setSelectionRange(caret, caret);
    autosize(); validateSend();
  }
  function insertAtCaret(text) {
    const inp = $('#input'), v = inp.value, a = inp.selectionStart ?? v.length, b = inp.selectionEnd ?? a;
    const pad = a > 0 && !/\s$/.test(v.slice(0, a)) ? ' ' : '';
    inp.value = v.slice(0, a) + pad + text + ' ' + v.slice(b);
    inp.focus(); const c = a + pad.length + text.length + 1; inp.setSelectionRange(c, c);
    autosize(); validateSend();
  }
  const composerVisible = () => !document.body.classList.contains('termmode');

  // ------------------------------------------------------------------ links and the web
  const isWeb = u => /^https?:\/\//i.test(u);
  function openUrl(url, o = {}) {
    if (!isWeb(url) && !/^mailto:/i.test(url)) { toast('Only web and mail links open from here'); return; }
    if (desktop) {
      if (o.external || !isWeb(url)) return window.prompter.shell.openExternal(url);
      return window.prompter.browser.open(url, { background: !!o.background }).catch(() => window.prompter.shell.openExternal(url));
    }
    window.open(url, '_blank', 'noopener');
  }
  function searchUrl(text) {
    const base = prefs().searchEngineUrl || 'https://duckduckgo.com/?q=';
    return isWeb(base) ? base + encodeURIComponent(String(text).trim().slice(0, 500)) : null;
  }
  /** G-LINK. Relative and file: links are paths, not URLs; other schemes only offer copy. */
  function linkItems(link) {
    const href = link.href || '', abs = link.abs || href, text = link.text || '';
    if (!/^[a-z][\w+.-]*:/i.test(href) || /^file:/i.test(href)) return pathItems(href.replace(/^file:\/\//i, ''), {});
    const web = isWeb(abs), mail = /^mailto:/i.test(abs);
    return [
      { id: 'link-open', label: 'Open link', icon: 'open', visible: web, run: () => openUrl(abs) },
      { id: 'link-bg', label: 'Open link in background tab', icon: 'open', visible: web, electronOnly: true, run: () => openUrl(abs, { background: true }) },
      { id: 'link-ext', label: 'Open in default browser', icon: 'globe', visible: web || mail, run: () => openUrl(abs, { external: true }) },
      CM.sep(),
      { id: 'link-copy', label: 'Copy link address', icon: 'copy', run: () => copyText(abs, 'link') },
      { id: 'link-text', label: 'Copy link text', icon: 'copy', visible: !!text && text !== abs && text !== href, run: () => copyText(text) },
      { id: 'link-md', label: 'Copy as Markdown link', icon: 'copy', run: () => copyText(`[${text || abs}](${abs})`, 'Markdown link') },
    ];
  }

  /** G-SEL. o.kind: 'code' or 'terminal' quotes as a fenced block. */
  function selectionItems(text, o = {}) {
    const t = String(text || '');
    const one = t.trim();
    const url = /^https?:\/\/\S+$/i.test(one) ? one : null;
    const pathCand = !url && isPathLike(one) ? one : null;
    const pi = pathCand ? pathInfo(pathCand) : null;
    const su = one.length <= 500 ? searchUrl(one) : null;
    return [
      { id: 'sel-copy', label: 'Copy', icon: 'copy', accel: 'Mod+C', run: () => copyText(t) },
      { id: 'sel-md', label: 'Copy as Markdown', icon: 'copy', visible: !!o.markdown, run: () => copyText(o.markdown(), 'Markdown') },
      { id: 'sel-search', label: `Search the web for "${short(one)}"`, icon: 'search', visible: !!su, run: () => openUrl(su) },
      { id: 'sel-ask', label: `Ask ${PROV().assistantName} about selection`, icon: 'spark', accel: 'Mod+Shift+L', visible: o.ask !== false, run: () => quoteIntoComposer(t, o.kind === 'code' || o.kind === 'terminal' ? 'code' : 'quote', o.lang || '') },
      { id: 'sel-url', label: `Open "${short(url, 40)}"`, icon: 'open', visible: !!url, run: () => openUrl(url) },
      { id: 'sel-code', label: `Open "${short(pathCand, 40)}" in Code view`, icon: 'code', visible: !!pathCand && (!pi || (pi.exists && !pi.isDir)) && typeof CodeView !== 'undefined' && !!CodeView, run: () => CodeView.openLocation(pathCand) },
      { id: 'sel-file', label: `Open "${short(pathCand, 40)}"`, icon: 'file', visible: !!pathCand && (!pi || pi.exists) && (!!pi?.isDir || !hasCode()), run: () => openPath(pathCand, 'default') },
    ];
  }

  // ------------------------------------------------------------------ paths
  const PATH_RE = /^(~|\.{1,2}|[A-Za-z]:)?[\\/]?[\w.@()+-]+([\\/][\w.@()+ -]+)+(:\d+(:\d+)?)?$/;
  const FILE_RE = /^[\w.-]+\.[A-Za-z0-9]{1,8}(:\d+(:\d+)?)?$/;
  const isPathLike = s => { s = String(s || '').trim(); return s.length > 1 && s.length < 400 && !/^\d+(\.\d+)*$/.test(s) && !/^https?:/i.test(s) && (PATH_RE.test(s) || FILE_RE.test(s)); };
  const cache = new Map(); // `${cwd}\0${path}` -> stat result
  const key = (cwd, p) => `${cwd || ''}\0${p}`;
  function pathInfo(p, cwd = S.cwd) { return cache.get(key(cwd, p)) || null; }
  async function statPaths(paths, cwd = S.cwd) {
    const want = [...new Set(paths.filter(p => isPathLike(p) && !cache.has(key(cwd, p))))].slice(0, 200);
    if (!want.length) return;
    try { const r = await postJSON('/api/paths/stat', { cwd, paths: want }); for (const x of r) cache.set(key(cwd, x.path), x); } catch {}
  }
  // Check path candidates in replies once they render, so path items can be enabled at once.
  function candidatesIn(root) {
    const out = [];
    root.querySelectorAll('.md code').forEach(c => { if (!c.closest('pre') && isPathLike(c.textContent)) out.push(c.textContent.trim()); });
    root.querySelectorAll('.tool').forEach(t => { const p = toolPath(t); if (p) out.push(p); });
    return out;
  }
  let scanTimer = null;
  new MutationObserver(() => { clearTimeout(scanTimer); scanTimer = setTimeout(() => statPaths(candidatesIn(thread())), 500); }).observe($('#thread'), { childList: true, subtree: true });

  async function openPath(raw, mode = 'default', o = {}) {
    const cwd = o.cwd ?? S.cwd;
    const info = pathInfo(raw, cwd);
    const body = { path: info?.abs || raw, cwd, mode };
    const line = o.line || info?.line, col = info?.col;
    if (line) body.line = line; if (col) body.col = col;
    const r = await postJSON('/api/open', body);
    if (r.reason) toast(r.reason);
  }
  const hasCode = () => typeof CodeView !== 'undefined' && !!CodeView;
  /** A file in the Code view, at its line; with the default app where there is no Code view (a split view's second chat). */
  function openCode(raw, o = {}) {
    if (!hasCode()) return openPath(raw, 'default', o);
    const cwd = o.cwd ?? S.cwd, info = pathInfo(raw, cwd), line = o.line || info?.line;
    return CodeView.openLocation(info?.abs ? info.abs + (line ? ':' + line : '') : raw, cwd);
  }
  // `provider`: whose file (a provider's settings file); the default provider's otherwise.
  const openSpecial = (special, mode = 'reveal', provider = null) => postJSON('/api/open' + (provider ? '?provider=' + encodeURIComponent(provider) : ''), { special, mode });

  function toolPath(t) {
    const d = TOOL.get(t); if (!d) return null;
    const i = d.input || {};
    // One file: the tool's own path field, or the only file a patch changes.
    return i.file_path || i.notebook_path || (Array.isArray(i.changes) && i.changes.length === 1 && i.changes[0] && i.changes[0].path) || null;
  }

  /** G-PATH: items for one path string as written (relative paths resolve against the session folder). */
  function pathItems(raw, o = {}) {
    const p = String(raw || '').trim();
    const info = pathInfo(p);
    const known = !!info, exists = !known || info.exists; // unknown: let the server decide
    const isDir = !!info?.isDir, isFile = known ? info.exists && !info.isDir : true;
    const notFound = known && !info.exists ? 'File not found' : '';
    const rel = info?.underCwd ? info.rel : null;
    return [
      // Prompter's own editor: the file opens in the Code view, at the line when the path names one.
      { id: 'path-code', label: 'Open in Code view', icon: 'code', visible: !isDir && hasCode(), enabled: exists, hint: notFound, run: () => openCode(p, o) },
      { id: 'path-codedir', label: 'Open folder in Code view', icon: 'code', visible: isDir && typeof CodeView !== 'undefined' && !!CodeView, run: () => CodeView.enter({ project: info?.abs || p }) },
      { id: 'path-open', label: 'Open with default app', icon: 'open', visible: !isDir, enabled: exists && !info?.isExec, hint: notFound || (info?.isExec ? 'Executable files are never opened' : ''), run: () => openPath(p, 'default', o) },
      { id: 'path-folder', label: 'Open folder', icon: 'folder', visible: isDir, run: () => openPath(p, 'default', o) },
      { id: 'path-reveal', label: 'Reveal in folder', icon: 'folder', enabled: exists, hint: notFound, run: () => openPath(p, 'reveal', o) },
      { id: 'path-term', label: 'Open terminal here', icon: 'terminal', visible: isDir && !!window.Panes, run: () => Panes.dock.newShell(info?.abs || p) },
      CM.sep(),
      { id: 'path-copy', label: 'Copy path', icon: 'copy', sub: p.length > 40 ? '...' + p.slice(-38) : '', run: () => copyText(p, 'path') },
      { id: 'path-abs', label: 'Copy absolute path', icon: 'copy', visible: !!info?.abs && info.abs !== p, run: () => copyText(info.abs, 'path') },
      { id: 'path-rel', label: 'Copy relative path', icon: 'copy', visible: !!rel && rel !== p, run: () => copyText(rel, 'path') },
      { id: 'path-at', label: 'Copy as @-mention', icon: 'copy', visible: !!rel, run: () => copyText('@' + rel, '@-mention') },
      { id: 'path-insert', label: 'Insert @-mention into composer', icon: 'plus', visible: !!rel && composerVisible(), run: () => insertAtCaret('@' + rel) },
      { id: 'path-ask', label: `Ask ${PROV().assistantName} about this`, icon: 'spark', visible: !!o.ask, run: () => quoteIntoComposer(p, 'raw') },
    ];
  }

  // ------------------------------------------------------------------ sessions: fork, retry, export
  const isTaskNote = t => /^\s*<task-notification>/.test(String(t));
  /** uuids for each user bubble and the last uuid of each reply, from the saved transcript. */
  async function turnIds(id = S.current) {
    const data = await getJSON('/api/session/' + id);
    const users = [], turnEnds = [];
    let last = null;
    for (const m of data.messages) {
      if (m.type === 'user') {
        const c = m.message?.content;
        const texts = typeof c === 'string' ? (isNoise(c) ? [] : [c]) : (c || []).filter(b => b.type === 'text' && !isNoise(b.text)).map(b => b.text);
        for (const t of texts) { if (isTaskNote(t)) continue; turnEnds.push(last); users.push({ uuid: m.uuid, parentUuid: m.parentUuid, text: t }); }
      }
      if (m.uuid) last = m.uuid;
    }
    turnEnds.push(last);
    return { users, turnEnds };
  }
  const userIndex = el => $$('#thread > .msg.user').indexOf(el);
  const usersBefore = el => { let n = 0; for (let x = el.previousElementSibling; x; x = x.previousElementSibling) if (x.classList.contains('user') && x.classList.contains('msg')) n++; return n; };
  async function idsForUser(el) {
    const m = META.get(el) || {};
    if (m.uuid) return { uuid: m.uuid, parentUuid: m.parentUuid };
    const t = await turnIds(); const u = t.users[userIndex(el)];
    if (!u) throw new Error('This message is not saved yet');
    Object.assign(m, { uuid: u.uuid, parentUuid: u.parentUuid }); META.set(el, m);
    return u;
  }
  async function lastUuidOfReply(el) {
    // A reply's own uuids (from the transcript or the live stream); a reply split by a notice
    // into two bubbles keeps its own cut point that way.
    const m = META.get(el);
    if (m && m.uuids.length) return m.uuids[m.uuids.length - 1];
    const t = await turnIds(); const end = t.turnEnds[usersBefore(el)];
    if (!end) throw new Error('This reply is not saved yet');
    return end;
  }
  const sessionTitle = (id = S.current) => (S.sessions.find(s => s.id === id) || S.meta || {}).title || 'Session';
  async function fork(id, atUuid, o = {}) {
    const r = await postJSON(`/api/session/${id}/fork`, { atUuid: atUuid || null, title: `${sessionTitle(id)} (fork)`.slice(0, 200) });
    await loadSessions();
    if (o.open !== false) await openSession(r.sessionId);
    if (o.toast !== false) toast('Forked into a new session');
    return r;
  }
  /** Fork just before a user message and send `text` there (edit and resend, retry). */
  async function resendFrom(el, text) {
    if (S.runId) throw new Error('Wait for the reply to finish');
    const { parentUuid } = await idsForUser(el);
    const cwd = S.cwd;
    if (parentUuid) await fork(S.current, parentUuid, { toast: false });
    else newSession(cwd && !isScratch(cwd) ? cwd : null);
    $('#input').value = text; autosize(); validateSend();
    await send();
  }
  function exportSession(id, format) {
    const name = `${short(sessionTitle(id), 60).replace(/[\\/:*?"<>|]+/g, ' ').trim() || id}.${format === 'jsonl' ? 'jsonl' : 'md'}`;
    return getText(`/api/session/${id}/export?format=${format}`)
      .then(t => saveTextFile(name, t, format === 'jsonl' ? 'application/x-ndjson' : 'text/markdown'));
  }

  // ------------------------------------------------------------------ terminals
  /** Paste into the terminal pane's active shell (one in the session folder is started if none). */
  async function pasteToShell(text, { enter = false } = {}) {
    if (!window.Panes) throw new Error('No terminal available');
    await Panes.dock.sendText(text, { enter, cwd: S.cwd });
  }
  function runConfirm(cmd) {
    return { title: 'Run in terminal?', body: `Runs in ${S.cwd ? tilde(S.cwd) : 'your home folder'}. Check the command first:`, code: cmd, ok: 'Run', danger: RISKY.test(cmd) };
  }

  return {
    short, fence, quoteLines, SHELL_LANGS, RISKY, stripPrompts, toMd, selectionMarkdown, quoteIntoComposer, insertAtCaret, composerVisible,
    isWeb, openUrl, searchUrl, linkItems, selectionItems, isPathLike, pathInfo, statPaths, openPath, openCode, openSpecial, toolPath, pathItems,
    turnIds, idsForUser, lastUuidOfReply, fork, resendFrom, exportSession, sessionTitle, pasteToShell, runConfirm,
  };
})();

// Images: in a message, on an attachment, in the image inspector.
CM.register('image', {
  priority: 70, label: 'Image',
  match: t => (imageAt(t) ? t.closest('.attchip, img') : null),
  build: ctx => {
    const it = imageAt(ctx.target); if (!it) return [];
    return [
      { id: 'img-open', label: 'Open', icon: 'zoomin', visible: !it.inViewer, run: async () => { if (await imageSrc(it)) openLightbox(it); } },
      { id: 'img-copy', label: 'Copy image', icon: 'copy', accel: it.inViewer ? 'Mod+C' : '', run: () => copyImage(it) },
      { id: 'img-path', label: 'Copy path', icon: 'copy', visible: !!it.path, run: () => copyText(it.path, 'path') },
      { id: 'img-save', label: 'Save image as...', icon: 'download', run: () => saveImage(it) },
      CM.sep(),
      { id: 'img-ext', label: 'Open with your image viewer', icon: 'open', electronOnly: true, visible: !!it.path, run: () => window.prompter.shell.openPath(it.path) },
      { id: 'img-folder', label: 'Show in folder', icon: 'folder', electronOnly: true, visible: !!it.path, run: () => window.prompter.shell.showItemInFolder(it.path) },
    ];
  },
});

// Overlays shared by every surface: links, inline paths and the text selection.
CM.register('link', {
  kind: 'overlay', priority: 30,
  match: (t, ctx) => (ctx && ctx.link && t.closest('#thread, #viewModal') ? t.closest('a[href]') : null),
  build: ctx => CMA.linkItems(ctx.link),
});
CM.register('selection', {
  kind: 'overlay', priority: 10,
  // Terminals and the browser pane handle their own selections.
  match: (t, ctx) => (ctx && ctx.selection && !t.closest('.xterm, #termHost, #dockHost') ? t.closest('body > *') || t : null),
  build: ctx => {
    const inCode = ctx.target.closest('pre.codeblock');
    const inMd = ctx.target.closest('.md, .msg');
    return CMA.selectionItems(ctx.selection.text, {
      kind: inCode ? 'code' : 'quote', lang: inCode ? (CODE.get(inCode) || {}).lang : '',
      markdown: inMd ? () => CMA.selectionMarkdown(ctx.selection) : null,
      ask: CMA.composerVisible() || !!S.current,
    });
  },
});
// Global Ctrl/Cmd+Shift+L: quote the selection into the composer.
document.addEventListener('keydown', e => {
  if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.altKey || e.key.toLowerCase() !== 'l') return;
  if (e.target.closest && e.target.closest('input, textarea, .xterm')) return;
  const t = String(window.getSelection() || '');
  if (!t.trim()) return;
  e.preventDefault();
  const pre = window.getSelection().anchorNode?.parentElement?.closest('pre.codeblock');
  CMA.quoteIntoComposer(t, pre ? 'code' : 'quote', pre ? (CODE.get(pre) || {}).lang : '');
});
