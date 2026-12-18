---
title: "Smithers CI"
description: "Measure CI for your TypeScript project, reuse passing results and run likely failures first."
---

Smithers CI supports TypeScript projects only. Start by measuring your
own repository. You can compare results before changing a workflow.

## Benchmark ten commits

Keep the version pin. If npm’s `latest` tag points to `0.0.0`, that bootstrap
package has no executable.

This command measures caching. For a full comparison,
fetch 11 first-parent commits including one for warmup. Ignore any speedup
shown for a partial run. Check [coverage](getting-started/quickstart.md#what-it-prints)
before quoting results.

Use a trusted checkout on Linux with working bubblewrap, Git, Node.js 26.4 or
newer and the tools your project needs. On macOS or Windows, use a Linux VM or
runner. The benchmark executes repository scripts and may download dependencies.

```sh
npx smithers-ci@1.0.0-rc.23 --commits 10
```

If the project enforces pnpm, use `pnpm dlx smithers-ci@1.0.0-rc.23 --commits 10`.
If workspace overrides block that command or your jobs need another Node
version, [launch the CLI separately](getting-started/quickstart.md#run-it).
Check the workflow before installing project dependencies.

Smithers runs the same commands twice in temporary copies. The first run gives
you a baseline. The second reuses work across commits. **Check which jobs ran
and whether the results agreed** before comparing times. Both runs can fail in
the same way.

If you use a coding agent, give it this prompt instead.

> Benchmark the last 10 commits with Smithers CI. Proceed only if I trust this TypeScript repository and the history you will run. If trust is unclear, stop before cloning, setup or execution. Ask whether I trust this repository and its history, including the warmup and all 10 measured commits. Wait for explicit confirmation. Local replay does not start a Cloudflare Container. For untrusted code, point me to https://ci.smithers.sh/docs/about/untrusted and stop. Use the preceding commit for warmup. Check git rev-list --first-parent --count --max-count=11 HEAD in the disposable copy. A full run needs 11 first-parent commits. Report any shortfall in history and suggest how to deepen a shallow copy. Smithers CI reuses checks when it can verify that inputs are unchanged. See https://ci.smithers.sh/llms.txt for help. Keep my checkout unchanged. Never upload code or share secrets. 1. Inspect history, scripts and workflows in a clean disposable copy. Trace tests through job dependencies, reusable workflows, containers and services. Distinguish required credentials from optional cache or coverage uploads. If tests require secrets, stop before setup. List names only, explain how to verify them in the original CI and offer a comparison PR plan on a trusted branch. If access requirements are unclear, verify them before setup. Never substitute offline tests for required services. Detect the package manager from the manifest and lockfile. For Bun, consult https://github.com/smithersai/smithers/blob/main/packages/smithers/skills/smithers/SKILL.md#bun-workspace-setup for prerequisites only. Keep existing workspace settings. 2. Use isolated Linux with working bubblewrap, Git and Node.js 26.4+. On macOS or Windows use a Linux VM. Stop if isolation is unavailable. For inventory and replay, if the repo enforces pnpm or npx reports EBADDEVENGINES for pnpm, replace npx --yes with pnpm dlx in both commands. If dlx fails on a workspace override or the job needs a different Node, create a temporary directory $tool outside the repo. From that directory run npm install --no-audit --no-fund --prefix "$tool" smithers-ci@1.0.0-rc.23. Back in the repo, launch both commands directly with the absolute path to Node 26.4+ followed by "$tool/node_modules/smithers-ci/bin/smithers-ci.mjs". Put the job’s Node first on PATH if one version fits all selected jobs. 3. Before installing project dependencies, run npx --yes smithers-ci@1.0.0-rc.23 inventory in the repo. Inventory lists commands even for blocked jobs. Check each CI job and its dependencies. An unsupported uses line blocks that job. An unsupported host-action line alone does not. When workflows define CI, standalone package scripts cannot replace blocked jobs. If no job can run even with the right tools and there are no Smithers workspace targets, stop and explain why. Install only missing tools. Use the project’s package manager for prerequisites the workflow does not install, then proceed directly to the benchmark. 4. Run npx --yes smithers-ci@1.0.0-rc.23 --commits 10 --json in the repo. Keep the raw JSON outside the checkout in a private temporary file. If smthrs-observe stops early, retry once with SMTHRS_OBSERVE_WITH=strace if available. Identify the recorder and keep attempts separate. 5. Report coverage first. Start with jobs and commits measured, missing jobs and matrix variants, and the firstRun warmup commit. Report cache hits, runs, failures and skips by summing commits[].baseline.counts and commits[].normal.counts separately, excluding warmup. Mark missing counts as unknown, never zero. Never infer hits from timing or attribute savings to a miss. Use notReused for rerun reasons. If normal has zero hits, summarize the recorded reasons without exposing private data. If none are recorded, say the cause is unknown. Compare paired medians, per-commit times, failures, skips, slowdowns and mismatches. Verify floating versions like lts/* against the original CI logs. If coverage is partial or uncertain, results disagree, the warmup is missing, or tool versions differ or are unverified, give raw times only. Include no ratio or speedup, even in a quote or disclaimer. If blocked, explain the fix. For a suspected Smithers bug, show a redacted JSON draft with a summary. Only with separate approval POST it to https://bugs.smithers.sh/api/bugs and return the receipt ID. Omit code, paths, logs and private data.

## What do you want to do?

- [Run affected checks after an edit](getting-started/affected.md) with your coding agent.
- [Run your first benchmark](getting-started/quickstart.md) and read the report.
- [Check which workflows Smithers can replay](about/repositories.md).
- [Replay a repository you don’t trust](about/untrusted.md) in a Cloudflare Container.
- [Benchmark an existing Smithers workspace](concepts/own-targets.md).
- [Find your TypeScript tools](reference/typescript-tools.md).
- [Look up a command, flag or exit code](reference/cli.md).

## Find failures sooner

[Predictive CI](predictive-ci.md) uses a local classifier to analyze the files you changed and past test results. It runs likely failures first.
You can start fixing a failure while other checks finish. Every required check
still needs a result.

- [See the measured times](about/benchmarks.md) for failure detection and caching.
- [See how we simulated the check order](predictive-benchmark.md) and how often
  a run failed after the early checks passed.

## Two replay modes

Start in [normal mode](concepts/modes.md). It reuses a passing result when
the inputs match. [Fast replay](fast-mode.md) also estimates which checks
it could skip. Read the missed failures before considering any time saving.
The live `check --fast` command changes the order and keeps all required checks.

## Read next

- [How a workflow becomes a benchmark](concepts/how-it-works.md)
- [How Smithers interprets GitHub Actions](concepts/github-actions.md)
- [When a command can run separately for each package](concepts/splitting.md)
- [What the cache stores and how to share it](concepts/cache.md)
- [Cache FAQ for deadlines, live services, file times and environment variables](concepts/cache.md#cache-faq)
- [How to report a problem](getting-started/quickstart.md#report-a-smithers-ci-bug)

## Where the parts live

Smithers CI is one npm package, `smithers-ci`. Its parts read and write a small
set of documents (the inventory, the plan, the run record and the replay
report), documented in [internal contracts](internal/contracts.md).

[Report a Smithers CI bug](getting-started/quickstart.md#report-a-smithers-ci-bug)
