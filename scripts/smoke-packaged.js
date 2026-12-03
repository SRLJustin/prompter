#!/usr/bin/env node
'use strict';
// Launches a packaged Prompter with --smoke and checks its report: the UI loaded from app://
// with its libraries, the IPC API answered, a terminal tab opened and printed output (so node-pty
// loads from app.asar.unpacked), the browser pane opened a page, and the built-in MCP server
// worked over its socket (browser, terminal and app_* tools) and through a separate
// `prompter --mcp` stdio bridge process. Used by CI on every platform after packaging.
//
// Usage: node scripts/smoke-packaged.js <path to the app executable>
// On Linux CI run it under xvfb-run. PROMPTER_SMOKE_NO_DISPLAY=1: see noDisplay below. Uses a throwaway profile (the app's smoke mode does that).

const { spawn } = require('child_process');

const exe = process.argv[2];
if (!exe) { console.error('usage: smoke-packaged.js <app executable>'); process.exit(2); }
const TIMEOUT_MS = Number(process.env.PROMPTER_SMOKE_TIMEOUT_MS || 120000);

const child = spawn(exe, ['--smoke'], { env: { ...process.env, PROMPTER_SMOKE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
child.stdout.on('data', d => { out += d; process.stdout.write(d); });
child.stderr.on('data', d => process.stderr.write(d));
const timer = setTimeout(() => { console.error(`[smoke] timed out after ${TIMEOUT_MS}ms`); child.kill(); process.exit(1); }, TIMEOUT_MS);

child.on('error', e => { console.error(`[smoke] could not start ${exe}: ${e.message}`); process.exit(1); });
child.on('close', code => {
  clearTimeout(timer);
  // Match anywhere in a line: an AppImage run with APPIMAGE_EXTRACT_AND_RUN=1 writes its file
  // listing to the same stdout, and the report can land mid-line.
  const m = out.match(/PROMPTER_SMOKE (\{.*\})\r?$/m);
  if (!m) { console.error(`[smoke] no PROMPTER_SMOKE report (exit ${code})`); process.exit(1); }
  const r = JSON.parse(m[1]);
  const ui = r.ui || {};
  const mcp = ui.mcp || {};
  // PROMPTER_SMOKE_NO_DISPLAY=1 (the self-hosted macOS runners: a LaunchDaemon session has no
  // window server) lets a screenshot fail, but only with Chromium's own "no display" error. Any
  // other screenshot failure, and every other check, still fails the run.
  const noDisplay = process.env.PROMPTER_SMOKE_NO_DISPLAY === '1';
  const shotOk = t => !!t && (t.screenshot === true || (noDisplay && /display surface not available/i.test(String(t.screenshotError))));
  if (noDisplay && mcp.browser && !mcp.browser.screenshot) console.log('[smoke] note: no display, screenshot checks accept the display error (' + mcp.browser.screenshotError + ')');
  const checks = {
    'UI loaded from app://': ui.title === 'Prompter' && /^app:\/\/prompter\//.test(String(ui.url)),
    'desktop bridge': ui.bridge === true,
    'IPC API answers': ui.ipc === true,
    'CSP blocks inline scripts and fetch': ui.csp === true && ui.fetch === 'blocked',
    'UI libraries': !!ui.libs && Object.values(ui.libs).every(t => t !== 'undefined'),
    'pty backend is node-pty': !!ui.app && ui.app.backend === 'node-pty',
    'terminal printed output': !!ui.terminal && ui.terminal.text === true,
    'browser pane opened': !!ui.browser && ui.browser.open === true && ui.browser.tabs.length > 0,
    'MCP over the socket': mcp.tools > 20 && !!mcp.browser && mcp.browser.readOk === true && shotOk(mcp.browser) && !!mcp.terminal && mcp.terminal.ranOk === true,
    'MCP app_* tools': !!mcp.app && mcp.app.title === 'Prompter' && mcp.app.dom === true && shotOk(mcp.app),
    'prompter --mcp bridge': !!ui.mcpStdio && ui.mcpStdio.tools === mcp.tools && !ui.mcpStdio.error,
    'no page errors': Array.isArray(r.errors) && r.errors.length === 0,
  };
  let failed = 0;
  for (const [name, ok] of Object.entries(checks)) { console.log(`[smoke] ${ok ? 'ok  ' : 'FAIL'} ${name}`); if (!ok) failed++; }
  if (noDisplay && !(mcp.browser && mcp.browser.screenshotError)) console.log('[smoke] note: PROMPTER_SMOKE_NO_DISPLAY is set but screenshots worked, so they were fully checked');
  if (r.errors && r.errors.length) console.log(`[smoke] errors: ${JSON.stringify(r.errors)}`);
  process.exit(failed ? 1 : 0);
});
