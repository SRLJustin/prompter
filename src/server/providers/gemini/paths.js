'use strict';
// Where the Gemini CLI keeps its files. Functions, not constants: the CLI's own GEMINI_CLI_HOME
// variable (it replaces the home dir, see packages/core/src/utils/paths.ts upstream) is read on
// every call, so Prompter follows it like the CLI does and tests can point it at a fixture.
//
// Only settings and session history are ever read from here. The credential files in this folder
// (oauth_creds.json, google_accounts.json, mcp-oauth-tokens.json ...) are never touched.

const os = require('os');
const path = require('path');

const home = () => process.env.GEMINI_CLI_HOME || os.homedir();
const configDir = () => path.join(home(), '.gemini');
const settingsFile = () => path.join(configDir(), 'settings.json');
/** <config>/tmp/<project id>/chats/session-*.jsonl; also holds each project's `.project_root` marker. */
const tmpDir = () => path.join(configDir(), 'tmp');
/** { projects: { "<absolute folder>": "<project id>" } }, written by the CLI's project registry. */
const projectsFile = () => path.join(configDir(), 'projects.json');

module.exports = { home, configDir, settingsFile, tmpDir, projectsFile };
