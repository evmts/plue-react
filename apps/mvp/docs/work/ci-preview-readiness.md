---
title: Verify the pinned CI preview and its release checks
status: blocked
area: ci
owner: Codex CI preview
updated: 2026-12-18
links: [../features/ci-monitoring.md]
---

Reproduce release failures, run the proof checks, and distinguish local preview
availability from Cloud and default installation. Keep the full probe verdict.

## December 18 checks

The pinned preview passed a ten-commit Linux consumer replay with a deliberately
broken and repaired fixture. The status endpoint reports preview, default
installation, site and Cloud separately. The combined verdict stays degraded
while the default executable is absent and the Cloud API is unavailable.

The release cut fixture now carries the Bun setup source. The proof target runs
all four suites, including cloud sessions. The required CI jobs also select
the debugger, canary and app-state tests. The full release still needs a green
main run, a clean candidate run and live hosted evidence.
