---
title: "Benchmark an untrusted repository"
description: "Run repository commands in a Cloudflare Container and bring back the report."
---

A benchmark can execute install scripts, builds and tests from past commits.
Local `smithers-ci replay` does not start a Cloudflare Container. For untrusted
history, run the separate helper below from a trusted Smithers checkout.
Give it an HTTPS URL and commit so the container fetches the repository.
Keep the repository, its dependencies and its build outputs off your machine.

## Prepare the helper

From a trusted Smithers checkout, make sure `cfbox` is available or set
`CFBOX` to its executable path. Package the built Smithers release in a
directory named `replay-packs`.

```sh
node .smithers/flows/release/pack-release.mjs replay-packs --built
```

## Replay ten commits

The helper measures ten commits by default. A full run needs at least eleven
commits on the first-parent chain. The oldest warms the cache and is excluded from
the ten measured pairs. Use `--commits` to choose a different count.

This example fetches the js-yaml fork inside the container and saves the
reports under `replay-results` on your machine.

```sh
node packages/ci/scripts/box-replay.mjs https://github.com/smithersai/js-yaml 4ac6e193e2faa8fdcd180a249aeae84290c185f5 \
  --packs replay-packs --commits 10 --out replay-results
```

## What runs where

The helper copies the trusted release tarballs and `scripts/box-replay.sh`
to `<results>/upload` and starts the container. The container installs
bubblewrap and strace. An unprivileged user installs the tarballs, clones
the requested repository and runs `smithers-ci replay --commits <n> --json`
with `SMITHERS_CI_REQUIRE_JAIL=1`. The helper also runs `apply` inside the
container to collect information about omitted jobs.

The helper keeps host credentials, environment variables and caches out
of the container. It rejects local paths, URLs with credentials and any
protocol other than HTTPS.

It also rejects `--env`, `--env-pass`, `--cache`, `--cache-key`, `--add`,
`--with-deps` and `--via`. Flags after `--` go to the replay, for example
`-- --jobs 1`. The replay's own `--cache` flag is blocked because sharing
a cache would expose a token to the repository's commands.

`--dry-run` prints the `cfbox` command and starts nothing.

## One box for each job

A container has up to 20 GB of disk and runs for up to a day. If the
project exceeds those limits, use [`--job`](../reference/cli.md#one-job)
once per job to run each in a separate container.

```sh
node packages/ci/scripts/box-replay.mjs https://github.com/example/monorepo <commit> \
  --packs <release tarballs> --commits 10 --out <results> --job ci.yml:lint \
  --job ci.yml:test
```

Up to four containers run at once. Each saves its report in `<results>/<n>`.
The summary lists each job's exit code, baseline and cached times, reused
steps, mismatches and measured commit counts.

The total adds up time spent on individual jobs. Each container fills its
own cache, so two jobs can't share a result. Jobs can also overlap.
Use the individual timings to compare jobs. The sum can't tell you how long
a full workflow would take.

## The results

The helper accepts only the following plain files from each container.
Treat every report and log as untrusted text.

| File                                                  | Contents                                            | Collection limit |
| ----------------------------------------------------- | --------------------------------------------------- | ---------------- |
| `replay.json`                                         | [Replay report](../reference/cli.md#output)         | 32 MiB           |
| `report.html.txt`                                     | HTML report saved as text                           | 32 MiB           |
| `NOT-REPRODUCED.txt`                                  | Jobs omitted by `apply` and why                     | 4 MiB            |
| `box.txt`                                             | CPUs, memory, disk and kernel                       | 1 MiB            |
| `exit`                                                | Replay [exit code](../reference/cli.md#exit-codes)  | 4 KiB            |
| `wall-seconds`                                        | Elapsed replay time in seconds                      | 4 KiB            |
| `setup.log`, `install.log`, `clone.log`, `replay.log` | Setup, installation, clone, replay and apply output | 64 MiB each      |

The collector reserves space for reports and receipts first. It skips logs
that exceed the remaining **256 MiB** total budget or their individual limit.
Oversized reports and receipts can fail collection. The helper ignores links,
directories, duplicate names and entries over 1 GiB during the initial listing.
It removes the archive after collection. It also records the local `cfbox`
output separately in `box.log`, truncated at 64 MiB.

The summary separates the warmup from the measured commits. For example,
`8/10 incomplete` means the report contains eight of the ten requested pairs.
The helper marks history incomplete if the last pair does not match the
requested commit, IDs repeat or are invalid, warmup is missing, or the run
stopped early. With `-- --cold`, it expects no warmup and labels a full set
of pairs `cold`. These checks use the report from the box. They cannot
independently verify the chain of commits. An incomplete history does not
change the replay exit code. Check the measured count and warmup even
when the command exits successfully.

Check job and matrix coverage separately. The collector cannot verify a
speedup from the report. A failed transport takes precedence. After a
successful transfer, the helper uses the replay exit code. Collection errors,
invalid exit receipts and missing or invalid reports for exit codes `0` or
`1` return `4`.

## The box

`--cpu` picks the box: 1, 2 or 4 vCPUs (4 by default) with 6, 8 or 12 GiB of
memory and 12, 16 or 20 GB of disk. A box is smaller than a build server, so
compare a box's times only with another box's of the same size. The replay
leaves 5 GB of the disk free and stops before it fills, saying so in the
report's `stopped`; a repository whose jobs need more disk replays fewer jobs at
once with `-- --jobs 1`.

The helper requires working bubblewrap. Check the recorder shown in the
summary before comparing runs. `smthrs-observe` needs a kernel that
offers seccomp user notification.
