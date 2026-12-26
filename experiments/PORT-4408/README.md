# PORT-4408: observed keys

An experiment beside `@smthrs/keys` and `@smthrs/step-cache`. Nothing in the
repository imports it.

## The job

> I changed one part of what my flow reads. Run only the steps whose answer
> could change, and tell me what made each of them run.

A step key is one digest over the whole declared input. The guides teach
`idempotencyKey: (input) => JSON.stringify(input)`, and 15 of the 22 pattern
modules hand every member the caller's whole `input`, so one edit re-keys every
step. `docs/flow-builder/design.md` lists it as a known loss: "editing the
payload re-keys all eight shards". `smthrs runs why` then reports
`step_key_changed` for each step and cannot name the input that changed.

## What this does

`Observed.toLayer(action, body)` replaces `action.toLayer(body)` on the released
engine. The body gets a read-only view of its payload that records what it
reads. The result is stored under what was read and what it said there. A later
run reuses it when every one of those reads comes out the same.

```ts
Observed.toLayer(Review, ({ shard }) => review(shard), { traced: ["index"] })
```

Every key is an ordinary `key1_` key from `deriveKey` in the existing step-cache
table, written through the engine's own store. The engine's lookup still comes
first and is unchanged.

Two things stay in the key even if nothing reads them:

- Top-level scalars such as `attempt` or `round`, which exist to make a step run
  again. `traced` opts one out.
- Anything the declared key adds to the payload, such as a prompt version.

## Three ways, same bodies and inputs

Bodies run after one edit, on the real engine with the shipped `MapReduce` and
`CheckSuite` patterns:

| Edit | Whole-input key (today) | Key narrowed by hand (best today) | Observed |
| --- | --- | --- | --- |
| One diff of 8 / 32 / 128 packages | 9 / 33 / 129 | 2 / 2 / 2 | 2 / 2 / 2 |
| A member nobody reads, 32 packages | 33 | 0 | 0 |
| Reorder 32 packages | 33 | 1 | 1 |
| Every diff, 32 packages | 33 | 33 | 33 |
| `settings.locale`, 5 checks | 5 | 1 | 0 |
| A check starts reading `license`, then `license` changes | 5, right | 1, **stale answer** | 2, right |
| Says which input made a step run | no | no | yes |

Median wall time for one edited diff of 16, four bodies at a time:

| Body takes | Whole-input key | Narrowed by hand | Observed |
| --- | --- | --- | --- |
| 2 s | 11.5 s | 5.0 s | 5.6 s |
| 250 ms | 2.2 s | 1.2 s | 1.6 s |

A hand-narrowed key is as precise, until a body reads something its author did
not list. Then it returns an old answer and says nothing.

## Run it

Needs Node 22.19 or later and the packages in `package.json`.

```sh
npm run check
npm test
npm run demo
npm run bench:edits
npm run bench:cost
```

## Evidence

- 8,000 random bodies over random documents and edits: 1,769 reused, 0 wrong,
  1,846 possible.
- 200 random edit histories through the SQLite store: an exact key reused 44
  steps, observed keys 573, of 639 possible, 0 wrong.
- Four controls each forget one kind of read (missing members, presence, member
  names, container kind). All four produce wrong answers, so the test can fail.

## What it costs

Per step the engine did not already have, on a loaded 4-core machine, median ms:

| Payload | Exact key and lookup | Observed hit | Observe and record |
| --- | --- | --- | --- |
| 1 KiB | 0.5 | 0.7 to 1.1 | 7 to 15 |
| 91 KiB | 1.0 | 7 to 11 | 11 to 64 |
| 921 KiB | 7 to 11 | 52 to 79 | 61 to 265 |

A recorded result adds a row of 0.3 to 25 KB. A miss with all 8 shapes learned
makes 16 store reads. The larger cost is outside this code: the engine persists a
reused body as a full attempt, not as a cache hit. That is most of the gap between
the last two columns of the wall-time table. This is worth paying for model calls
and builds, not for steps that take a few milliseconds.

## Keys already stored

They stay valid and still answer first. Nothing is rewritten, migrated or
renamed. An old entry does not say what was read, so the first edit after
adoption still runs every step. Going back to `action.toLayer(body)` leaves some
unused `key1_` rows, which an expiry sweep removes like any other.

## Limits

- A body that serializes its whole input depends on all of it and gains nothing.
- Only the payload is watched. A closure, the clock or an undeclared file is as
  invisible as it is today.
- The payload is read-only plain JSON. Writing to it, `structuredClone(payload)`
  and reading it after the step settles all throw. Payloads holding a `Date` or
  a class instance run untraced.
- Steps are left alone when they declare `ttlMs`, a narrower scope, written
  files, unmeasured read globs, or no hard boundary, version, key or environment.
- A run can name the input behind a rerun only while its caller keeps the last
  run's receipts and passes them as `Base`. They are not stored.
- One family learns 8 shapes. After that, new ways of reading are not recorded.
- The engine journals a reused body as an attempt that ran. Receipts are the
  only place that tells them apart.
- Evicting a bad result means evicting both its engine key and its receipt key.
- Rows name the members a body read and hold digests of their values. A digest of
  a short value can be guessed, so treat them like the results beside them.
- Two identical steps running at once both run.

## Decision

EXPERIMENT: opt in per step, for expensive steps that receive more than they use.

Run it in shadow on 1,000 executions of two real flows, always running the body
and comparing. Make it the default for whole-input keys if at least 25% of bodies
could have been skipped with no wrong reuse and under 5% added time. Drop it on
one wrong reuse of a deterministic step, or below 10%. Shadow mode is not built.
