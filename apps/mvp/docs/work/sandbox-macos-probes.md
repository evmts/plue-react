---
title: Isolate HTTP process checks and verify native file tool behavior
status: done
area: flows
owner: Codex release coordination
updated: 2026-12-18
links:
  - ../../../../packages/smithers/flows/sandbox/test/SandboxDeepBoost.fuzz.test.ts
  - ../../../../packages/smithers/flows/sandbox/test/HttpSandbox.test.ts
---

The HTTP cleanup test also matched a separate sleeper with the same
duration. Each worker now checks its own command and waits for exec.

BSD mv refused the Linux rename option in a local directory session.
On macOS, test the same option in that session and verify a refusal
leaves no files behind. The Linux path must commit and read both files.

Six focused cases passed concurrently under Node and Bun on macOS. The
cleanup check also passed with an unrelated sleeper running. Linux CI
still needs to confirm the two successful writes.
