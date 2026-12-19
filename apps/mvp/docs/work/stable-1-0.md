---
title: Defer Smithers 1.0.0 and continue release candidates
status: done
area: maintenance
owner: Codex stable release
updated: 2026-12-19
links: [../../../../RELEASE_SUPPORT.md, ../../../../.smithers/flows/release/release-resume.md]
---

The December 19 decision supersedes the stable release preparation.
All 54 packages stay on the release candidate channel. RC.29 is the next
candidate. Keep `latest` unchanged and keep public installation guides on
verified versions. Stable 1.0.0 requires a new decision.

Before tagging a candidate, check the changelog against the exact commit,
resolve blocking Fable findings and run the release gates. The declaration
review below records the previous preparation.

## Declaration review

The Node update in `6a74b1dbad` changes 29 declarations in `@smthrs/targets`
and one in the private Vitest planner in `@smthrs/build-cli`. The target
schemas now accept the new workspace floor and require 26.15.1 for the
exact runner pin. The release notes give the migration. The export maps
are unchanged. The assignee schema fix in `3962fa2499` restores the prior
`@smthrs/integrations` declarations without changing their baseline.

With Node 26.15.1, reversing only the Node literals and the explanatory
comment in a temporary copy reproduced all 470 prior declaration hashes
across these three packages. A strict NodeNext consumer checked the emitted
types below. The runtime also accepted both floors and refused the old pin.

```ts
import * as CiToolchain from "@smthrs/targets/CiToolchain"
import * as Runtime from "@smthrs/targets/Runtime"

const current: Runtime.NodeVersion = ">=26.15.1"
const historical: Runtime.NodeVersion = ">=26.4.0"
CiToolchain.Node({ runtime: Runtime.Node({ version: current }), release: "26.15.1" })
Runtime.Node({ version: historical })
// @ts-expect-error The old exact runner release is no longer supported.
CiToolchain.Node({ release: "26.4.0" })
// @ts-expect-error The Vitest planner is private.
import type * as Internal from "@smthrs/build-cli/internal/VitestUnitTargets"
```
