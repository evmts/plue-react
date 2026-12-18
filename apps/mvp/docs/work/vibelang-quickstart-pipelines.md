---
title: Keep quickstarts aligned with tested VibeLang pipelines
status: done
area: maintenance
owner: astra-coverage
updated: 2026-12-18
links:
  - ../../../../packages/smithers/flows/core/docs/quickstart.md
  - ../../../../packages/smithers/flows/flow/docs/quickstart.md
  - ../../../../packages/smithers/build/targets/src/DocsParity.ts
---

The core and flow guides still showed the old pipe calls after the VibeLang
examples moved to `|>`. The same check found eight more stale guides. Copy
each tested example into its VibeLang block and explain how `%` supplies the
input in the core and flow walkthroughs. The store example also drops an unused
`Ownership` import. The TypeScript examples stay the same.

Checked all 42 declared example, page and test combinations with DocsParity.
The core suite and the flow quickstart tests also passed.
