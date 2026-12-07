'use strict';
// Per-provider settings and API keys (Settings > Providers).
//
// Settings live in Prompter's state.json: state.providers[id] = { enabled, bin, baseUrl,
// defaultModel, models, keyEnv, ... } and state.customProviders = [{ id, name, baseUrl }] for
// OpenAI-compatible endpoints the user added.
//
// Which providers are on: what the user set (`enabled`). At Prompter's first start with a data
// folder every CLI provider whose CLI is installed is turned on (seed(), called by the registry
// once it has asked each provider's detect()); no provider is special. Until that has happened,
// and for a provider nobody has decided about, `defaultOn` says: the first CLI provider in the
// registry, so there is always one to set up. An install from before the seeding keeps exactly
// what it had (the first provider on unless turned off, the others off until turned on).
//
// API keys are only for the API providers (providers/compat): keys the user typed into Prompter
// for a service that has no CLI of its own. They are kept apart from the settings, in
// <dataDir>/secrets.json (mode 0600), encrypted with the OS keychain when the desktop shell offers
// it (Electron safeStorage), and never sent to the window: the UI only learns whether a key is
// set. CLI providers never use this; their sign-in stays inside their own CLI.

const fs = require('fs');
const path = require('path');

const ID_RE = /^[a-z][a-z0-9-]{1,39}$/;

/**
 * @param {Object} o
 * @param {{ state: object, save: () => void }} o.store
 * @param {string} o.dataDir
 * @param {{ available: () => boolean, encrypt: (s:string) => string, decrypt: (b64:string) => string }} [o.secrets]
 *        OS-keychain encryption from the desktop shell. Without it keys are stored as they are (0600 file).
 * @param {() => string[]} [o.defaultOn]  Ids that are on while nothing was decided for them (see above).
 */
function createProviderConfig({ store, dataDir, secrets = null, defaultOn = () => [] }) {
  const file = path.join(dataDir, 'secrets.json');
  const st = store.state;
  if (!st.providers || typeof st.providers !== 'object' || Array.isArray(st.providers)) st.providers = {};
  if (!Array.isArray(st.customProviders)) st.customProviders = [];

  function readSecrets() { try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; } }
  function writeSecrets(all) {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch {}
  }
  const canEncrypt = () => { try { return !!(secrets && secrets.available()); } catch { return false; } };

  const get = id => (st.providers[id] && typeof st.providers[id] === 'object' ? st.providers[id] : {});
  function set(id, patch) {
    if (!ID_RE.test(id)) throw new Error('bad provider id');
    const cur = { ...get(id) };
    for (const [k, v] of Object.entries(patch)) { if (v === null || v === '' || (Array.isArray(v) && !v.length)) delete cur[k]; else cur[k] = v; }
    st.providers[id] = cur;
    store.save();
    return cur;
  }
  const enabled = id => (get(id).enabled == null ? defaultOn().includes(id) : !!get(id).enabled);
  /** Whether the first start still has to decide which providers are on. */
  const unseeded = () => !!store.fresh && !st.providersSeeded;
  /**
   * The first start's decision: `installed` (ids whose CLI was found) are on, `others` (the CLI
   * providers that were not) off. With nothing installed nothing is written and `defaultOn` holds.
   */
  function seed(installed, others) {
    if (!unseeded()) return false;
    if (installed.length) {
      for (const id of installed) if (ID_RE.test(id) && get(id).enabled == null) st.providers[id] = { ...get(id), enabled: true };
      for (const id of others) if (ID_RE.test(id) && get(id).enabled == null) st.providers[id] = { ...get(id), enabled: false };
    }
    st.providersSeeded = true;
    store.save();
    return true;
  }

  // A provider's secrets: its API key, and in another slot (`<id>:admin`) an optional admin or
  // management key, which some services want for reading the account's balance or spend.
  const SLOTS = new Set(['admin']);
  const slotKey = (id, slot) => { if (slot != null && !SLOTS.has(slot)) throw new Error('bad key slot'); return slot ? `${id}:${slot}` : id; };
  /** The stored key for a provider (or its admin key: slot 'admin'), or null. */
  function getKey(id, slot = null) {
    const e = readSecrets()[slotKey(id, slot)];
    if (!e || typeof e.data !== 'string') return null;
    if (e.v === 'enc') { try { return secrets ? secrets.decrypt(e.data) : null; } catch { return null; } }
    return e.data;
  }
  function setKey(id, key, slot = null) {
    if (!ID_RE.test(id)) throw new Error('bad provider id');
    const all = readSecrets(), k = slotKey(id, slot);
    if (key == null || key === '') delete all[k];
    else {
      key = String(key).trim();
      if (key.length > 4000 || /[\r\n\0]/.test(key)) throw new Error('that does not look like an API key');
      all[k] = canEncrypt() ? { v: 'enc', data: secrets.encrypt(key) } : { v: 'plain', data: key };
    }
    writeSecrets(all);
  }
  /** How a provider's key is stored: 'keychain' | 'file' | null. */
  function keyStorage(id, slot = null) { const e = readSecrets()[slotKey(id, slot)]; return e ? (e.v === 'enc' ? 'keychain' : 'file') : null; }

  // ---- OpenAI-compatible endpoints the user added
  const customs = () => st.customProviders.filter(c => c && ID_RE.test(c.id));
  function addCustom({ name, baseUrl }) {
    name = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!name) throw new Error('name required');
    baseUrl = checkBaseUrl(baseUrl);
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'endpoint';
    let id = 'custom-' + slug, n = 2;
    while (customs().some(c => c.id === id)) id = `custom-${slug}-${n++}`;
    st.customProviders.push({ id, name, baseUrl });
    st.providers[id] = { enabled: true };
    store.save();
    return id;
  }
  function removeCustom(id) {
    const before = st.customProviders.length;
    st.customProviders = st.customProviders.filter(c => c.id !== id);
    if (st.customProviders.length === before) return false;
    delete st.providers[id];
    store.save();
    try { setKey(id, null); setKey(id, null, 'admin'); } catch {}
    return true;
  }

  return { get, set, enabled, unseeded, seed, getKey, setKey, keyStorage, canEncrypt, customs, addCustom, removeCustom };
}

/** An http(s) base URL for an OpenAI-compatible API, without a trailing slash. Throws otherwise. */
function checkBaseUrl(raw) {
  const v = String(raw || '').trim();
  let u; try { u = new URL(v); } catch { throw new Error('base URL must be a full http:// or https:// URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('base URL must be http:// or https://');
  if (u.username || u.password) throw new Error('base URL must not contain a user name or password');
  if (v.length > 500) throw new Error('base URL is too long');
  if (u.search || u.hash) throw new Error('base URL must not contain a query or fragment');
  return (u.origin + u.pathname).replace(/\/+$/, '');
}

module.exports = { createProviderConfig, checkBaseUrl, ID_RE };
