---
title: "Trampoline rounds and lineages"
description: "How a handoff opens the next round of a lineage, why the next round's execution id is derived rather than allocated, what maxRounds counts, and the two different ids this package calls a lineage."
sidebar:
  order: 6
---

A flow body can settle by naming the next round instead of returning a value.
That settlement is a handoff, and the chain of round executions it starts is a
lineage.

The lineage is the unit a user recognizes as "the run": a UI attaches to it, a
budget bounds it, and time travel addresses it. A round is one fully planned
graph inside it, with its own execution id and its own journal.

## Following a handoff is the caller's job

When a round settles as a handoff, the engine does not answer the caller with
it. It resolves the named target, decodes the handoff payload through that
target's own payload schema, derives the next round's execution id, and runs
it. One `execute` call therefore answers with the LINEAGE's value, and every
round underneath keeps its own identity.

Payload decoding uses the target registration's services, with caller
overrides taking precedence. The final success or declared failure must
also satisfy the originating flow's decoded schema. Different wire encodings
are compatible when their decoded values match. A mismatch is a defect.

With `discard: true`, admission returns round 0's execution id and the engine
follows handoffs in the flow registration's scope. Closing the submitting
caller's scope does not stop that work. Keep the registration open while the
lineage runs. A child lineage keeps its original parent on every round, so a
later round's completion wakes a parent parked behind it.

Two consequences follow from resolving the target by tag:

- The target must be registered with this engine. A handoff to an unregistered
  flow dies with `FlowNotRegistered`, naming both flows. The round itself is
  durable, so the lineage is not lost; what is wrong is the caller's wiring.
- The budget belongs to the lineage originator. A handoff to a flow with a
  different `maxRounds` cannot reset or replace the bound the lineage started
  with. The deadline is the originator's too: a round after a handoff runs
  under the lineage deadline the previous round stamped on its `Flow.Handoff`,
  which a durable store persists with the round it opens.

## Repeated authority stays bounded

Handoffs carry the intersection of the caller's authority, earlier handoffs,
and the target's declaration. Both the follower and durable store normalize
that intersection at every handoff: identical groups are retained once, and an
empty group still denies everything. Distinct restrictions remain conjunctive;
normalization never widens authority. Repeating the same restrictions therefore
does not add round-history-sized work to attenuation or state validation and
redaction. An old run's next successor is normalized without rewriting history.

The durable `handed-off` journal decision records `previousAuthorityGroups`
and `authorityGroups` alongside its lineage, round and next execution id.
The active span records `handoff.round`, `handoff.authorityGroups.before` and
`handoff.authorityGroups.after`. These counts reveal growth without logging
capability patterns or action payloads.

The offline SQLite measurement is `packages/smithers/test/roundperf.mjs`.
Run it from `packages/smithers` on a prepared test host with
`node test/roundperf.mjs`. It executes 50, 200 and 800 rounds, each with a
1 ms durable sleep and one recorded increment, asserting every result and
action's order. `ROUND_PERF_OUT` selects the artifact directory;
`ROUND_PERF_SIZES` changes the comma-separated sizes; `ROUND_PERF_PROFILE=1`
captures one late round. Per-round statement counts, returned row counts and
state-string bytes distinguish growing data from growing query counts. Wall
times are observations on a shared host, not test thresholds. The deterministic
regressions in `TrampolineFollow.test.ts` and the durable `Trampoline.test.ts`
bound repeated pattern reads and persisted authority groups respectively.

## Keep history out of the next payload

Each settled round retains its own state and journal for recovery and time
travel. With bounded payloads, one round adds bounded bytes and the lineage's
total retained history grows linearly. A fixed total database size is not the
contract. Carrying an ever-growing receipt array or map in a handoff copies
that history into every successor, making total storage quadratic.

