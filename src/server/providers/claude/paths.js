'use strict';
// Where the Claude Code CLI keeps its files. Prompter reads transcripts and settings from here;
// it never touches the credentials file (.credentials.json) or the OS keychain.

const os = require('os');
const path = require('path');

const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const PROJECTS_DIR = path.join(CONFIG_DIR, 'projects');
const SETTINGS_FILE = path.join(CONFIG_DIR, 'settings.json');
// The CLI's global config: ~/.claude.json, or <CLAUDE_CONFIG_DIR>/.claude.json when that is set.
const GLOBAL_CONFIG = process.env.CLAUDE_CONFIG_DIR ? path.join(CONFIG_DIR, '.claude.json') : path.join(os.homedir(), '.claude.json');

module.exports = { CONFIG_DIR, PROJECTS_DIR, SETTINGS_FILE, GLOBAL_CONFIG };
