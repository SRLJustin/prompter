'use strict';
// Where the Codex CLI keeps its files: $CODEX_HOME, or ~/.codex. Prompter reads session rollouts
// and the `model` key of config.toml from here; it never touches auth.json or the OS keychain.
// Functions, not constants, so a changed CODEX_HOME (tests) is picked up.

const os = require('os');
const path = require('path');

const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const sessionsDir = () => path.join(codexHome(), 'sessions');
const configFile = () => path.join(codexHome(), 'config.toml');

// Session names: an append-only list of { id, thread_name, updated_at }, the newest entry of an id
// wins (codex-rs/rollout/src/session_index.rs). thread/name/set appends to it.
const sessionIndexFile = () => path.join(codexHome(), 'session_index.jsonl');

module.exports = { codexHome, sessionsDir, configFile, sessionIndexFile };
