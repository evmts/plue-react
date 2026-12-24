---
title: Reduce process and file overhead around shell steps
status: done
area: build
owner: ci-tenfold-uGEKoB
updated: 2026-12-23
links: []
---

Reuse runner information read at job startup. Handle short ASCII names in the shell. Create a directory for a step's outputs only when needed, and retain success or skipped status when a later expression reads it. Shared first steps keep their outcomes. Keep private directories for split commands, clear stale files before retries and preserve timeouts.

The inventory and execution suites passed 1,957 tests with 17 skips. The CI package type check, formatting and lint passed. Rebuilding the package declarations changed only inventory/Runner.d.ts. The new result fields let workflow generation select which outcomes to retain.

In a ten-commit replay of microsoft/vscode-extension-samples with the bundled coordinator and invalid-descriptor fix, the changed runner took 31.244 seconds against 30.740 seconds for ordinary execution. Six commits were faster. Every step still ran. This combined test does not attribute the whole effect to the runner or establish a speedup.
