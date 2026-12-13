// Context menus for the sidebar: sessions (single and bulk), group headers, "show more", the
// empty list and brand row, the Chat/Terminal toggle, plan usage and the account row.
// Also the session list's keyboard model (roving focus, Enter/F2/Delete and the menu shortcuts).
'use strict';

(() => {
  const sess = id => S.sessions.find(z => z.id === id);
  const chatRun = s => !!(s && s.running && !String(s.running).startsWith('term:'));
  const realFolder = c => !!c && !isScratch(c);
  const trashPath = () => (APP ? APP.paths.trash : 'trash');
  const caps = () => PROV().capabilities || {};

  // ---------------------------------------------------------------- session actions (with Undo)
  // Favourites (the top group; stored as "pins") and pins (top of a chat's own folder: "tops").
  // Each records what it changed in the undo history (did, app.js): Ctrl+Z, Ctrl+Y. The *Raw ones do not.
  const differs = (ids, k, on) => ids.filter(id => { const s = sess(id); return s && !!s[k] !== on; });
  async function pinRaw(ids, on) {
    await postJSON('/api/sessions/bulk', { action: on ? 'pin' : 'unpin', ids });
    for (const id of ids) { const s = sess(id); if (s) { s.pinned = on; if (on) { s.pinnedAt = Date.now(); orderFirst('__pinned', id); } } }
    renderList();
  }
  async function setPin(ids, on) {
    ids = differs(ids, 'pinned', on); if (!ids.length) return null;
    await pinRaw(ids, on);
    return did(on ? 'Added to favourites' : 'Removed from favourites', () => pinRaw(ids, !on), () => pinRaw(ids, on));
  }
  async function topRaw(ids, on) {
    await postJSON('/api/sessions/bulk', { action: on ? 'top' : 'untop', ids });
    for (const id of ids) { const s = sess(id); if (s) { s.top = on; if (on) { s.topAt = Date.now(); orderFirst(folderKey(s), id); } } }
    renderList();
  }
  async function setTop(ids, on) {
    ids = differs(ids, 'top', on); if (!ids.length) return null;
    await topRaw(ids, on);
    return did(on ? 'Pinned' : 'Unpinned', () => topRaw(ids, !on), () => topRaw(ids, on));
  }
  async function archiveRaw(ids, on) {
    await postJSON('/api/sessions/bulk', { action: on ? 'archive' : 'unarchive', ids });
    for (const id of ids) { const s = sess(id); if (s) { s.archived = on; if (on) s.pinned = false; } }
    renderList();
  }
  async function setArchived(ids, on) {
    ids = differs(ids, 'archived', on); if (!ids.length) return;
    const pinned = ids.filter(id => sess(id).pinned); // archiving takes a chat out of the favourites
    await archiveRaw(ids, on);
    const label = (on ? 'Archived' : 'Unarchived') + (ids.length > 1 ? ` ${ids.length} sessions` : '');
    toast(label, { act: did(label, async () => { await archiveRaw(ids, !on); if (on && pinned.length) await pinRaw(pinned, true); }, () => archiveRaw(ids, on)) });
  }
  async function trashRaw(ids) {
    const r = await postJSON('/api/sessions/bulk', { action: 'trash', ids });
    const done = r.results.filter(x => x.ok).map(x => x.id);
    const failed = r.results.filter(x => x.error);
    S.sessions = S.sessions.filter(z => !done.includes(z.id));
    if (done.includes(S.current)) newSession();
    renderList();
    if (failed.length && !done.length) throw new Error(failed[0].error);
    return done;
  }
  async function trash(ids) {
    const done = await trashRaw(ids);
    const label = done.length > 1 ? `Moved ${done.length} sessions to trash` : 'Moved to trash';
    toast(label, caps().restore ? { act: did(label,
      async () => { await postJSON('/api/sessions/bulk', { action: 'restore', ids: done }); await loadSessions(); },
      () => trashRaw(done)) } : {});
  }
  function markInactive(ids) {
    const set = on => ids.forEach(id => setInactive(id, on));
    set(true);
    toast('Marked inactive', { act: did('Marked inactive', () => set(false), () => set(true)) });
  }
  // Read and unread marks of `ids`, as they are now; fn changes them.
  const seenNow = ids => ({ ids, unread: ids.filter(id => CFG.unread.includes(id)), seen: ids.map(id => CFG.lastSeen[id]) });
  function seenPut(m) {
    CFG.unread = [...CFG.unread.filter(x => !m.ids.includes(x)), ...m.unread];
    m.ids.forEach((id, i) => { if (m.seen[i] == null) delete CFG.lastSeen[id]; else CFG.lastSeen[id] = m.seen[i]; });
    saveCfg(); renderList();
  }
  function seenMark(label, ids, fn) {
    const before = seenNow(ids);
    fn(); saveCfg(); renderList();
    const after = seenNow(ids);
    did(label, () => seenPut(before), () => seenPut(after));
  }
  const setUnread = ids => { CFG.unread = [...new Set([...CFG.unread, ...ids.filter(i => i !== S.current)])]; };
  function trashConfirm(ids) {
    const one = ids.length === 1 ? sess(ids[0]) : null;
    return {
      title: one ? `Delete "${CMA.short(one.title, 60)}"?` : `Delete ${ids.length} sessions?`,
      body: `The transcript${ids.length > 1 ? 's move' : ' moves'} to Prompter's trash folder (${trashPath()}), so ${ids.length > 1 ? 'they disappear' : 'it disappears'} from ${PROV().displayName} and other apps. Undo right after, or move the file back later.`,
      ok: 'Delete', danger: true,
    };
  }
  function toggleUnread(s) {
    if (isUnread(s)) seenMark('Marked as read', [s.id], () => markSeen(s.id)); else seenMark('Marked as unread', [s.id], () => setUnread([s.id]));
  }
  async function revealTranscript(id) {
    const { path } = await getJSON(`/api/session/${id}/file`);
    await window.prompter.shell.showItemInFolder(path);
  }

  // ---------------------------------------------------------------- S1 session item
  function sessionItems(s) {
    const isCur = s.id === S.current, running = chatRun(s), unread = isUnread(s);
    const termBusyHint = running ? 'Replying in chat' : '';
    // Sections: open it; where it sits in the list; the chat itself; its folder and copies; delete.
    return [
      { type: 'header', label: CMA.short(s.title, 40), sub: s.cwd ? tilde(s.cwd) : '' },
      { id: 'open', label: 'Open', icon: 'open', accel: 'Enter', visible: !isCur, run: () => openChat(s.id) },
      { id: 'beside', label: 'Open to the side', icon: 'open', visible: !Split.visible(), run: () => Split.create(s.id) },
      { id: 'terminal', label: 'Open in terminal', icon: 'terminal', visible: caps().terminal !== false, enabled: !running, hint: termBusyHint, run: async () => { await openSession(s.id); openTerminal(); } },
      { id: 'stop', label: 'Stop reply', icon: 'dot', visible: running, run: () => { postJSON('/api/stop/' + s.running).catch(() => {}); toast('Stopping...'); } },
      CM.sep(),
      { id: 'fav', label: s.pinned ? 'Remove from favourites' : 'Add to favourites', icon: 'star', visible: !s.archived, run: () => setPin([s.id], !s.pinned) },
      { id: 'pin', label: s.top ? 'Unpin' : 'Pin to top of folder', icon: 'pin', accel: 'Mod+Shift+P', visible: !s.archived && !s.pinned, run: () => setTop([s.id], !s.top) },
      { id: 'idle', label: 'Mark inactive', icon: 'sleep', visible: !s.running && groupKeyOf(s) === '__active', run: () => markInactive([s.id]) },
      { id: 'unread', label: unread ? 'Mark as read' : 'Mark as unread', icon: 'dot', accel: 'Mod+Shift+U', visible: !isCur, run: () => toggleUnread(s) },
      { id: 'archive', label: s.archived ? 'Unarchive' : 'Archive', icon: 'archive', accel: 'Mod+Shift+A', run: () => setArchived([s.id], !s.archived) },
      CM.sep(),
      { id: 'rename', label: 'Rename...', icon: 'rename', accel: 'F2', run: () => { S.renaming = s.id; renderList(); } },
      { id: 'fork', label: 'Fork session', icon: 'plus', visible: !!caps().fork, enabled: !s.running, hint: 'Session is busy', run: () => CMA.fork(s.id, null) },
      { id: 'export', label: 'Export transcript', icon: 'file', visible: !!caps().export, submenu: [
        { id: 'md', label: 'Markdown (.md)...', run: () => CMA.exportSession(s.id, 'md') },
        { id: 'jsonl', label: 'JSON lines (.jsonl, raw)...', run: () => CMA.exportSession(s.id, 'jsonl') },
      ] },
      CM.sep(),
      { id: 'folder', label: 'Folder', icon: 'folder', visible: realFolder(s.cwd), submenu: [
        { id: 'newhere', label: 'New session here', icon: 'plus', run: () => newChat(s.cwd) },
        { id: 'openfolder', label: 'Open folder', icon: 'folder', run: () => postJSON(`/api/session/${s.id}/open-folder`) },
        { id: 'path', label: 'Copy folder path', icon: 'copy', run: () => copyText(s.cwd, 'path') },
      ] },
      { id: 'copy', label: 'Copy', icon: 'copy', submenu: [
        { id: 'title', label: 'Title', run: () => copyText(s.title, 'title') },
        { id: 'id', label: 'Session ID', run: () => copyText(s.id, 'session ID') },
        { id: 'resume', label: 'Resume command', visible: !!resumeCommand(s.cwd, s.id, s.provider), run: () => copyText(resumeCommand(s.cwd, s.id, s.provider), 'resume command') },
        { id: 'path', label: 'Folder path', visible: !!s.cwd && !realFolder(s.cwd), run: () => copyText(s.cwd, 'path') },
        { id: 'tpath', label: 'Transcript path', electronOnly: true, run: async () => copyText((await getJSON(`/api/session/${s.id}/file`)).path, 'path') },
      ] },
      { id: 'showfile', label: 'Show transcript file', icon: 'file', electronOnly: true, run: () => revealTranscript(s.id) },
      CM.sep(),
      { id: 'trash', label: 'Delete...', icon: 'trash', accel: 'Delete', danger: true, visible: caps().trash !== false, enabled: !s.running, hint: 'Session is busy', confirm: trashConfirm([s.id]), run: () => trash([s.id]) },
    ];
  }
  function bulkItems(ids) {
    const list = ids.map(sess).filter(Boolean);
    const any = f => list.some(f);
    // What one session's menu offers, for all of them: an item shows when it applies to at least one.
    const idle = list.filter(s => !s.running && groupKeyOf(s) === '__active').map(s => s.id), busy = list.filter(chatRun);
    return [
      { type: 'header', label: `${list.length} sessions` },
      { id: 'stop', label: busy.length > 1 ? 'Stop replies' : 'Stop reply', icon: 'dot', visible: busy.length > 0, run: () => { busy.forEach(s => postJSON('/api/stop/' + s.running).catch(() => {})); toast('Stopping...'); } },
      CM.sep(),
      { id: 'fav', label: 'Add to favourites', icon: 'star', visible: any(s => !s.pinned && !s.archived), run: () => setPin(ids, true) },
      { id: 'unfav', label: 'Remove from favourites', icon: 'star', visible: any(s => s.pinned), run: () => setPin(ids, false) },
      { id: 'pin', label: 'Pin to top of folder', icon: 'pin', visible: any(s => !s.top && !s.pinned && !s.archived), run: () => setTop(ids, true) },
      { id: 'unpin', label: 'Unpin', icon: 'pin', visible: any(s => s.top), run: () => setTop(ids, false) },
      { id: 'idle', label: 'Mark inactive', icon: 'sleep', visible: idle.length > 0, run: () => markInactive(idle) },
      { id: 'read', label: 'Mark as read', icon: 'dot', visible: any(isUnread), run: () => seenMark('Marked as read', ids, () => ids.forEach(markSeen)) },
      { id: 'unread', label: 'Mark as unread', icon: 'dot', run: () => seenMark('Marked as unread', ids, () => setUnread(ids)) },
      { id: 'archive', label: 'Archive', icon: 'archive', visible: any(s => !s.archived), run: () => setArchived(ids, true) },
      { id: 'unarchive', label: 'Unarchive', icon: 'archive', visible: any(s => s.archived), run: () => setArchived(ids, false) },
      CM.sep(),
      { id: 'copy', label: 'Copy', icon: 'copy', submenu: [
        { id: 'title', label: 'Titles', run: () => copyText(list.map(s => s.title).join('\n'), 'titles') },
        { id: 'id', label: 'Session IDs', run: () => copyText(list.map(s => s.id).join('\n'), 'session IDs') },
        { id: 'path', label: 'Folder paths', visible: any(s => !!s.cwd), run: () => copyText([...new Set(list.map(s => s.cwd).filter(Boolean))].join('\n'), 'paths') },
      ] },
      CM.sep(),
      { id: 'clear', label: 'Clear selection', run: () => clearBulk() },
      { id: 'trash', label: `Delete ${list.length}...`, icon: 'trash', danger: true, enabled: !any(s => s.running), hint: 'A session is busy', confirm: trashConfirm(ids), run: async () => { await trash(ids); clearBulk(); } },
    ];
  }
  CM.register('session', {
    priority: 60,
    match: t => t.closest('#list .item[data-id]'),
    label: el => 'Session actions: ' + (sess(el.dataset.id)?.title || ''),
    build: ctx => {
      const id = ctx.el.dataset.id, s = sess(id);
      if (!s) return [];
      if (S.bulk && S.bulk.size > 1 && S.bulk.has(id)) return bulkItems([...S.bulk]);
      return sessionItems(s);
    },
  });

  // ---------------------------------------------------------------- S2-S4 group headers, S5 show more
  const groupSessions = key => $$(`#list .group[data-key="${CSS.escape(key)}"] .item`).map(x => sess(x.dataset.id)).filter(Boolean);
  const allGroupSessions = key => {
    if (key === '__pinned') return S.sessions.filter(s => s.pinned && !s.archived);
    if (key === '__archived') return S.sessions.filter(s => s.archived);
    return S.sessions.filter(s => !s.pinned && !s.archived && (s.cwd && !isScratch(s.cwd) ? s.cwd : isOwnScratch(s.cwd) ? '__nofolder' : (s.cwd ? '__scratch' : '__none')) === key);
  };
  const tokenOf = g => (g.dataset.defclosed ? 'open:' + g.dataset.key : g.dataset.key);
  function toggleGroup(g) { g.querySelector('.ghead').click(); }
  function setAllGroups(open) {
    const toks = $$('#list .group').map(g => ({ g, tok: tokenOf(g), def: !!g.dataset.defclosed }));
    // Archived (closed by default) stays as it is unless explicitly opened.
    CFG.closedGroups = open ? CFG.closedGroups.filter(t => t.startsWith('open:')) : [...new Set([...CFG.closedGroups.filter(t => t.startsWith('open:')), ...toks.filter(x => !x.def).map(x => x.tok)])];
    saveCfg(); renderList();
  }
  const anyOpen = () => $$('#list .group').some(g => !g.classList.contains('closed'));
  const anyClosed = () => $$('#list .group').some(g => g.classList.contains('closed') && !g.dataset.defclosed);
  const collapseItems = () => [
    { id: 'collapseall', label: 'Collapse all groups', visible: anyOpen(), run: () => setAllGroups(false) },
    { id: 'expandall', label: 'Expand all groups', visible: anyClosed(), run: () => setAllGroups(true) },
  ];
  function groupItems(g) {
    const key = g.dataset.key, closed = g.classList.contains('closed');
    const all = allGroupSessions(key), shown = groupSessions(key);
    const real = !key.startsWith('__');
    const head = [{ type: 'header', label: real ? base(key) : g.querySelector('.name').textContent, sub: real ? tilde(key) : '' },
      { id: 'toggle', label: closed ? 'Expand' : 'Collapse', icon: 'chev', run: () => toggleGroup(g) }, ...collapseItems()];
    const unread = all.filter(isUnread);
    const markRead = { id: 'read', label: 'Mark all as read', icon: 'dot', visible: unread.length > 0, run: () => seenMark('Marked as read', unread.map(s => s.id), () => unread.forEach(s => markSeen(s.id))) };
    if (key === '__pinned') return [...head, CM.sep(), markRead,
      { id: 'unfavall', label: 'Remove all from favourites', icon: 'star', visible: all.length > 0, run: async () => toast('Removed all from favourites', { act: await setPin(all.map(s => s.id), false) }) }];
    if (key === '__archived') return [...head, CM.sep(),
      { id: 'unarchiveall', label: 'Unarchive all', icon: 'archive', visible: all.length > 0, run: () => setArchived(all.map(s => s.id), false) },
      { id: 'trashall', label: 'Delete all archived...', icon: 'trash', danger: true, visible: all.length > 0, enabled: !all.some(s => s.running), hint: 'A session is busy', confirm: () => trashConfirm(all.map(s => s.id)), run: () => trash(all.map(s => s.id)) },
      CM.sep(), { id: 'showtrash', label: 'Show trash folder', icon: 'folder', electronOnly: true, run: () => CMA.openSpecial('trash') }];
    const more = all.length > shown.length || S.showAllGroups.has(key);
    return [...head,
      { id: 'showall', label: S.showAllGroups.has(key) ? 'Show fewer' : `Show all ${all.length}`, visible: more, run: () => { if (S.showAllGroups.has(key)) S.showAllGroups.delete(key); else S.showAllGroups.add(key); renderList(); } },
      CM.sep(),
      { id: 'pinfolder', label: isPinnedFolder(key) ? 'Unpin folder' : 'Pin folder', icon: 'pin', run: () => { const on = !isPinnedFolder(key); toast(on ? 'Folder pinned' : 'Folder unpinned', { act: setPinnedFolder(key, on) }); } },
      { id: 'new', label: 'New session in this folder', icon: 'plus', visible: real, run: () => newChat(key) },
      { id: 'shell', label: 'Open terminal here', icon: 'terminal', visible: real && !!window.Panes, run: () => Panes.dock.newShell(key) },
      { id: 'agent', label: `Open ${PROV().cliName} in terminal here`, icon: 'terminal', visible: real && caps().terminal !== false, run: () => { newChat(key); openTerminal(); } },
      { id: 'folder', label: 'Open folder', icon: 'folder', visible: real, run: () => CMA.openPath(key, 'default') },
      { id: 'copy', label: 'Copy folder path', icon: 'copy', visible: real, run: () => copyText(key, 'path') },
      CM.sep(), markRead,
      { id: 'archiveall', label: 'Archive all in this folder...', icon: 'archive', visible: all.length > 0,
        confirm: all.length >= 2 ? { title: `Archive ${all.length} sessions?`, body: `Every session in ${real ? tilde(key) : 'this group'} moves to Archived. You can undo this.`, ok: 'Archive' } : null,
        run: () => setArchived(all.map(s => s.id), true) },
    ];
  }
  // A split view's pair (split.js): its group is not a folder.
  CM.register('pair', {
    priority: 58, match: t => t.closest('#list .splitgroup .ghead'), label: el => 'Side by side: ' + el.textContent.trim(),
    build: ctx => {
      const g = ctx.el.closest('.splitgroup'), key = g.dataset.pair;
      return [
        { type: 'header', label: CMA.short(ctx.el.textContent.trim(), 40), sub: 'Two chats side by side' },
        { id: 'show', label: 'Show', icon: 'open', visible: !g.classList.contains('shown'), run: () => Split.show(key, 'main') },
        { id: 'rename', label: 'Rename...', icon: 'rename', run: () => { S.renaming = '__pair:' + key; renderList(); } },
        { id: 'swap', label: 'Swap sides', icon: 'refresh', run: () => Split.swap(key) },
        CM.sep(),
        { id: 'remove', label: 'Ungroup', icon: 'list', hint: 'The chats go back to their folders', run: () => Split.remove(key) },
        { id: 'collapse', label: g.classList.contains('closed') ? 'Expand group' : 'Collapse group', run: () => ctx.el.click() },
      ];
    },
  });
  CM.register('group', { priority: 55, match: t => t.closest('#list .ghead'), label: el => 'Folder: ' + el.textContent.trim(), build: ctx => groupItems(ctx.el.parentElement) });
  CM.register('showmore', {
    priority: 55, match: t => t.closest('#list .showmore[data-showall]'),
    build: ctx => {
      const key = ctx.el.dataset.showall, g = ctx.el.closest('.group');
      return [
        { id: 'showall', label: ctx.el.textContent.trim(), run: () => { if (S.showAllGroups.has(key)) S.showAllGroups.delete(key); else S.showAllGroups.add(key); renderList(); } },
        { id: 'collapse', label: 'Collapse group', run: () => toggleGroup(g) },
      ];
    },
  });

  // ---------------------------------------------------------------- S6 sidebar blank space / brand
  function recentFolders(n = 10) {
    const seen = new Set(), out = [];
    for (const s of [...S.sessions].sort((a, b) => b.mtime - a.mtime)) if (realFolder(s.cwd) && !seen.has(s.cwd)) { seen.add(s.cwd); out.push(s.cwd); if (out.length >= n) break; }
    return out;
  }
  async function chooseFolder() {
    const [dir] = await window.prompter.dialog.openFolder({ defaultPath: S.cwd || CFG.newCwd || undefined });
    if (dir) newChat(dir);
  }
  const newInFolderMenu = () => [...recentFolders().map(c => ({ id: c, label: base(c), sub: tilde(c), icon: 'folder', run: () => newChat(c) })),
    CM.sep(), { id: 'choose', label: 'Choose folder...', icon: 'folder', electronOnly: true, run: chooseFolder }];
  const archivedOpen = () => CFG.closedGroups.includes('open:__archived');
  CM.register('sidebar', {
    priority: 5, ancestor: false,
    match: t => t.closest('#side') && !t.closest('#sidefoot, .sidetop') ? t.closest('#side') : null,
    label: 'Sidebar',
    build: () => [
      { id: 'new', label: 'New session', icon: 'plus', accel: 'Mod+K', run: () => newChat() },
      { id: 'newin', label: 'New session in folder', icon: 'folder', submenu: newInFolderMenu },
      CM.sep(),
      { id: 'refresh', label: 'Refresh', icon: 'refresh', run: () => loadSessions() },
      ...collapseItems(),
      { id: 'archived', type: 'checkbox', label: 'Show archived', checked: archivedOpen(), visible: S.sessions.some(s => s.archived), run: () => { CFG.closedGroups = archivedOpen() ? CFG.closedGroups.filter(x => x !== 'open:__archived') : [...CFG.closedGroups, 'open:__archived']; saveCfg(); renderList(); } },
      CM.sep(),
      { id: 'hide', label: 'Hide sidebar', accel: 'Mod+B', run: () => setCollapsed(true) },
      { id: 'trash', label: 'Show trash folder', icon: 'folder', electronOnly: true, run: () => CMA.openSpecial('trash') },
    ],
  });

  // ---------------------------------------------------------------- S8 view toggle
  CM.register('viewseg', {
    priority: 50, match: t => t.closest('#termViewBtn, #chatViewBtn'), label: 'View',
    build: () => [
      { id: 'chat', type: 'radio', label: 'Chat', checked: S.view === 'chat', accel: 'Mod+`', run: () => switchView('chat') },
      { id: 'term', type: 'radio', label: 'Terminal', checked: S.view === 'term', accel: 'Mod+`', run: () => switchView('term') },
      CM.sep(),
      { id: 'restart', label: 'Restart terminal', icon: 'refresh', visible: !!S.term, run: () => $('#termRestart').click() },
      { id: 'end', label: 'End terminal process...', icon: 'trash', visible: !!(S.term && !S.term.done), confirm: () => endConfirm(), run: () => killTerm() },
    ],
  });
  // Ending the session terminal mid-reply loses that output; ask only when it is likely busy.
  function endConfirm() {
    if (!S.term || S.term.kind !== 'agent' || !(Date.now() - (S.term.lastOutputAt || 0) < 2000)) return null;
    return { title: `End ${PROV().cliName}?`, body: `${PROV().cliName} is still writing output. Ending it now stops that reply.`, ok: 'End process', danger: true };
  }
  window.CMEndConfirm = endConfirm;

  // ---------------------------------------------------------------- S9 plan usage, S10 account
  function usageSummary() {
    const ws = S.plan?.limits?.length ? S.plan.limits : (S.limits?.windows || []);
    return ws.map(w => `${w.label}: ${Math.round(w.percent || 0)}%${w.resetsAt ? ', ' + until(w.resetsAt) : ''}`).join('\n');
  }
  CM.register('limits', {
    priority: 50, match: t => t.closest('#limits, #limitsPop'), label: 'Plan usage',
    build: () => [
      { id: 'refresh', label: 'Refresh now', icon: 'refresh', run: () => { loadLimits(); loadPlan(true); if (S.current && !S.runId) loadContext(S.current, true); } },
      { id: 'copy', label: 'Copy usage summary', icon: 'copy', enabled: !!usageSummary(), hint: 'No usage yet', run: () => copyText(usageSummary(), 'usage') },
      CM.sep(),
      ...provLinks('usage'),
      { id: 'term', label: 'Show /usage in terminal', icon: 'terminal', visible: caps().terminal !== false && hasCommand('usage'), run: () => openTerminal({ then: '/usage' }) },
      CM.sep(),
      { id: 'hide', type: 'checkbox', label: 'Show plan usage', checked: CFG.showLimits !== false, run: () => { CFG.showLimits = CFG.showLimits === false; saveCfg(); renderLimits(); if (!CFG.showLimits) toast('Plan usage hidden. Show it again in Settings, Plan usage'); } },
    ],
  });
  // The provider's own web pages of one kind ('usage', 'site', 'docs'), as menu items.
  const provLinks = kind => (PROV().links || []).filter(l => l.id === kind).map(l => ({ id: 'link-' + kind, label: l.label, icon: 'globe', run: () => CMA.openUrl(l.url) }));
  const signOutConfirm = () => ({ title: `Sign out of ${PROV().displayName}?`, body: `Signs ${PROV().cliName} out on this computer (runs its own logout in a terminal).`, ok: 'Sign out', danger: true });
  window.CMSignOutConfirm = signOutConfirm;
  CM.register('account', {
    priority: 50, match: t => t.closest('#account'), label: 'Account',
    build: () => {
      const email = S.auth?.json?.email;
      return [
        { id: 'settings', label: 'Settings...', icon: 'gear', run: () => openSettings() },
        { id: 'email', label: 'Copy email', icon: 'copy', visible: !!email, run: () => copyText(email, 'email') },
        { id: 'refresh', label: 'Refresh account status', icon: 'refresh', run: () => { loadAuth(); loadCatalog(true); } },
        CM.sep(),
        { id: 'login', label: 'Sign in / switch account...', icon: 'login', visible: !!caps().auth, run: () => openTerminal({ kind: 'login', label: PROV().authCommands?.login || 'Sign in' }) },
        { id: 'logout', label: 'Sign out...', icon: 'logout', visible: !!caps().auth && !!email, confirm: signOutConfirm(), run: () => openTerminal({ kind: 'logout', label: PROV().authCommands?.logout || 'Sign out' }) },
        CM.sep(),
        ...provLinks('site'),
      ];
    },
  });

  // ---------------------------------------------------------------- keyboard model for the list
  const items = () => $$('#list .item');
  function focusItem(el) {
    if (!el) return;
    items().forEach(x => x.setAttribute('tabindex', x === el ? '0' : '-1'));
    el.focus(); el.scrollIntoView({ block: 'nearest' });
  }
  $('#list').addEventListener('keydown', async e => {
    if (e.target.closest('input')) return; // rename field
    const it = e.target.closest('.item');
    const gh = e.target.closest('.ghead');
    if (gh && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); gh.click(); return; }
    if (!it) return;
    const s = sess(it.dataset.id); if (!s) return;
    const mod = e.ctrlKey || e.metaKey, k = e.key;
    const list = items(), i = list.indexOf(it);
    const run = async fn => { e.preventDefault(); try { await fn(); } catch (err) { toast(err.message); } const again = $(`#list .item[data-id="${s.id}"]`); if (again) focusItem(again); };
    if (k === 'ArrowDown') { e.preventDefault(); focusItem(list[Math.min(i + 1, list.length - 1)]); }
    else if (k === 'ArrowUp') { e.preventDefault(); focusItem(list[Math.max(i - 1, 0)]); }
    else if (k === 'Home') { e.preventDefault(); focusItem(list[0]); }
    else if (k === 'End') { e.preventDefault(); focusItem(list[list.length - 1]); }
    else if (k === 'Enter' && !mod) { e.preventDefault(); if (it.dataset.side) Split.show(it.closest('.splitgroup').dataset.pair, it.dataset.side); else openChat(s.id); }
    else if (k === 'F2') { e.preventDefault(); S.renaming = s.id; renderList(); }
    else if (k === 'Delete' && !s.running) { e.preventDefault(); if (await confirmDialog(trashConfirm([s.id]))) run(() => trash([s.id])); }
    else if (mod && e.shiftKey && k.toLowerCase() === 'p' && !s.archived && !s.pinned) run(() => setTop([s.id], !s.top));
    else if (mod && e.shiftKey && k.toLowerCase() === 'u' && s.id !== S.current) run(() => toggleUnread(s));
    else if (mod && e.shiftKey && k.toLowerCase() === 'a') run(() => setArchived([s.id], !s.archived));
  });
})();
