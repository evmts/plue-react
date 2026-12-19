---
title: Diagnose TUI approval failures by runtime and invocation
status: blocked
area: cli
owner: Codex release coordination
updated: 2026-12-19
links:
  - ../../../../packages/smithers/test/TuiRuntimes.test.ts
  - ../../../../apps/tui/src/run.tsx
  - https://github.com/smithersai/smithers/actions/runs/50497298705/job/155812710964
---

The Ubuntu job timed out during the Node approval checks. Five independent
CLI launches shared a 150-second timeout and each child could take 120 seconds.
Each invocation now runs as a separate case on Node and Bun. A spawn error
or signal fails the case even when a rejection is expected. The replay uses
a temporary home and auth file. A regression check on macOS caught both
runtimes launching Claude to check the operator's login. Print replays now
skip provider discovery, including account pool requests. An explicit model
still takes precedence over the recording set in the environment.

Run `pnpm exec vitest run test/TuiRuntimes.test.ts --coverage.enabled=false`
from `packages/smithers` for the focused check. The full Linux suite still
owns the coverage gate and confirmation under load.
