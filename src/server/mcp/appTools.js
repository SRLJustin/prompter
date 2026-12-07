'use strict';
// MCP tools that let an agent look at and drive Prompter's own window: what the user sees (state,
// screenshot, DOM outline), input (click, type, keys), navigation, reload and the main-process
// log. They exist so an agent (the CLI inside Prompter, or any MCP client through
// `prompter --mcp`) can find and fix problems in the app itself.
//
// Arguments are validated here; the work happens in the Electron main process
// (platformHooks.app, electron/appControl.js), which acts on the window like a user would.
//
// Who may do what (docs/MCP.md):
//   - Read-only tools (app_state, app_dom, app_screenshot, app_logs) answer every caller. For a
//     per-run grant (the agent CLI of one session) app_dom leaves out terminal contents.
//   - Input tools (app_click, app_type, app_key, app_navigate, app_reload) answer only the app
//     token, i.e. MCP clients the user connected with `prompter --mcp` from outside Prompter.
//     Session agents get them only when the user turns on the pref agentWindowControl, and even
//     then never inside a terminal (.xterm, #dockHost): a session confined to one folder must not
//     type into the user's own shells.
//   - Every input action shows a toast in the window, and refuses while the window is hidden or
//     minimized (checked in electron/appControl.js).

const { ToolError } = require('./protocol');

const SHOT_MIN_INTERVAL_MS = 1000;
const SHOTS_PER_MINUTE = 20;
const NAV_TARGETS = ['chat', 'new-session', 'session', 'terminal', 'git', 'code', 'settings', 'terminal-pane', 'browser-pane'];
const ACTIONS = ['click', 'double', 'right', 'hover'];
const NAMED_KEYS = [
  'Enter', 'Escape', 'Tab', 'Backspace', 'Delete', 'Space', 'Up', 'Down', 'Left', 'Right',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown',
  ...Array.from({ length: 12 }, (_, i) => 'F' + (i + 1)),
];
const INPUT_NOTE = ' Needs the window shown (not hidden to the tray or minimized); the user sees a notice for each action. Session agents can use it only when the user allows it in Settings, and never inside a terminal.';
const MODS = ['Ctrl', 'Control', 'Shift', 'Alt', 'Option', 'Meta', 'Cmd', 'Command', 'Super', 'CmdOrCtrl', 'Mod'];

function str(args, key, { required = false, max = 2000, multiline = false } = {}) {
  const v = args[key];
  if (v == null || v === '') { if (required) throw new ToolError(`${key} is required`); return null; }
  if (typeof v !== 'string') throw new ToolError(`${key} must be a string`);
  if (v.length > max) throw new ToolError(`${key} is too long (at most ${max} characters)`);
  if (v.includes('\0')) throw new ToolError(`${key} must not contain NUL characters`);
  if (!multiline && /[\r\n]/.test(v)) throw new ToolError(`${key} must be a single line`);
  return v;
}
function int(args, key, { def, min, max }) {
  const v = args[key];
  if (v == null) return def;
  if (!Number.isInteger(v) || v < min || v > max) throw new ToolError(`${key} must be an integer from ${min} to ${max}`);
  return v;
}
function bool(args, key) {
  const v = args[key];
  if (v == null) return false;
  if (typeof v !== 'boolean') throw new ToolError(`${key} must be true or false`);
  return v;
}
function oneOf(args, key, list, def) {
  const v = args[key];
  if (v == null) return def;
  if (!list.includes(v)) throw new ToolError(`${key} must be one of ${list.join(', ')}`);
  return v;
}
/** "Ctrl+Shift+K" -> { key: 'K', modifiers: ['control', 'shift'] }. */
function parseKey(raw) {
  // A trailing "+" is the plus key itself: "+", "Ctrl++".
  const plus = raw.endsWith('+') && (raw.length === 1 || raw.endsWith('++'));
  const parts = (plus ? raw.slice(0, -1) : raw).split('+').map(s => s.trim());
  if (plus) parts[parts.length - 1] = '+';
  if (parts.some(p => !p)) throw new ToolError('key must look like Enter, Escape, a, Ctrl+K or Shift+Tab');
  const key = parts.pop();
  const modifiers = [];
  for (const m of parts) {
    const hit = MODS.find(x => x.toLowerCase() === m.toLowerCase());
    if (!hit) throw new ToolError(`unknown modifier ${m.slice(0, 20)} (use ${MODS.slice(0, 5).join(', ')}, Meta, Cmd)`);
    const norm = { Ctrl: 'control', Control: 'control', Shift: 'shift', Alt: 'alt', Option: 'alt', Meta: 'meta', Cmd: 'meta', Command: 'meta', Super: 'meta' }[hit]
      || (process.platform === 'darwin' ? 'meta' : 'control');
    if (!modifiers.includes(norm)) modifiers.push(norm);
  }
  const named = NAMED_KEYS.find(k => k.toLowerCase() === key.toLowerCase());
  if (!named && !/^[\x21-\x7e]$/.test(key)) throw new ToolError(`key must be one printable character or one of ${NAMED_KEYS.slice(0, 18).join(', ')}, F1-F12`);
  return { key: named || key, modifiers };
}
/** A target element: a CSS selector, or visible text (button label, aria-label, title). */
function target(args, { required = true, textKey = 'text' } = {}) {
  const selector = str(args, 'selector', { max: 1000 });
  const text = str(args, textKey, { max: 500 });
  const index = int(args, 'index', { def: 0, min: 0, max: 500 });
  if (required && !selector && !text) throw new ToolError(`pass selector (CSS) or ${textKey} (visible text) to choose the element`);
  return { selector, text, index };
}

