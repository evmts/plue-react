---
title: "Smithers CI"
description: "Fast CI for agents: smithers-ci reads the CI a repository has today, turns it into incremental Smithers build targets, and replays past commits to measure the difference."
---

Compare CI times on your last three commits. Start with a trusted repository on Linux with bubblewrap.
Copy the prompt into a coding agent with access to your checkout.
[See the benchmarks](about/benchmarks.md) for measured runs and the failure timing simulation.

> Benchmark the last 3 commits with Smithers CI. It reuses checks when inputs are unchanged so agents wait less. See https://ci.smithers.sh/llms.txt for setup and troubleshooting. Inspect history, workflows and scripts first. If tests require secrets, stop before setup. List names only, explain how to verify them in the original CI, and offer a comparison PR plan for a trusted branch. Never substitute offline tests or claim a speedup from partial CI. Otherwise continue locally. Check Linux with working bubblewrap, Git, Node.js 22.19+, npx and project tools. On macOS or Windows use an available local Linux VM. Set up missing tools and dependencies in an isolated local environment and proceed directly to the benchmark. Keep my checkout unchanged. Never upload code or share secrets. Run npx --yes smithers-ci@1.0.0-rc.23 --commits 3 in the repo. Compare median and per-commit times, failures, skips, slowdowns and mismatches. If blocked, explain the fix. For a suspected Smithers bug, show a redacted JSON draft with a summary. Only with separate approval POST it to https://bugs.smithers.sh/api/bugs and return the receipt ID. Omit code, paths, logs and private data.

Or run the same comparison yourself after reviewing the scripts:

```sh
npx smithers-ci@1.0.0-rc.23 --commits 3
```

It reads what your CI does today, turns each command into a
[Smithers build](../../smithers/build/docs/README.md) target with a content key,
replays your past commits, and prints how long each commit took your way and the
Smithers way. It writes nothing to the repository. When the report shows what
you want, `smithers-ci apply` writes the files that make it your CI.

## Two replay modes

- **Normal mode** runs every target a change affects and reuses a result only
  when its key matches. The replay checks its pass or fail against your CI's.
- **Fast mode** can skip targets with low predicted failure risk. The replay
  reports which failures that decision would have missed.

For live verification, `smithers-ci check --fast` prioritizes likely failures
and keeps every required check. [Read the measured results](fast-mode.md).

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
| [Predictive CI](predictive-ci.md)                      | Order checks with a local model and evaluate which failures it would have missed.               |
| [Predictive CI benchmark](predictive-benchmark.md)     | Run historical job replay and isolated fresh paired benchmarks against release gates.           |
| [Its own targets](concepts/own-targets.md)             | What happens on a repository that already builds with Smithers build.                           |
| [The cache](concepts/cache.md)                         | What is cached, when it is reused, hosting it, and pointing CI at it.                           |
| [Benchmarks](about/benchmarks.md)                      | Compare first failure times and measured full runs.                                             |
| [Repositories](about/repositories.md)                  | What Smithers CI reads, and what it does not run.                                               |
| [A repository you do not trust](about/untrusted.md)    | Replay it in a Cloudflare Container and take back only its text results.                        |
| [Command reference](reference/cli.md)                  | Every command, flag and exit code.                                                              |
| [The Zig strategy](strategies/zig.md)                  | Which files a Zig build step reads, as the Zig toolchain reports it.                            |

## Where the parts live

Smithers CI is one npm package, `smithers-ci`. Its parts read and write a small
set of documents (the inventory, the plan, the run record and the replay
report), documented in [internal contracts](internal/contracts.md).

[Report a Smithers CI bug](getting-started/quickstart.md#report-a-smithers-ci-bug)
