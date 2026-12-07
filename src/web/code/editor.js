// The Code view's editor engine: loads Monaco (the editor of VS Code, served from /vendor) the
// first time the Code view opens, and holds what makes it Prompter's: the settings, the colour
// themes (the app's own theme, and the JetBrains looks) and the keymaps (IntelliJ or VS Code).
// Uses helpers from app.js (store, tokenColor, APP) and CodeLogic.
'use strict';

const CodeEditor = (() => {
  const VS = '/vendor/monaco-editor/min/vs';
  const isMac = () => (typeof APP !== 'undefined' && APP ? APP.platform === 'darwin' : /Mac/.test(navigator.platform));

  // ================================================================ settings
  const DEFAULTS = {
    theme: 'auto', keymap: 'intellij',
    fontFamily: 'JetBrains Mono', fontSize: 13, lineHeight: 1.55, ligatures: false,
    minimap: true, wordWrap: false, lineNumbers: 'on', renderWhitespace: 'selection', stickyScroll: true, bracketColors: false,
    indentGuides: true, rightMargin: 120, smoothScrolling: true, cursorBlinking: 'blink', cursorStyle: 'line',
    tabSize: 4, insertSpaces: true, detectIndentation: true,
    autoSave: 'afterDelay', autoSaveDelay: 1000, formatOnSave: false, trimTrailingWhitespace: false, insertFinalNewline: false,
    previewTabs: true, browseWithArrows: true, revealInTree: true, followSession: true, changeMarkers: true, inlayHints: true, semanticColors: true,
    languageServers: true,
    extra: {}, // raw editor options, applied last (anything the editor itself understands)
  };
  const KEY = 'prompter.code.settings';
  let settings = { ...DEFAULTS, ...store.get(KEY, {}) };
  const listeners = new Set();
  function setSettings(patch) {
    settings = { ...settings, ...patch };
    const saved = {}; for (const k of Object.keys(DEFAULTS)) if (JSON.stringify(settings[k]) !== JSON.stringify(DEFAULTS[k])) saved[k] = settings[k];
    store.set(KEY, saved);
    for (const f of listeners) { try { f(settings, patch); } catch (e) { console.error(e); } }
  }
  function resetSettings() { settings = { ...DEFAULTS }; store.set(KEY, {}); for (const f of listeners) { try { f(settings, settings); } catch (e) { console.error(e); } } }

  /** The editor's own options for the current settings. */
  function options(s = settings) {
    const fam = String(s.fontFamily || '').trim();
    return {
      fontFamily: `${fam ? `"${fam.replace(/"/g, '')}", ` : ''}"JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace`,
      fontSize: Math.max(8, Math.min(40, Number(s.fontSize) || 13)),
      lineHeight: Math.max(1, Math.min(3, Number(s.lineHeight) || 1.55)), // below 8 the editor reads it as a multiple of the font size
      fontLigatures: !!s.ligatures,
      minimap: { enabled: !!s.minimap, renderCharacters: false, showSlider: 'mouseover', maxColumn: 100 },
      wordWrap: s.wordWrap ? 'on' : 'off',
      lineNumbers: ['on', 'relative', 'off'].includes(s.lineNumbers) ? s.lineNumbers : 'on',
      renderWhitespace: ['none', 'boundary', 'selection', 'trailing', 'all'].includes(s.renderWhitespace) ? s.renderWhitespace : 'selection',
      stickyScroll: { enabled: !!s.stickyScroll },
      bracketPairColorization: { enabled: !!s.bracketColors },
      guides: { indentation: !!s.indentGuides, bracketPairs: s.bracketColors ? 'active' : false, highlightActiveIndentation: true },
      rulers: Number(s.rightMargin) > 0 ? [Number(s.rightMargin)] : [],
      smoothScrolling: !!s.smoothScrolling, cursorBlinking: s.cursorBlinking || 'blink', cursorStyle: s.cursorStyle || 'line', cursorSmoothCaretAnimation: 'off',
      tabSize: Math.max(1, Math.min(16, Number(s.tabSize) || 4)), insertSpaces: !!s.insertSpaces, detectIndentation: !!s.detectIndentation,
      inlayHints: { enabled: s.inlayHints ? 'on' : 'off' },
      'semanticHighlighting.enabled': !!s.semanticColors,
      ...(s.extra && typeof s.extra === 'object' && !Array.isArray(s.extra) ? s.extra : {}),
    };
  }
  /** Options that never change: how the editor sits in Prompter. */
  const FIXED = {
    automaticLayout: true, scrollBeyondLastLine: false, padding: { top: 6, bottom: 6 }, renderLineHighlight: 'all', roundedSelection: false,
    glyphMargin: true, lineDecorationsWidth: 12, lineNumbersMinChars: 3, folding: true, foldingHighlight: false, showFoldingControls: 'mouseover',
    fixedOverflowWidgets: true, mouseWheelZoom: true, multiCursorModifier: 'alt', occurrencesHighlight: 'singleFile', selectionHighlight: true,
    linkedEditing: true, dragAndDrop: true, links: true, colorDecorators: true, contextmenu: true, unicodeHighlight: { ambiguousCharacters: false },
    scrollbar: { verticalScrollbarSize: 12, horizontalScrollbarSize: 12, useShadows: false }, overviewRulerBorder: false, hideCursorInOverviewRuler: false,
    suggest: { showStatusBar: true, preview: true }, quickSuggestions: { other: true, comments: false, strings: false }, parameterHints: { enabled: true },
    'bracketPairColorization.independentColorPoolPerBracketType': true, stickyTabStops: true, definitionLinkOpensInPeek: false, gotoLocation: { multiple: 'peek' },
  };

  // ================================================================ themes
  // One palette per look. `auto` is built from the app theme's own tokens (themes.css), so the
  // editor is the same surface as the rest of Prompter; the others are the JetBrains schemes,
  // whose colours are in themes.css too ([data-code-theme] blocks: the --ce-* tokens).
  const THEMES = {
    auto: { label: 'Match Prompter theme' },
    'jb-dark': { label: 'JetBrains Dark', scheme: true }, darcula: { label: 'Darcula', scheme: true }, 'jb-light': { label: 'IntelliJ Light', scheme: true },
    'vs-dark': { label: 'VS Code Dark', builtin: 'vs-dark' },
    vs: { label: 'VS Code Light', builtin: 'vs' },
    'hc-black': { label: 'High contrast', builtin: 'hc-black' },
  };
  const hex = c => (CodeLogic.toHex(c) || '').replace('#', '');
  function autoPalette() {
    const t = n => CodeLogic.toHex(tokenColor(n)) || '#' + '8'.repeat(6); // (a mid grey, should a token ever be missing)
    const dark = document.documentElement.dataset.mode !== 'light';
    const bg = t('--bg'), flat = n => CodeLogic.flatten(tokenColor(n), bg);
    return {
      base: dark ? 'vs-dark' : 'vs', bg, fg: t('--codeText'), kw: t('--syn-keyword'), str: t('--syn-string'), num: t('--syn-number'), comment: t('--syn-comment'), doc: t('--syn-comment'),
      fn: t('--syn-title'), constant: t('--syn-symbol'), type: t('--syn-type'), annotation: t('--syn-meta'), tag: t('--syn-keyword'), attr: t('--syn-attr'), variable: t('--syn-variable'), regexp: t('--syn-regexp'),
      lineNum: CodeLogic.flatten(CodeLogic.toHex(tokenColor('--muted')) + '99', bg), lineNumOn: t('--text2'), row: flat('--hover'), sel: flat('--selection'), gutter: bg,
      widget: t('--raised'), border: flat('--border2'), accent: t('--accent'),
    };
  }
  const SCHEME_KEYS = ['bg', 'fg', 'kw', 'str', 'num', 'comment', 'doc', 'fn', 'constant', 'type', 'annotation', 'tag', 'attr', 'lineNum', 'lineNumOn', 'row', 'sel', 'gutter', 'widget', 'border', 'accent'];
  function schemePalette(id) {
    const probe = document.createElement('span');
    probe.dataset.codeTheme = id; probe.style.display = 'none';
    document.body.appendChild(probe);
    const cs = getComputedStyle(probe), p = { base: cs.getPropertyValue('--ce-base').trim() || 'vs-dark' };
    for (const k of SCHEME_KEYS) p[k] = CodeLogic.toHex(cs.getPropertyValue('--ce-' + k).trim()) || CodeLogic.toHex(tokenColor('--text'));
    probe.remove();
    return p;
  }
  let lastBase = 'vs-dark';
  const CLEAR = '#' + '0'.repeat(8); // fully transparent
  function themeData(p) {
    const f = c => hex(c);
    const rules = [
      { token: '', foreground: f(p.fg) },
      { token: 'keyword', foreground: f(p.kw) }, { token: 'keyword.json', foreground: f(p.kw) }, { token: 'storage', foreground: f(p.kw) },
      { token: 'string', foreground: f(p.str) }, { token: 'string.escape', foreground: f(p.kw) }, { token: 'regexp', foreground: f(p.regexp || p.str) },
      { token: 'number', foreground: f(p.num) }, { token: 'constant', foreground: f(p.constant) },
      { token: 'comment', foreground: f(p.comment), fontStyle: 'italic' }, { token: 'comment.doc', foreground: f(p.doc), fontStyle: 'italic' },
      { token: 'type', foreground: f(p.type) }, { token: 'type.identifier', foreground: f(p.type) }, { token: 'namespace', foreground: f(p.type) },
      { token: 'tag', foreground: f(p.tag) }, { token: 'metatag', foreground: f(p.annotation) }, { token: 'attribute.name', foreground: f(p.attr) }, { token: 'attribute.value', foreground: f(p.str) },
      { token: 'annotation', foreground: f(p.annotation) }, { token: 'delimiter', foreground: f(p.fg) }, { token: 'operator', foreground: f(p.fg) },
      { token: 'predefined', foreground: f(p.fn) }, { token: 'variable', foreground: f(p.variable || p.fg) }, { token: 'variable.predefined', foreground: f(p.constant) },
      { token: 'string.key.json', foreground: f(p.constant) }, { token: 'string.value.json', foreground: f(p.str) }, { token: 'key', foreground: f(p.kw) },
      // Names language servers give (semantic colours).
      { token: 'function', foreground: f(p.fn) }, { token: 'method', foreground: f(p.fn) }, { token: 'macro', foreground: f(p.annotation) }, { token: 'decorator', foreground: f(p.annotation) },
      { token: 'property', foreground: f(p.constant) }, { token: 'enumMember', foreground: f(p.constant), fontStyle: 'italic' }, { token: 'parameter', foreground: f(p.variable || p.fg) },
      { token: 'class', foreground: f(p.type) }, { token: 'interface', foreground: f(p.type) }, { token: 'enum', foreground: f(p.type) }, { token: 'struct', foreground: f(p.type) }, { token: 'typeParameter', foreground: f(p.num) },
    ];
    const a = (c, alpha) => CodeLogic.toHex(c).slice(0, 7) + alpha;
    const colors = {
      'editor.background': p.bg, 'editor.foreground': p.fg, 'editorGutter.background': p.gutter, 'minimap.background': p.bg,
      'editorLineNumber.foreground': p.lineNum, 'editorLineNumber.activeForeground': p.lineNumOn,
      'editor.lineHighlightBackground': p.row, 'editor.lineHighlightBorder': CLEAR,
      'editor.selectionBackground': p.sel, 'editor.inactiveSelectionBackground': a(p.sel, '99'), 'editor.selectionHighlightBackground': a(p.accent, '2e'),
      'editor.wordHighlightBackground': a(p.accent, '26'), 'editor.wordHighlightStrongBackground': a(p.accent, '3d'),
      'editor.findMatchBackground': a(p.accent, '80'), 'editor.findMatchHighlightBackground': a(p.accent, '40'),
      'editorCursor.foreground': p.fg,
      'editorIndentGuide.background1': a(p.fg, '14'), 'editorIndentGuide.activeBackground1': a(p.fg, '38'), 'editorRuler.foreground': a(p.fg, '14'),
      'editorWhitespace.foreground': a(p.fg, '30'), 'editorBracketMatch.background': a(p.accent, '33'), 'editorBracketMatch.border': a(p.accent, '80'),
      'editorWidget.background': p.widget, 'editorWidget.border': p.border, 'editorHoverWidget.background': p.widget, 'editorHoverWidget.border': p.border,
      'editorSuggestWidget.background': p.widget, 'editorSuggestWidget.border': p.border, 'editorSuggestWidget.selectedBackground': a(p.accent, '40'), 'editorSuggestWidget.highlightForeground': p.accent,
      'editorStickyScroll.background': p.bg, 'editorStickyScrollHover.background': p.row, 'editorStickyScroll.border': p.border,
      'scrollbarSlider.background': a(p.fg, '20'), 'scrollbarSlider.hoverBackground': a(p.fg, '38'), 'scrollbarSlider.activeBackground': a(p.fg, '50'),
      'input.background': p.bg, 'input.border': p.border, 'focusBorder': a(p.accent, 'b0'), 'list.hoverBackground': p.row, 'list.activeSelectionBackground': a(p.accent, '40'), 'list.focusBackground': a(p.accent, '40'), 'list.highlightForeground': p.accent,
      'quickInput.background': p.widget, 'quickInputList.focusBackground': a(p.accent, '40'), 'menu.background': p.widget, 'menu.border': p.border, 'menu.selectionBackground': a(p.accent, '40'),
      'peekView.border': p.accent, 'peekViewEditor.background': p.bg, 'peekViewResult.background': p.widget, 'peekViewTitle.background': p.widget, 'peekViewEditorGutter.background': p.bg,
      'editorOverviewRuler.border': CLEAR, 'editorLink.activeForeground': p.accent, 'editorInlayHint.background': a(p.fg, '12'), 'editorInlayHint.foreground': p.comment,
      'editorCodeLens.foreground': p.comment, 'dropdown.background': p.widget, 'dropdown.border': p.border,
    };
    return { base: p.base, inherit: true, rules, colors };
  }
  let M = null; // monaco, once loaded
  function applyTheme() {
    if (!M) return;
    const id = THEMES[settings.theme] ? settings.theme : 'auto', t = THEMES[id];
    if (t.builtin) { M.editor.setTheme(t.builtin); return; }
    const p = id === 'auto' ? autoPalette() : schemePalette(id);
    lastBase = p.base;
    M.editor.defineTheme('prompter-' + id, themeData(p));
    M.editor.setTheme('prompter-' + id);
  }
  /** Is the current editor theme a dark one? */
  function isDark() {
    const t = THEMES[settings.theme] || THEMES.auto;
    if (t.builtin) return t.builtin !== 'vs';
    return settings.theme === 'auto' || !THEMES[settings.theme] ? document.documentElement.dataset.mode !== 'light' : lastBase !== 'vs';
  }

  // ================================================================ keymaps
  // Editor commands by key, on top of the editor's own (VS Code) bindings. 'Mod' is Cmd on macOS
  // and Ctrl elsewhere. The view's own shortcuts (tabs, search, the project tree) are in view.js.
  const INTELLIJ_MAC = [
    ['Mod+D', 'editor.action.duplicateSelection'], ['Mod+Backspace', 'editor.action.deleteLines'],
    ['Alt+Up', 'editor.action.smartSelect.expand'], ['Alt+Down', 'editor.action.smartSelect.shrink'],
    ['Alt+Shift+Up', 'editor.action.moveLinesUpAction'], ['Alt+Shift+Down', 'editor.action.moveLinesDownAction'],
    ['Mod+Shift+Up', 'editor.action.moveLinesUpAction'], ['Mod+Shift+Down', 'editor.action.moveLinesDownAction'],
    ['Ctrl+G', 'editor.action.addSelectionToNextFindMatch'], ['Ctrl+Mod+G', 'editor.action.selectHighlights'],
    ['Mod+B', 'editor.action.revealDefinition'], ['Mod+Alt+B', 'editor.action.goToImplementation'], ['Mod+Shift+B', 'editor.action.goToTypeDefinition'],
    ['Alt+F7', 'editor.action.goToReferences'], ['Mod+Alt+F7', 'editor.action.referenceSearch.trigger'], ['Mod+Alt+L', 'editor.action.formatDocument'],
    ['Shift+F6', 'editor.action.rename'], ['Mod+F12', 'editor.action.quickOutline'], ['Alt+Enter', 'editor.action.quickFix'],
    ['Mod+P', 'editor.action.triggerParameterHints'], ['F1', 'editor.action.showHover'], ['Ctrl+J', 'editor.action.showHover'], ['Mod+L', 'editor.action.gotoLine'],
    ['Mod+Shift+A', 'editor.action.quickCommand'], ['F2', 'editor.action.marker.next'], ['Shift+F2', 'editor.action.marker.prev'],
    ['Ctrl+Shift+J', 'editor.action.joinLines'], ['Mod+Equal', 'editor.unfold'], ['Mod+Minus', 'editor.fold'], ['Mod+Shift+Equal', 'editor.unfoldAll'], ['Mod+Shift+Minus', 'editor.foldAll'],
    ['Mod+R', 'editor.action.startFindReplaceAction'], ['Mod+Alt+Slash', 'editor.action.blockComment'], ['Shift+Enter', 'editor.action.insertLineAfter'], ['Mod+Alt+Enter', 'editor.action.insertLineBefore'],
    ['Ctrl+T', 'editor.action.refactor'], ['F6', 'editor.action.codeAction', { kind: 'refactor.move' }], ['Mod+Alt+M', 'editor.action.codeAction', { kind: 'refactor.extract.function' }],
    ['Mod+Alt+V', 'editor.action.codeAction', { kind: 'refactor.extract.constant' }], ['Ctrl+Alt+O', 'editor.action.organizeImports'],
    ['Mod+Shift+U', 'prompter.toggleCase'], ['Ctrl+Space', 'editor.action.triggerSuggest'], ['Mod+Y', 'editor.action.peekDefinition'], ['Alt+Space', 'editor.action.peekDefinition'],
    ['Mod+Shift+Backspace', 'prompter.lastEdit'], ['Mod+Alt+T', 'editor.action.triggerSuggest'], ['Mod+Shift+Enter', 'editor.action.insertLineAfter'],
  ];
  const INTELLIJ_PC = [
    ['Mod+D', 'editor.action.duplicateSelection'], ['Mod+Y', 'editor.action.deleteLines'],
    ['Mod+W', 'editor.action.smartSelect.expand'], ['Mod+Shift+W', 'editor.action.smartSelect.shrink'],
    ['Alt+Shift+Up', 'editor.action.moveLinesUpAction'], ['Alt+Shift+Down', 'editor.action.moveLinesDownAction'],
    ['Mod+Shift+Up', 'editor.action.moveLinesUpAction'], ['Mod+Shift+Down', 'editor.action.moveLinesDownAction'],
    ['Alt+J', 'editor.action.addSelectionToNextFindMatch'], ['Mod+Alt+Shift+J', 'editor.action.selectHighlights'],
    ['Mod+B', 'editor.action.revealDefinition'], ['Mod+Alt+B', 'editor.action.goToImplementation'], ['Mod+Shift+B', 'editor.action.goToTypeDefinition'],
    ['Alt+F7', 'editor.action.goToReferences'], ['Mod+Alt+F7', 'editor.action.referenceSearch.trigger'], ['Mod+Alt+L', 'editor.action.formatDocument'],
    ['Shift+F6', 'editor.action.rename'], ['Mod+F12', 'editor.action.quickOutline'], ['Alt+Enter', 'editor.action.quickFix'],
    ['Mod+P', 'editor.action.triggerParameterHints'], ['Mod+Q', 'editor.action.showHover'], ['Mod+G', 'editor.action.gotoLine'],
    ['Mod+Shift+A', 'editor.action.quickCommand'], ['F2', 'editor.action.marker.next'], ['Shift+F2', 'editor.action.marker.prev'],
    ['Mod+Shift+J', 'editor.action.joinLines'], ['Mod+Equal', 'editor.unfold'], ['Mod+Minus', 'editor.fold'], ['Mod+Shift+Equal', 'editor.unfoldAll'], ['Mod+Shift+Minus', 'editor.foldAll'],
    ['Mod+R', 'editor.action.startFindReplaceAction'], ['Mod+Shift+Slash', 'editor.action.blockComment'], ['Shift+Enter', 'editor.action.insertLineAfter'], ['Mod+Alt+Enter', 'editor.action.insertLineBefore'],
    ['Mod+Alt+Shift+T', 'editor.action.refactor'], ['F6', 'editor.action.codeAction', { kind: 'refactor.move' }], ['Mod+Alt+M', 'editor.action.codeAction', { kind: 'refactor.extract.function' }],
    ['Mod+Alt+V', 'editor.action.codeAction', { kind: 'refactor.extract.constant' }], ['Mod+Alt+O', 'editor.action.organizeImports'],
    ['Mod+Shift+U', 'prompter.toggleCase'], ['Mod+Shift+I', 'editor.action.peekDefinition'], ['Mod+Shift+Backspace', 'prompter.lastEdit'],
  ];
  const KEYCODES = { Up: 'UpArrow', Down: 'DownArrow', Left: 'LeftArrow', Right: 'RightArrow', Slash: 'Slash', Equal: 'Equal', Minus: 'Minus', Enter: 'Enter', Backspace: 'Backspace', Space: 'Space', Tab: 'Tab', Escape: 'Escape', BracketLeft: 'BracketLeft', BracketRight: 'BracketRight', Comma: 'Comma', Period: 'Period' };
  /** 'Mod+Shift+Up' to the editor's keybinding number. */
  function keyNumber(combo) {
    let n = 0;
    for (const part of combo.split('+')) {
      if (part === 'Mod') n |= M.KeyMod.CtrlCmd;
      else if (part === 'Ctrl') n |= M.KeyMod.WinCtrl;
      else if (part === 'Shift') n |= M.KeyMod.Shift;
      else if (part === 'Alt') n |= M.KeyMod.Alt;
      else {
        const name = KEYCODES[part] || (/^[A-Z]$/.test(part) ? 'Key' + part : /^\d$/.test(part) ? 'Digit' + part : part);
        const code = M.KeyCode[name];
        if (code == null) throw new Error('unknown key ' + part);
        n |= code;
      }
    }
    return n;
  }
  let keymapRules = null;
  function applyKeymap() {
    if (!M) return;
    if (keymapRules) { keymapRules.dispose(); keymapRules = null; }
    if (settings.keymap !== 'intellij') return;
    const rules = (isMac() ? INTELLIJ_MAC : INTELLIJ_PC).map(([k, command, commandArgs]) => ({ keybinding: keyNumber(k), command, ...(commandArgs ? { commandArgs } : {}), when: 'editorTextFocus' }));
    keymapRules = M.editor.addKeybindingRules(rules);
  }
  /** The keys of an editor command in the current keymap, for labels ('Mod+B'), or ''. */
  function keyOf(command) {
    if (settings.keymap !== 'intellij') return '';
    const hit = (isMac() ? INTELLIJ_MAC : INTELLIJ_PC).find(r => r[1] === command);
    return hit ? hit[0] : '';
  }

  // ================================================================ loading
  // File names the editor does not know by itself.
  const EXTRA_LANGS = [
    ['ini', ['.toml', '.env', '.conf', '.cfg', '.editorconfig', '.npmrc', '.properties'], ['.env', '.gitconfig', '.npmrc', '.editorconfig']],
    ['json', ['.webmanifest', '.jsonc', '.json5', '.map', '.code-workspace'], ['.prettierrc', '.eslintrc', '.babelrc', 'composer.lock']],
    ['shell', ['.zsh', '.bash', '.fish', '.command'], ['.zshrc', '.bashrc', '.profile', '.zprofile', '.bash_profile']],
    ['xml', ['.plist', '.csproj', '.props', '.targets', '.xaml', '.iml', '.svg']], ['html', ['.vue', '.svelte', '.ejs']], ['kotlin', ['.kts']], ['java', ['.gradle']],
    ['yaml', [], ['.clang-format', 'Podfile.lock']], ['dockerfile', ['.dockerfile'], ['Containerfile']], ['ruby', [], ['Gemfile', 'Rakefile', 'Podfile', 'Fastfile']],
    ['makefile', [], ['Makefile', 'makefile', 'GNUmakefile']], ['plaintext', ['.gitignore', '.gitattributes', '.lock'], ['LICENSE', '.gitignore', '.gitattributes']],
    ['cpp', ['.mm'], []], ['objective-c', ['.m'], []], ['python', ['.pyi', '.pyw'], []], ['typescript', ['.mts', '.cts'], []],
  ];
  let loading = null;
  /** Load the editor engine once. Resolves with the `monaco` object. */
  function load() {
    if (M) return Promise.resolve(M);
    if (loading) return loading;
    loading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = VS + '/loader.js';
      s.onerror = () => reject(new Error('the editor could not be loaded'));
      s.onload = () => {
        try {
          window.require.config({ paths: { vs: VS } });
          window.require(['vs/editor/editor.main'], () => { try { M = window.monaco; setup(); resolve(M); } catch (e) { reject(e); } }, e => reject(e instanceof Error ? e : new Error('the editor could not be loaded')));
        } catch (e) { reject(e); }
      };
      document.head.appendChild(s);
    }).catch(e => { loading = null; throw e; });
    return loading;
  }
  function setup() {
    if (window.OnDeviceUI) OnDeviceUI.attachEditor(M); // completion at the caret from the on-device model
    const known = new Set(M.languages.getLanguages().map(l => l.id));
    for (const [id, extensions, filenames] of EXTRA_LANGS) if (known.has(id) || id === 'makefile') M.languages.register({ id, extensions, filenames: filenames || [] });
    // JavaScript and TypeScript from the editor's own language service: modern syntax, and no
    // complaints about what it cannot know from the open files alone (imports, globals).
    const ts = M.typescript;
    if (ts) {
      const co = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.NodeJs, allowJs: true, checkJs: false, allowNonTsExtensions: true, jsx: ts.JsxEmit.Preserve, esModuleInterop: true };
      for (const d of [ts.javascriptDefaults, ts.typescriptDefaults]) { d.setCompilerOptions(co); d.setEagerModelSync(true); }
      ts.javascriptDefaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false });
      ts.typescriptDefaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false });
    }
    if (M.json) M.json.jsonDefaults.setDiagnosticsOptions({ validate: true, allowComments: true, trailingCommas: 'ignore', schemaValidation: 'ignore', enableSchemaRequest: false });
    applyTheme(); applyKeymap();
    window.addEventListener('prompter-theme', () => { if (settings.theme === 'auto' || !THEMES[settings.theme]) applyTheme(); });
    listeners.add((_s, patch) => { if ('theme' in patch) applyTheme(); if ('keymap' in patch) applyKeymap(); });
  }

  return {
    load, get monaco() { return M; }, get settings() { return settings; }, DEFAULTS, THEMES, setSettings, resetSettings,
    onSettings: f => { listeners.add(f); return () => listeners.delete(f); }, options, FIXED, applyTheme, isDark, isMac, keyOf, keyNumber,
  };
})();
