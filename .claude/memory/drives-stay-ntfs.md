---
name: drives-stay-ntfs
description: the owner's data drives stay NTFS on ntfs-3g; never propose reformatting, and ntfs3 failed on them
metadata:
  type: user
---

The owner's data drives stay NTFS: they boot Windows now and then and it must read them. Speed-ups
for slow git or file access on those drives work within NTFS (mount options such as noatime,
Prompter-side caching such as the git fsmonitor), never a reformat to ext4.

Do not switch them to the kernel ntfs3 driver: tried on kernel 7.0, it could not open 554 large
files that ntfs-3g had written (EINVAL, kernel log `ntfs3: ... mi_enum_attr`): Electron binaries,
build outputs, a git pack. It was reverted to ntfs-3g the same day.

**Why:** they declined making the drives Linux-only; ntfs3 left files unreadable.
**How to apply:** do not suggest ext4/btrfs conversions of the NTFS drives; see [[sync-before-work]] for the usual work rules.
