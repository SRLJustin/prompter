'use strict';
// Sign-in state, from `claude auth status`. Sign in / out run the CLI's own `auth login` /
// `auth logout` in a terminal, so the login flow and token storage stay entirely inside the CLI.

const { execClaude } = require('./bin');
const { cleanEnv } = require('./env');

function authStatus() {
  return new Promise(resolve => {
    execClaude(['auth', 'status'], { env: cleanEnv(), timeout: 20000 }, (err, stdout, stderr) => {
      const text = String(stdout || stderr || (err && err.message) || '').trim();
      let parsed = null; try { parsed = JSON.parse(text); } catch {}
      resolve({ text, json: parsed });
    });
  });
}

const AUTH_COMMANDS = { login: ['auth', 'login'], logout: ['auth', 'logout'], status: ['auth', 'status'] };

module.exports = { authStatus, AUTH_COMMANDS };
