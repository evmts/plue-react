---
title: Wait for the terminal to create the first session record
status: done
area: testing
owner: Codex release coordination
updated: 2026-12-24
links:
  - ../../../tui/e2e/agent-prepare.test.ts
  - ../../../tui/src/session.ts
---

On Linux the first poll can precede creation of the session root or project
folder. The test now polls once before starting the terminal and treats
each missing directory as an empty record list. The same deadline still
requires the actual failure, repaired worker and replayed answer.

Three independent terminal runs passed on macOS. Removing the two
directory checks in a temporary copy reproduced the original ENOENT.
