'use strict';
// Dictation is local to the composer that started it. Both halves of a split share the model.
(() => {
  const api = window.prompter?.dictation;
  const mic = $('#dictateBtn'), input = $('#input'), modal = $('#dictationModal'), bar = $('#dictationBar');
  const shortcut = (window.prompter?.platform === 'darwin' ? 'Cmd' : 'Ctrl') + '+Shift+M';
  const errorText = e => e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const size = m => Math.round(m.size / 1e6) + ' MB';
  const label = m => 'Whisper ' + m.name;
  const hint = { tiny: 'Fastest, least memory', base: 'Balanced speed and accuracy', small: 'More accurate, slower' };
  let active = null;

  function settings() {
    const summary = $('#dictationModel'), button = $('#dictationSettings');
    if (!button) return;
    button.onclick = () => openPicker(button);
    api('status').then(s => {
      const model = s.models.find(m => m.id === s.model);
      summary.textContent = model ? label(model) + ' on this computer' : 'Choose a local Whisper model to type by voice.';
      button.textContent = model ? 'Manage models' : 'Choose model';
    }).catch(e => { summary.textContent = errorText(e); });
  }

  const choices = $('#dictationChoices'), select = $('#dictationSelect'), remove = $('#dictationRemove');
  const note = $('#dictationNote'), close = $('#dictationClose'), progress = $('#dictationProgress');
  let previous, state, choice, pending = false;
  function renderPicker() {
    const m = state.models.find(x => x.id === choice);
    choices.innerHTML = state.models.map(x => `<label>
      <input type="radio" name="whisper" value="${x.id}" ${choice === x.id ? 'checked' : ''} ${pending ? 'disabled' : ''}>
      <span><b>${label(x)}</b>${x.id === 'base' ? ' <small>Recommended</small>' : ''}<br><span class="note">${hint[x.id]}</span></span>
      <span class="sp"></span><span class="note">${x.id === state.model ? 'In use' : x.installed ? 'Installed' : size(x)}</span></label>`).join('');
    remove.hidden = !m.installed || pending;
    select.disabled = pending || !state.available;
    select.textContent = pending ? 'Downloading...' : m.id === state.model ? 'Done' : m.installed ? 'Use model' : 'Download ' + size(m);
    close.textContent = pending ? 'Cancel download' : 'Cancel';
    note.textContent = state.available ? '' : 'Speech recognition is unavailable in this build.';
    progress.hidden = !pending;
  }
  choices.onchange = e => {
    choice = e.target.value;
    renderPicker();
    choices.querySelector(':checked').focus();
  };
  async function openPicker(from, current) {
    if (SPLIT) return parent.Dictation.openPicker(from, current);
    if (active || $('#splitFrame')?.contentWindow.Dictation?.busy()) return toast('Finish dictation before changing models.');
    try {
      state = current || await api('status');
      if (state.download) return toast('A dictation model is already downloading.');
      previous = from;
      choice = state.model || 'base';
      renderPicker();
      modal.classList.add('on');
      choices.querySelector(':checked').focus();
    } catch (e) { toast(errorText(e)); }
  }
  function dismiss() {
    if (pending) {
      api('cancel', choice).catch(e => { note.textContent = errorText(e); });
      return;
    }
    modal.classList.remove('on');
    previous?.focus({ preventScroll: true });
  }
  close.onclick = dismiss;
  // Handle the backdrop before app.js's general modal handler, including while downloading.
  modal.addEventListener('click', e => { if (e.target === modal) { e.stopImmediatePropagation(); dismiss(); } }, true);
  remove.onclick = async () => {
    const m = state.models.find(x => x.id === choice);
    if (!await confirmDialog({ title: 'Delete ' + label(m) + '?', body: 'You can download it again later.', danger: true, ok: 'Delete' })) return;
    try {
      state = await api('remove', choice);
      renderPicker(); settings(); select.focus();
    } catch (e) { note.textContent = errorText(e); }
  };
  select.onclick = async () => {
    if (choice === state.model) return dismiss();
    const m = state.models.find(x => x.id === choice);
    pending = !m.installed;
    progress.max = m.size;
    progress.value = 0;
    renderPicker();
    close.focus();
    const timer = pending && setInterval(async () => {
      try {
        const { download } = await api('status');
        if (!download || !pending || download.model !== choice) return;
        progress.value = download.done;
        note.textContent = 'Downloading ' + label(m) + ' (' + Math.floor(100 * download.done / m.size) + '%)';
      } catch {}
    }, 350);
    try {
      state = await api('select', choice);
      pending = false;
      if (state.model !== choice) {
        renderPicker();
        note.textContent = 'Download cancelled.';
        select.focus();
        return;
      }
      dismiss(); settings();
      toast(label(m) + ' is ready. Click the microphone to dictate.');
    } catch (e) {
      pending = false;
      renderPicker();
      note.textContent = errorText(e);
      select.focus();
    } finally { clearInterval(timer); }
  };

  function show(status = '') {
    bar.hidden = !active;
    $('#dictationState').textContent = status;
    const listening = !!active?.listening;
    $('#dictationDone').hidden = !listening;
    bar.querySelector('canvas').hidden = !listening;
    $('#dictationTime').textContent = listening ? '0:00' : '';
    mic.classList.toggle('listening', listening);
    mic.disabled = !!active && !listening;
    const action = (listening ? 'Finish dictation' : 'Dictate') + ' (' + shortcut + ')';
    mic.title = active ? action : action + '. Right-click to change the dictation model.';
    mic.setAttribute('aria-label', action);
    validateSend();
  }
  function release(a) {
    clearInterval(a.timer);
    clearTimeout(a.limit);
    a.stream?.getTracks().forEach(t => t.stop());
    a.node?.port.close();
    a.context?.close().catch(() => {});
    a.context = null;
  }

  // Previews don't fire input events (draft saving, @ search, attachments). Restore
  // the selection before the one undoable insertion, or just restore it on Escape.
  function restore(a) {
    if (a.rendered == null || input.value !== a.rendered) return;
    const { value, start, end, scroll } = a.original;
    input.value = value;
    input.setSelectionRange(start, end);
    autosize();
    input.scrollTop = scroll;
  }
  function cancel() {
    const a = active;
    if (!a) return;
    active = null;
    a.live?.cancel();
    release(a);
    if (a.requested) api('cancel', a.id).catch(() => {});
    restore(a);
    show();
  }
  function fail(a, e) {
    if (active !== a) return;
    // A disconnected microphone or a failed later pass shouldn't cost the
    // user the text they can already see. Only explicit cancellation discards it.
    if (a.lastText) display(a, a.lastText, true);
    else cancel();
    toast(e.name === 'NotAllowedError' ? 'Allow microphone access for Prompter in system settings.' :
      e.name === 'NotFoundError' ? 'No microphone found.' : errorText(e));
  }

  function display(a, text, final) {
    if (active !== a) return;
    if (a.key !== draftKey()) return cancel();
    if (!text) return fail(a, new Error('No speech detected. Try again.'));
    if (!a.original) {
      a.original = { value: input.value, start: input.selectionStart, end: input.selectionEnd, scroll: input.scrollTop };
    } else if (input.value !== a.rendered) return cancel(); // a different draft was put in the box
    const { value, start, end } = a.original;
    const left = /\S$/.test(value.slice(0, start)) && !/^[.,!?;:]/.test(text) ? ' ' : '';
    const right = /^[^\s.,!?;:]/.test(value.slice(end)) ? ' ' : '';
    const insert = left + text + right;
    if (final) {
      cancel();
      input.focus(); input.setSelectionRange(start, end);
      if (!document.execCommand('insertText', false, insert)) setInput(input, value.slice(0, start) + insert + value.slice(end), start + insert.length);
      return;
    }
    a.lastText = text;
    a.rendered = value.slice(0, start) + insert + value.slice(end);
    input.value = a.rendered;
    input.setSelectionRange(start + insert.length, start + insert.length);
    autosize();
    if (end === value.length) input.scrollTop = input.scrollHeight;
  }
  // Once the user edits the visible transcript, their version wins over any
  // outstanding recognition. Keep the edited text and stop listening.
  input.addEventListener('input', () => {
    if (active?.rendered != null && input.value !== active.rendered) cancel();
  }, true);

  async function listen(a) {
    a.stream.getAudioTracks()[0].onended = () => fail(a, new Error('Microphone disconnected.'));
    const ctx = a.context = new AudioContext({ sampleRate: 16000 }), analyser = ctx.createAnalyser();
    await ctx.audioWorklet.addModule('/dictation-audio.js');
    if (active !== a) return;
    const node = a.node = new AudioWorkletNode(ctx, 'dictation-audio', { channelCount: 1, channelCountMode: 'explicit', numberOfOutputs: 0 });
    a.live = createDictationStream({
      recognize(pcm, final) {
        a.requested = true;
        return api(final ? 'transcribe' : 'preview', a.id, pcm);
      },
      preview: text => display(a, text, false),
      complete: text => display(a, text, true),
      fail: e => fail(a, e),
    });
    node.onprocessorerror = () => fail(a, new Error('Microphone capture failed.'));
    node.port.onmessage = ({ data }) => {
      if (active !== a) return;
      if (data) a.live.push(data);
      else { release(a); a.live.finish(); }
    };
    ctx.createMediaStreamSource(a.stream).connect(analyser).connect(node);
    const canvas = bar.querySelector('canvas'), pen = canvas.getContext('2d');
    const wave = new Uint8Array(analyser.fftSize);
    pen.strokeStyle = getComputedStyle(canvas).color;
    pen.lineWidth = 2;
    a.listening = true;
    const began = Date.now();
    show('Listening');
    input.focus();
    a.timer = setInterval(() => {
      // Minimizing hides the page, but the same chat still owns the microphone.
      // Only suspend the meter. The worklet and recording limit keep running.
      if (document.hidden) return;
      if (!input.getClientRects().length) return cancel();
      const sec = Math.floor((Date.now() - began) / 1000);
      $('#dictationTime').textContent = Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
      analyser.getByteTimeDomainData(wave);
      pen.clearRect(0, 0, canvas.width, canvas.height);
      pen.beginPath();
      for (let x = 0; x < canvas.width; x++) pen.lineTo(x, 14 + (wave[x * 4] - 128) * 0.5);
      pen.stroke();
    }, 80);
    a.limit = setTimeout(finish, 300000);
  }
  function finish() {
    const a = active;
    if (!a?.listening) return;
    a.listening = false;
    clearInterval(a.timer);
    clearTimeout(a.limit);
    show('Finishing...');
    a.node.port.postMessage('flush');
    a.stream.getTracks().forEach(t => t.stop());
  }
  async function toggle() {
    if (active) return finish();
    if (document.hidden || !input.getClientRects().length) return;
    const other = SPLIT ? parent : $('#splitFrame')?.contentWindow;
    if (other?.Dictation?.busy()) return toast('Finish dictation in the other chat first.');
    const a = active = { id: crypto.randomUUID(), key: draftKey() };
    show('Preparing...');
    try {
      const s = await api('status');
      if (active !== a) return;
      if (s.download) { cancel(); return toast('Wait for the dictation download to finish.'); }
      if (!s.model || !s.available) { cancel(); return openPicker(input, s); }
      show('Waiting for microphone...');
      a.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false });
      if (active !== a) return release(a);
      if (!document.hidden && !input.getClientRects().length) return cancel();
      await listen(a);
    } catch (e) { fail(a, e); }
  }
  mic.onclick = toggle;
  mic.addEventListener('contextmenu', e => {
    if (e.shiftKey && e.button === 2) return; // preserve Shift+right-click for Inspect
    e.preventDefault();
    e.stopPropagation();
    closeMenus();
    openPicker(mic);
  });
  $('#dictationDone').onclick = finish;
  $('#dictationCancel').onclick = cancel;
  window.addEventListener('pagehide', cancel);
  window.addEventListener('keydown', e => {
    if (modal.classList.contains('on') && !$('#confirmModal').classList.contains('on')) {
      if (e.key === 'Tab') {
        const items = [...modal.querySelectorAll('input:checked:not(:disabled), button:not([hidden]):not(:disabled)')];
        const next = items.indexOf(document.activeElement) + (e.shiftKey ? -1 : 1);
        e.preventDefault(); items[(next + items.length) % items.length].focus();
      }
      if (e.key !== 'Escape') return;
      e.preventDefault(); e.stopImmediatePropagation(); dismiss(); return;
    }
    if ($('.modal.on')) return;
    if (e.key === 'Escape' && active) {
      e.preventDefault(); e.stopImmediatePropagation(); cancel();
    } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'm' && (active || e.target === input || e.target === mic)) {
      e.preventDefault(); e.stopImmediatePropagation(); if (!e.repeat) toggle();
    }
  }, true);
  // saveDraft runs before restoreDraft cancels us on a chat switch.
  const draft = () => active?.rendered === input.value ? active.original : null;
  window.Dictation = { busy: () => !!active, cancel, openPicker, settings, draft };
  show();
})();
