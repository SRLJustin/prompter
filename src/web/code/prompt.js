// Code view to prompt: pointing the agent at what is on screen.
//   - a whole file or folder becomes an "@path" mention in the message box;
//   - a selection becomes a [code-N] reference: a chip above the box and the file and lines in
//     the message's <attachments> block (app.js addCodeRef), so every agent gets the same
//     plain "path:first-last" and reads the lines itself;
//   - a note on a selection is such a reference with its own line of text: go through a file
//     leaving notes like review comments, then send them all in one message.
// The lines a message points at are marked in the editor, and the marks follow the text while
// it is edited, so the reference sent is where the code is by then.
// Uses app.js (ATT, addCodeRef, removeAttachment, insertToken, renderAttachments, autosize,
// validateSend, saveDraftSoon, toast, esc, icon), CodeView (view.js) and CodeLogic.
'use strict';

(() => {
  if (typeof CodeView === 'undefined' || !CodeView) return;
  const L = CodeLogic;
  let editor = null, M = null;

  const refs = () => ATT.list.filter(a => a.kind === 'code').map(a => { const loc = L.parseLocation(a.path); return { a, file: loc.path, start: loc.line, end: loc.endLine || loc.line }; });
  const showChat = focus => { if (!CodeView.state.chat) CodeView.setChat(true); if (focus) requestAnimationFrame(() => $('#input').focus()); };

  // ---------------------------------------------------------------- whole files
  CodeView.addFiles = paths => {
    if (!paths || !paths.length) return;
    for (const p of paths) insertToken(CodeView.mention(p));
    autosize(); validateSend(); saveDraftSoon();
    showChat(true);
    toast(paths.length === 1 ? `Added ${L.baseName(paths[0])} to the prompt` : `Added ${paths.length} files to the prompt`, { ms: 1400 });
  };

  // ---------------------------------------------------------------- selections
  /** The lines a reference would cover: the selection, or the caret's line. */
  function selectedLines() {
    const t = CodeView.cur();
    if (!t || t.kind !== 'text' || !editor || editor.getModel() !== t.model) return null;
    const s = editor.getSelection();
    let start = s.startLineNumber, end = s.endLineNumber;
    if (end > start && s.endColumn === 1) end--; // a selection ending at the start of a line does not include it
    return { t, start, end };
  }
  async function addRef(note) {
    const sel = selectedLines();
    if (!sel) { toast('Open a file and select the lines to point at'); return null; }
    // The agent reads the file from disk: what it reads must be what is shown here.
    if (sel.t.dirty) await CodeView.save(sel.t, { quiet: true });
    const label = addCodeRef({ path: sel.t.path, start: sel.start, end: sel.end, note });
    return { label, ...sel };
  }
  CodeView.addSelection = async () => {
    const r = await addRef('');
    if (!r) return;
    showChat(true);
    toast(`[${r.label}] ${L.rangeLabel(r.t.name, r.start, r.end)} added to the prompt`, { ms: 1500 });
  };

  // ---------------------------------------------------------------- notes
  // A small box under the selection; Enter adds the note, Escape leaves.
  const noteBox = document.createElement('div');
  noteBox.className = 'cnote';
  noteBox.innerHTML = `<div class="cnote-head">${icon('note')}<span id="cnoteWhere"></span></div><textarea rows="2" placeholder="Note for the agent about these lines (Enter adds it, Shift+Enter a new line)" spellcheck="true"></textarea><div class="cnote-foot"><span class="note">Goes into the message as its own line.</span><span class="sp"></span><button class="linkbtn" data-n="cancel">Cancel</button><button class="pill" data-n="add">Add note</button></div>`;
  const noteText = noteBox.querySelector('textarea');
  let noteWidget = null, notePos = null;
  function closeNote(refocus = true) {
    if (!noteWidget) return;
    editor.removeContentWidget(noteWidget); noteWidget = null;
    if (refocus) editor.focus();
  }
  CodeView.annotate = line => {
    if (!editor) return;
    if (typeof line === 'number') { const s = editor.getSelection(); if (s.isEmpty() || line < s.startLineNumber || line > s.endLineNumber) editor.setSelection(new M.Range(line, 1, line, editor.getModel().getLineMaxColumn(line))); }
    const sel = selectedLines(); if (!sel) return;
    closeNote(false); hideSelBar();
    noteBox.querySelector('#cnoteWhere').textContent = L.rangeLabel(sel.t.name, sel.start, sel.end);
    noteText.value = '';
    notePos = { lineNumber: sel.end, column: 1 };
    noteWidget = {
      getId: () => 'prompter.note', getDomNode: () => noteBox, allowEditorOverflow: false,
      getPosition: () => ({ position: notePos, preference: [M.editor.ContentWidgetPositionPreference.BELOW, M.editor.ContentWidgetPositionPreference.ABOVE] }),
    };
    editor.addContentWidget(noteWidget);
    editor.revealLineInCenterIfOutsideViewport(sel.end);
    setTimeout(() => noteText.focus(), 0);
  };
  async function commitNote() {
    const text = noteText.value.trim();
    if (!text) { closeNote(); return; }
    closeNote();
    const r = await addRef(text);
    if (!r) return;
    showChat(false);
    const n = refs().length;
    toast(`Note added to the prompt (${n} reference${n === 1 ? '' : 's'} so far)`, { ms: 1600 });
  }
  noteBox.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); closeNote(); }
    else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); commitNote(); }
  });
  for (const ev of ['mousedown', 'keypress', 'keyup', 'paste', 'cut', 'copy', 'contextmenu', 'wheel']) noteBox.addEventListener(ev, e => e.stopPropagation());
  noteBox.addEventListener('click', e => { const b = e.target.closest('[data-n]'); if (!b) return; if (b.dataset.n === 'add') commitNote(); else closeNote(); });

  // ---------------------------------------------------------------- the bar on a selection
  const selBar = document.createElement('div');
  selBar.className = 'cselbar';
  let selWidget = null, selTimer = 0;
  function hideSelBar() { clearTimeout(selTimer); if (selWidget && editor) { editor.removeContentWidget(selWidget); selWidget = null; } }
  CodeView.selectionChanged = () => {
    hideSelBar();
    if (!editor || noteWidget) return;
    const s = editor.getSelection();
    if (!s || s.isEmpty() || !editor.hasTextFocus()) return;
    selTimer = setTimeout(() => {
      const cur = editor.getSelection();
      if (!cur || cur.isEmpty() || noteWidget || !editor.hasTextFocus()) return;
      selBar.innerHTML = `<button data-s="add" title="Add these lines to the prompt (${esc(CodeView.accel(CodeView.viewKey('addToPrompt')))})">${icon('atSign')}<span>Add to prompt</span></button><button data-s="note" title="Write a note about these lines for the prompt (${esc(CodeView.accel(CodeView.viewKey('annotate')))})">${icon('note')}<span>Note</span></button>`;
      const pos = cur.getPosition(), below = pos.equals(cur.getEndPosition());
      selWidget = {
        getId: () => 'prompter.selbar', getDomNode: () => selBar, allowEditorOverflow: false, suppressMouseDown: true,
        getPosition: () => ({ position: pos, preference: below ? [M.editor.ContentWidgetPositionPreference.BELOW, M.editor.ContentWidgetPositionPreference.ABOVE] : [M.editor.ContentWidgetPositionPreference.ABOVE, M.editor.ContentWidgetPositionPreference.BELOW] }),
      };
      editor.addContentWidget(selWidget);
    }, 420);
  };
  selBar.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); });
  selBar.addEventListener('click', e => { const b = e.target.closest('[data-s]'); if (!b) return; hideSelBar(); if (b.dataset.s === 'add') CodeView.addSelection(); else CodeView.annotate(); });

  // ---------------------------------------------------------------- marks in the editor
  // One set of decorations per open file; they move with the text, and the references follow.
  const marks = new Map(); // model -> Map(label -> decoration id)
  function paint() {
    if (!M) return;
    const all = refs();
    for (const t of CodeView.state.tabs) {
      const m = t.model; if (!m) continue;
      const mine = all.filter(r => r.file === t.path && r.start);
      const old = marks.get(m) || new Map();
      if (!mine.length && !old.size) continue;
      const n = m.getLineCount();
      const decos = [], labels = [];
      for (const r of mine) {
        const a = Math.min(r.start, n), b = Math.min(Math.max(r.end, a), n);
        const note = r.a.note ? `  ${r.a.note.replace(/\s+/g, ' ').slice(0, 120)}` : '';
        labels.push(r.a.label);
        decos.push({
          range: new M.Range(a, 1, b, m.getLineMaxColumn(b)),
          options: {
            isWholeLine: true, className: 'cref-line', glyphMarginClassName: 'cref-glyph', stickiness: M.editor.TrackedRangeStickiness.AlwaysGrowsWhenTypingAtEdges,
            glyphMarginHoverMessage: { value: `**[${r.a.label}]** in the prompt${r.a.note ? ': ' + r.a.note.replace(/[\\`*_{}[\]()#+!|<>-]/g, '\\$&') : ''}\n\nClick to remove it.` },
            after: { content: `   [${r.a.label}]${note}`, inlineClassName: 'cref-after' },
            overviewRuler: { color: (L.toHex(tokenColor('--gold')) || '').slice(0, 7) + '80', position: M.editor.OverviewRulerLane.Right },
          },
        });
      }
      const ids = m.deltaDecorations([...old.values()], decos);
      marks.set(m, new Map(labels.map((l, i) => [l, ids[i]])));
    }
  }
  CodeView.paintRefs = paint;
  window.addEventListener('prompter-attachments', () => { if (!syncing) paint(); });

  // Edits move the marked lines: the references are renumbered to where their lines went.
  let syncing = false, syncT = 0;
  function syncSoon() { clearTimeout(syncT); syncT = setTimeout(sync, 250); }
  function sync() {
    let changed = false;
    for (const t of CodeView.state.tabs) {
      const m = t.model, ids = m && marks.get(m); if (!ids || !ids.size) continue;
      for (const r of refs()) {
        const id = ids.get(r.a.label); if (!id || r.file !== t.path) continue;
        const range = m.getDecorationRange(id); if (!range) continue;
        let end = range.endLineNumber; if (end > range.startLineNumber && range.endColumn === 1) end--;
        if (range.startLineNumber === r.start && end === r.end) continue;
        const loc = `${t.path}:${range.startLineNumber}${end !== range.startLineNumber ? '-' + end : ''}`;
        r.a.path = loc; r.a.name = L.baseName(loc); changed = true;
      }
    }
    if (changed) { syncing = true; try { renderAttachments(); saveDraftSoon(); } finally { syncing = false; } }
  }

  // ---------------------------------------------------------------- the + in the margin
  let hover = null, hoverLine = 0;
  function setHover(line) {
    if (line === hoverLine) return;
    hoverLine = line;
    const decos = line ? [{ range: new M.Range(line, 1, line, 1), options: { glyphMarginClassName: 'cref-add', glyphMarginHoverMessage: { value: 'Add a note about this line for the prompt' } } }] : [];
    if (!hover) hover = editor.createDecorationsCollection(decos); else hover.set(decos);
  }
  const refAtLine = line => { const t = CodeView.cur(); return t ? refs().find(r => r.file === t.path && r.start && line >= r.start && line <= r.end) : null; };

  CodeView.editorReady = (ed, monaco) => {
    editor = ed; M = monaco;
    const G = M.editor.MouseTargetType;
    editor.onMouseMove(e => {
      const t = e.target;
      const line = t.position && (t.type === G.GUTTER_GLYPH_MARGIN || t.type === G.GUTTER_LINE_NUMBERS) ? t.position.lineNumber : 0;
      setHover(line && !refAtLine(line) ? line : 0);
    });
    editor.onMouseLeave(() => setHover(0));
    editor.onMouseDown(e => {
      if (e.target.type !== G.GUTTER_GLYPH_MARGIN || !e.target.position || !e.event.leftButton) return;
      const line = e.target.position.lineNumber, hit = refAtLine(line);
      e.event.preventDefault();
      if (hit) { removeAttachment(hit.a.label); toast(`Removed [${hit.a.label}] from the prompt`, { ms: 1400 }); }
      else CodeView.annotate(line);
    });
    editor.onDidChangeModelContent(() => { syncSoon(); hideSelBar(); });
    editor.onDidChangeModel(() => { closeNote(false); hideSelBar(); setHover(0); paint(); });
    editor.onDidScrollChange(() => { if (selWidget) hideSelBar(); });
    editor.onDidBlurEditorText(() => setTimeout(() => { if (!selBar.matches(':hover')) hideSelBar(); }, 150));
    paint();
  };
})();
