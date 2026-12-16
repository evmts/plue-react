---
title: "Benchmarks"
description: "Compare the wait for a failure, the time to finish CI and the time to check a local edit."
---

## Which time matters?

- **Time to the first failure.** We simulated different orders for the same
  checks. [See how we measured the wait](../predictive-benchmark.md).
- **Time to finish CI.** We ran real commands across several commits. Look
  for a repository like yours in the table below.
- **Time to check the next edit.** The WhatsABI experiment kept a worker
  running between edits. It excludes startup and online tests.

[Measure your own repository](../getting-started/quickstart.md) before using
these numbers to estimate your savings.

## Verified repository replays

These runs used packed versions of `smithers-ci` against real repositories. Short jobs can take longer when recording costs more than reuse saves.

| Repository              | Stack                         | Environment                                  | Baseline → Normal                | Speedup   | Mismatches | Notes                                                                                                                                                                           |
| ----------------------- | ----------------------------- | -------------------------------------------- | -------------------------------- | --------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tj/commander.js`       | JavaScript / Jest / ESLint    | 4 vCPU Cloudflare Sandbox (`smthrs-observe`) | 434 s → 250 s (4 commits)        | **1.74×** | **0**      | 18 of 25 steps reused on one-file commits; 1.61× to 1.83× on bare metal                                                                                                         |
| `smithersai/needlefish` | Zig 0.17.1 (3,180 unit tests) | Shared Linux (`just ci`, 4 commits)          | 128.8 min → 99.8 min (4 commits) | **1.29×** | **0**      | Docs commit dropped from 35.1 min to 4 s; separate 4-core native Zig build-graph benchmark: 590 s to 299 s cold (1.97×), 1.8 s warm leaf, 56% of 600 commits under 30 s locally |
| `smithersai/vibelang`   | TypeScript / Go               | Linux x86_64 (`smthrs-observe`)              | Native Smithers build replay     | **1.3×**  | **0**      | Content-addressed workspace targets                                                                                                                                             |
| `pallets/click`         | Python / pytest / tox         | Linux x86_64 (`smthrs-observe`)              | Short CI dominated by startup    | **0.84×** | **0**      | Reported plainly as slower when reuse cannot offset startup cost                                                                                                                |

## When two cache hits save little time

In [two local test repositories](https://github.com/smithersai/smithers/tree/main/packages/ci/benchmarks/results/2026-12-16-local),
the development build reused both documentation changes and reran the check
on an input edit. All six pairs passed. A one-line grep check took 0.57 s
in total without caching and 4.33 s with caching. A compression test took
6.81 s and 6.76 s respectively. Recording the changed input used up most of
the time saved on the two hits. These small examples show why it helps to
compare total time alongside the cache hit count.

## TinyCloud JavaScript SDK

The [SDK integration](https://github.com/roninjin10/js-sdk/pull/2) uses the
Smithers scheduler and artifact cache with a Bun runner built for this
workspace. Each of 100 consecutive merges was checked twice on GitHub-hosted
Ubuntu 24.04 after warming its first parent.

| Configuration | Mean | Median | p95 |
| --- | ---: | ---: | ---: |
| Turbo on x64, serial Web tests | 196.1 s | 158.8 s | 390.6 s |
| Smithers on Arm64, up to four Web test workers | 37.4 s | 13.2 s | 117.7 s |

All 15,030 Web test-file outcomes agreed. Smithers ran 5,503 files and reused
9,527. The experiment reran the full Web suite on all 64 merges with reuse
to verify the results. An optional credentials file was skipped on every merge.

The clock included frozen install, builds, lint, compatibility checks and
Web unit tests. It excluded runner setup, checkout, queueing, parent warmup,
verification reruns and browser tests. CPUs, compilation settings and worker
counts differed. The 5.25× ratio compares these two complete configurations.
It cannot tell you how much time the default CLI cache alone will save.

[See each merge](https://github.com/roninjin10/js-sdk/blob/8076bbbedff3c44ff2bbb0b541c5338492bda1c8/benchmarks/pr-2/latest/timings.csv)
or [reproduce the analysis](https://github.com/roninjin10/js-sdk/tree/8076bbbedff3c44ff2bbb0b541c5338492bda1c8/benchmarks/pr-2/latest).
The SDK’s trusted worker reuses offline results. Keep credentialed and
network-dependent checks running separately. Use release settings to build
artifacts for publication.

## Warm local checks on WhatsABI

Across five [WhatsABI pull requests](https://github.com/smithersai/smithers/tree/main/nix/whatsabi), a clean TypeScript build and offline Vitest run averaged **2,883 ms**. After warming the worker on each change’s parent, the same validation averaged **230 ms**. The ratio of total times across [15 pairs](https://github.com/smithersai/smithers/blob/main/nix/whatsabi/results.jsonl) was **12.56×**. Each pair compared all 122 output paths and hashes, test names and outcomes.

The experiment ran on an Apple M3 Max with Node 26.5.0. It excluded checkout, installation, worker startup, parent warmup, packaging and online tests. The latest revision ran 83 tests and skipped 82. Keep the original online checks enabled.

## Time to first failure

The [predictive benchmark](../predictive-benchmark.md) uses [recorded jobs from 18 repositories](https://github.com/smithersai/smithers/tree/main/packages/ci/benchmarks) to simulate different check orders. It cannot establish a speedup in production. The live preview keeps every required check.

## Recording overhead (`smthrs-observe`)

On Linux x86_64 and aarch64 (kernel 5.19+), `smthrs-observe` uses seccomp `USER_NOTIF` with a ptrace fallback for signal storms instead of `strace`:

- **Wall-time overhead on cache-miss steps:** `1.02×` to `1.16×` (measured 9% wall / 11% CPU on full-miss replays), inside the documented one-sixth budget.
- **Process isolation:** Every job runs inside a bubblewrap user namespace with its own checkout, `$HOME`, and `/tmp`; background servers started by a step remain alive only for their job and terminate before the build returns (0 of 8 port-race failures after namespace drain).
- **Syscall coverage:** 104 Linux 7.0 file and network syscalls in one shared table (`RecordedCalls.ts`); `io_uring_setup` returns `ENOSYS` so unobservable shared-memory rings cannot bypass recording; unknown syscalls refuse caching instead of risking a stale pass.

## Soundness & verification

- **0 mismatches across all measured replays and adversarial checks:** Every measured replay above completed with 0 mismatches against baseline CI. Seven independent ship reviews also tested `smthrs-observe` (Linux 5.19+ `seccomp` `USER_NOTIF`) and `strace` against symlink escapes, `openat2(RESOLVE_IN_ROOT)`, `renameat2(RENAME_EXCHANGE)`, read-then-modify inputs, directory link-count (`st_nlink`) changes, unconnected UDP/Unix sends to external daemons, `io_uring` races, and 7 cache-store corruption attacks, with 0 mismatches observed.
- **Formal & fuzz verification:** 6 standalone Lean 4 reference specifications (51 `.lean` files, 387+ machine-checked theorems with 0 `sorry`) paired with ~55,685 live differential fuzz queries and 40 property/fuzz suites across `packages/ci` and `build-cli`.
- **Untrusted repositories:** Repositories you do not trust replay strictly inside isolated Cloudflare Sandboxes via `scripts/box-replay.mjs` with zero host credentials, zero host checkouts, and zero shared caches. See [A repository you do not trust](untrusted.md).
