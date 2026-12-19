---
title: Verify repository publication, overlays and replication
owner: Codex
status: done
area: sh
updated: 2026-12-19
links: [../../../sh/test/RepositoryJourneys.test.ts, ../../../sh/test/RepositoryUnits.test.ts, ../../../sh/test/RepositoryProperties.fuzz.test.ts, ../../../sh/test/RepositoryStorage.bench.ts, ../../../sh/spec/repository.mjs]
---

## Reverse round three

Codex started from `d868fe1e` after the two Fable sessions. Coverage already
included a successful rebase, tree codecs, delegated commits and protected
main. This round targets repository clients recovering from partial work,
competing writers, replica transfers, package caches and durable metadata.
No production changes were needed. An initial journey incorrectly expected
an ordinary workspace fork to start clean. Only independent forks default to
a clean overlay. The corrected test verifies retention after parent discard.

## Local reproduction in apps/sh

- `pnpm exec vitest run test/RepositoryJourneys.test.ts` exercises 20
  journeys over loopback HTTP with isolated repositories, local SQLite and
  synthetic browser sessions. It covers storage clients without hosted OAuth,
  external peers or native filesystem mounts.
- `pnpm exec vitest run test/RepositoryUnits.test.ts test/RepositoryProperties.fuzz.test.ts`
  runs 20 isolated units and 20 properties over fresh in-memory stores.
  Replay with EFFECT_FUZZ_SEED and EFFECT_FUZZ_EXECUTIONS. Seeds 20261219,
  3167 and 1 passed 100, 500 and 1,500 cases per property. Journeys passed
  shuffled with seed 9929.
- `pnpm run verify:repository` checks 20 source-derived decisions with Z3.
  The checks require witnesses for each listed outcome and exclude a
  counterexample to the specification. They cover local guards, returned
  values and intended writes under successful reads and well-formed records.
  Atomic persistence, concurrency and transport are outside these models.
- `pnpm exec vitest bench --run --reporter=verbose --silent=false test/RepositoryStorage.bench.ts`
  runs 20 workloads with result checks before and after timing. Compare
  median and p99 on the same machine. Several workloads include setup to
  keep mutations isolated. Others deliberately reuse warm state.

## Verification

All five temporary regressions were detected. A regular fork lost its draft,
a batch rejected exactly eight MiB, the mirror fetched already readable files,
prefetch allowed 129 objects, and ancestry stopped at the first parent.
The new benchmarks took 6.81s locally. The related storage, CLI and hub
run passed 188 cases including the 60 new runtime cases.

On Node 26.15.1, Vitest 5, Chromium and Z3 5.5.0, the two comparisons
together passed both typechecks, 340 Vitest cases (35.67s), 20 Playwright
journeys (9.7s), 120 proofs and 120 benchmark checks (56.17s). Reproduce
with the 17 Vitest files listed below, `pnpm exec playwright test e2e/platform-flows.spec.ts`,
`pnpm run verify:ci` and `pnpm run benchmark`.

```sh
pnpm exec vitest run --no-file-parallelism \
  test/{CiJourneys,CiProjection,CiProjection.fuzz,ShellCore,ShellCore.fuzz,TerminalSessionJourneys}.test.ts \
  test/{PlatformSecurityAndStorage,PlatformFuzzProperties,EdgeUnits,EdgeProperties.fuzz,SiteAndHubJourneys}.test.ts \
  test/{HubProperties.fuzz,HubUnits,CommandLineAndAgentJourneys,RepositoryJourneys,RepositoryProperties.fuzz,RepositoryUnits}.test.ts
```
