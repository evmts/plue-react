# PORT-4400: go back to any commit

A SQLite store holds every durable run. When an upgrade, `smthrs gc`, a bug or a
lost disk damages it, today you can go back only to a full copy someone thought
to make. This experiment runs a follower beside the real `@smthrs/database`
that archives every commit, so any of them can be read, restored, or handed to
`DisasterRecovery` as a backup.

## Try it

Run from this directory, with the repository's dependencies installed. Tested on
Node 22.24 and 24.24, which run the TypeScript directly.

```sh
node demo.ts "$(mktemp -d)"                       # an upgrade drops data; go back
node ../../node_modules/vitest/vitest.mjs run     # tests; stores go to $TIMELINE_TMP
node ../../node_modules/typescript/bin/tsc -p tsconfig.json
node bench/compare.ts "$(mktemp -d)"              # needs about 700 MB
```

By hand, on any WAL store:

```sh
node src/cli.ts follow store.db archive
node src/cli.ts log archive
node src/cli.ts query archive before-schema-change "SELECT count(*) FROM links"
node src/cli.ts restore archive 2026-12-25T08:30:00Z restored.db
```

## How it works

- `src/Follower.ts` reads committed frames from the WAL. It always holds a read
  transaction, which stops SQLite recycling a frame before it is archived.
- `src/Archive.ts` stores one immutable copy of the database (a base) and, per
  commit, the compressed XOR of each changed page, in a SHA-256 chain.
- `src/Timeline.ts` opens a commit read-only by linking the base and writing the
  changed pages as a WAL beside it. `restore` also checks the base's hash.
- `src/StoreTimeline.ts` has the Effect layers. `layer` runs the follower as a
  child process. `layerWriter` makes `DurableWriter` answer only once the
  commit is archived.

If the follower was down and the WAL was recycled meanwhile, the missed commits
become one commit marked `gap`.

## Measured

Node 22.24, SQLite 3.54.1, 4 cores shared with other work (load 12 to 21), so
trust the bytes and the shape more than the milliseconds. Median (min..max) of
5 after a warm-up. One restore point is taken after each journal write.

| Store | Way | Time per restore point, ms | Bytes per restore point |
| --- | --- | --- | --- |
| 2 MB | `DisasterRecovery.backup` | 105 (81..224) | 2,576,384 |
| 2 MB | online backup, changed pages only | 41 (38..83) | 32,832 |
| 2 MB | timeline | 8.0 (1.9..22) | 436 |
| 8 MB | `DisasterRecovery.backup` | 166 (142..184) | 8,888,320 |
| 8 MB | online backup, changed pages only | 58 (44..85) | 32,832 |
| 8 MB | timeline | 1.6 (0.8..4.2) | 435 |
| 32 MB | `DisasterRecovery.backup` | 742 (674..837) | 34,107,392 |
| 32 MB | online backup, changed pages only | 280 (244..364) | 32,832 |
| 32 MB | timeline | 3.9 (1.0..5.0) | 436 |

What it costs:

| Journal write | p50, ms | p99, ms |
| --- | --- | --- |
| no follower | 2.10 (1.59..2.34) | 14.4 (11.1..15.1) |
| followed | 3.72 (3.21..4.32) | 15.8 (14.0..17.3) |
| followed, answered once archived | 5.05 (3.92..6.44) | 22.2 (19.4..24.9) |

- Opening a commit slows as commits pile up on one base: 1 ms after 10, 96 ms
  after 1,000 and 481 ms after 4,000 (4.2 MB of log). A new base is written at
  16 MB of log, or half the store if that is larger.
- Idle, the follower used 2.1% of a core at a 10 ms poll.
- A peer's `wal_checkpoint(TRUNCATE)` took up to 152 ms instead of up to 21 ms,
  and holds the writer lock meanwhile. With four writers truncating every 50th
  commit, throughput fell 8 to 9 times. The runtime sources issue no such
  checkpoint; an operator's tool might.

## Not covered

- Postgres, macOS, Windows, power loss, browsers, Bun and Node 26 were not run.
- The archive keeps what `smthrs gc` deletes, and nothing prunes it yet.
- Artifact files and outside side effects do not go back. An engine must still
  `fence` a restored store.
- Each database file has its own archive; `control.db` and `engine.db` can only
  be matched by time.
- The first base copies the whole store.
