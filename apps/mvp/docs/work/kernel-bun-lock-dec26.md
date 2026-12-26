---
title: Match the kernel test dependency in the Bun workspace
status: done
area: build
owner: release-evidence-dec26
updated: 2026-12-26
links:
  - packages/smithers/flows/kernel/package.json
  - packages/repo-targets/contracts/check-lockfile-parity.mjs
---

The kernel tests depend on the local flow package. Keep its existing
workspace range in the Bun lock alongside the pnpm dependency.

Both Smithers parity targets passed. All 88 manifests agree.
