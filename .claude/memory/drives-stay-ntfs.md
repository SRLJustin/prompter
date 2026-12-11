---
name: drives-stay-ntfs
description: "the owner's data drives stay NTFS for occasional Windows use; never propose reformatting them to a Linux filesystem"
metadata:
  node_type: memory
  type: user
  originSessionId: ebb997cc-13d4-46db-88c4-42a973d72b9c
  modified: 2026-12-11T08:21:43.653Z
---

The owner's data drives stay NTFS: they boot Windows now and then and it must read them. Speed-ups
for slow git or file access on those drives work within NTFS (the kernel ntfs3 driver, mount
options, Prompter-side caching such as the git fsmonitor), never a reformat to ext4.

**Why:** they declined making the drives Linux-only.
**How to apply:** do not suggest ext4/btrfs conversions of the NTFS drives; see [[sync-before-work]] for the usual work rules.
