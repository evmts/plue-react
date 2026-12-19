---
title: Pass the listening port to local sandbox commands and check shell boundaries
owner: Fable
status: done
area: sh
updated: 2026-12-19
links: [../../../sh/test/SiteAndHubJourneys.test.ts, ../../../sh/test/EdgeUnits.test.ts, ../../../sh/test/EdgeProperties.fuzz.test.ts, ../../../sh/test/EdgeKernels.bench.ts, ../../../sh/spec/edge-kernels.mjs]
---

## What the first reverse round found

At `709e9831ce` the earlier 300 checks passed. Local sessions used ephemeral
ports but no check asked a sandbox process to reach the hub it was given.
The new command journey observed port zero. Both the interactive shell and
one-shot commands now get the port assigned by the listener. The journey
checks the value and calls the local health endpoint from a child process.

Claude Code reported `claude-fable-5-2`. Fable chose the gaps, wrote the
100 checks and made the production fix. Codex ran validation, returned
diagnostics, reviewed the changes and handled this note and landing. The first
attempt with Gemini reached its quota during review and contributed no files.

## Local reproduction in apps/sh

- `pnpm exec vitest run test/SiteAndHubJourneys.test.ts` runs 20 local HTTP
  journeys with a real hub, SQLite, shell, isolated site fixtures and accounts.
  They exercise page and asset delivery, repository access, quotas, fork
  visibility, command execution and storage. They exclude a browser, hosted
  OAuth and live public imports.
- `pnpm exec vitest run test/EdgeUnits.test.ts test/EdgeProperties.fuzz.test.ts`
  runs 20 units and 20 seeded properties. These include object and transaction
  semantics, actor normalization, approval lists, connection eviction and
  SQLite selection of the latest eligible run. Use `EFFECT_FUZZ_SEED` and
  `EFFECT_FUZZ_EXECUTIONS` for replay.
- `pnpm run verify:edge` checks 20 production-derived decisions including
  source import limits, terminal dimensions, cache retention, canary timing
  and pricing clamps. Z3 requires a witness to the assumptions and rules out
  a counterexample. The models cover selected expressions and branch effects.
  They exclude concurrent execution, persistence and floating-point error.
- `pnpm exec vitest bench --run --reporter=verbose --silent=false test/EdgeKernels.bench.ts`
  runs 20 workloads with output assertions, from local storage transactions
  to connection admission and request routing. Compare median and p99 on
  the same host. Timings are observations with no pass threshold.

## Verification

On Node 26.15.1, Vitest 5 and Z3 5.5.0 both typechecks and the Vite build
passed. The 60 new runtime cases and 87 related cases passed in 13.06 seconds,
all 80 combined proofs passed and the 20 new benchmarks passed in 16.30
seconds. The 20 prior platform Playwright journeys passed in 11.1 seconds.
All new journeys passed shuffled. The properties passed 100 trials each
from seed 20261219 and 500 each from seed 3167. Temporary copies caught
all five deliberate changes, one per category. They restored the unbound
port, allowed an extra canary worker, picked the oldest eligible run,
truncated pre-1970 dates and admitted one extra terminal client.
