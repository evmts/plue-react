---
title: Defer GitHub clients during CLI startup
status: done
area: cli
owner: Codex release coordination
updated: 2026-12-24
links:
  - ../../../../packages/smithers/src/internal/backend/Commands.ts
  - ../../../../packages/smithers/src/operator/Integrations.ts
  - ../../../../packages/smithers/test/BinRuntime.test.ts
---

A flow start in a project containing only the retired root flows directory
produced no output after 10.269 seconds on Linux. The same command hit its
ten-second deadline on a loaded Mac. Register the two compatibility stack
commands without loading their implementation and load the GitHub client
only when probing the integration. Keep command metadata and the configuration
defaults available during registration.

The real process test now checks startup errors and unexpected signals
before inspecting the refusal. Its loader observer checks that the command
registry loads without the stack implementation or GitHub client. Both stack
handlers have dispatch coverage. The child deadline is unchanged.

The 45 focused tests passed on macOS. In three paired starts, cold median
time fell from 8.733 to 6.670 seconds. Warm median time rose from 2.698 to
3.082 seconds with mixed results. A hosted Linux result remains pending.
