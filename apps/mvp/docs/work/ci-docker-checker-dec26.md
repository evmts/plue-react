---
title: Verify the installed Docker opt-in checker
status: done
area: ci
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - packages/ci/test/replay/NoDocker.test.ts
  - packages/ci/test/replay/Daemon.test.ts
  - packages/ci/test/replay/HomeTools.test.ts
  - packages/ci/src/generate/Render.ts
---

The replay test expected a space before the checker executable. The generated
Bash step calls the CLI installed under the runner's temporary directory.
The test now verifies its exact command and the explicit Docker flag. The
real apply and check runs still exercise both permission settings.

The simulated trusted host now supplies its own environment. Previously the
test runner's isolation requirement could block that fixture before any
Docker assertions ran. A separate assertion verifies strict refusal before
a home is created. The Linux test runner still requires a jail.

Run the NoDocker, Daemon and HomeTools tests with the replay Vitest config.
Use Linux with working bubblewrap to exercise the two jailed daemon cases.
