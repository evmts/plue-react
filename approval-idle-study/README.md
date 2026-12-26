# Approval idle study

Would releasing a worker while its run waits for approval save enough to build?

**Result: not certified, so no release prototype was built.** The harness and
gate work, but there are no 30 recorded approval waits to feed them. With
scripted waits, the script decides the answer: the same harness gives 13% at a
0.5 s wait and 77% at 8 s.

Base: `smithersai/smithers` main at `5e88e7594b4948416e1e8f4fc92a957bc972fb60`.

## What main does today

- **`AgentSession` holds the machine.** `heldSandbox` in
  `packages/smithers/agent/src/AgentSession.ts` keeps a run's sandbox through a
  park, until the run settles or the executor closes. This is the reclaimable time.
- **The hosted app already sleeps idle machines.** By its docs
  (`apps/mvp/docs/features/sandbox-tools.md`), `sandbox/Keep` saves the working
  copy and stops a machine 15 to 16 minutes after its last activity. Releasing at
  the moment of parking could save at most those minutes per wait there.

## Gate

Fixed before the first run, in `gate.mjs`:

| Reclaimable share of occupied time, after checkpoint and restore | Verdict |
| --- | --- |
| at least 30% | go: prototype, then 20 of 20 correct resumes |
| 15% to 30% | report only |
| under 15%, or any lost file or duplicate side effect | kill |
| any scripted wait, or fewer than 30 runs | not certified |

## The 30 runs

Real: `AgentSession`, the SQL-backed engine's park and resume, `DirectorySandbox`,
files and commands. Scripted: the agent's work (no model), 1 s active on each
side of the wait, and the wait. Five waits, three tree sizes, two repeats.

| Scripted wait | 20 files | 200 files | 2,000 files (8 MB) |
| --- | --- | --- | --- |
| 0.5 s | 13.9% | 14.6% | 13.0% |
| 1 s | 26.3% | 27.3% | 25.1% |
| 2 s | 43.6% | 43.7% | 42.3% |
| 4 s | 62.2% | 62.1% | 60.4% |
| 8 s | 76.8% | 76.6% | 75.8% |

Pooled: 55.0%, which describes the chosen waits and nothing else. Every run held
its machine for the whole wait. Checkpoint plus restore took at most 166 ms, all
restored trees matched, and each run's side effect landed once.

These runs resumed on the machine they kept. They are not the 20 resumes after a
release that the gate asks for.

## What the costs do settle

Shortest wait that reclaims 15% / 30% of a run:

| Active time | Restore 0.17 s (measured) | 3 s | 52 s |
| --- | --- | --- | --- |
| 2 min | 21 s / 52 s | 25 s / 56 s | 82 s / 126 s |
| 10 min | 106 s / 257 s | 109 s / 261 s | 167 s / 331 s |
| 30 min | 318 s / 772 s | 321 s / 776 s | 379 s / 846 s |
| 60 min | 635 s / 1543 s | 639 s / 1547 s | 696 s / 1617 s |

3 s and 52 s are wake times the repository's docs quote for Cloudflare: a vendor
range's upper end, and one production wake. Neither was measured here.

The only public human timings found are in the maintainer's review queue
(`apps/maintainer-site/queue`): two answers, after 1.4 and 2.1 hours, and 21 items
still unanswered, 20 of them after more than 50 hours. Waits like that would pass
easily. They are design and code reviews, not run approvals, so they don't count
toward the gate.

## Finishing the study

1. Export 30 consecutive real approval waits in the format at the top of
   `gate.mjs`, with `provenance: "observed"`. Include quick approvals.
2. Take `checkpointMs` and `restoreMs` from the provider that would be released,
   container start included.
3. Run `node gate.mjs observed.jsonl`. Prototype only on `go`.

A prototype can't just close the machine's scope: the default `DirectorySandbox`
deletes its directory and `ContainerSandbox` removes its container on close. It
has to save the files durably first, and restore them before the body re-enters.

## Limits

- One 4-core Linux host, three runs at a time, warm page cache.
- Directories, not containers. No Docker daemon was available.
- Files only. Running processes and memory are not saved.
- In-memory SQLite, so no process restart was exercised.

## Reproduce

Needs Node 24 and a Smithers checkout with its dependencies installed.

```sh
node --test gate.test.mjs
export STUDY=$PWD SMITHERS_CHECKOUT=/path/to/smithers
export STUDY_OUT=$STUDY/results/runs.jsonl STUDY_SCRATCH=/path/to/scratch
(cd "$SMITHERS_CHECKOUT/packages/smithers/agent" && npx vitest run --config "$STUDY/vitest.config.mts")
node gate.mjs results/runs.jsonl
```

The collector takes about 70 seconds and leaves its trees in `STUDY_SCRATCH`.
