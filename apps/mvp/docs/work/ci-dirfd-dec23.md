---
title: Distinguish an invalid directory descriptor from an unknown read
status: done
area: build
owner: ci-tenfold-uGEKoB
updated: 2026-12-23
links: []
---

In a diagnostic replay of softprops/action-gh-release, each measured commit reported an unknown directory for a relative lookup of the current directory. The recorded call was `openat(1, ".", ...)` with `EBADF`. The kernel rejected the descriptor before looking up the path. See [openat(2)](https://man7.org/linux/man-pages/man2/open.2.html).

Keep checking every other lookup. Tests distinguish the invalid descriptor from successful, missing and permission-denied paths under an unknown directory and keep unrelated reads from the same step. The build CLI type check and lint passed. The Linux recorder suites passed 584 tests with two existing conditional skips.
