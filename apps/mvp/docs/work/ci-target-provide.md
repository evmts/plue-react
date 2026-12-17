---
title: Provide CI target dependencies as layers
status: done
area: sdk
owner: Codex (CI target composition)
updated: 2026-12-16
links: [../../../../packages/smithers/build/docs/concepts/dependencies.md]
---

CI examples, declarations and generators use `.provide()` to add prerequisites.
Use `S.Target.mergeAll({ test, lint }).provide(pnpmInstall)` to share an install
while retaining each check's label and cache key. A cached Node suite can take
all of its inputs from a provided target. The package checks for missing inputs
after composition.
