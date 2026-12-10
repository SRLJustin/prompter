---
name: mac-developer-id-on-hold
description: Developer ID signing and notarization of the macOS builds is on hold by the owner's decision; the signing code stays dormant
metadata:
  type: project
---

macOS builds stay ad-hoc signed for now. The Developer ID path (`forge.config.js`, the certificate import step in `.github/workflows/build-all.yml`, the updater's team check) is written and stays dormant until the CI secrets named in `docs/SIGNING.md` exist.

**Why:** ad-hoc signatures change with every build, so keychain and privacy grants reset on each update; a Developer ID fixes that. The owner put it on hold, and earlier rejected self-signing and a key-file store in place of the keychain.

**How to apply:** do not remove the dormant signing code, and do not propose self-signing or a key-file store again. After the first signed release, `README.md`, `docs/GUIDE.md` and `docs/BUILDING.md` still describe the unsigned app and need updating.
