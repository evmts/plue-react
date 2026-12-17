---
title: "Dependencies"
description: "How importing a target from another PACKAGE.ts file becomes a dependency edge, and how edges reach key material, planning, and execution order."
---

A target is an Effect layer. Call `.provide()` on the target that needs a
prerequisite, then export both targets so each has a label.

```ts
import { Smithers as S } from "@smthrs/targets"

const pnpmInstall = S.Pnpm.Install()
const test = S.Vitest({ units: "file" }).provide(pnpmInstall)

export const Package = S.Package({ targets: { pnpmInstall, test } })
```

Smithers runs the install before the tests. Share the same install target
across checks to run it once. For several prerequisites, use
`.provide(a, b)` or `.provide(a).provide(b)`. Both forms add two edges to
the consumer. To run `a` before `b`, declare that dependency on `b` itself.
Omit the call when a target has no prerequisites.

To share one prerequisite across several independent checks, use
`S.Target.mergeAll({ test, lint }).provide(pnpmInstall)`. Spread the result
into the package's target map alongside `pnpmInstall`. Each check retains
its own label and cache key.

## How an edge is recorded

Each call returns a new target and leaves the original unchanged. Building
the Effect layer exposes the planner metadata as `S.Target.Declaration`.
Commands run only when the executor runs the plan.

Importing a target alone adds no edge. Pass the target to `.provide()` or
use it in a rule-specific input such as `data`. Smithers also collects
target references nested in arrays and plain objects. Rules that accept
subtree selectors can take them directly, for example
`gate.provide(S.Target.subtree("//packages/...", "lib"))`.

## Cache keys

The planner records each prerequisite's label and key. Within canonical
attributes it replaces a target reference with its dependency key. A change
to a prerequisite therefore re-keys its dependents transitively.

## Transitive planning

Planning starts from the targets a pattern selects and whose kinds match the
verb. From each, it walks dependencies depth-first.

- Dependencies are planned regardless of their kinds. A `build` run plans a
  `run`-kind dependency and executes it.
- Each target is planned once. The traversal memoizes on the target value.
- The plan lists dependencies before dependents.
- A cycle fails with `target dependency cycle reaches <label>`.
- Edges are deduplicated on the `from\0to` pair.

Because dependencies are planned before their dependents, a dependency's key is
always available when its dependent's key is computed.

## Execution order

The executor drains the plan's dependency-first list with at most `--jobs`
targets in flight. A target becomes ready when every dependency that is also in
the plan has settled.

Failure is contained. A target whose dependency did not succeed reports
`skipped` with `dependency <label> did not succeed`, and marks itself not-green
so its own dependents skip too. Every target outside that cone still runs.

## Package-level convention

The [local package helper](../reference/targets/standard-package.md) creates a
`lib` target for each package. Import it wherever another package needs the build.

```ts
import { Smithers as S } from "@smthrs/targets"
import { Package as flow } from "../flow/PACKAGE.ts"
import { Package as plan } from "../plan/PACKAGE.ts"
import { buildAndCheckPackage } from "./package-targets.ts"

const { lib, test, lint } = buildAndCheckPackage({
  cwd: "packages/app"
}).provide(plan.lib, flow.lib)

export const Package = S.Package({ targets: { lib, test, lint } })
```

The helper provides both libraries to `lib`. It provides those libraries and
the package's own `lib` to `check` and `test`. Formatting, lint and docs
remain independent.

## Every package declares its edges

The CLI does not consume `PackageDefaults` exports or infer targets from
`package.json`. Each participating package needs an explicit `Package` map.
Pass sibling target values to its macro or constructors through direct imports;
workspace dependencies in `package.json` alone do not create build-graph edges.

## Ordering inside one target

Dependency edges order targets. Inside one target, ordering comes from the plan
nodes the target body records.

Two keyless exec steps dispatched at once are refused by the engine with
`ConcurrentKeylessDispatch`. Targets that chain exec steps therefore pass the first
step's planned result into the second payload's `after` field, which makes the
ordering a material dependency the engine settles before dispatch.

`captureOutputs` does exactly this, and `DepsLint` does it when it writes a
generated knip config before running knip. See
[Writing target definitions](../extending/writing-targets.md).

## Next

- [Labels](labels.md)
- [Caching](../workspace/caching.md)
- [Default targets](../extending/default-rules.md)
