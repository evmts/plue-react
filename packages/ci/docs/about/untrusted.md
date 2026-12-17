---
title: "Benchmark an untrusted repository"
description: "Run repository commands in a Cloudflare Container and bring back the report."
---

A benchmark runs the project's install scripts, build and tests. Keep
untrusted code off your machine. Give the helper a repository URL and a
commit so it can fetch the code inside a Cloudflare Container.

## Prepare the helper

From a trusted Smithers checkout, make sure `cfbox` is available or set
`CFBOX` to its executable path. Package the built Smithers release in a
directory named `replay-packs`.

```sh
node .smithers/flows/release/pack-release.mjs replay-packs --built
```

## Replay four commits

This example fetches the WhatsABI TypeScript project inside the container and saves the reports
under `replay-results` on your machine.

```sh
node packages/ci/scripts/box-replay.mjs https://github.com/shazow/whatsabi 2918184 \
  --packs replay-packs --commits 4 --out replay-results
```

## What runs where

| Where                | What                                                                                                                                                                                               |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Your machine         | Copies the tarballs and `scripts/box-replay.sh` into `<results>/upload`, starts the box, and takes the results back. It never clones, reads or runs the repository.                                |
| The box              | Installs bubblewrap and strace, installs the tarballs with npm, clones the repository from its URL at the commit, and runs `smithers-ci replay --commits <n> --json` as a user without privileges. |
| Back on your machine | Only the named text files below, and only as plain files. The repository's code, its dependencies and what it builds stay in the box, which is deleted when the run ends.                          |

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
  --packs <release tarballs> --commits 2 --out <results> --job ci.yml:lint \
  --job ci.yml:test
```

Up to four containers run at once. Each saves its report in `<results>/<n>`.
The summary lists each job's exit code, baseline and cached times, reused
steps and mismatches.

The total adds up time spent on individual jobs. Each container fills its
own cache, so two jobs can't share a result. Jobs can also overlap.
Use the individual timings to compare jobs. The sum can't tell you how long
a full workflow would take.

## The results

In `<results>`:

| File                                    | What it holds                                                                    |
| --------------------------------------- | -------------------------------------------------------------------------------- |
| `replay.json`                           | The [replay report](../reference/cli.md#output), as `--json` prints it.          |
| `report.html`                           | The same report as a page.                                                       |
| `replay.log`                            | What the replay wrote to standard error.                                         |
| `NOT-REPRODUCED.txt`                    | The jobs `smithers-ci apply` leaves out, each with why.                          |
| `exit`                                  | The replay's [exit code](../reference/cli.md#exit-codes).                        |
| `wall-seconds`                          | How long the replay took in the box.                                             |
| `box.txt`                               | The box's CPUs, memory, disk and kernel: compare times only between boxes alike. |
| `box.log`                               | What the box printed.                                                            |
| `setup.log`, `install.log`, `clone.log` | What installing and cloning printed.                                             |

A file comes back only when the box's artifact holds it once, as a plain file of
at most 1 GiB. A link, a directory, a larger file or a name the artifact holds
twice stays in the artifact, and the command says which and why.

The command prints the reported job scope, raw timings, mismatches and
per-commit outcomes. The job table includes any reported matrix selection.
The collector cannot verify a speedup from a box's report. It
exits with the replay's exit code, or with the box's when `exit` holds none.

## The box

`--cpu` picks the box: 1, 2 or 4 vCPUs (4 by default) with 6, 8 or 12 GiB of
memory and 12, 16 or 20 GB of disk. A box is smaller than a build server, so
compare a box's times only with another box's of the same size. The replay
leaves 5 GB of the disk free and stops before it fills, saying so in the
report's `stopped`; a repository whose jobs need more disk replays fewer jobs at
once with `-- --jobs 1`.

Each job of the replay runs under bubblewrap, as on a GitHub runner with the
workflow `apply` writes, and `smthrs-observe` records what each step reads:
the box gives a user without privileges its own namespaces, and the kernel
offers seccomp user notification.
