---
name: Bug report
about: Something in Prompter does not work as expected
title: "[Bug] "
labels: bug
---

**What happened**

**What you expected**

**Steps to reproduce**

1.
2.
3.

**System**

- OS and version (for example Windows 11, Ubuntu 24.04, macOS 15):
- Prompter version (Settings, Updates, or Help, About):
- Installed how (Windows installer, dmg, AppImage, deb, rpm, tar.gz, from source, web mode):
- Update channel (Latest release or Prerelease):
- Claude Code version (`claude --version`):

**Log**

Prompter has no log file of its own. Please attach what applies:

- Start Prompter from a terminal and copy what it prints: Windows
  `%LOCALAPPDATA%\Prompter\Prompter.exe`, Linux `prompter` (or the AppImage
  path), macOS `/Applications/Prompter.app/Contents/MacOS/Prompter`.
- Update problems on macOS: `~/Library/Application Support/Prompter/updater/download/install-update.log`.
- Data folder (state.json, updater settings): Windows `%APPDATA%\Prompter`,
  Linux `~/.config/Prompter`, macOS `~/Library/Application Support/Prompter`.
  The app menu has **Open Data Folder**.

Do not paste tokens, API keys, the Prompter sign-in link or the contents of
credential files (such as `~/.claude/.credentials.json`). Redact account
details and private session titles from screenshots.
