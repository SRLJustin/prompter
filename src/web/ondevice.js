// The on-device model in the window (src/server/ondevice): the offer on first start and the
// download's progress (a card in the sidebar), its section in Settings, the suggested next
// message for a reply whose provider gave none, and completion at the caret in Code view.
// Uses app.js globals ($, esc, toast, S, CFG, getJSON, postJSON, setSuggestion).
'use strict';

(() => {
  if (window.SPLIT) { window.OnDeviceUI = { html: () => '', afterRender() {}, afterReply() {}, attachEditor() {} }; return; } // a split view's second chat: the main window's does it
  let st = null, timer = null;
  const mb = n => (n >= 1e9 ? `${(n / 1e9).toFixed(1).replace(/\.0$/, '')} GB` : `${Math.round(n / 1e6)} MB`);
  const pct = s => (s.total ? Math.min(100, Math.round(100 * s.done / s.total)) : 0);
  const ready = use => !!(st && st.state === 'ready' && (!use || st.uses[use]));
  // Which model: a button with the chosen one's name that opens the list of the choices, and
  // under it what the chosen one takes. The same figures are on each row of the list.
  const chosen = s => (s.models || []).find(m => m.selected) || null;
  const mem = (s, m) => `${mb(m.memoryBytes)} ${s.gpu ? 'GPU' : 'RAM'}`;
  const specs = (s, m) => `<span class="odspecs"><span><b>${mb(m.memoryBytes)}</b> ${s.gpu ? 'GPU' : 'RAM'}</span><span><b>${mb(m.downloadBytes)}</b> download</span><span><b>${mb(m.unpackedBytes)}</b> unpacked</span>${m.code ? '' : '<span>No code completion</span>'}</span>`;
  const picker = s => { const m = chosen(s); return m && s.models.length > 1 ? `<button type="button" class="odpick" data-odpick aria-haspopup="menu" title="Choose the model"><span class="t">${esc(m.name)}</span><svg class="i" viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg></button>${specs(s, m)}` : m ? specs(s, m) : ''; };
  document.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('[data-odpick]'); if (!b || !st || typeof CM === 'undefined') return;
    const q = b.getBoundingClientRect();
    const row = m => ({
      id: m.id, type: 'radio', checked: !!m.selected, label: m.name + (m.note ? ` - ${m.note}` : ''), sub: `${mem(st, m)}, ${mb(m.downloadBytes)} download, ${mb(m.unpackedBytes)} unpacked`,
      run: () => change({ model: m.id }).then(() => setTimeout(refresh, 600)),
    });
    const coders = st.models.filter(m => m.code), general = st.models.filter(m => !m.code);
    CM.open({ target: b, x: q.left, y: q.bottom + 4, anchor: b, invoker: b, source: 'button', items: [
      ...(general.length ? [{ type: 'header', label: 'Names, replies and code' }] : []), ...coders.map(row),
      ...(general.length ? [CM.sep(), { type: 'header', label: 'Names and replies only' }, ...general.map(row)] : []),
    ] });
  });

  // ---------- the sidebar card: the offer, then the download ----------
  const card = document.createElement('div');
  card.id = 'odCard'; card.className = 'sidecard';
  card.setAttribute('role', 'status'); card.setAttribute('aria-live', 'polite');
  const foot = document.getElementById('sidefoot');
  if (foot && foot.parentNode) foot.parentNode.insertBefore(card, foot); else document.body.appendChild(card);
  function renderCard() {
    const s = st; let html = '';
    const box = (title, aside, bar, body) => `<div class="ut"><b>${title}</b>${aside ? `<small>${aside}</small>` : ''}</div>${bar == null ? '' : `<div class="ubar"><i style="width:${bar}%"></i></div>`}<div class="ub">${body}</div>`;
    if (s && s.supported) {
      if (s.state === 'installing') html = box(s.step === 'start' ? 'Starting the model' : 'Downloading the model', s.step === 'start' ? '' : pct(s) + '%', s.step === 'start' ? 100 : pct(s), '<span class="uhint">Runs on this computer</span><button class="linkbtn" data-od="off">Cancel</button>');
      else if (s.state === 'error') html = box('On-device model failed', '', null, `<span class="uhint">${esc(s.error || '')}</span><button class="pill" data-od="on">Retry</button><button class="linkbtn" data-od="off">Dismiss</button>`);
      else if (!s.enabled && !s.asked) html = box('On-device model', '', null, `<span class="uhint">Names chats, suggests replies, completes code.</span>${picker(s)}<button class="pill od-go" data-od="on">Turn on</button><button class="linkbtn" data-od="later">Not now</button>`);
    }
    card.innerHTML = html; card.classList.toggle('on', !!html);
  }
  card.addEventListener('click', e => {
    const b = e.target.closest('[data-od]'); if (!b) return;
    if (b.dataset.od === 'on') change({ enabled: true });
    else if (b.dataset.od === 'off') change({ enabled: false });
    else change({ asked: true });
  });

  // ---------- Settings ----------
  const check = (id, on, text, off) => `<label style="display:inline-flex;gap:6px;align-items:center;color:var(--text);margin-right:14px"><input type="checkbox" data-odset="${id}" ${on ? 'checked' : ''} ${off ? 'disabled' : ''} style="accent-color:var(--accent)">${text}</label>`;
  function stateLine(s) {
    if (!s.supported) return 'Not available for this kind of computer.';
    if (s.state === 'installing') return s.step === 'start' ? 'Starting...' : `Downloading ${pct(s)}%`;
    if (s.state === 'error') return 'Failed: ' + (s.error || 'unknown error');
    if (s.state === 'ready') return s.loaded ? 'Ready, in memory now.' : 'Ready. Loaded only while in use.';
    return s.installed ? 'Off.' : `Off. ${mb(s.downloadBytes)} download.`;
  }
  function inner() {
    const s = st;
    if (!s) return '<h4>On-device model</h4><div class="note">Loading...</div>';
    return `<h4>On-device model</h4>
      <div class="sgrid" style="margin-bottom:10px"><label>Small model</label><label style="display:flex;gap:8px;align-items:flex-start;color:var(--text)"><input type="checkbox" data-odset="enabled" ${s.enabled ? 'checked' : ''} ${s.supported ? '' : 'disabled'} style="margin-top:3px;accent-color:var(--accent)"><span>Run a small model on this computer<br><span class="note">${esc(stateLine(s))}</span></span></label>
        ${(s.models || []).length > 1 ? `<label>Model</label><div class="odset">${picker(s)}${s.enabled ? '<span class="note">Choosing another downloads it and deletes this one.</span>' : ''}</div>` : ''}
        <label>Use it for</label><div>${check('names', s.uses.names, 'Session names', !s.enabled)}${check('replies', s.uses.replies, 'Suggested replies', !s.enabled)}${check('code', s.uses.code && s.model.code, 'Code completion', !s.enabled || !s.model.code)}<br><span class="note">Replies: where the provider suggests none. Code: in Code view, Tab to accept.</span></div></div>
      <div class="acctrow"><div class="note">${esc(s.model.name)} (${esc(s.model.license)}) on ${esc(s.runtime.name)}. Nothing leaves this computer.</div>${s.installed || s.state === 'installing' ? '<button class="pill" data-odset="remove">Delete files</button>' : ''}</div>`;
  }
  const html = () => `<section id="odSection">${inner()}</section>`;
  function renderSection() { const el = $('#odSection'); if (el) el.innerHTML = inner(); }
  document.addEventListener('change', e => {
    const k = e.target && e.target.dataset && e.target.dataset.odset;
    if (k && k !== 'remove' && e.target.closest('#odSection')) change({ [k]: e.target.checked });
  });
  document.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('#odSection [data-odset="remove"]');
    if (b) change({ remove: true });
  });

  // ---------- state ----------
  function show(s) {
    const was = st && st.state;
    st = s; renderCard(); renderSection();
    if (was === 'installing' && s.state === 'ready') toast('On-device model ready');
    clearTimeout(timer);
    if (s.state === 'installing') timer = setTimeout(refresh, 1000);
  }
  async function refresh() { try { show(await getJSON('/api/ondevice')); } catch {} }
  async function change(b) { try { show(await postJSON('/api/ondevice', b)); } catch (e) { toast(e.message || String(e)); refresh(); } }

  // ---------- the suggested next message ----------
  // The provider's own suggestion is the one used where it gives one (it has read the whole chat);
  // the on-device model is the fallback. Asked the moment the reply is complete (`afterResult`:
  // its run may still be open; the back end answers nothing while the provider's may still come),
  // when the turn ends without one, and when an idle chat is opened, so Tab has something in every chat.
  async function afterReply(sid, { afterResult = false } = {}) {
    if (!sid || !ready('replies') || CFG.promptSuggestions === false || S.current !== sid || S.suggest) return;
    let r; try { r = await postJSON(`/api/session/${sid}/suggest`, afterResult ? { afterResult: true } : {}); } catch { return; }
    if (r && r.text && S.current === sid && !S.suggest && (afterResult ? S.afterResult : !S.runId) && !$('#input').value) setSuggestion(r.text);
  }

  // ---------- Code view ----------
  // Offered where a line ends (or only closing brackets follow), a moment after the last key.
  function attachEditor(M) {
    if (!M || !M.languages.registerInlineCompletionsProvider) return;
    const none = { items: [] };
    M.languages.registerInlineCompletionsProvider('*', {
      async provideInlineCompletions(model, position, _ctx, token) {
        if (!ready('code')) return none;
        const rest = model.getLineContent(position.lineNumber).slice(position.column - 1);
        if (/[^\s)\]}>'"`;,]/.test(rest)) return none;
        await new Promise(r => setTimeout(r, 220));
        if (token.isCancellationRequested) return none;
        // Only the text around the caret is read, not the whole file.
        const at = model.getOffsetAt(position), a = model.getPositionAt(Math.max(0, at - 4000)), b = model.getPositionAt(at + 1000);
        const prefix = model.getValueInRange(new M.Range(a.lineNumber, a.column, position.lineNumber, position.column));
        const suffix = model.getValueInRange(new M.Range(position.lineNumber, position.column, b.lineNumber, b.column));
        if (!prefix.trim()) return none;
        let r; try { r = await postJSON('/api/ondevice/complete', { prefix, suffix }); } catch { return none; }
        if (token.isCancellationRequested || !r || !r.text) return none;
        return { items: [{ insertText: r.text, range: new M.Range(position.lineNumber, position.column, position.lineNumber, position.column) }] };
      },
      freeInlineCompletions() {}, disposeInlineCompletions() {},
    });
  }

  window.OnDeviceUI = { html, afterRender: refresh, afterReply, attachEditor, ready, state: () => st };
  refresh();
})();
