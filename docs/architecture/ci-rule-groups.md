# Loading CI rules on demand

## Current boundary

The CLI imports [Split](../../packages/ci/src/decompose/Split.vibe) directly.
It loads the typed command
analyzers when a caller requests diagnostics or per-file analysis, or when
the existing Vitest shard check fires. That check looks for at least 16 files
in the tree and a mention of Vitest in a step or a package script.
The replay path also defers Zig discovery until it has a recognized Zig
build. Static generation never requests that discovery. Eligibility
is stricter. A mention alone never authorizes a split.

The public [decomposition API](../../packages/ci/src/decompose/index.ts)
still exports synchronous inspection helpers. Using that entry in the CLI
would bring those imports back into the startup path. The [bundle test](../../packages/ci/scripts/build-launcher.test.mjs)
follows static imports through shared chunks to check this boundary.

This first step defers module evaluation. The package still contains the
code. Everything below is a proposed interface and rollout plan.

## Separate the planner from the rules

Keep workflow inventory, shell parsing, job ordering, workspace scoping,
script chains, eligibility, rendering and replay in the core. A first-party
rule package supplies a verified transformation for one tool. The planner
owns the complete inventory even if it finds no matching rule.

1. Collect file names and parse commands and the package scripts they invoke.
   Use a small built-in table of command signals to discover candidate groups.
   A `go.mod` in a vendored example alone loads nothing.
2. Resolve the union of candidates once per plan. Apply explicit disables
   before reading the cache or fetching a group. Keep commands scoped to
   their workspace, toolchain and job variant.
3. Run workspace scoping and chain expansion in today's order. Give each
   remaining original step to matching groups in stable id order. Each sees
   the same original step. Never feed the output of one group into another.
4. Admit at most one proposal. If two groups claim a step, keep it whole
   and report the conflict. The same fallback applies to an invalid proposal,
   an unavailable capability or a rule that declines. A failed required load
   during generation has a stricter policy below.

Start with Vitest. It has a native partition flag and a working
[sharding implementation](../../packages/ci/src/decompose/Vitest.ts).
Extract the recognizer and configuration reader behind a small interface.
Keep the existing [safety checks](../../packages/ci/src/decompose/Typed.ts).
Give TypeScript diagnostics their own group once shared readers have a
stable boundary. Zig discovery runs repository code and needs a separate
sandboxed process capability. Keep it out of static generation.

## First contract

A sketch for a single-partition strategy follows. The host supplies parsed
facts and a bounded file reader. It resolves normalized paths inside the
checkout, rejects escapes through links, caps file counts and bytes, and
distinguishes absent files from incomplete reads. Budget exhaustion keeps
the step whole. No host credentials or secret values enter the facts.

```ts
type Decision =
  | { kind: "keep"; reason: string }
  | { kind: "shard"; count: number; parallel: boolean }

interface Group {
  readonly contract: 1
  readonly id: string
  readonly refine: (step: StepFacts, repo: RepoFacts) => Decision
}
```

The core validates the return value at runtime and renders the tool's
registered flag at the parsed argument boundary. Rules cannot submit shell
text. For Vitest, require a supported invocation, known test discovery,
a safe install prefix, no coverage or early-exit mode, no existing partition,
and no downstream dependency on the unsplit result. Enforce a whole number
from 2 to 16 and emit every index exactly once. Preserve the source id,
job dependencies, conditions, environment, runner, working directory,
matrix, timeout and secret references. Derive allowed shared directories in
the host. Reads under a shared directory can be excluded from observation.

For example, suppose a web job runs `vitest run` and a services job runs
`go test ./...`. The core discovers both command signals. If the Vitest
rule proposes two safe shards, the web job gets `--shard=1/2` and
`--shard=2/2`. Without a proven Go rule the services job runs unchanged.
A shared fixture edit invalidates every shard that reads it. Test discovery
changes must also invalidate stale assignments, even when a previous run
never opened a newly added file. Keep discovery inputs and membership in
the execution contract. A passing verdict alone cannot establish coverage.

## Second prototype for mixed repositories

