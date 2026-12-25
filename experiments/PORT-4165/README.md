# PORT-4165: search what the device already has

An experiment beside `@smthrs/effect-tanstack-db`. Nothing in the package or the app uses it.

**The job.** A maintainer remembers words from an issue, not its title. The issue list matches titles and numbers only,
on the device (`apps/mvp/src/features/issues/list.ts`) and on the server (`worker/github/IssueList.vibe`). Yet once a
person opens one issue, the device stores every body and comment of that repository (`issue-items:*`,
`issue-comments:*`), and still can't find them.

**The approach.** Today a persisted collection is read by loading all its rows into the tab. `src/Recall.ts` leaves them
in SQLite. Triggers on the collections' own tables keep a full-text index in the transaction that changes the rows,
and a search brings back only the rows it shows. Each hit is checked against the live row.

`src/Scans.ts` has the two best answers without an index: read rows restored into collections (`heap`), or match the
stored rows with `LIKE` in SQLite's worker (`sql`).

## Decision: EXPERIMENT

Search inside bodies and comments is worth having. The index is not worth its write cost at today's size.

1. At the size of `smithersai/smithers` in production, use the `sql` scan: the same answers, no index, no extra writes.
2. Move to the index for a device where the scan's typing p95 passes **100 ms**, and only if the index then keeps typing
   p95 under **50 ms** and slows the first sync by at most **25%**. It meets the first two at four times the size. It
   fails the last at both sizes: written during the sync, it doubles it. Filling it after the sync is the way to try.
3. Drop the idea if fewer than 1 in 20 searches on real devices open an issue whose title lacks the words.

## Measured

Headless Chrome 159, OPFS, through `@smthrs/platform-browser`'s own SQLite connection, on a shared 4-core Linux machine.
Medians of 5 browser starts (1x) and 3 (4x). 200 questions, 160 with an answer. The text is this repository's markdown cut
to production's counts (decision 0116): 3,845 items and 8,061 comments, 16 MB. Not real issues.

| 1x | today | heap | sql | index |
| --- | --- | --- | --- | --- |
| Remembered item in the first 10, of 160 | 17 | 160 | 160 | 160 |
| Wrong items shown | 0 | 0 | 0 | 0 |
| Page start to first answer | 305 ms | 537 ms | 266 ms | 217 ms |
| Each keystroke, p50 / p95 | 0.7 / 1.1 ms | 14 / 18 ms | 43 / 62 ms | 7 / 21 ms |
| Tab's JavaScript heap | 4.7 MB | 49 MB | 2.7 MB | 2.7 MB |

| 4x | today | heap | sql | index |
| --- | --- | --- | --- | --- |
| Remembered item in the first 10, of 160 | 15 | 160 | 160 | 159 |
| Page start to first answer | 350 ms | 1,150 ms | 359 ms | 182 ms |
| Each keystroke, p50 / p95 | 2.9 / 4.1 ms | 37 / 56 ms | 126 / 193 ms | 10 / 29 ms |
| Slowest keystroke | 9 ms | 70 ms | 249 ms | 115 ms |
| Tab's JavaScript heap | 9.4 MB | 186 MB | 2.8 MB | 3.1 MB |

| What the index costs | 1x without | 1x with | 4x without | 4x with |
| --- | --- | --- | --- | --- |
| First sync to the device | 2.7 s | 5.4 s | 9.7 s | 21.7 s |
| Database | 41 MB | 50 MB | 161 MB | 196 MB |
| One edited issue stored, p50 / p95 | 7.5 / 11.5 ms | 8.8 / 21.2 ms | 21 / 38 ms | 21 / 38 ms |
| Indexing rows already stored | | 4.5 s | | 17.7 s |

"Today" also misses titles: it needs the words side by side, and the questions leave out short words between them.
A scan is faster than the index for a very common word (`the`): it stops at the first 20 items and doesn't rank them.

The index can miss. In Node, 1,000 other questions at 1x lost 7 items across 6 questions, and 200 at 4x lost 3 in 1. It
gave up after reading 512 possible rows each time, and every one of those answers said `complete: false`. None was lost
silently, and nothing wrong was shown.

The index keeps which three-letter sequences a row has, not where: 9.5 MB, against 57 MB with positions. A whole-word
index (16 MB) can't find `sqlite` inside `SharedSqliteWorker`, and lost 30 items on 20 such questions.

## Limits

- **The text must be on the device.** Before anyone opens an issue there, it isn't. Fetching it for the list brings back
  the payload decision 0116 removed: 16 MB here, 6 MB gzipped. Not measured over a network.
- One tab. Several tabs, WebKit, phones and the leader's handover were not run.
- The index's triggers run inside every commit, so a broken index stops that collection's syncing until the next start
  rebuilds it, or `remove` takes it off (tested).
- All words must be in one issue or one comment, not spread over a thread. Words under three letters find nothing alone.
- The heap figures are for searching. A tab that opened an issue page already holds those rows today.
- It reads TanStack DB's private `collection_registry`, as `Persistence.collections` does.

## Run

Node 24 or later and Chrome. The files import the workspace's sources, and need these resolvable from the repository root:
`effect@4.1.1`, `esbuild`, `@journeyapps/wa-sqlite@1.7.2`, and the four `@tanstack` packages with the repository's patches.

```sh
node experiments/PORT-4165/bench/demo.ts sqlite worker       # today and the index, side by side
node --test experiments/PORT-4165/test/Recall.test.ts
node experiments/PORT-4165/bench/run.mjs --scale 1 --runs 5  # the tables above; --scale 4 --runs 3
node experiments/PORT-4165/bench/check.ts 1 200              # answers against a plain read of all the text
node experiments/PORT-4165/bench/indexes.ts                  # why this index and not another
```
