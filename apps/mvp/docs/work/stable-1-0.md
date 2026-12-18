---
title: Prepare Smithers 1.0.0 for the next npm publish
status: done
area: maintenance
owner: Codex stable release
updated: 2026-12-18
links: [../../../../RELEASE_SUPPORT.md, ../../../../.smithers/flows/release/release-resume.md]
---

The next publish targets 1.0.0 for all 54 public packages. The release plan
promotes each package to `latest` after verification, with `smthrs` last.
The packed `smithers-ci` README and guides select 1.0.0. Public installation
guides keep their verified pins until npm serves the stable release.

This change prepares the source. Rehearse the exact commit with the Release
workflow and verify the upgrade fixtures before tagging it. If the source
changes, refresh the changelog and rehearse the new commit.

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
