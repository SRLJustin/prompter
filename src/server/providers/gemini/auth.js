'use strict';
// Which sign-in method the Gemini CLI is set to use. The CLI has no `auth status`, `login` or
// `logout` commands: it signs in inside its interactive UI (the sign-in dialog on first start,
// `/auth` later), and over ACP with `authenticate` (which needs a browser for a Google account and
// is no way to ask for the state). So the state is read where the CLI keeps its choice:
// `security.auth.selectedType` in the user's settings.json (acp/acpRpcDispatcher.ts writes it,
// acp/acpSessionManager.ts reads it), else what its environment variables select
// (core/contentGenerator.ts getAuthTypeFromEnv, in that order). That says which method is chosen,
// not that its credentials still work: the credential files are never read.

const fs = require('fs');
const paths = require('./paths');

// AuthType (core/contentGenerator.ts) -> a label.
const METHODS = {
  'oauth-personal': 'Google account', 'gemini-api-key': 'Gemini API key', 'vertex-ai': 'Vertex AI',
  'cloud-shell': 'Cloud Shell', 'compute-default-credentials': 'Google Cloud credentials', gateway: 'API gateway',
};

function fromEnv(env) {
  if (env.GOOGLE_GENAI_USE_GCA === 'true') return 'oauth-personal';
  if (env.GOOGLE_GENAI_USE_VERTEXAI === 'true') return 'vertex-ai';
  if (env.GOOGLE_GEMINI_BASE_URL) return 'gateway';
  if (env.GEMINI_API_KEY) return 'gemini-api-key';
  if (env.CLOUD_SHELL === 'true' || env.GEMINI_CLI_USE_COMPUTE_ADC === 'true') return 'compute-default-credentials';
  return null;
}

/** @returns {{ text:string, json:{ loggedIn:boolean, authMethod?:string, source?:string } }} */
function authStatus(env = process.env) {
  let selected = null;
  try {
    const j = JSON.parse(fs.readFileSync(paths.settingsFile(), 'utf8'));
    const t = j && j.security && j.security.auth && j.security.auth.selectedType;
    if (typeof t === 'string' && Object.hasOwn(METHODS, t)) selected = t;
  } catch {} // no settings file, or one with comments: only the environment is known then
  const type = selected || fromEnv(env);
  if (!type) return { text: 'No sign-in method chosen', json: { loggedIn: false } };
  // An API key method without its key is not signed in (cli/src/config/auth.ts validateAuthMethod);
  // a key the CLI keeps in the system keychain cannot be seen from here, so only "no key in the
  // environment" with the method chosen by the environment itself would be certain, and that cannot happen.
  return { text: `Sign-in method: ${METHODS[type]}`, json: { loggedIn: true, authMethod: METHODS[type], source: selected ? 'settings' : 'environment' } };
}

module.exports = { authStatus, METHODS };
