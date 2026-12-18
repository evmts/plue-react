---
title: Keep manifest checks focused on the projects they use
status: done
area: sdk
owner: codex-astra-fuzz
updated: 2026-12-18
links:
  - packages/smithers/agent/fs/test/PackageTargets.test.ts
  - packages/smithers/flows/canonical/test/Package.test.ts
  - packages/repo-targets/test/CiSelection.test.ts

Windows job 155380662459 timed out in the fs manifest check. In job
155380662336 the canonical check took 22.9 of its 25 seconds and package
discovery timed out. The children now name their VibeLang project so the
loader compiles the modules requested without precompiling the dependency
graph. Each check still launches Node with the same deadline and assertions.

On a sparse macOS checkout with Node 26.15.1 and VIBELANG_REGISTER_DEBUG=1,
the two manifest traces each went from 25 prefill compilations to zero.
Two cold CLI runs with separate temporary caches produced identical JSON
for `targets //packages/... --json`, with 38 prefill compilations before
and zero after. All four selected tests and all three package type checks passed.
