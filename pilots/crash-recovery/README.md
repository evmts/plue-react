# Crash recovery pilot: check before repeating an approved action

When a process dies while sending something to another service, should recovery
send it again? This pilot kills real client processes on the real Smithers
engine and compares three answers over the same 300 cases.

| Arm         | What the send step does after a crash                                                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------------ |
| `baseline`  | Its own step, repeated with the same idempotency key                                                               |
| `current`   | What Smithers documents today: `Action.once`, or an unkeyed `irreversible` step when the provider has no lookup    |
| `candidate` | `settledOnce` in `src/settledOnce.ts`                                                                              |

## Result

Smithers source `a4a8f402f83305a8da8025b391e87feb38f1b509`, packages `1.0.0-rc.29`, Node 22.24.0.

| Criterion                                   | Go     | baseline | current | candidate |
| ------------------------------------------- | ------ | -------- | ------- | --------- |
| Trials with a duplicate effect              | 0      | 105      | 10      | **0**     |
| Trials with conflicting decisions           | 0      | 0        | 0       | **0**     |
| Unresolvable cases stopped                  | 100%   | 0/60     | 60/60   | **60/60** |
| Lookup-capable cases recovered              | >= 95% | 150/210  | 200/210 | **210/210** |

The candidate meets every go criterion and neither kill condition holds: it made
no duplicate, with no revision after its first valid run, and the baseline does
not match it.

**Most of the gain is already in Smithers.** `current` differs from the candidate
in one cell: a provider that finds by key but does not enforce it, when the dead
client's request lands after recovery has looked. `current` duplicated all 10 of
those cases. Smithers documents that window and accepts it for GitHub comments,
issues and reviews (`apps/mvp/docs/proposals/durable-external-effects.md`).
The 10 cases are placed in the window on purpose. They show that it is real, not
how often it happens.

Where the provider enforces the key, all three arms recover all 90 cases. Prefer
such a provider: there, the candidate adds nothing.

## What the candidate adds

`settledOnce` uses `Action.effectKey` and the engine's own evidence that an
attempt was interrupted. It has no ledger, lease or retry loop.

1. After a crash, an absent object counts as proof only once the provider's bound
   on in-flight requests (`settlesWithinMs`) has passed and a second lookup agrees.
2. With no lookup, or no bound and nothing found, it fails with `OutcomeUnknown`
   and a person decides. The engine records that once, so every client reports it.

The cost is a wait of `settlesWithinMs` whenever the first lookup after a crash
finds nothing. A normal first send does not wait.

## Method

- Six crash points, 50 cases each: before dispatch, before send, in flight,
  applied with no reply, reply not recorded, and recorded but not finished. Each
  has 20 `lookup`, 15 `enforces-key` and 15 `opaque` provider cases.
- One client is stopped with `SIGKILL` at the crash point. It is then restarted
  while a second client starts, and both race to recover one execution over one
  SQLite file. Each reports a decision.
- The fake provider is a local HTTP server that outlives the clients and counts
  effects. Effects are counted only after nothing is in flight.
- *Unresolvable*: the provider is opaque and the send may have started (60 cases).
  *Lookup-capable*: the provider can find by key (210 cases). *Conflicting*: the
  clients disagree, or one claims an effect the provider never made.
- A trial that crashes anywhere but its crash point is marked invalid and fails
  the run. There were none.

## Limits

- `settlesWithinMs` must be true. The fake provider guarantees 4 seconds. This
  pilot did not establish a bound for GitHub or any real provider. Without one,
  the candidate stops when the first lookup after a crash finds nothing.
- Lookups here are complete and current. A provider whose reads lag needs a bound
  that covers the lag.
- Clients die; they are not paused. A frozen process that wakes and sends later is
  not tested, nor are two hosts, PostgreSQL, a crash of the provider, or a second
  crash during recovery.
- Stopping is conservative: 15 of the 60 stopped cases had sent nothing.
- The run used Node 22.24.0. The repository's own gates use 26.15.1.

## Run it

```sh
npm install --ignore-scripts --legacy-peer-deps
npm test
node src/run.ts <scratch-dir> results/crash-trials.json   # about 6.5 minutes on 4 cores
node src/run.ts <scratch-dir> <results-file> 8 7          # every 7th case, under a minute
```

Nothing contacts a real service. Trial directories are left in the scratch
directory. Counts by crash point are in `results/crash-trials.json`.
