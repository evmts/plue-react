---
title: Distinguish an invalid directory descriptor from an unknown read
status: done
area: build
owner: ci-tenfold-uGEKoB
updated: 2026-12-23
links: []
---

A replay of softprops/action-gh-release reported an unknown directory. The Linux recorder can synthesize an `openat` line ending with `EBADF` before the system call completes. A real return value and a placeholder look identical to the trace reader. The reader must refuse reuse when it cannot identify the directory, even when the line appears to report a failed lookup.

Restored the conservative reader. Treat these traces as incomplete until the recorder can provide positive evidence. The earlier replay that ignored them still missed on every step.
