---
name: check-before-pressing-keys
description: Before sending a key or click to the Prompter window, check the current UI state and what that input will do there
metadata:
  type: feedback
---

Before any `app_key` or `app_click` on the Prompter window, read the current state (`app_dom`: is `.modal.on` or `.menu.on` present?) and the handler for that input, then act. Do not assume an input is harmless.

**Why:** an Escape sent to close a dialog that was already closed fell through to its last meaning, stop the running reply, and cancelled the agent's own turn. The owner does not want keys banned or Escape changed (people need it); they want the state checked first.

**How to apply:** Escape in `src/web/app.js` (global keydown) closes an open modal, else an open menu, else stops the focused chat's running reply. Send it only after confirming a modal or menu is open, or click that dialog's own close button (`[data-close]`). Same care for any key with side effects (Ctrl+C stops a run, Ctrl+K starts a new chat). Related: [[restart-prompter-myself]].
