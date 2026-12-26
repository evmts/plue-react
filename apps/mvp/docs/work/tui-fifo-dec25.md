---
title: Keep the FIFO test from leaving a blocked writer
status: done
area: tui
owner: release-tui-fifo-dec25
updated: 2026-12-25
links:
  - apps/tui/test/regular-file.test.ts
---

Check that mkfifo succeeds and the path is a pipe. Cancel the timer after the
read. A timeout opens both ends without waiting for a peer, freeing a blocked
reader without starting a shell. A deliberately blocking read still failed at
the 200 ms deadline. Twelve isolated copies and the full Bun unit suite passed.
