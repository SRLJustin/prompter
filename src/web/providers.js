'use strict';
// Settings > Providers: where models come from. One card per provider (agent CLIs you installed,
// API services you have a key for, local servers, endpoints you added) with what each needs:
// on/off, whether it is installed / reachable / signed in, sign-in, API key, base URL, models.
// Claude Code's card also holds its own defaults and settings.json editor (app.js builds that part).
//
// API keys go to the back end once and are never sent back: the card only knows that one is set.

(function () {
  const PS = { list: [], defaultProvider: null, open: new Set(), more: new Set(), status: {}, loading: new Set(), models: {}, tools: [], method: {} };

  async function loadTools() { try { PS.tools = (await getJSON('/api/install')).tools || []; } catch {} }
  async function load() {
    const tools = loadTools();
    try { const r = await getJSON('/api/providers'); PS.list = r.providers; PS.defaultProvider = r.defaultProvider; }
    catch (e) { PS.error = e.message; }
    await tools;
  }
  const byId = id => PS.list.find(p => p.id === id);
  const dot = () => ` ${GL.dot} `;

  function kindLabel(p) { return p.kind === 'api' ? (p.keyless ? 'Local server' : 'API key') : 'CLI, your own sign-in'; }
  // One line under the name: what it is, then what is known about it right now.
  function summary(p) {
    const s = PS.status[p.id], parts = [p.vendor && p.vendor !== p.displayName ? p.vendor : null, kindLabel(p)].filter(Boolean);
    if (s) {
      if (p.kind === 'api') parts.push(s.status?.ok ? `${s.status.models} model${s.status.models === 1 ? '' : 's'}` : (s.status?.error || 'not reachable'));
      else parts.push(!s.detect?.installed ? 'not installed' : s.auth?.json ? (s.auth.json.email || (s.auth.json.loggedIn === false ? 'not signed in' : 'signed in')) : (s.detect.version || 'installed'));
    }
    return parts.join(dot());
  }
  function statusHtml(p) {
    const s = PS.status[p.id];
    if (!s) return `<span class="note">${PS.loading.has(p.id) ? 'Checking...' : ''}</span>`;
    const line = (ok, text) => `<div class="pstat ${ok ? 'ok' : 'bad'}"><span class="mstat ${ok ? 'ok' : 'bad'}">${ok ? GL.check : GL.cross}</span><span>${text}</span></div>`;
    let html = '';
    if (p.kind === 'api') {
      const st = s.status || {};
      html += line(!!st.ok, st.ok ? `Connected to <code>${esc(st.baseUrl)}</code>${dot()}${st.models} model${st.models === 1 ? '' : 's'} listed` : esc(st.error || 'Not reachable') + (st.baseUrl ? ` <span class="note">(${esc(st.baseUrl)})</span>` : ''));
      // A local server (Ollama, LM Studio) that does not answer: not installed, or not started.
      const i = s.install;
      if (i && !st.ok) html += i.installed ? `<div class="note">${esc(i.label)} is installed but its server is not answering. Start ${esc(i.label)}, then check again.${i.after ? ' ' + esc(i.after.replace(/`/g, '')) : ''}</div>` : installHtml(i);
      else if (i && i.installed && st.ok && !st.models && i.after) html += `<div class="note">No models yet. ${esc(i.after.replace(/`/g, '').replace(/^Then d/, 'D'))}</div>`;
    } else {
      const d = s.detect || {};
      html += line(!!d.installed, d.installed ? `Installed${d.version ? dot() + esc(d.version) : ''} <span class="note">${esc(tilde(d.path || ''))}</span>` : s.install && !d.error?.includes('ENOENT') && /not found/i.test(d.error || '') ? 'Not installed' : esc(d.error || 'Not installed'));
      const a = s.auth?.json;
      if (d.installed && p.capabilities.auth) html += line(!!a && a.loggedIn !== false, a && a.loggedIn !== false ? esc([a.email || 'Signed in', a.authMethod, a.subscriptionType].filter(Boolean).join(dot())) : 'Not signed in');
      if (!d.installed) html += installHtml(s.install);
    }
    return html;
  }
  // Tools that are not providers: what the Git view and the npm installs above need.
  function toolHtml(t) {
    const state = t.installed ? `<span class="mstat ok">${GL.check}</span><span class="note">${esc(t.version || 'Installed')}</span>` : '';
    return `<div class="prov ptool ${t.installed ? '' : 'missing'}" data-tool="${esc(t.id)}">
      <div class="provhead"><div class="provname"><b>${esc(t.label)}</b><small title="${esc(t.installed ? t.path || '' : '')}">${esc(t.what || '')}</small></div>${state}</div>
      ${t.installed ? '' : `<div class="provbody">${installHtml(t)}</div>`}
    </div>`;
  }
  function toolsHtml() {
    const list = PS.tools.filter(t => t.what);
    return list.length ? `<div class="provgroup" id="provTools"><div class="provgh">Other tools <span>what the Git view and the installs above use</span><button class="linkbtn" data-toolscheck="1">Check again</button></div>${list.map(toolHtml).join('')}</div>` : '';
  }
  // A missing tool: the button that installs it and the exact command that runs (the back end's
  // own list, src/server/install.js), or where to get it when this computer has no way to.
  function installHtml(i) {
    if (!i || i.installed) return '';
    const ms = i.methods || [];
    if (!ms.length) {
      if (i.needs) return `<div class="pinstall"><button class="pill primary" data-install="${esc(i.needs.id)}">${icon('download')}Install ${esc(i.needs.label)}</button><div class="note">${esc(i.label)} is installed with npm, which comes with ${esc(i.needs.label)}. Install that first, then check again.</div></div>`;
      return `<div class="pinstall"><div class="note">Prompter has no automatic install for ${esc(i.label)} on this computer. <a href="${esc(i.url)}" target="_blank" rel="noopener">Get it from ${esc(i.url.replace(/^https?:\/\//, '').replace(/\/.*$/, ''))}</a>, then check again.</div></div>`;
    }
    const m = ms.find(x => x.id === PS.method[i.id]) || ms[0];
    const pick = ms.length > 1 ? `<select class="fi" data-installm="${esc(i.id)}" aria-label="How to install ${esc(i.label)}">${ms.map(x => `<option value="${esc(x.id)}" ${x === m ? 'selected' : ''}>with ${esc(x.label)}</option>`).join('')}</select>` : '';
    return `<div class="pinstall"><div class="acctrow"><button class="pill primary" data-install="${esc(i.id)}" data-method="${esc(m.id)}">${icon('download')}Install ${esc(i.label)}</button>${pick}</div>
      <div class="note">Runs <code>${esc(m.command)}</code> in a terminal you can watch.${m.sudo ? ' It asks for your password to install system-wide.' : ''}${m.note ? ' ' + esc(m.note) : ''}</div></div>`;
  }
  function keyNote(p) {
    const k = p.key; if (!k) return '';
    if (k.stored) return k.storage === 'keychain' ? 'A key is saved, encrypted with your system keychain.' : "A key is saved in Prompter's data folder, in a file only your user can read (no system keychain was available).";
    if (k.env) return `Using the key in the ${k.env} environment variable.`;
    return p.keyless ? 'No key needed.' : 'No key yet.';
  }
  function fieldHtml(p, f) {
    const v = p.settings[f.key];
    const help = f.help ? `<div class="note">${esc(f.help)}</div>` : '';
    if (f.type === 'secret') {
      return `<label>${esc(f.label)}</label><div><div class="pkey"><input class="fi mono" type="password" data-pkey="${esc(p.id)}" placeholder="${esc(p.key?.stored ? 'Saved. Paste a new key to replace it' : f.placeholder || '')}" autocomplete="off" spellcheck="false" aria-label="${esc(p.displayName)} API key"><button class="pill" data-pkeysave="${esc(p.id)}">Save key</button>${p.key?.stored ? `<button class="pill" data-pkeydel="${esc(p.id)}">Remove</button>` : ''}</div><div class="note">${esc(keyNote(p))}${p.keyUrl ? ` Get one at <a href="${esc(p.keyUrl)}" target="_blank" rel="noopener">${esc(p.keyUrl.replace(/^https?:\/\//, ''))}</a>.` : ''}</div></div>`;
    }
    if (f.type === 'adminSecret') {
      // Optional: only for reading the account's balance or spend (see the provider's help text).
      const a = p.adminKey || {};
      const where = a.stored ? (a.storage === 'keychain' ? 'Saved, encrypted with your system keychain.' : "Saved in Prompter's data folder, in a file only your user can read.") : 'Optional.';
      return `<label>${esc(f.label)}</label><div><div class="pkey"><input class="fi mono" type="password" data-padmin="${esc(p.id)}" placeholder="${esc(a.stored ? 'Saved. Paste a new key to replace it' : f.placeholder || '')}" autocomplete="off" spellcheck="false" aria-label="${esc(p.displayName)} ${esc(f.label)}"><button class="pill" data-padminsave="${esc(p.id)}">Save</button>${a.stored ? `<button class="pill" data-padmindel="${esc(p.id)}">Remove</button>` : ''}</div><div class="note">${esc(where)} ${esc(f.help || '')}${f.url ? ` Create one at <a href="${esc(f.url)}" target="_blank" rel="noopener">${esc(f.url.replace(/^https?:\/\//, ''))}</a>.` : ''}</div></div>`;
    }
    if (f.type === 'list') return `<label>${esc(f.label)}</label><div><textarea class="fi mono" rows="2" data-pf="${esc(f.key)}" placeholder="${esc(f.placeholder || '')}" spellcheck="false">${esc((Array.isArray(v) ? v : []).join('\n'))}</textarea>${help}</div>`;
    if (f.type === 'model') {
      const opts = PS.models[p.id] || [];
      return `<label>${esc(f.label)}</label><div><input class="fi mono" data-pf="${esc(f.key)}" value="${esc(v || '')}" placeholder="the provider's own default" list="pmodels-${esc(p.id)}" autocomplete="off" spellcheck="false"><datalist id="pmodels-${esc(p.id)}">${opts.map(m => `<option value="${esc(m)}"></option>`).join('')}</datalist>${help}</div>`;
    }
    return `<label>${esc(f.label)}</label><div><input class="fi mono" data-pf="${esc(f.key)}" value="${esc(v || '')}" placeholder="${esc(f.placeholder || '')}" autocomplete="off" spellcheck="false">${help}</div>`;
  }
  const canUse = p => p.kind !== 'api' || p.keyless || p.custom || !!(p.key && (p.key.stored || p.key.env));
  function bodyHtml(p) {
    let html = `<div class="note">${esc(p.description)}</div>`;
    const api = p.kind === 'api';
    // An API provider is its key: the key field first, everything else under "More settings".
    const secret = api && !p.keyless ? p.fields.filter(f => f.type === 'secret') : [], rest = p.fields.filter(f => !secret.includes(f));
    if (secret.length) html += `<div class="sgrid pfields">${secret.map(f => fieldHtml(p, f)).join('')}</div>`;
    if (!api || p.keyless || p.enabled) html += `<div class="pstatus" id="pstatus-${esc(p.id)}">${statusHtml(p)}</div>`;
    const acts = [];
    if (!p.enabled && canUse(p)) acts.push(`<button class="pill primary" data-provenable="1">Turn on</button>`);
    if (p.enabled && !api && p.capabilities.auth) acts.push(`<button class="pill" data-provauth="login">${icon('login')}Sign in / switch</button>`, `<button class="pill" data-provauth="logout">${icon('logout')}Sign out</button>`);
    if (p.enabled && !api && !p.capabilities.auth && p.capabilities.terminal) acts.push(`<span class="note">Sign in inside the CLI itself: open a session's Terminal view.</span>`);
    const more = [`<button class="pill" data-provcheck="1">${icon('refresh')}${api ? 'Test connection' : 'Check again'}</button>`];
    if (p.enabled && !p.isDefault) more.push(`<button class="pill" data-provdefault="1">Use for new sessions</button>`);
    if (p.custom) more.push(`<button class="pill danger" data-provremove="1">${icon('trash')}Remove</button>`);
    if (!api) acts.push(...more);
    if (acts.length) html += `<div class="acctrow pacts">${acts.join('')}</div>`;
    const fields = rest.length ? `<div class="sgrid pfields">${rest.map(f => fieldHtml(p, f)).join('')}</div>` : '';
    if (api) html += `<details class="pmore" data-pmore="1" ${PS.more.has(p.id) ? 'open' : ''}><summary>More settings</summary><div class="acctrow pacts">${more.join('')}</div>${fields}</details>`;
    else html += fields;
    if (p.id === 'claude' && window.claudeSettingsHtml) html += `<div id="claudeSet">${claudeSettingsHtml()}</div>`;
    return html;
  }
  function cardHtml(p) {
    const open = PS.open.has(p.id);
    return `<div class="prov ${open ? 'open' : ''} ${p.enabled ? '' : 'off'}" data-prov="${esc(p.id)}">
      <div class="provhead">
        <button class="provopen" data-provopen="1" aria-expanded="${open}" aria-label="${open ? 'Hide' : 'Show'} ${esc(p.displayName)} settings">${icon('chev', 'i chev')}</button>
        <div class="provname" data-provopen="1"><b>${esc(p.displayName)}</b>${p.isDefault && p.enabled ? '<em class="def" title="New sessions start with this provider">default</em>' : ''}<small>${esc(summary(p))}</small></div>
        <label class="provon" title="${p.enabled ? 'Turn off: hides its sessions and models' : 'Turn on'}"><input type="checkbox" data-provon="1" ${p.enabled ? 'checked' : ''} aria-label="Use ${esc(p.displayName)}"><span>${p.enabled ? 'On' : 'Off'}</span></label>
      </div>
      ${open ? `<div class="provbody">${bodyHtml(p)}</div>` : ''}
    </div>`;
  }
  function html() {
    if (PS.error && !PS.list.length) return `<section><h4>Providers</h4><div class="errbox">${esc(PS.error)}</div></section>`;
    const groups = [['Agent CLIs', 'run the CLI you installed, signed in with your own account or plan', PS.list.filter(p => p.kind !== 'api')], ['APIs and local models', "your own API key or a local server, through Prompter's built-in agent", PS.list.filter(p => p.kind === 'api')]];
    return `<section id="provSection"><h4>Providers <span>where your models come from. Sessions can use any provider that is on, and agents can hand work to each other</span></h4>
      ${groups.map(([t, d, list]) => `<div class="provgroup"><div class="provgh">${t} <span>${d}</span></div>${list.map(cardHtml).join('')}</div>`).join('')}
      ${toolsHtml()}
      <form class="provadd" id="provAdd" autocomplete="off"><span class="note">Add an OpenAI-compatible endpoint</span><input class="fi" name="name" placeholder="Name" maxlength="40" aria-label="Endpoint name"><input class="fi mono" name="baseUrl" placeholder="https://host/v1" aria-label="Base URL" spellcheck="false"><button class="pill" type="submit">${icon('plus')}Add</button></form>
    </section>`;
  }

  function redraw(id) {
    const sec = $('#provSection'); if (!sec) return;
    if (id) { const card = sec.querySelector(`.prov[data-prov="${CSS.escape(id)}"]`), p = byId(id); if (card && p) { card.outerHTML = cardHtml(p); return; } }
    sec.outerHTML = html();
  }
  async function check(id, refresh) {
    const p = byId(id); if (!p) return;
    PS.loading.add(id);
    const el = $(`#pstatus-${CSS.escape(id)}`); if (el && !PS.status[id]) el.innerHTML = statusHtml(p);
    try { PS.status[id] = await getJSON(`/api/providers/${id}/status${refresh ? '?refresh' : ''}`); } catch (e) { PS.status[id] = { detect: { installed: false, error: e.message }, status: { ok: false, error: e.message } }; }
    PS.loading.delete(id);
    // The model list for the "Default model" field's suggestions.
    if (p.enabled && (!PS.models[id] || refresh)) { try { PS.models[id] = ((await getJSON(`/api/models?provider=${encodeURIComponent(id)}`)).models || []).map(m => m.id).slice(0, 300); } catch {} }
    if (document.activeElement?.closest?.(`.prov[data-prov="${CSS.escape(id)}"] .pfields`) && $(`#pstatus-${CSS.escape(id)}`)) {
      // Typing in this card: only the status lines change, the fields stay as they are.
      const st = $(`#pstatus-${CSS.escape(id)}`); if (st) st.innerHTML = statusHtml(p);
      return;
    }
    redraw(id);
  }
  // After any change: the list of providers that are on (and the default) may differ, and with it
  // the model menu, the sidebar and the message bar.
  async function changed(id, r, o) {
    if (r && r.provider) { const i = PS.list.findIndex(p => p.id === id); if (i >= 0) PS.list[i] = r.provider; }
    if (r && r.defaultProvider) { PS.defaultProvider = r.defaultProvider; for (const p of PS.list) p.isDefault = p.id === r.defaultProvider; }
    if (window.providersChanged) await window.providersChanged(id, o);
  }
  async function post(id, body, okMsg) {
    try { const r = await postJSON(`/api/providers/${id}`, body); await changed(id, r, { newDefault: body.default === true }); if (okMsg) toast(okMsg); return true; }
    catch (e) { toast(e.message); return false; }
  }
  function auth(id, what) {
    const p = byId(id); if (!p) return;
    const go = () => { const fromSettings = $('#setModal').classList.contains('on'); $('#setModal').classList.remove('on'); openTerminal({ kind: what, provider: id, fromSettings, label: `${what === 'login' ? 'Sign in to' : 'Sign out of'} ${p.displayName}${what === 'login' ? ' (finish in your browser if it opens)' : ''}` }); };
    if (what === 'login') return go();
    confirmDialog({ title: `Sign out of ${p.displayName}?`, body: `Signs ${p.cliName} out on this computer (runs its own logout in a terminal).`, ok: 'Sign out', danger: true }).then(ok => { if (ok) go(); });
  }

  /** A tool was installed (or an install ended): what is known about it is out of date. */
  function forget(id) {
    delete PS.status[id];
    const onScreen = !!$('#provSection');
    loadTools().then(() => { if (onScreen && $('#provSection')) redraw(); });
    if (onScreen && byId(id)) check(id, true);
  }

  document.addEventListener('click', async e => {
    // Install buttons (provider cards and the tools list) and the tools list's own "Check again".
    const ins = e.target.closest('#provSection [data-install]');
    if (ins) { installTool(ins.dataset.install, ins.dataset.method || null); return; }
    if (e.target.closest('#provSection [data-toolscheck]')) { await loadTools(); redraw(); return; }
    const card = e.target.closest('#provSection .prov:not(.ptool)'); if (!card) return;
    const id = card.dataset.prov, p = byId(id); if (!p) return;
    if (e.target.closest('[data-provon]')) return; // the change event handles it
    if (e.target.closest('[data-provopen]')) {
      if (PS.open.has(id)) PS.open.delete(id); else { PS.open.add(id); check(id); if (id === 'claude' && window.loadClaudeSettings) loadClaudeSettings().then(() => redraw(id)); }
      redraw(id); return;
    }
    const a = e.target.closest('[data-provauth]'); if (a) { auth(id, a.dataset.provauth); return; }
    if (e.target.closest('[data-provenable]')) { if (await post(id, { enabled: true }, `${p.displayName} is on`)) { redraw(); check(id); } return; }
    if (e.target.closest('[data-provcheck]')) { delete PS.status[id]; redraw(id); check(id, true); return; }
    if (e.target.closest('[data-provdefault]')) { if (await post(id, { default: true }, `New sessions start with ${p.displayName}`)) redraw(); return; }
    if (e.target.closest('[data-provremove]')) {
      if (!(await confirmDialog({ title: `Remove ${p.displayName}?`, body: 'Its sessions stay on disk but are no longer listed, and its saved key is deleted.', ok: 'Remove', danger: true }))) return;
      try { await postJSON(`/api/providers/${id}/remove`, {}); PS.open.delete(id); await load(); await changed(id); redraw(); } catch (err) { toast(err.message); }
      return;
    }
    if (e.target.closest('[data-pkeysave]')) {
      const inp = card.querySelector('[data-pkey]'), key = inp.value.trim();
      if (!key) { inp.focus(); return; }
      if (await post(id, p.enabled ? { apiKey: key } : { apiKey: key, enabled: true }, p.enabled ? 'Key saved' : `Key saved. ${p.displayName} is on`)) { delete PS.status[id]; redraw(id); check(id, true); }
      return;
    }
    if (e.target.closest('[data-pkeydel]')) { if (await post(id, { apiKey: null }, 'Key removed')) { delete PS.status[id]; redraw(id); check(id, true); } return; }
    // The admin key: the sidebar's figures for this provider are read again with it.
    if (e.target.closest('[data-padminsave]')) {
      const inp = card.querySelector('[data-padmin]'), key = inp.value.trim();
      if (!key) { inp.focus(); return; }
      if (await post(id, { adminKey: key }, 'Admin key saved')) { redraw(id); if (window.loadUsage) loadUsage(true); }
      return;
    }
    if (e.target.closest('[data-padmindel]')) { if (await post(id, { adminKey: null }, 'Admin key removed')) { redraw(id); if (window.loadUsage) loadUsage(true); } }
  });
  // <details> does not bubble its toggle: remember which cards have "More settings" open across redraws.
  document.addEventListener('toggle', e => { const d = e.target; if (!d.matches?.('#provSection [data-pmore]')) return; const id = d.closest('.prov')?.dataset.prov; if (id) PS.more[d.open ? 'add' : 'delete'](id); }, true);
  document.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    if (e.target.matches?.('#provSection [data-pkey]')) { e.preventDefault(); e.target.closest('.prov').querySelector('[data-pkeysave]').click(); }
    else if (e.target.matches?.('#provSection [data-padmin]')) { e.preventDefault(); e.target.closest('.prov').querySelector('[data-padminsave]').click(); }
  });
  document.addEventListener('change', async e => {
    // Another way to install: show its command before anything runs.
    const im = e.target.closest('#provSection [data-installm]');
    if (im) { PS.method[im.dataset.installm] = im.value; const st = im.closest('.pstatus'), p = st && byId(st.id.replace(/^pstatus-/, '')); if (p) st.innerHTML = statusHtml(p); else redraw(); return; }
    const card = e.target.closest('#provSection .prov:not(.ptool)'); if (!card) return;
    const id = card.dataset.prov, p = byId(id); if (!p) return;
    if (e.target.matches('[data-provon]')) {
      const on = e.target.checked;
      if (!(await post(id, { enabled: on }, on ? `${p.displayName} is on` : `${p.displayName} is off`))) { e.target.checked = !on; return; }
      if (on) { PS.open.add(id); check(id); } else PS.open.delete(id);
      redraw(); return;
    }
    const f = e.target.closest('[data-pf]');
    if (f) {
      const key = f.dataset.pf, v = f.tagName === 'TEXTAREA' ? f.value.split('\n').map(x => x.trim()).filter(Boolean) : f.value.trim();
      if (await post(id, { settings: { [key]: v } }, 'Saved')) { p.settings = byId(id).settings; if (['bin', 'baseUrl', 'keyEnv'].includes(key)) check(id, true); }
    }
  });
  document.addEventListener('submit', async e => {
    if (e.target.id !== 'provAdd') return;
    e.preventDefault();
    const f = e.target;
    try {
      const r = await postJSON('/api/providers', { name: f.name.value, baseUrl: f.baseUrl.value });
      await load(); PS.open.add(r.id); await changed(r.id); redraw(); check(r.id);
      toast('Endpoint added. Add a key if it needs one.');
    } catch (err) { toast(err.message); }
  });

  /** Open the cards worth seeing first: the default provider's, and check every provider that is on. */
  function afterRender() {
    for (const p of PS.list) if (p.enabled && !PS.status[p.id] && !PS.loading.has(p.id)) check(p.id);
  }

  window.ProvidersUI = { load, html, afterRender, auth, forget, open: id => { PS.open.add(id); }, list: () => PS.list };
})();
