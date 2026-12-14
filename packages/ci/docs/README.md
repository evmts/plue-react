---
title: "Smithers CI"
description: "Fast CI for agents: smithers-ci reads the CI a repository has today, turns it into incremental Smithers build targets, and replays past commits to measure the difference."
---

Compare CI times on your last three commits. Start with a trusted repository on Linux with bubblewrap.
Copy the prompt into a coding agent with access to your checkout.

> Benchmark the last 3 commits with Smithers CI. It reuses checks when their inputs stay the same, so coding agents spend less time waiting. Show me whether it speeds up my actual CI. Use the Quickstart and advanced docs at https://ci.smithers.sh/llms.txt for setup and troubleshooting. First inspect Git history, workflows and scripts without running them. Check for Linux with working bubblewrap, Git, Node.js 22.19+, npx and the repo's tools. On macOS or Windows, propose a local Linux VM or existing Linux runner. Show the checks, downloads and any missing prerequisites. Ask before running scripts, installing tools or transferring code. Stop and wait for approval. Keep my checkout unchanged and never send secrets. Once approved, run npx --yes smithers-ci@1.0.0-rc.23 --commits 3 in the repo. No account or global install needed. Compare median times and each commit's results. Flag failures, skipped checks, slowdowns and mismatches. If blocked, explain the smallest fix. Do not apply changes.

Or run the same comparison yourself after reviewing the scripts:

```sh
npx smithers-ci@1.0.0-rc.23 --commits 3
```

It reads what your CI does today, turns each command into a
[Smithers build](../../smithers/build/docs/README.md) target with a content key,
replays your past commits, and prints how long each commit took your way and the
Smithers way. It writes nothing to the repository. When the report shows what
you want, `smithers-ci apply` writes the files that make it your CI.

## Two modes

- **Normal mode** runs every target a change affects and reuses a result only
  when its key matches. The replay checks its pass or fail against your CI's.
- **Fast mode** also skips targets the model that predicts which tests a change cannot break
  says are safe to skip, and the replay
  counts every failure that skipping would have missed.

See [Normal mode and fast mode](concepts/modes.md).

## Read next

| Page                                                   | What it covers                                                                                  |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| [Quickstart](getting-started/quickstart.md)            | The first run: what it reads, what it prints, what it never touches.                            |
| [How it works](concepts/how-it-works.md)               | Inventory, targets, replay and report.                                                          |
| [Normal mode and fast mode](concepts/modes.md)         | What each mode runs, how fast mode scores targets, and how it is held.                          |
| [GitHub Actions workflows](concepts/github-actions.md) | How a workflow's expressions, conditions, runner variables and actions are run on your machine. |
| [Splitting a step](concepts/splitting.md)              | How one step over a whole workspace becomes one step per package.                               |
| [Fast mode](fast-mode.md)                              | What fast mode skips, what its three numbers mean, and their limits.                            |
| [Its own targets](concepts/own-targets.md)             | What happens on a repository that already builds with Smithers build.                           |
| [The cache](concepts/cache.md)                         | What is cached, when it is reused, hosting it, and pointing CI at it.                           |
| [Benchmarks](about/benchmarks.md)                      | Verified repository speedups, recording overhead, and soundness measurements.                   |
| [Repositories](about/repositories.md)                  | What Smithers CI reads, and what it does not run.                                               |
| [A repository you do not trust](about/untrusted.md)    | Replay it in a Cloudflare Container and take back only its text results.                        |
| [Command reference](reference/cli.md)                  | Every command, flag and exit code.                                                              |
| [The Zig strategy](strategies/zig.md)                  | Which files a Zig build step reads, as the Zig toolchain reports it.                            |

## Where the parts live

Smithers CI is one npm package, `smithers-ci`. Its parts read and write a small
set of documents (the inventory, the plan, the run record and the replay
report), documented in [internal contracts](internal/contracts.md).
