#!/usr/bin/env node
'use strict';
// Headless web mode: run Prompter's server and open the printed link in any browser.
// Mostly for development; the desktop app is the main way to use Prompter.
//
// Env: PORT (default 4747, falls back to a free port), PROMPTER_DATA_DIR (default ~/.prompter),
// PROMPTER_TOKEN (fixed token, e.g. for scripts), CLAUDE_BIN, CLAUDE_ARGS.

const { start } = require('../src/server');
const { strippedVars } = require('../src/server/providers/claude/env');
const { ptyBackend } = require('../src/server/pty');

(async () => {
  const opts = { host: '127.0.0.1', port: process.env.PORT ? Number(process.env.PORT) : 4747, dataDir: process.env.PROMPTER_DATA_DIR || undefined, token: process.env.PROMPTER_TOKEN || undefined };
  let srv;
  try { srv = await start(opts); }
  catch (e) {
    if (e.code !== 'EADDRINUSE' || process.env.PORT) throw e;
    srv = await start({ ...opts, port: 0 });
  }
  console.log(`Prompter is running. Open this link (it signs this browser in):\n\n  ${srv.loginUrl}\n`);
  console.log(`Data: ${srv.dataDir}   Terminal: ${ptyBackend() || 'unavailable'}`);
  if (strippedVars.length) console.log(`Stripped ${strippedVars.length} inherited Claude session variables from CLI runs.`);
  const stop = () => { srv.close().then(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
})().catch(e => { console.error(e.message || e); process.exit(1); });
