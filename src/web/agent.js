// Hooks for Prompter's own MCP tools (app_state, app_navigate; src/server/mcp/appTools.js). The
// Electron main process calls these on this page to report what the user sees and to move
// around the UI the way the user would. Loaded last, after every other UI script.
'use strict';

window.PrompterAgent = (() => {
  const on = sel => { const el = document.querySelector(sel); return !!(el && el.classList.contains('on')); };
  const bodyHas = c => document.body.classList.contains(c);
  const git = () => (typeof GIT !== 'undefined' ? GIT : null);

  function state() {
    const g = git();
    const auth = S.auth ? (S.auth.json ? { signedIn: S.auth.json.loggedIn !== false, method: S.auth.json.authMethod || null } : { signedIn: false, cliMissing: !!$('#signinBar') && /not installed/.test($('#signinBar').textContent) }) : null;
    const dock = window.Panes ? Panes.dock : null, br = window.Panes ? Panes.browser : null;
    return {
      title: document.title,
      mode: g && g.state.mode === 'git' ? 'git' : g && g.state.mode === 'code' ? 'code' : 'prompting',
      code: typeof CodeView !== 'undefined' && CodeView ? { project: CodeView.state.root || null, file: CodeView.state.active || null, tabs: CodeView.state.tabs.length, chat: !!CodeView.state.chat } : null,
      view: S.view,
      session: S.current ? { id: S.current, title: (S.meta && S.meta.title) || null, cwd: S.cwd || null, running: !!S.runId } : null,
      sessions: S.sessions.length,
      git: g ? { repo: g.state.repo || null, tab: g.state.tab, repos: g.state.repos.length, loaded: !!g.state.loaded } : null,
      panes: {
        sidebar: !bodyHas('collapsed'), right: bodyHas('rightopen'),
        terminal: dock ? { open: dock.isOpen(), tabs: dock.tabs().length } : null,
        browser: br ? { open: br.isOpen(), tabs: br.tabs().length } : null,
      },
      dialogs: [...document.querySelectorAll('.modal.on')].map(m => m.id || m.className),
      menus: [...document.querySelectorAll('.menu.on, .cm-menu')].length,
      signin: auth,
      banners: ['#signinBar', '#cacheBar', '#ctxBar'].map(s => document.querySelector(s)).filter(b => b && !b.hidden && b.textContent.trim()).map(b => ({ id: b.id, text: b.textContent.trim().slice(0, 300) })),
      provider: APP ? { id: APP.defaultProvider, terminal: APP.terminal } : null,
      prefs: S.prefs ? { theme: S.prefs.theme, mode: S.prefs.mode, mcpServer: S.prefs.mcpServer, agentWindowControl: S.prefs.agentWindowControl === true } : null,
      focused: document.activeElement ? describe(document.activeElement) : null,
    };
  }
  function describe(el) {
    if (!el || el === document.body) return 'body';
    return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.classList.length ? '.' + [...el.classList].slice(0, 3).join('.') : '');
  }

  async function navigate({ to, sessionId, repo, file } = {}) {
    const g = git();
    const toPrompt = () => { if (g && g.state.mode !== 'prompt') g.setMode('prompt'); };
    switch (to) {
      case 'chat': toPrompt(); setView('chat'); break;
      case 'new-session': toPrompt(); setView('chat'); newChat(); break;
      case 'session':
        if (!S.sessions.some(s => s.id === sessionId)) await loadSessions();
        if (!S.sessions.some(s => s.id === sessionId)) throw new Error('no session with id ' + sessionId);
        toPrompt(); setView('chat'); await openChat(sessionId); break;
      case 'terminal': toPrompt(); if (S.term && !S.term.done) setView('term'); else await openTerminal(); break;
      case 'git':
        if (!g) throw new Error('the Git view is not loaded');
        g.setMode('git');
        if (repo) g.selectRepo(repo);
        break;
      case 'code':
        if (typeof CodeView === 'undefined' || !CodeView) throw new Error('the Code view is not loaded');
        await CodeView.enter({ project: repo || null });
        if (file) await CodeView.openLocation(file, repo || undefined);
        break;
      case 'settings': await openSettings(); break;
      case 'terminal-pane': if (!Panes.dock.isOpen()) Panes.dock.open(true); break;
      case 'browser-pane': Panes.browser.show(); break;
      default: throw new Error('unknown target ' + to);
    }
    await new Promise(r => setTimeout(r, 150));
    return state();
  }

  return { state, navigate };
})();
