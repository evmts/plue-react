---
title: Verify smithers.sh platform decisions and workflows
owner: Gemini
status: done
area: sh
updated: 2026-12-18
links: [../../../sh/e2e/platform-flows.spec.ts, ../../../sh/test/PlatformSecurityAndStorage.test.ts, ../../../sh/test/PlatformFuzzProperties.test.ts, ../../../sh/spec/platform-invariants.mjs, ../../../sh/test/PlatformKernels.bench.ts]
---

## Scope and authorship

Gemini started at `e025dfc036`, after the viewer and terminal rounds. Google
Antigravity CLI reported `gemini-4-neon-high`. Gemini selected the gaps, wrote
the checks and revised them after review. Codex provided the checkout, history,
test output, overlap review, isolated regression checks, this note and delivery.
No production change was needed.

The four previous Playwright specs ran 20 local cases with five skips. These
included one broad multiplayer workflow. The new cases follow separate
outcomes such as the parent-first merge rule, a conflict after another
changeset lands, and the quota banner after a fork is refused. A temporary
loopback hub keeps their repository state separate from the previous specs.
The previous Z3 suites targeted viewer and shell decisions. The previous
Vitest benchmarks covered those paths and file operations. Some new checks
exercise shared modules from a different direction, including SQLite-backed
progress uploads and agreement between the public and CitC tree serializers.

## Repeat in apps/sh

- `pnpm exec playwright test e2e/platform-flows.spec.ts` runs 20 journeys
  through Chromium and HTTP, including API-only cases. They exercise a built
  local site with fixture accounts. The suite skips remote deployments.
- `pnpm exec vitest run test/PlatformSecurityAndStorage.test.ts` runs 20 units
  covering store migrations, merge reconciliation, quota accounting,
  preferences, request handling and delivery state. Several run a component
  against an in-memory SQLite database.
- `pnpm exec vitest run test/PlatformFuzzProperties.test.ts` runs 20 properties
  using seeded generators and independent models, differential comparisons
  and metamorphic checks. Set `SH_FUZZ_SEED` to replay another seed.
- `pnpm run verify:platform` runs 20 Z3 proofs of decisions extracted from
  production TypeScript, including canary transitions, budget reservations,
  classifier limits and merge outcomes. Each checks domain satisfiability
  and rules out a counterexample. The models exclude concurrent execution,
  database durability and machine arithmetic outside the modeled domains.
  `pnpm run verify:ci` runs all three suites.
- `pnpm run benchmark` includes 20 new workloads with result checks, including
  SQLite queries, classifier updates, fork lifecycles and alert formatting.
  Compare median and p99 on the same machine. Timing has no pass threshold.

## Local results

Node 26.15.1, Vitest 5, Playwright 1.66 with Chromium 1259 and Z3 5.5.0.
Both app and worker type checks passed. All 160 new Vitest cases from the
three rounds passed together in 24.43 seconds. All 60 proofs passed in
0.67 seconds and all 60 benchmarks passed in 23.83 seconds. The new
properties also passed seeds `3167`, `20261219`, `1` and `4294967295`.
Playwright passed 40 cases in 19.1 seconds with the same five earlier skips.
Two additional copies of the 20 new journeys passed in 12.8 seconds.

In temporary copies, the checks caught discarded sidebar preferences,
stale request IDs, rounded holdbacks, missed classifier writes, a delayed
repeat alert and incorrect merge conflict classification.
