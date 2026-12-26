---
title: Run independent CLI quickstart cases within the runner CPU budget
status: done
area: ci
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - packages/smithers/test/QuickstartGuides.test.ts
  - packages/smithers/vitest.config.ts
  - packages/smithers/test/CliTestLanes.test.ts
  - https://github.com/smithersai/smithers/actions/runs/51929264216/job/160558405546
---

The normal, SSH and socket quickstarts now run concurrently after the startup
checks and before the rest of the CLI suite. Each case has its own project,
home, database, test hooks and cleanup. Reserve two CPUs per case for the
CLI and its detached child, with a minimum of one case and a maximum of three.

A paired local run of QuickstartGuides.test.ts took 92.56s serially and
52.26s with two cases at a time on four Linux CPUs. On macOS it took 58.69s
serially and 32.46s with three cases at a time. Each pair produced the same
sequence of operations and outcomes per case, including the expected failures.
These measurements cover the guide file only. The full suite keeps its
coverage thresholds, test timeouts and file selection.
