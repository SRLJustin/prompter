// Editor settings of the Code view: look (theme, font), keymap, editing, saving, behaviour,
// language servers and, for anything not listed, the editor's own options as JSON. Changes
// apply as they are made and are kept in this window's storage (CodeEditor.settings); the
// language servers' commands are in Prompter's prefs (the back end starts them).
// Uses app.js ($, esc, icon, toast, getJSON, postJSON, tilde, S), CodeView, CodeEditor and CodeLsp.
'use strict';

(() => {
  if (typeof CodeView === 'undefined' || !CodeView) return;
  const E = CodeEditor;
  const modal = document.createElement('div');
  modal.className = 'modal'; modal.id = 'codeSetModal'; modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true'); modal.setAttribute('aria-label', 'Editor settings');
  modal.innerHTML = `<div class="mbox narrow wide"><header><b>Editor settings</b><span class="note">Code view</span><span class="sp"></span><button class="iconbtn" data-cclose aria-label="Close"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button></header><div class="mbody" id="codeSetBody"></div><footer><button class="linkbtn" id="codeSetReset">Reset editor settings</button><span class="sp"></span><button class="pill" data-cclose>Done</button></footer></div>`;
  document.body.appendChild(modal);
  const body = modal.querySelector('#codeSetBody');

  const sel = (key, opts, w = 260) => `<select class="fi" data-set="${key}" style="max-width:${w}px">${opts.map(([v, t]) => `<option value="${esc(v)}"${String(E.settings[key]) === String(v) ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select>`;
  const num = (key, min, max, step, unit = '') => `<div style="display:flex;gap:8px;align-items:center"><input class="fi" type="number" data-set="${key}" data-num min="${min}" max="${max}" step="${step}" value="${esc(E.settings[key])}" style="width:110px">${unit ? `<span class="note">${unit}</span>` : ''}</div>`;
  const chk = (key, text, note = '') => `<label class="cset-chk"><input type="checkbox" data-set="${key}"${E.settings[key] ? ' checked' : ''}><span>${text}${note ? `<br><span class="note">${note}</span>` : ''}</span></label>`;
  const row = (label, html) => `<label>${label}</label><div>${html}</div>`;

  function keysHtml() {
    const a = k => `<kbd>${esc(CodeView.accel(k))}</kbd>`;
    const v = n => { const k = CodeView.viewKey(n); return k ? a(k) : ''; };
    const e = id => { const k = E.keyOf(id); return k ? a(k) : ''; };
    const rows = [
      ['Search everywhere', '<kbd>Shift</kbd> <kbd>Shift</kbd>'], ['Go to file', v('goToFile')], ['Recent files', v('recent')], ['Find in files', v('findInFiles')],
      ['Go to declaration', e('editor.action.revealDefinition') || '<kbd>F12</kbd>'], ['Find usages', e('editor.action.goToReferences') || a('Shift+F12')], ['Rename', e('editor.action.rename') || '<kbd>F2</kbd>'],
      ['File structure', e('editor.action.quickOutline') || a('Mod+Shift+O')], ['Reformat', e('editor.action.formatDocument') || a('Alt+Shift+F')], ['Quick fix', e('editor.action.quickFix') || a('Mod+.')],
      ['Every editor action', e('editor.action.quickCommand') || '<kbd>F1</kbd>'], ['Duplicate line', e('editor.action.duplicateSelection') || a('Alt+Shift+Down')], ['Delete line', e('editor.action.deleteLines') || a('Mod+Shift+K')],
      ['Extend / shrink selection', (e('editor.action.smartSelect.expand') || a('Ctrl+Shift+Right')) + ' ' + (e('editor.action.smartSelect.shrink') || '')], ['Back / forward', v('back') + ' ' + v('forward')],
      ['Close tab', v('closeTab')], ['Project tree', v('focusTree')], ['Select file in tree', v('revealInTree')], ['Compare with last commit', v('toggleDiff')], ['Next / previous change', v('nextChange') + ' ' + v('prevChange')],
      ['Add selection to prompt', v('addToPrompt')], ['Note on selection for prompt', v('annotate')], ['Show or hide the chat', v('toggleChat')], ['Terminal', v('terminal')], ['Git view', v('gitView')],
    ];
    return `<dl class="ckeys cset-keys">${rows.map(([t, k]) => `<dt>${t}</dt><dd>${k}</dd>`).join('')}</dl>`;
  }

  let servers = null;
  function lspHtml() {
    if (!servers) return '<div class="note">Looking for language servers...</div>';
    const fromText = { project: 'from the project', prompter: 'installed by Prompter', path: 'on PATH', settings: 'your command' };
    return `<div class="cset-lsp">${servers.map(s => {
      const conn = CodeLsp.active().find(c => c.def.id === s.id);
      const state = s.off ? 'off' : conn ? conn.state : s.found ? 'ready' : 'missing';
      const text = { off: 'Turned off', running: 'Running', starting: 'Starting...', stopped: conn && conn.error ? conn.error : 'Stopped', ready: 'Found', missing: 'Not installed' }[state] || state;
      return `<div class="clsp" data-id="${esc(s.id)}"><div class="clsp-top"><span class="lsp-dot lsp-${state}"></span><b>${esc(s.name)}</b><span class="note">${esc(text)}${s.found ? ` ${GL.dot} ${esc(fromText[s.from] || '')}` : ''}</span><span class="sp"></span>
          ${conn ? '<button class="chip" data-lsp="restart">Restart</button>' : ''}${!s.found && s.installable && !s.off ? '<button class="chip" data-lsp="install">Install</button>' : ''}
          <label class="cset-chk sm"><input type="checkbox" data-lsp="on"${s.off ? '' : ' checked'}><span>On</span></label></div>
        <div class="clsp-cmd"><input class="fi mono" data-lsp="command" spellcheck="false" placeholder="${esc(s.found ? [tilde(s.found), ...s.args].join(' ') : s.hint || 'command to start it')}" value="${esc(s.command || '')}" title="The command that starts this language server (it must speak LSP on stdin/stdout). Empty: found automatically."></div>
        ${!s.found && !s.off && s.hint ? `<div class="note">Get it with: <code>${esc(s.hint)}</code></div>` : ''}</div>`;
    }).join('')}</div>`;
  }
  async function loadServers(force) {
    try { servers = await CodeLsp.loadServers(CodeView.state.root, force !== false); } catch { servers = []; }
    const el = body.querySelector('#csetLsp'); if (el) el.innerHTML = lspHtml();
  }

  function render() {
    const s = E.settings;
    body.innerHTML = `
      <section><h4>Look</h4><div class="sgrid">
        ${row('Colours', sel('theme', Object.entries(E.THEMES).map(([k, t]) => [k, t.label])))}
        ${row('Font', `<input class="fi" data-set="fontFamily" value="${esc(s.fontFamily)}" style="max-width:260px" placeholder="JetBrains Mono" spellcheck="false" title="Any font installed on this computer">`)}
        ${row('Font size', num('fontSize', 8, 40, 1, 'px'))}
        ${row('Line height', num('lineHeight', 1, 3, 0.05, 'times the font size'))}
        ${row('Line numbers', sel('lineNumbers', [['on', 'On'], ['relative', 'Relative to the caret'], ['off', 'Off']]))}
        ${row('Show whitespace', sel('renderWhitespace', [['none', 'Never'], ['selection', 'In the selection'], ['boundary', 'Except single spaces'], ['trailing', 'At line ends'], ['all', 'Always']]))}
        ${row('Right margin', num('rightMargin', 0, 400, 10, 'columns (0 = none)'))}
        ${row('Caret', sel('cursorStyle', [['line', 'Line'], ['block', 'Block'], ['underline', 'Underline'], ['line-thin', 'Thin line']], 160) + ' ' + sel('cursorBlinking', [['blink', 'Blinking'], ['smooth', 'Fading'], ['phase', 'Phasing'], ['expand', 'Expanding'], ['solid', 'Steady']], 160))}
        <label></label><div class="cset-list">${chk('minimap', 'Minimap')}${chk('stickyScroll', 'Keep the enclosing function or class in view (sticky lines)')}${chk('indentGuides', 'Indent guides')}${chk('bracketColors', 'Colour matching brackets')}${chk('ligatures', 'Font ligatures')}${chk('wordWrap', 'Wrap long lines')}${chk('smoothScrolling', 'Smooth scrolling')}${chk('semanticColors', 'Colours from the language server (functions, fields, parameters)')}${chk('inlayHints', 'Inlay hints (parameter names, inferred types)')}</div>
      </div></section>
      <section><h4>Keys</h4><div class="sgrid">
        ${row('Keymap', sel('keymap', [['intellij', 'IntelliJ IDEA'], ['vscode', 'VS Code']]))}
        <label></label><div id="csetKeys">${keysHtml()}</div>
      </div></section>
      <section><h4>Editing and saving</h4><div class="sgrid">
        ${row('Indent with', sel('insertSpaces', [['true', 'Spaces'], ['false', 'Tabs']], 140) + ' ' + `<input class="fi" type="number" data-set="tabSize" data-num min="1" max="16" value="${esc(s.tabSize)}" style="width:70px;display:inline-block"> <span class="note">wide</span>`)}
        ${row('Save', sel('autoSave', [['afterDelay', 'Automatically, after a pause in typing'], ['onFocusChange', 'When the editor loses focus'], ['off', 'Only when asked']], 320))}
        ${row('Pause before saving', num('autoSaveDelay', 200, 60000, 100, 'ms'))}
        <label></label><div class="cset-list">${chk('detectIndentation', 'Use the indentation a file already has')}${chk('formatOnSave', 'Reformat when saving by hand', 'With the formatter of the language server, where there is one.')}${chk('trimTrailingWhitespace', 'Remove spaces at line ends when saving by hand')}${chk('insertFinalNewline', 'End files with a newline when saving by hand')}</div>
      </div></section>
      <section><h4>Behaviour</h4><div class="sgrid">
        <label></label><div class="cset-list">${chk('previewTabs', 'A single click previews a file in one reused tab', 'Double-click, or edit it, to keep it open.')}${chk('followSession', 'Open the session\'s folder when switching to the Code view')}${chk('revealInTree', 'Select the open file in the project tree')}${chk('changeMarkers', 'Mark lines changed since the last commit in the margin')}</div>
      </div></section>
      <section><h4>Language servers <span>completion, go to declaration, find usages, rename, problems</span></h4>
        <div class="cset-list" style="margin-bottom:8px">${chk('languageServers', 'Use the language servers on this computer', 'Prompter starts the server for the kind of file you open, in the project folder. A language server reads the project and may run its build tools.')}</div>
        <div id="csetLsp">${lspHtml()}</div>
      </section>
      <section><h4>More options <span>the editor's own, as JSON</span></h4>
        <p class="note">Anything the editor understands, applied over the settings above, for example <code>{ "cursorSurroundingLines": 5, "renderLineHighlight": "gutter" }</code>.</p>
        <textarea class="fi mono" id="csetExtra" rows="5" spellcheck="false">${esc(JSON.stringify(s.extra || {}, null, 2))}</textarea><div class="note" id="csetExtraNote"></div>
      </section>`;
  }

  function onChange(e) {
    const t = e.target, key = t.dataset.set;
    if (key) {
      let v = t.type === 'checkbox' ? t.checked : t.value;
      if (t.dataset.num != null) { v = Number(v); if (!Number.isFinite(v)) return; }
      if (v === 'true') v = true; else if (v === 'false') v = false;
      E.setSettings({ [key]: v });
      if (key === 'keymap') body.querySelector('#csetKeys').innerHTML = keysHtml();
      if (key === 'languageServers') CodeView.syncLsp();
      return;
    }
    if (t.id === 'csetExtra') {
      const note = body.querySelector('#csetExtraNote');
      try { const v = t.value.trim() ? JSON.parse(t.value) : {}; if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('must be an object { ... }'); E.setSettings({ extra: v }); note.textContent = ''; }
      catch (err) { note.textContent = 'Not applied: ' + err.message; }
      return;
    }
    if (t.dataset.lsp === 'on' || t.dataset.lsp === 'command') saveLsp(t.closest('.clsp'));
  }
  async function saveLsp(card) {
    const id = card.dataset.id;
    const all = { ...((S.prefs && S.prefs.codeLsp) || {}) };
    const command = card.querySelector('[data-lsp="command"]').value.trim(), off = !card.querySelector('[data-lsp="on"]').checked;
    if (command || off) all[id] = { ...(command ? { command } : {}), ...(off ? { off: true } : {}) }; else delete all[id];
    try { S.prefs = await postJSON('/api/prefs', { codeLsp: all }); } catch (err) { toast(err.message, { ms: 5000 }); return; }
    CodeLsp.stop(id);
    await loadServers(true);
    CodeView.syncLsp();
    setTimeout(() => loadServers(false), 1500);
  }
  body.addEventListener('change', onChange);
  body.addEventListener('input', e => { if (e.target.dataset.set && (e.target.type === 'number' || e.target.dataset.set === 'fontFamily')) onChange(e); });
  body.addEventListener('click', async e => {
    const b = e.target.closest('button[data-lsp]'); if (!b) return;
    const card = b.closest('.clsp'), id = card.dataset.id;
    if (b.dataset.lsp === 'restart') { await CodeLsp.restart(id, new Set(CodeView.state.tabs.filter(t => t.model).map(t => t.model.getLanguageId()))); setTimeout(() => loadServers(false), 1200); }
    else if (b.dataset.lsp === 'install') {
      b.disabled = true; b.innerHTML = '<span class="gspin sm"></span> Installing...';
      try { await postJSON('/api/code/lsp/install', { id }); toast('Language server installed'); await loadServers(true); CodeView.syncLsp(); setTimeout(() => loadServers(false), 1500); }
      catch (err) { toast(err.message, { ms: 8000 }); b.disabled = false; b.textContent = 'Install'; }
    }
  });
  modal.addEventListener('click', e => { if (e.target === modal || e.target.closest('[data-cclose]')) close(); });
  modal.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') close(); });
  modal.querySelector('#codeSetReset').onclick = () => { E.resetSettings(); render(); loadServers(false); toast('Editor settings are back to their defaults'); };
  function close() { modal.classList.remove('on'); if (CodeView.editor && CodeView.cur()) CodeView.editor.focus(); }

  CodeView.openSettings = section => {
    render(); modal.classList.add('on');
    loadServers(true);
    if (section === 'lsp') requestAnimationFrame(() => { const el = body.querySelector('#csetLsp'); if (el) el.scrollIntoView({ block: 'center' }); });
    else body.scrollTop = 0;
  };
  CodeView.lspChanged = () => { if (modal.classList.contains('on')) loadServers(false); };
})();
