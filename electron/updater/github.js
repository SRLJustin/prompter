'use strict';
// GitHub REST calls the updater makes, and what their failures mean to the user.

const http = require('./http');

const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const AUTH_HELP = 'The update repository is private or missing. Sign in to GitHub (gh auth login) or add a token in Settings to receive updates';

function validRepo(repo) { return typeof repo === 'string' && REPO_RE.test(repo) && !repo.includes('..'); }

function baseHeaders(userAgent, accept) {
  return { 'User-Agent': userAgent || 'Prompter-Updater', Accept: accept || 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
}

/**
 * A user-facing reading of an API failure.
 * @param {{ status?: number, headers?: object, message?: string, code?: string }} err
 * @param {'token'|'gh'|'anonymous'} source - which credentials the request used
 * @returns {{ code: string, message: string, tryNext: boolean }}
 *   tryNext: whether the next credential source might do better.
 */
function classifyError(err, source, repo) {
  const s = err && err.status;
  const h = (err && err.headers) || {};
  if (s === 404) {
    // A private repository is a 404 to anyone without read access, so "not found" while
    // anonymous almost always means "sign in".
    if (source === 'anonymous') return { code: 'auth-required', message: AUTH_HELP, tryNext: true };
    return { code: 'no-access', message: `The GitHub account behind your ${source === 'gh' ? 'GitHub CLI login' : 'saved token'} can't see ${repo}. Ask for read access, or use another account.`, tryNext: true };
  }
  if (s === 401) return { code: 'bad-credentials', message: source === 'gh' ? 'Your GitHub CLI login was rejected. Run gh auth login again.' : 'The saved GitHub token was rejected (expired or revoked). Replace it in Settings.', tryNext: true };
  if (s === 403 || s === 429) {
    if (String(h['x-ratelimit-remaining']) === '0' || s === 429) {
      const reset = Number(h['x-ratelimit-reset']);
      const when = reset ? ` Try again after ${new Date(reset * 1000).toLocaleTimeString()}.` : '';
      // Anonymous: a saved token or gh login (if there is one) has its own, higher limit.
      return { code: 'rate-limited', message: `GitHub's API rate limit was reached${source === 'anonymous' ? ' (signing in raises it)' : ''}.${when}`, tryNext: true };
    }
    return { code: 'forbidden', message: source === 'token' ? 'The saved token is not allowed to read this repository\'s contents. It needs Contents: read on it.' : `GitHub refused the request (403) for ${repo}.`, tryNext: true };
  }
  if (s) return { code: 'http', message: `GitHub answered ${s}.`, tryNext: false };
  const offline = err && ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH'].includes(err.code);
  return { code: offline ? 'offline' : 'error', message: offline ? 'Could not reach GitHub. Check your connection.' : String((err && err.message) || err), tryNext: false };
}

/** GET /repos/{repo}/releases (newest 50). */
function listReleases(repo, { token, userAgent, transport } = {}) {
  if (!validRepo(repo)) return Promise.reject(new Error(`Invalid update repository "${repo}"`));
  return http.getJson(`${http.API_ORIGIN}/repos/${repo}/releases?per_page=50`, { token, transport, headers: baseHeaders(userAgent), limit: 16 * 1024 * 1024 });
}

/** The API URL of a release asset's bytes (needs Accept: application/octet-stream). */
function assetUrl(repo, assetId) {
  if (!validRepo(repo)) throw new Error(`Invalid update repository "${repo}"`);
  const id = Number(assetId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid asset id');
  return `${http.API_ORIGIN}/repos/${repo}/releases/assets/${id}`;
}

function assetHeaders(userAgent) { return baseHeaders(userAgent, 'application/octet-stream'); }

/**
 * Where to fetch a release asset's bytes from.
 * Anonymous (public repository): the asset's browser_download_url on github.com, which is not
 * counted against the 60-an-hour API limit. It is used only when it is exactly
 * https://github.com/<repo>/releases/download/<tag>/<asset name>.
 * With a token (private repository): the API asset URL, the only one a token opens (http.js
 * sends the token to api.github.com only, never along a redirect).
 */
function assetDownloadUrl(repo, asset, { anonymous }) {
  if (anonymous && asset && typeof asset.browser_download_url === 'string') {
    let u = null;
    try { u = new URL(asset.browser_download_url); } catch {}
    const prefix = `/${repo}/releases/download/`;
    if (u && u.protocol === 'https:' && u.hostname === 'github.com' && (u.port === '' || u.port === '443') && !u.username && !u.password && !u.search
      && u.pathname.startsWith(prefix) && u.pathname.endsWith('/' + encodeURIComponent(asset.name))) {
      return u.toString();
    }
  }
  return assetUrl(repo, asset && asset.id);
}

module.exports = { AUTH_HELP, validRepo, classifyError, listReleases, assetUrl, assetDownloadUrl, assetHeaders, baseHeaders };
