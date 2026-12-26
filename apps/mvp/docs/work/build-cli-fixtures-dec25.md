---
title: Include nested fixture workspaces in Build CLI test inputs
status: done
area: build
owner: codex-release
updated: 2026-12-25
links:
  - packages/smithers/build/build-cli/PACKAGE.ts
  - packages/repo-targets/contracts/ci-inventory.test.mjs
  - packages/smithers/build/build-cli/test/PackageTree.test.ts
---

The Build CLI test suite copies entire repositories and runs the Smithers
launcher from a source checkout. Its fixture glob stops at package and
workspace boundaries. Missing files forced successful fallback runs to
repeat on the next build.

List the nested fixtures and the launcher files explicitly. The inventory
test checks fixture trees independently, including the Viem workspace with
no root package declaration. Git, jj and Cargo use the workspace's declared
host binaries. The Git compatibility test resolves Git through the shell
that already runs its shim.

The test selection, isolation policy and coverage thresholds stay unchanged.
Check the actual group receipts for reuse. A passing fallback still runs
again if the first attempt failed in confinement.

In the Linux plan, 384 test files formed 63 units. Each unit included all
74 nested fixture files. The broader batches each included all 101 fixture
files. Narrow units kept only the imported non-workspace fixtures they use.
