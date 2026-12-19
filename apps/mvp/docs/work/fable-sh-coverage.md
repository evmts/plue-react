---
title: Exercise terminal sessions, storage and routing at smithers.sh
owner: Fable
status: done
area: sh
updated: 2026-12-18
links: [../../../sh/test/TerminalSessionJourneys.test.ts, ../../../sh/test/ShellCore.test.ts, ../../../sh/test/ShellCore.fuzz.test.ts, ../../../sh/spec/shell-kernels.mjs, ../../../sh/test/ShellCore.bench.ts]
---

## Gaps after dff95e84ea

The previous coverage round exercised the CI viewer. The shared terminal had
one local server journey and a separate shell-pipe editor scenario. The two
property suites exercised CI projection and cloud gifts. CI viewing was the
only Vitest benchmark file. Existing routing assertions covered several bad
return paths but missed a horizontal tab. A sign-in property failed on seed
`20261262` because URL parsing stripped the tab and changed the destination.
The production change extends the return-path control check. The property
always exercises the regression and also checks valid destinations.

## Repeat from apps/sh

- `pnpm exec vitest run test/TerminalSessionJourneys.test.ts test/ShellCore*.test.ts`
  runs 20 end-to-end journeys, 20 units and 20 seeded properties. The journeys
  use real local HTTP, WebSocket, SQLite and shell processes. They include
  editor input, lease transitions, late viewers, command timeouts, workspace
  sharing and scratch changes. They use local fixture identities and exclude
  browser rendering, a hosted login and Cloudflare deployment.
- Units check control sequences, counters, request IDs, lease and policy
  decisions, repository names, binary manifests and Git objects. Properties
  include a screen model, socket traces, an independent directory tree,
  merge outcomes and exact price formatting. Use `EFFECT_FUZZ_SEED` and
  `EFFECT_FUZZ_EXECUTIONS` to replay or extend the default 100 runs per property.
- `pnpm run verify:shell` checks 20 production-derived formulas with Z3.
  `pnpm run verify:ci` includes these and the earlier viewer proofs. The
  models cover cursor and history movement, resize bounds, rate windows,
  quota priority, lease grants and billing arithmetic in both stores. They
  check selected expressions over mathematical numbers and booleans.
  JavaScript rounding, persistence and concurrent effects remain outside
  those models.
- `pnpm run benchmark` includes 20 new workloads covering editing,
  redaction, lease changes, broadcast, rate limits, manifests, merging and
  Git object construction. Output checks surround measurement. Compare median
  and p99 latency on the same host. There is no timing gate.

## Authorship

Claude Code reported `claude-fable-5-2`. Fable selected the gaps and wrote
the checks and correction. After a restart Fable reconstructed the change
from its original report and the recorded validation results. Codex set up
the isolated checkout, ran commands, reported failures and review findings,
and handled this note and landing.

## Local validation

On Node 26.15.1, both app and worker type checks passed. The 60 new runtime
tests and 35 related existing tests passed together in 10.64 seconds. The
20 properties also passed 500 cases each from seed `3167`. All 20 new Z3
5.5.0 proofs passed in 0.17 seconds and all 40 benchmarks from both rounds
passed in 15.57 seconds. The terminal journeys also passed in shuffled order.
Isolated regressions caught a shorter replay buffer, a two-position cursor
step, a lost charge cap, a longer escape sequence limit and incomplete fan-out.
