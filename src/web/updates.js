// Prompter self-updater UI (desktop only): the "update available" banner, the Updates section
// in Settings, and the app menu's Check for Updates. The work happens in the main process
// (electron/updater, docs/UPDATES.md); this file only shows its state and forwards clicks.
// Uses app.js globals ($, esc, toast, icon, BRIDGE).
'use strict';

(() => {
  const U = !window.SPLIT && BRIDGE && BRIDGE.updates; // not in a split view's second chat
  if (!U) { window.renderUpdatesSection = () => {}; return; }
  let st = null;

  const KIND = {
    squirrel: 'Windows installer', 'win-other': 'unpacked Windows build', appimage: 'AppImage', 'linux-dir': 'unpacked Linux build (updated in place)', deb: '.deb package', rpm: '.rpm package',
    linux: 'unpacked Linux build (updates are downloaded from the release page)', mac: 'macOS app', 'mac-dmg': 'macOS app (opens the disk image to update)', source: 'running from source (use git pull)', unsupported: 'unsupported platform',
  };
  const CHANNELS = [['latest', 'Latest release'], ['prerelease', 'Prerelease (newest test build)']];
  const pct = p => (p && p.total ? Math.min(100, Math.round(p.received / p.total * 100)) : 0);
  const ago = t => { if (!t) return ''; const s = Math.round((Date.now() - t) / 1000); return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(t).toLocaleString(); };

  // ---------- banner ----------
  const banner = document.createElement('div');
  banner.id = 'updBanner';
  banner.setAttribute('role', 'status');
  banner.setAttribute('aria-live', 'polite');
  // In the sidebar, between the chats and the footer with the plan usage: the list gets shorter by
  // its height, so it never covers a chat or the message box. With the sidebar hidden (collapsed,
  // or a narrow window) the stylesheet floats it in the bottom-left corner instead.
  const foot = document.getElementById('sidefoot');
  if (foot && foot.parentNode) { banner.classList.add('inside'); foot.parentNode.insertBefore(banner, foot); }
  else document.body.appendChild(banner);

  function renderBanner() {
    const s = st, a = s && s.available;
    let html = '';
    if (s && s.enabled) {
      const v = a ? esc(a.version) : '';
      // Every state has the same three rows, so the card keeps one height: a title with a figure on
      // the right, an activity bar (filling while it downloads, moving while it checks or prepares,
      // full when ready), then the actions or a line on what is happening. Nothing is cut short.
      const notes = '<button class="linkbtn" data-upd="notes">What\'s new</button>';
      const card = (title, aside, bar, foot) => `<div class="ut"><b>${title}</b>${aside ? `<small>${aside}</small>` : ''}</div><div class="ubar ${bar.cls || ''}"><i style="width:${bar.w == null ? 0 : bar.w}%"></i></div><div class="ub">${foot}</div>`;
      const note = t => `<span class="uhint">${t}</span>`;
      if (s.phase === 'available' && a && !s.dismissed) {
        const self = !s.install || s.install.selfInstall;
        html = card(`Update to ${v}${a.prerelease ? ' <em>pre</em>' : ''}`, `from ${esc(s.current)}`, { cls: 'idle', w: 0 }, `<button class="pill upd-go" data-upd="install">${self ? 'Update' : 'Download'}</button>${notes}<button class="linkbtn" data-upd="dismiss">Later</button>`);
      } else if (s.phase === 'downloading') {
        const p = s.progress && s.progress.total ? pct(s.progress) : null;
        html = card(`Downloading ${v}`, p == null ? '' : p + '%', p == null ? { cls: 'busy' } : { w: p }, note('Installs when you restart'));
      } else if (s.phase === 'verifying') {
        html = card(`Checking ${v}`, '', { cls: 'busy' }, note('Verifying the download'));
      } else if (s.phase === 'installing') {
        html = card(`Preparing ${v}`, '', { cls: 'busy' }, note(s.auto ? 'Almost ready' : 'Prompter restarts when done'));
      } else if (s.phase === 'restart' && !s.dismissed) {
        html = card(`Prompter ${esc(s.installed || v)}`, 'ready', { cls: 'done', w: 100 }, `<button class="pill upd-go" data-upd="restart">Restart</button>${notes}<button class="linkbtn" data-upd="dismiss">Later</button>`);
      } else if (s.phase === 'ready') {
        html = card(`Prompter ${v}`, 'disk image open', { cls: 'done', w: 100 }, note('Quit, then drag it to Applications') + '<button class="linkbtn" data-upd="dismiss">OK</button>');
      } else if (s.phase === 'error') {
        html = card('Update failed', '', { cls: 'fail', w: 100 }, (s.error ? note(esc(s.error)) : '') + `${a ? '<button class="pill" data-upd="install">Retry</button>' : ''}<button class="linkbtn" data-upd="dismiss">Dismiss</button>`);
      }
    }
    banner.innerHTML = html;
    banner.classList.toggle('on', !!html);
  }

  banner.addEventListener('click', async e => {
    const b = e.target.closest('[data-upd]');
    if (!b) return;
    try {
      if (b.dataset.upd === 'install') update(await U.install());
      else if (b.dataset.upd === 'restart') update(await U.restart());
      else if (b.dataset.upd === 'notes') await U.releaseNotes();
      else if (b.dataset.upd === 'dismiss') update(await U.dismiss());
    } catch (err) { toast(err.message || String(err)); }
  });

  // ---------- Settings > Updates ----------
  function authLine(s) {
    const a = s.auth || {};
    const used = { token: 'your saved token', gh: 'your GitHub CLI login', anonymous: 'no sign-in' }[a.lastSource];
    let now;
    if (a.token) now = 'Saved token (encrypted in the data folder)';
    else if (a.ghSignedIn) now = 'GitHub CLI login (<code>gh</code>)';
    else if (a.ghInstalled) now = 'Anonymous: GitHub CLI installed but signed out (run <code>gh auth login</code>)';
    else now = 'Anonymous (public repository)';
    return `${now}${used ? `<br><span class="note">The last check used ${used}.</span>` : ''}`;
  }

  function renderSection() {
    const el = document.getElementById('updSection');
    if (!el) return;
    if (!st) { el.innerHTML = '<h4>Updates</h4><div class="note">Loading...</div>'; return; }
    const s = st, a = s.auth || {}, lc = s.lastCheck;
    // A state push mid-typing must not wipe a half-pasted token.
    const typed = document.getElementById('updToken'), keep = typed ? typed.value : '', hadFocus = typed && document.activeElement === typed;
    if (!s.enabled) {
      const why = s.offReason === 'local' ? `This is a local build (${esc(s.current)}), so it never offers or installs releases over your changes. Set PROMPTER_UPDATE_REPO to test updates.` : 'Updates are turned off (PROMPTER_UPDATE_DISABLE=1).';
      el.innerHTML = `<h4>Updates</h4><div class="note">${why}</div>`; return;
    }
    const kind = s.install ? KIND[s.install.kind] || s.install.kind : '';
    // The repository is public, so no token is needed. The token field appears only when GitHub
    // answered an anonymous check with 404/401 (private) or a rate limit, or a token is saved.
    const showToken = !!(a.token || a.needed);
    const tokenRow = a.token
      ? `<div style="display:flex;gap:8px;align-items:center"><span class="note">A token is saved.</span><button class="linkbtn" id="updTokenClear">Remove token</button></div>`
      : a.tokenStorage
        ? `<div style="display:flex;gap:8px;align-items:center"><input class="fi" id="updToken" type="password" autocomplete="off" spellcheck="false" placeholder="github_pat_... (Contents: read on ${esc(s.repo)})" style="max-width:340px"><button class="pill" id="updTokenSave">Save token</button></div>`
        : '<span class="note">No secure storage on this system for a token; use <code>gh auth login</code>.</span>';
    el.innerHTML = `<h4>Updates <span>GitHub Releases of ${esc(s.repo)}${s.repoFrom === 'env' ? ' (PROMPTER_UPDATE_REPO)' : ''}</span></h4>
      <div class="sgrid" style="margin-bottom:10px">
        <label>Version</label><div>${esc(s.current)}${kind ? ` <span class="note">${GL.dot} ${esc(kind)}</span>` : ''}</div>
        <label>Update channel</label><select class="fi" id="updChannel" style="max-width:420px">${CHANNELS.map(([v, t]) => `<option value="${v}" ${s.channel === v ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>
        <label>Check automatically</label><label style="display:flex;gap:8px;align-items:flex-start;color:var(--text)"><input type="checkbox" id="updAuto" ${s.autoCheck ? 'checked' : ''} style="margin-top:3px;accent-color:var(--accent)"><span>On launch and every hour</span></label>
        <label>Install automatically</label><label style="display:flex;gap:8px;align-items:flex-start;color:var(--text)"><input type="checkbox" id="updAutoInstall" ${s.autoInstall ? 'checked' : ''} style="margin-top:3px;accent-color:var(--accent)"><span>Download, verify and install updates in the background<br><span class="note">The new version starts the next time you open Prompter, or click Restart now. ${s.install && ['deb', 'rpm', 'mac', 'mac-dmg', 'win-other'].includes(s.install.kind) ? 'This install still asks first, because it needs your permission to replace the app.' : ''}</span></span></label>
        <label>GitHub access</label><div>${authLine(s)}</div>
        ${showToken ? `<label>GitHub token</label>${tokenRow}` : ''}
        <label>Last check</label><div class="${lc && !lc.ok ? 'note warn' : ''}">${lc ? `${esc(lc.message)} <span class="note">${GL.dot} ${esc(ago(lc.at))}${s.effectiveChannel ? ` ${GL.dot} ${esc(s.effectiveChannel)} channel` : ''}</span>` : '<span class="note">Not checked yet</span>'}</div>
      </div>
      <div class="acctrow"><div class="note">${showToken ? `${a.needed === 'rate-limited' ? 'GitHub limits anonymous checks. A token raises the limit:' : 'GitHub did not show the releases of ' + esc(s.repo) + ' without signing in (private repository?).'} Sign in with <code>gh auth login</code>, or paste a fine-grained token with Contents: read on ${esc(s.repo)}. The token is encrypted with the system keychain and only sent to api.github.com.` : 'Updates come from the public GitHub releases; no sign-in needed.'}</div><span class="sp"></span><button class="pill" id="updCheck">${icon('refresh')}${s.phase === 'checking' ? 'Checking...' : 'Check for updates'}</button></div>`;
    const again = document.getElementById('updToken');
    if (again && keep) { again.value = keep; if (hadFocus) again.focus(); }
  }

  const modal = document.getElementById('setModal');
  modal.addEventListener('change', async e => {
    try {
      if (e.target.id === 'updChannel') { update(await U.setPrefs({ channel: e.target.value })); toast('Update channel saved'); }
      else if (e.target.id === 'updAutoInstall') { update(await U.setPrefs({ autoInstall: e.target.checked })); toast(e.target.checked ? 'Updates install automatically' : 'Updates wait for your click'); }
      else if (e.target.id === 'updAuto') { update(await U.setPrefs({ autoCheck: e.target.checked })); toast(e.target.checked ? 'Prompter checks for updates automatically' : 'Automatic update checks are off'); }
    } catch (err) { toast(err.message || String(err)); }
  });
  modal.addEventListener('click', async e => {
    try {
      if (e.target.closest('#updCheck')) await manualCheck();
      else if (e.target.closest('#updTokenSave')) {
        const inp = document.getElementById('updToken');
        const t = inp ? inp.value.trim() : '';
        if (!t) return;
        if (inp) inp.value = '';
        const s = await U.setToken(t);
        update(s); toast('Token saved'); reportCheck(s);
      } else if (e.target.closest('#updTokenClear')) { update(await U.clearToken()); toast('Token removed'); }
    } catch (err) { toast(err.message || String(err), { ms: 6000 }); }
  });

  function reportCheck(s) {
    const lc = s && s.lastCheck;
    if (!lc) return;
    if (!lc.ok) toast(lc.message, { ms: 7000 });
    else if (s.phase !== 'available') toast(`Prompter ${s.current} is up to date`);
  }

  async function manualCheck() {
    if (st) { st.phase = 'checking'; renderSection(); }
    const s = await U.check();
    update(s);
    reportCheck(s);
  }

  function update(s) { if (!s) return; st = s; renderBanner(); renderSection(); }

  U.onState(update);
  if (BRIDGE.onCommand) BRIDGE.onCommand(name => { if (name === 'check-updates') manualCheck().catch(err => toast(err.message || String(err))); });
  window.renderUpdatesSection = () => { renderSection(); U.state().then(update, () => {}); };
  U.state().then(update, () => {});
})();
