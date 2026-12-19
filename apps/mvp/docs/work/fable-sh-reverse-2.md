---
title: Prepare storage on agent open and check hub decisions across callers
owner: Fable
status: done
area: sh
updated: 2026-12-19
links: [../../../sh/test/CommandLineAndAgentJourneys.test.ts, ../../../sh/test/HubUnits.test.ts, ../../../sh/test/HubProperties.fuzz.test.ts, ../../../sh/test/HubKernels.bench.ts, ../../../sh/spec/hub-kernels.mjs]
---

## Reverse round two

Starting at `05b00060`, a separate Claude Code session reported
`claude-fable-5-2`. Fable chose and wrote 100 checks. Codex ran them,
returned review findings, verified the fix and handled this note and delivery.

An agent could open a scratch sandbox but its first fork failed with
"Repository not added." Opening it over HTTP first made the same fork work.
Fable wired the existing storage preparation into the Code Mode open path
using the authenticated caller. Reverting just those changes reproduces the
failure on the stdio bridge.

## Reproduction in apps/sh

- `pnpm exec vitest run test/CommandLineAndAgentJourneys.test.ts` runs 20
  local CLI and MCP journeys including pairing, terminal replay, discovery,
  command execution and fork cleanup. They need child processes and loopback
  sockets. They exclude hosted identity and real terminals.
- `pnpm exec vitest run test/HubUnits.test.ts test/HubProperties.fuzz.test.ts`
  checks 20 units and 20 properties including ordering, branch normalization,
  ownership and shared state. The properties passed 100, 500 and 1,500 trials
  each at EFFECT_FUZZ_SEED values 20261219, 3167 and 1 respectively.
  Set EFFECT_FUZZ_EXECUTIONS to repeat a trial count.
- `pnpm run verify:hub` runs 20 Z3 checks over source expressions and
  branch effects including lease and stop transitions, capacity, request
  identity and terminal limits. Each requires satisfiable premises. These
  models exclude interleavings and distributed persistence.
- `pnpm exec vitest bench --run --reporter=verbose --silent=false test/HubKernels.bench.ts`
  checks results for 20 workloads including store contention, changeset stacks,
  agent discovery and client reads. Timing varies with local load.

## Verification

Both typechecks, 130 runtime cases (15.49s), all 100 combined proofs, these
20 benchmarks (10.88s) and the earlier 20 platform browser cases (10.3s)
passed locally. The CLI and agent journeys passed shuffled. The first proof
draft caught one of three mutations. After review, all three failed as
expected for wrong stop state, refusal of valid completions and a viewer
remaining in an empty lease. The other four categories caught the original
agent defect, reversed age ordering, broken branch normalization and stale
journal writes. Three overlapping workloads were replaced during review.
