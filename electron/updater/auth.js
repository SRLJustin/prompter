'use strict';
// Credentials for reading a private repository's releases, tried in this order:
//   1. a token the user pasted in Settings, encrypted with Electron safeStorage in the data dir
//   2. the GitHub CLI's login (`gh auth token`), when gh is installed and signed in
//   3. none (works once the repository is public)
// Tokens are never logged and only ever sent to api.github.com (see http.js).

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

// Classic (ghp_, gho_, ...) and fine-grained (github_pat_...) tokens.
const TOKEN_RE = /^(gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255})$/;

function validToken(t) { return typeof t === 'string' && TOKEN_RE.test(t); }

/**
 * @param {string} dir - <dataDir>/updater
 * @param {Electron.SafeStorage} safeStorage
 */
function createTokenStore(dir, safeStorage) {
  const file = path.join(dir, 'github-token.bin');
  function encryptionAvailable() {
    try {
      if (!safeStorage || !safeStorage.isEncryptionAvailable()) return false;
      // On Linux without a keyring, safeStorage falls back to a hard-coded key: not storage.
      if (process.platform === 'linux' && typeof safeStorage.getSelectedStorageBackend === 'function' && safeStorage.getSelectedStorageBackend() === 'basic_text') return false;
      return true;
    } catch { return false; }
  }
  const has = () => { try { return fs.statSync(file).size > 0; } catch { return false; } };
  return {
    file,
    encryptionAvailable,
    // For the Settings page. macOS and Windows always have the OS store; asking safeStorage there
    // reads the keychain item, and the ad-hoc signed app (a new signature with every update) then
    // made macOS ask for the login password at every start. Linux has to be asked (no prompt there).
    storageAvailable: () => process.platform === 'linux' ? encryptionAvailable() : true,
    has,
    load() {
      // No saved token: nothing to decrypt, so the keychain is not touched.
      if (!has() || !encryptionAvailable()) return null;
      try {
        const t = safeStorage.decryptString(fs.readFileSync(file)).trim();
        return validToken(t) ? t : null;
      } catch { return null; }
    },
    save(token) {
      const t = String(token || '').trim();
      if (!validToken(t)) throw new Error('That does not look like a GitHub token (ghp_... or github_pat_...).');
      if (!encryptionAvailable()) throw new Error('This system has no secure storage for the token (no keyring). Use gh auth login instead.');
      fs.mkdirSync(dir, { recursive: true });
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, safeStorage.encryptString(t), { mode: 0o600 });
      fs.renameSync(tmp, file);
    },
    clear() { try { fs.rmSync(file, { force: true }); } catch {} },
  };
}

/**
 * The GitHub CLI's token for github.com, or null (gh missing, signed out, or slow).
 * Spawned with an argument array, never through a shell.
 */
function ghToken({ timeoutMs = 5000, run = execFile } = {}) {
  return new Promise(resolve => {
    try {
      run('gh', ['auth', 'token', '--hostname', 'github.com'], {
        timeout: timeoutMs, windowsHide: true, encoding: 'utf8',
        env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' },
      }, (err, stdout) => {
        const t = !err && String(stdout || '').trim();
        resolve(t && validToken(t) ? t : null);
      });
    } catch { resolve(null); }
  });
}

/** Whether a gh binary answers at all (for the Settings status line). */
function ghInstalled({ timeoutMs = 4000, run = execFile } = {}) {
  return new Promise(resolve => {
    try { run('gh', ['--version'], { timeout: timeoutMs, windowsHide: true }, err => resolve(!err)); }
    catch { resolve(false); }
  });
}

module.exports = { validToken, createTokenStore, ghToken, ghInstalled };