The `issues/file-tree` cursor keeps only node numbers that a remaining row may
need as a parent. Leaf receipts and mappings whose final reference has passed
stay in the settled rounds' journals, not every later cursor. The action's
optional `forgetNodes` outcome makes that projection replayable; old outcomes
without it still decode, and the next newly executed action prunes a legacy
cursor. Necessary live parent mappings still scale with the plan's unresolved
references; the engine cannot bound arbitrary caller-owned input.

`node test/roundbytes.test.mjs` from `packages/smithers` runs the byte regression
on SQLite. It uses the synthetic roundperf flow and the real file-tree graph
and actions against its loopback fake, with a fixed parent frontier and many
leaf nodes. It records every round, asserts bounded late-round state/journal
bytes and linear total retained bytes, verifies every parent relation, and
reopens the database to check settled replay. No wall-clock threshold gates it.
`node test/roundbytes.mjs` retains the raw measurement; `ROUND_BYTES_NODES=1`
selects node leaves instead of issue leaves, `ROUND_BYTES_ASSERT=1` enables the
gate and replay check, and `ROUND_BYTES_OUT` selects a fresh artifact directory.
Byte columns count UTF-8 state JSON and journal payload plus metadata JSON,
excluding SQLite pages, indexes and attempt tables. Totals sum settled round
records, read after completion; timings are consecutive action-start intervals
and the first includes setup. File-tree completes all 267 rows (1,334 rounds),
retaining dense observations beyond the required first 800. The fake uses only
loopback HTTP, never a hosted service. Timing on the shared host is observational.

## The next round's id is derived, not allocated

Round 0's execution id is the one the caller executed, and it is also the
root execution id. Every later round's id is derived from the pair
`(rootExecutionId, ordinal)` through SHA-256.

Deriving rather than allocating is what makes the handoff at-most-once. A
process that dies between settling round N and opening round N+1 re-derives the
same id when it comes back, so the re-drive lands on the round that already
exists instead of starting a second copy of it.

Those derived ids are persisted as run rows, which makes the derivation a
compatibility surface rather than an implementation detail. Its preimage is
part of the package's durable contract, so an upgrade does not silently
re-address the rounds a lineage already opened.

## maxRounds counts rounds

`maxRounds` is declared on the flow and is a budget, not loop detection:
identical consecutive rounds are legal, and a runaway lineage is stopped by
counting rather than comparing.

It counts ROUNDS. A lineage bounded at `n` may open ordinals 0 through `n - 1`,
and the request for ordinal `n` is the one refused with
`Flow.MaxRoundsExceeded`. That makes `maxRounds: 1` mean "no handoff at all"
rather than "one handoff", which is what a reader of the number expects.

An absent budget is unbounded, which is the right default for a lineage whose
exit condition is its own branch. A budget that is not a positive safe integer
is refused with `InvalidRound`, as is a malformed root execution id or ordinal.

## Two ids are called a lineage

The word appears twice in this package, and they are different spaces.

| Name               | What it is                                                                                                                                                                         | Shape                      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| Trampoline lineage | Round 0's execution id, naming the chain of round executions one `execute` call follows. `Round` carries it as `rootExecutionId`.                                                  | A bare execution id.       |
| Journal lineage    | A run's position in its journal: the run id followed by the node path from the run root. `Lineage` mints it, and every durable record a run writes carries it as `meta.lineageId`. | A versioned encoded tuple. |

The shapes differ, so a value from one space is never an address in the other,
and `meta.lineageId` on an engine record always means the journal one. Each
space has its own brand, `Round.RootExecutionId` and `Lineage.JournalLineageId`,
so `Round.initial(Lineage.root(id))` does not compile.

A subflow is a separate run with its own journal, so nesting is a lineage EDGE
rather than a longer id: the node path only ever grows inside one run, and no
engine node contributes a segment today. `Lineage` therefore exports only
`root`; a path constructor arrives with the first node that contributes a
segment.

## Related

- [Execution identity](./execution-identity.md): why every round is a separate
  execution id, and what joining one means.
- [The API reference](../api.md) for `Round.initial`, `Round.next`,
  `Round.executionId`, and `Lineage.root`.
