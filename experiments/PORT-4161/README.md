# PORT-4161: search a whole repository, instantly and offline

An experiment beside `@smthrs/effect-code-storage`. Nothing in production imports it.

**Decision: EXPERIMENT. Do not switch.** Holding the whole repository in the reader is worth piloting. Fetching it as
a git pack is not yet proven better than wrapping the provider's archive route, so start the pilot with the archive.

## The job

A developer who opens a repository in Smithers can list its files and open one at a time. They cannot ask where
something is used, and nothing answers once the month's read budget is spent (`503 capacity`) or the network is gone.
The package has no search, archive or bulk read, so its only route to an answer is reading every file.

The result to aim for: open a repository once, then search every line as you type, open any file at once, keep working
with no provider, and follow new commits for the cost of the change.

## What was compared

| Arm | What it is |
| --- | --- |
| today | the package's real `listFiles` and `readFile`, 32 at a time |
| improved: server grep | the provider's grep, one request a question |
| improved: archive | the provider's archive, searched locally; then its commit diff and each changed file |
| new: git snapshot | this prototype: git protocol v2 through the package's real `GitProxy.uploadPack` |

The provider's public SDK (`@pierre/storage` 1.17.1) has grep, archive and commit diff. The package wraps none of them.
Both local arms share `src/corpus.ts`, so they differ only in transport.

## Results

Medians. React has 7,353 files and was run 3 times; Hono has 561 and was run 5 times. Every answer in these runs
matched `git grep`.

| | React, fast | React, slow | Hono, fast | Hono, slow |
| --- | --- | --- | --- | --- |
| First answer: today | 11,825 ms | 51,681 ms | 1,027 ms | 4,941 ms |
| First answer: server grep | 56 ms | 301 ms | 42 ms | 203 ms |
| First answer: archive | 1,966 ms | 17,019 ms | 355 ms | 3,152 ms |
| First answer: git snapshot | 2,702 ms | 19,500 ms | 496 ms | 3,538 ms |
| Each later question: server grep | 54 ms | 300 ms | 42 ms | 202 ms |
| Each later question: archive | 34 ms | 32 ms | 2.0 ms | 2.1 ms |
| Each later question: git snapshot | 32 ms | 33 ms | 2.1 ms | 2.2 ms |
| Move 20 commits: archive | 366 ms, 469 KB, 88 requests | 1,307 ms | 114 ms, 116 KB, 31 requests | 601 ms |
| Move 20 commits: git snapshot | 268 ms, 75 KB, 1 request | 534 ms | 80 ms, 16 KB, 1 request | 266 ms |
| Open a file: today | 102 ms | 538 ms | 87 ms | 422 ms |
| Open a file: git snapshot, once loaded | 0.2 ms | 0.1 ms | 0.1 ms | 0.1 ms |

With the provider refusing every request, server grep answered 0 of 15 questions; both local arms answered all 15.

An earlier React run marked the archive arm wrong after moving. That was this bench's mistake, not the archive's: it
listed new files last. The arm now sorts. React was rerun; Hono's runs predate the fix and were correct without it.

In headless Chromium the demo loaded React in 2.5 s, reopened it from IndexedDB in 0.2 s, and matched server grep at
every letter typed. It kept searching with the provider cut off, and moved to the new commit once it was back.

## What the snapshot adds, and where it loses

- Moving to a new commit is one request that carries deltas. This is its one clear win over the archive.
- It works against any git server. `bench/live.ts` ran it against github.com with no credential.
- Every file is matched to its git object id, starting from the commit asked for. A wrong or damaged answer fails.
- Its first load is slower than the archive's, and both are far slower than one server grep.
- For someone who reads one file and leaves, today's two requests are far cheaper. A pilot should keep `readFile` for
  the first page and fetch the rest behind it.

## Threshold

Pilot the archive first. Replace it with the git snapshot only if, on a live Code Storage organization and at least ten
repositories, the snapshot's 75th percentile time to move to a new commit is at most half the archive's, and its first
load is at most 1.25 times the archive's. On the stand-in with React, the slow link meets both (0.41 and 1.15 times)
and the fast link meets neither (0.73 and 1.37 times).

Drop the whole idea, and wrap server grep alone, if fewer than one in five people who search a repository ask three or
more questions of it in a visit. These limits are proposals to test, not measurements.

## Run it

From this directory, with Node 22.18 or later and `effect@4.1.1` resolvable from the repository. Any bare clone works.

```sh
npm test
node bench/run.ts --repo=/path/to/react.git --network=fast --runs=3 --word=createElement
node bench/run.ts --repo=/path/to/react.git --network=slow --runs=3 --word=createElement
node demo/serve.ts --repo=/path/to/react.git   # then open http://127.0.0.1:4161/
```

`fast` is 40 ms and 50 Mbit/s; `slow` is 200 ms and 5 Mbit/s. A bare clone needs 21 commits of history. The bench exits
1 if any arm's answer differs from `git grep`. Tests leave small repositories in the temporary folder.

## Limits

- The provider is a local stand-in. Its REST answers are computed before timing, and its git answers are not, which
  favours the REST arms. Its request and answer shapes for grep and diff are simplified. Live Code Storage was not
  reached, so its latency, compression, `filter` support and pack speed are unmeasured.
- Every arm has one simulated delay a request. A real browser also crosses the app's Worker, in every arm.
- The one-branch form of `GitProxy.uploadPack`, used for ephemeral branches, refuses this fetch. A test records it.
- A snapshot costs its pack in metered reads: 11.4 MB for React against a 40 GB monthly default, about 3,500 loads.
  A cache keyed by commit would share one load among readers. None is built.
- Visibility must be checked by the host route, as `RepoApi` does today. A copy already on a device stays readable
  after access is withdrawn, which needs a product decision before a pilot covers private repositories.
- Search runs on the page's thread. History, blame and Git LFS content are out of scope.
- A production version would be an Effect service in the package, with its spans, counters and typed errors.