Use Go to test whether the interface generalizes. Go has no Vitest-style
shard flag. A future contract would distinguish native indexed shards from
explicit package sets. The common check is that each unit belongs to exactly
one partition and all original units remain covered. A rule proposes a
partition. The host owns validation, flags and cache policy.

For a single-module `go test ./...`, first try this in shadow mode.
Propose a root package and disjoint subtrees using the known file names.
In the sandbox, verify the exact package sets with the pinned toolchain and
the same build tags, environment and platform as the whole command. File
names alone cannot establish package membership. Include root tests, newly
created packages, generated sources, test data, embeds and changes to the
module graph in the controls. Keep ambiguous commands, nested modules,
workspaces, coverage, shared side effects and unresolved flags whole.

Measure against Go's existing test cache and internal parallelism. Do not
silently force a cache bypass or assume the location of a shared cache.
Compare test identities, outputs, wall time and duplicated compilation.
Drop the proposal when those checks fail. This experiment can exercise the
same admission rules as Vitest without adding Go to the common startup path.

## Selection, delivery and reproducibility

An example of proposed repository settings follows.

```json
{
  "groups": { "vitest": "auto", "go": "auto", "python": "off" },
  "steps": [{ "job": "web", "name": "Browser contract tests", "groups": "off" }]
}
```

An explicit disable wins at every level. Validate selectors and report stale
ones. Preserve the existing meaning of `smithersCi.vitestShards`. Enabling a
package must never waive unrelated safety checks. Preserve manually owned
targets.

- Ship an allowlist of ids, command signals, exact versions, contract versions,
  sizes and file digests with the core. Generate a lock for the selected
  groups together with the workflow. A lock can only narrow the allowlist.
  Until a signed index exists, new trusted digests require a core release.
- Check bundled files and then an immutable digest-addressed store outside
  the checkout. Fetch only missing selected groups from a fixed first-party
  location when online. Verify the bytes before atomic publication and load
  those same verified bytes. Reject repository paths, alternate registries,
  install scripts, transitive downloads and arbitrary imports. Never run a
  package manager to install a rule from an untrusted workflow.
- Preseed offline runners and isolated containers with the locked set.
  A missing or corrupt locked file fails generation and drift checking before
  writing anything. During replay retain the original command, surface the
  infrastructure failure and exclude the sample from validated speed claims.
  Trusted modules execute with planner privileges. An interface alone
  provides no sandbox for third-party JavaScript.
- Pin and verify planner and executor releases independently. Record group
  digests and decisions in plan provenance. Include them in planning cache
  keys. Reuse execution results only when the full execution contract and
  implementation are unchanged. [The executor](../../packages/smithers/build/build-cli/src/Planner.ts)
  currently fingerprints the bundle directory. Splitting it into chunks
  alone cannot isolate invalidation. Before narrowing its fingerprint,
  prove that every shared dependency participates in each affected key.

## Prove each extension

Compare generated files byte for byte on pinned inputs and run the existing
inventory, decomposition, generation and replay tests. Test conflicts,
disabled groups, corrupt files, offline misses, hostile paths, incomplete
reads, duplicated indices and dropped flags. Shadow real suites and compare
test identities, counts, exit status and required outputs with the originals.
Include order-dependent failures and additions, deletions and renames.
Roll back the lock and workflow together on a mismatch.

Track cold install bytes and time, first plan, first verified result, warm
startup, cache transfers, wall time through verdict, CPU time and billed
minutes. Report median and p95. Separate initial setup from ordinary changes.
Compare the same commits on equivalent runners against the repository's
existing caches. Record regressions, failures, exclusions and unsupported
jobs for every cohort. Missing evidence remains unknown. An unchanged
workflow counts as parity only when it actually ran unchanged.

Prioritize groups by measured avoidable time and prevalence. Test Go against
its native cache, pytest with shared fixtures and plugins, Rust with shared
compilation, and JVM projects with their build tool's own cache. Keep the
original workflow when a change is slower or incomplete. A 10× fleet median
requires at least half the measured repositories to finish in a tenth of
their original time, including setup. A smaller import graph alone cannot
establish that result.