const targetProps = (textKey = 'text') => ({
  selector: { type: 'string', description: 'CSS selector of the element, e.g. "#newBtn" or ".item[data-id]".' },
  [textKey]: { type: 'string', description: 'Visible text, aria-label or title of the element (exact match first, then contains; case-insensitive).' },
  index: { type: 'integer', minimum: 0, maximum: 500, description: 'Which match to use when several elements match (default 0, the first visible one).' },
});

/** A caller with the app token (an MCP client the user connected), not a per-run grant. */
const isAppCaller = ctx => !!(ctx && ctx.grant && ctx.grant.app === true);

/**
 * @param {Object} deps
 * @param {() => ({ app?: (op:string, args:object) => Promise<any> })} deps.hooks
 * @param {() => object} [deps.prefs]   App prefs (agentWindowControl).
 * @param {{ emit: (ev:object) => number }} [deps.ui]   UI events: the toast for each input action.
 */
function createAppTools({ hooks, prefs = () => ({}), ui = null }) {
  const shots = [];
  /**
   * Input tools: the app token always, a per-run grant only with the pref on. Returns
   * { guard } for the main process: true keeps the action out of terminals.
   */
  function inputAllowed(name, ctx) {
    if (isAppCaller(ctx)) return { guard: false };
    if ((prefs() || {}).agentWindowControl === true) return { guard: true };
    throw new ToolError(`${name} is only available to MCP clients you connect with \`prompter --mcp\` from outside Prompter. Session agents can use it after the user turns on Settings > Prompter > "Let session agents control the Prompter window".`);
  }
  function announce(text) { if (ui) { try { ui.emit({ type: 'agent-input', text: String(text).slice(0, 200) }); } catch {} } }
  const what = t => (t.selector ? t.selector : `"${t.text}"`).slice(0, 80);
  function app() {
    const h = hooks() || {};
    if (typeof h.app !== 'function') throw new ToolError('The Prompter window is not available.');
    return async (op, a) => {
      try { return await h.app(op, a); }
      catch (e) { throw new ToolError(String((e && e.message) || e)); }
    };
  }
  const json = v => JSON.stringify(v, null, 1);

  return [
    {
      name: 'app_state',
      description: "Prompter's own UI state: version, mode (prompting, code or git), view (chat or terminal), the open session, the selected Git repository, open panes and dialogs, the CLI sign-in state, the updater (latest version, a staged update waiting for a restart, the last check), whether keep-awake is holding the machine up, and recent console errors from the UI. Start here when checking or fixing the app, and to see whether an update is out or already installed.",
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: 'Prompter state', readOnlyHint: true },
      async run() { return json(await app()('state', {})); },
    },
    {
      name: 'app_screenshot',
      description: "PNG screenshot of Prompter's main window (the UI only; the browser pane's page is captured by browser_screenshot). Rate-limited.",
      inputSchema: { type: 'object', properties: { maxWidth: { type: 'integer', minimum: 200, maximum: 2560, description: 'Scale down to at most this width (default 1280).' } }, additionalProperties: false },
      annotations: { title: 'Screenshot Prompter', readOnlyHint: true },
      async run(args) {
        const maxWidth = int(args, 'maxWidth', { def: 1280, min: 200, max: 2560 });
        const a = app();
        const now = Date.now();
        while (shots.length && now - shots[0] > 60000) shots.shift();
        if (shots.length && now - shots[shots.length - 1] < SHOT_MIN_INTERVAL_MS) throw new ToolError('Screenshots are limited to one per second; wait a moment.');
        if (shots.length >= SHOTS_PER_MINUTE) throw new ToolError(`Screenshots are limited to ${SHOTS_PER_MINUTE} per minute; wait a moment.`);
        shots.push(now);
        const r = await a('screenshot', { maxWidth });
        return { content: [{ type: 'image', data: r.data, mimeType: 'image/png' }, { type: 'text', text: `${r.width}x${r.height} screenshot of the Prompter window` }] };
      },
    },
    {
      name: 'app_dom',
      description: "Text outline of Prompter's UI: visible elements with their tag, id, classes, role, label and text, indented by nesting. Interactive elements are marked with *. Use selector to look at one part (e.g. \"#side\", \".modal.on\").",
      inputSchema: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector of the root to outline (default: the whole page).' },
          maxChars: { type: 'integer', minimum: 500, maximum: 200000, description: 'Truncate after this many characters (default 20000).' },
          includeHidden: { type: 'boolean', description: 'Also list hidden elements (default false).' },
        },
        additionalProperties: false,
      },
      annotations: { title: 'Read Prompter UI', readOnlyHint: true },
      async run(args, ctx) {
        const a = { selector: str(args, 'selector', { max: 1000 }), maxChars: int(args, 'maxChars', { def: 20000, min: 500, max: 200000 }), includeHidden: bool(args, 'includeHidden') };
        // Session agents don't get to read the user's other terminals.
        const r = await app()('dom', { ...a, redact: !isAppCaller(ctx) });
        return `${r.truncated ? `(truncated to ${a.maxChars} characters)\n` : ''}${r.text}`;
      },
    },
    {
      name: 'app_click',
      description: 'Click (or double-click, right-click, hover) an element of the Prompter UI, chosen by CSS selector or visible text. The pointer events are real input, so hover styles, menus and tooltips react as for the user. It fails, without clicking, when something covers the element (a dialog or menu): close that first.' + INPUT_NOTE,
      inputSchema: { type: 'object', properties: { ...targetProps(), action: { type: 'string', enum: ACTIONS, description: 'click (default), double, right or hover.' } }, additionalProperties: false },
      annotations: { title: 'Click in Prompter', destructiveHint: true },
      async run(args, ctx) {
        const a = { ...target(args), action: oneOf(args, 'action', ACTIONS, 'click') };
        const { guard } = inputAllowed('app_click', ctx);
        const r = await app()('click', { ...a, guard });
        announce(`An agent ${{ click: 'clicked', double: 'double-clicked', right: 'right-clicked', hover: 'hovered over' }[a.action]} ${what(a)}`);
        return json(r);
      },
    },
    {
      name: 'app_type',
      description: 'Type text into the Prompter UI: into the element chosen by selector or label (focused first), else into the focused element. clear replaces what the field holds; enter presses Enter afterwards.' + INPUT_NOTE,
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Text to type.' },
          ...targetProps('label'),
          clear: { type: 'boolean', description: 'Select everything in the field first, so the text replaces it.' },
          enter: { type: 'boolean', description: 'Press Enter after typing.' },
        },
        required: ['text'], additionalProperties: false,
      },
      annotations: { title: 'Type in Prompter', destructiveHint: true },
      async run(args, ctx) {
        const text = str(args, 'text', { required: true, max: 20000, multiline: true });
        const a = { ...target(args, { required: false, textKey: 'label' }), value: text, clear: bool(args, 'clear'), enter: bool(args, 'enter') };
        const { guard } = inputAllowed('app_type', ctx);
        const r = await app()('type', { ...a, guard });
        announce(`An agent typed ${text.length} character${text.length === 1 ? '' : 's'}${a.selector || a.text ? ' into ' + what(a) : ''}`);
        return json(r);
      },
    },
    {
      name: 'app_key',
      description: 'Press a key or shortcut in the Prompter window, e.g. Enter, Escape, Tab, Down, Ctrl+K, Ctrl+Shift+G, Mod+J (Mod is Cmd on macOS, Ctrl elsewhere). Goes to the focused element.' + INPUT_NOTE,
      inputSchema: { type: 'object', properties: { key: { type: 'string', description: 'Key with optional modifiers joined by +.' }, repeat: { type: 'integer', minimum: 1, maximum: 50, description: 'Press it this many times (default 1).' } }, required: ['key'], additionalProperties: false },
      annotations: { title: 'Press key in Prompter', destructiveHint: true },
      async run(args, ctx) {
        const k = parseKey(str(args, 'key', { required: true, max: 60 }));
        const repeat = int(args, 'repeat', { def: 1, min: 1, max: 50 });
        const { guard } = inputAllowed('app_key', ctx);
        const r = await app()('key', { ...k, repeat, guard });
        announce(`An agent pressed ${[...k.modifiers, k.key].join('+')}${repeat > 1 ? ' x' + repeat : ''}`);
        return json(r);
      },
    },
    {
      name: 'app_navigate',
      description: 'Go somewhere in Prompter: chat (prompting mode, chat view), new-session, session (open sessionId), terminal (the session terminal view), git (the Git view; repo selects a repository by path), code (the Code view: the editor; repo opens that project folder, file opens a file in it, with :line or :first-last to go to lines), settings (the Settings dialog), terminal-pane or browser-pane (show those panes).' + INPUT_NOTE,
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', enum: NAV_TARGETS },
          sessionId: { type: 'string', description: 'For to=session: the session id (see app_state or the sidebar).' },
          repo: { type: 'string', description: 'For to=git: absolute path of a repository in the Git view. For to=code: absolute path of the project folder to open.' },
          file: { type: 'string', description: 'For to=code: a file to open, absolute or relative to the project, optionally with :line or :first-last.' },
        },
        required: ['to'], additionalProperties: false,
      },
      annotations: { title: 'Navigate Prompter' },
      async run(args, ctx) {
        const to = oneOf(args, 'to', NAV_TARGETS);
        const sessionId = str(args, 'sessionId', { max: 200 });
        if (to === 'session' && !sessionId) throw new ToolError('sessionId is required for to=session');
        if (sessionId && !/^[\w-]{1,200}$/.test(sessionId)) throw new ToolError('sessionId is not a valid session id');
        const repo = str(args, 'repo', { max: 4096 });
        const { guard } = inputAllowed('app_navigate', ctx);
        const file = str(args, 'file', { max: 4200 });
        const r = await app()('navigate', { to, sessionId, repo, file, guard });
        announce(`An agent opened ${to}`);
        return json(r);
      },
    },
    {
      name: 'app_reload',
      description: "Reload Prompter's UI (the renderer), e.g. after editing its files. Terminals, chat runs and the browser pane keep running in the main process; the UI reattaches to them." + INPUT_NOTE,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: 'Reload Prompter UI' },
      async run(_args, ctx) {
        const { guard } = inputAllowed('app_reload', ctx);
        const a = app();
        // Before the reload: the page that would show it afterwards is a new one.
        announce('An agent is reloading the Prompter window');
        return json(await a('reload', { guard }));
      },
    },
    {
      name: 'app_logs',
      description: "Tail of Prompter's main-process log (console output of the Electron main process, newest last), optionally filtered by a substring. UI console errors are in app_state.",
      inputSchema: { type: 'object', properties: { lines: { type: 'integer', minimum: 1, maximum: 2000, description: 'How many lines (default 200).' }, filter: { type: 'string', description: 'Only lines containing this text (case-insensitive).' } }, additionalProperties: false },
      annotations: { title: 'Prompter log', readOnlyHint: true },
      async run(args) {
        const a = { lines: int(args, 'lines', { def: 200, min: 1, max: 2000 }), filter: str(args, 'filter', { max: 200 }) };
        const r = await app()('logs', a);
        return r.lines.length ? r.lines.join('\n') : '(no log lines' + (r.filtered ? ' match' : '') + ')';
      },
    },
  ];
}

module.exports = { createAppTools, parseKey, isAppCaller };
