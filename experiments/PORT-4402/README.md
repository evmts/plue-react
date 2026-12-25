# PORT-4402: move a run to another host while it runs

Experiment beside `@smthrs/engine-store`. It changes nothing in the package.

**The job.** Someone starts an agent on a laptop and closes the lid. They want the
same run to go on in the cloud, or on a teammate's machine: finished steps kept,
nothing sent or published twice, approvals and timers intact. Today they cannot.
Decision 0011 of the app says it plainly: "A run belongs to one browser profile.
Other devices see its results through sync but cannot take over a running task."

**What this does.** `depart` stops the run at its next step boundary and turns it
into one message. `adopt` puts that message into another host's database, where the
unmodified engine carries on. The host that was left can no longer run it, even from
a process that has never heard of the move, because its database refuses.

```
node demo.ts
```

## Compared on one input

A six-step release (four sealed steps, two irreversible), parked on an approval on
the laptop and continued in the cloud. The approval reaches both hosts.
`node bench.ts compare`:

| Way to continue elsewhere | Sealed steps repeated | Irreversible steps repeated | The laptop afterwards | Sent |
|---|---|---|---|---|
| Start over | 4 | 2 | also finishes it | 0 KB |
| Start over with a perfect shared step cache | 0 | 2 | also finishes it | 0 KB |
| `DisasterRecovery.backup` + `restoreAndFence` | 1 | 1 | also finishes it | 555 KB |
| Handoff | 0 | 0 | refused | 38 KB |

A backup repeats nothing if a person remembers to stop the laptop's copy first. It
still copies the whole store, and only into an empty directory.

| | Handoff | Backup and restore |
|---|---|---|
| Store of 10 runs (1.1 MB) | 38 KB, 30 ms | 1.0 MB, 85 ms |
| Store of 1,000 runs (64 MB) | 38 KB, 27 ms | 57 MB, 2.4 s |
| Store of 5,000 runs (317 MB) | 38 KB, 25 ms | 287 MB, 10.5 s |

Medians on a loaded 4-core machine (load average 13 to 16); byte counts do not
depend on load. The backup times at 1,000 and 5,000 runs are one and three samples.
These rows move a parked run and predate the last fixes to how a working run is
stopped, which a parked run does not reach.

The other way to continue anywhere is one shared database from the start. A run of
six steps then makes about 530 to 630 round trips: 14.4 s with the database 20 ms
away against 0.6 s locally (`bench.ts remote`, over an embedded PostgreSQL, which
took 2.4 s with no delay). It also needs the network for every step.

Runs that never move showed no slowdown we could measure (195 ms against 198 ms, and
272 against 286, medians of 24 batches); the triggers add about 2 microseconds to a
write. The spread is wide enough to hide a few percent. Keeping the handoff's own
connection open beside the engine measured between 2% faster and 19% slower over four
runs, which is unexplained, so a real version should share the engine's connection.

## How it stays safe

- **One transaction gives the run up.** It checks that no step is working, parks the
  run tree and marks it departed. From then on triggers refuse every write to it.
- **The destination decides once.** A capsule names one database, by its durable
  identity, and one hop. Adopting it twice returns the first receipt. After
  `decline`, it can never be adopted, so `reclaim` can hand the run back.
- **A lost message is sent again.** A departed run cannot change, so `export` returns
  the same bytes.
- **Steps are not cut short.** A run asked to leave starts no new step. An open wait
  does not count as work, so an agent that listens while it works still leaves at its
  next step. `whenBusy: "interrupt"` moves a run anyway, as if its host had crashed,
  but never while an irreversible step without an idempotency key is running.

It refuses what it cannot carry: a child without its parent, a compensable step
(its undo snapshot is in the host's repository), or rows in a table it does not know.

## Files

| | |
|---|---|
| `src/Handoff.ts` | `depart`, `export`, `adopt`, `decline`, `reclaim`, `whereabouts` |
| `src/Capsule.ts` | the message: rows, files, digest |
| `src/Fence.ts` | the move record, the refusing triggers, the step boundary |
| `test/Handoff.test.ts` | what moves, what is refused, SQLite to PostgreSQL and back |
| `test/Adversity.test.ts` | `kill -9` at five points; random orders over three hosts, with a control; a working run bounced between two |
| `bench.ts`, `demo.ts` | the numbers above; the short version |

`node_modules` must hold the `@smthrs/*` 1.0.0-rc.29 packages. Then:

```
node node_modules/vitest/vitest.mjs run
HANDOFF_POSTGRES_URL=postgres://... node node_modules/vitest/vitest.mjs run -t PostgreSQL
node bench.ts compare | scale 10 1000 | pause | overhead | remote
```

## Limits

- Lanes that always overlap leave no boundary, so such a run leaves when they line up
  or end. It leaves sooner on a host that drives in slices (`EngineStore.Driver`,
  tested). The engine's own `step` hook is where a real version would hold new steps.
- A capsule holds everything the run was given and produced, in the clear, and its
  digest proves integrity, not origin. Send it only over an authenticated channel.
- If the destination is destroyed after adopting, the origin has no safe way to know.
- A run that comes home within milliseconds can meet the engine still ending its last
  drive. The run finishes by itself (within 0.5 s in 30 of 30), but in 3 of 30 the
  caller's `execute` was interrupted first.
- The engine names journal sources by host, so inspection lists finished steps once per
  host that drove the run. It does so today when another host resumes a run.
- A late approval at the old host fails with the database's constraint error. A
  caller has to ask `whereabouts` to explain it.
- Departed rows stay at the origin; retention does not remove them yet.
- Not covered: the browser's SQLite, a real PostgreSQL server, two engine versions,
  moving the transport itself.

## Decision: EXPERIMENT

Build it into the engine if, on the app's own agent runs, at least 95% of moves leave
at a step boundary within 30 s without interrupting a step, no step runs on two hosts
in 10,000 random moves with crashes, and ordinary runs slow by less than 2%. Drop it if
any step runs twice, or if fewer than half of real runs are free of compensable steps.
