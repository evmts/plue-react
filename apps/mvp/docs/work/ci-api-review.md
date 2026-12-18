---
title: Review skill, package discovery and scheduler declarations
status: done
area: ci
owner: codex-release
updated: 2026-12-18
links:
  - .smithers/flows/release/check-api-baseline.mjs
  - packages/ci/src/predictive/FamilyDiscount.ts
---

Compare emitted declarations to the prior snapshot and review package exports and consumer types before recording the reviewed changes.

Rebuilt both packages with Node 26.15.1 and the release declaration compilers.
Restoring the prior comments in Markdown and PackageJson and omitting the new
private FamilyDiscount module reproduced every prior declaration hash. Both
export maps are unchanged. The scheduler helper stays outside the public API.

The two packages matched all 332 declaration hashes after the update. All eight
baseline tests passed. A strict consumer fixture checked the validator and
inventory exports, required input, read-only diagnostics and rejection of the
private scheduler import. The repository-wide declaration check remains in CI.

Recheck with `node --test .smithers/flows/release/check-api-baseline.test.mjs`
and `node .smithers/flows/release/check-api-baseline.mjs --build-declarations`.
The snapshot tracks all declaration files, including internal dependencies of
the public entry point. It separately tracks the package export map. The only
published paths for smithers-ci are the package root and package.json.

For the consumer check, resolve both package roots to their emitted ESM
index.d.ts with strict TypeScript, NodeNext and no emit. An unused directive
means the consumer contract has changed.

```ts
import { Markdown } from "@smthrs/core"
import { Inventory } from "smithers-ci"
// @ts-expect-error The scheduler helper is private.
import { discountFamilies } from "smithers-ci"

const source: typeof Inventory.Source = Inventory.Source
Markdown.validateSkillFrontmatter({ name: "unit-test", description: "Ready" })
// @ts-expect-error The validator requires input.
Markdown.validateSkillFrontmatter()
```
