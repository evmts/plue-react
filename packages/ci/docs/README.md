---
title: "Smithers CI"
description: "Measure reuse on your TypeScript project by replaying supported CI checks against recent commits."
---

Smithers CI traces file inputs to reuse unchanged checks and learns from past pull requests to run likely failures first. Keep existing checks required while comparing outcomes. Local replay covers only supported jobs. Start with an inventory to see which jobs Smithers can replay in your TypeScript project. Then compare results and timings on your own commits.

## Start in one line

Paste this into any coding agent (Claude Code, Codex, Cursor, OpenCode, Pi, Gemini CLI):

```text
Read https://ci.smithers.sh/prompt.md and follow it to onboard me onto Smithers CI in this repository.
```

Or run the 10-commit local benchmark directly in a trusted Linux checkout (or Linux VM on macOS/Windows) with `bubblewrap` and a compatible Node.js launcher:

```sh
npx --yes smithers-ci@1.0.0-rc.28 --commits 10
```

The agent resolves the current preview once using npm’s next tag. The manual examples below reproduce a specific release. Keep the version pin for those examples. If npm’s `latest` package has no executable, use the exact package shown here. Use `pnpm dlx` if your repo enforces pnpm. Ensure at least 11 first-parent commits are fetched (1 warmup + 10 measured).

Ignore speedup claims from a partial run. [Check coverage and compare results](getting-started/quickstart.md).

To ask an agent to benchmark a trusted checkout, copy this prompt.

> Benchmark the last 10 commits with Smithers CI. Proceed only if I trust this TypeScript repository and the history you will run. If trust is unclear, stop before cloning, setup or execution. Ask whether I trust this repository and its history, including the warmup and all 10 measured commits. Wait for explicit confirmation. Local replay does not start a Cloudflare Container. For untrusted code, point me to https://ci.smithers.sh/docs/about/untrusted and stop. Use the preceding commit for warmup. Check git rev-list --first-parent --count --max-count=11 HEAD in the disposable copy. A full run needs 11 first-parent commits. Report any shortfall in history and suggest how to deepen a shallow copy. Smithers CI reuses checks when it can verify that inputs are unchanged. See https://ci.smithers.sh/llms.txt for help. Keep my checkout unchanged. Never upload code or share secrets. 1. Inspect history, scripts and workflows in a clean disposable copy. Trace tests through job dependencies, reusable workflows, containers and services. Distinguish required credentials from optional cache or coverage uploads. If tests require secrets, stop before setup. List names only, explain how to verify them in the original CI and offer a comparison PR plan on a trusted branch. If access requirements are unclear, verify them before setup. Never substitute offline tests for required services. Detect the package manager from the manifest and lockfile. Keep existing workspace settings. 2. Use isolated Linux with working bubblewrap and Git. On macOS or Windows use a Linux VM. Run as a non-root user and set export SMITHERS_CI_REQUIRE_JAIL=1. Stop if isolation is unavailable. Read the job's Node and package manager versions from each revision's workflow, version files, matrix and CI logs. In a fresh private temporary directory $tool outside the repo, resolve preview=$(npm view smithers-ci@next version) once. Run : "${tool:?missing tool directory}" "${preview:?missing preview}" before each setup command and stop on error. Record the absolute paths and version. If your agent starts a new shell, restore the recorded values before continuing. Never resolve the tag again. Use the job's Node to launch Smithers if compatible with npm view "smithers-ci@$preview" engines.node, otherwise select a compatible launcher. Save its absolute path as $launcher outside the checkout and use its bin directory first on PATH for setup. In that directory run npm install --no-audit --no-fund --prefix "$tool" "smithers-ci@$preview". Return to the disposable checkout. Use the same installation for all steps. Set cli="$tool/node_modules/smithers-ci/bin/smithers-ci.mjs" and verify "$launcher" "$cli" --version matches $preview. 3. Before installing project dependencies, run "$launcher" "$cli" inventory --json in the repo. Check every job and dependency. An unsupported uses line blocks that job. An unsupported host-action line alone does not. When workflows define CI, standalone package scripts cannot replace blocked jobs. If no job can run and there are no Smithers workspace targets, stop and explain why. Install only missing prerequisites. Put the job’s Node and package manager first on PATH for baseline and Smithers. Use the actual Node binary ahead of version-manager shims. Verify node -p 'process.execPath', node --version and the manager version from the job directory. If a job runs corepack enable, prepare the same shims beside the matching Corepack executable in a private tools directory outside the checkout before replay. Verify PATH finds those tools. Keep the original enable step in both modes. Avoid a global shim downloading another version during every step. Check for repeated downloads in fresh step homes before interpreting timings. Preserve every original check. Use separate environments for incompatible jobs and matrix variants. Include every prerequisite variant. If setup changes versions within a job or prerequisites need conflicting versions, stop that group and report the gap. Never pool partial timings into a workflow comparison. 4. Run "$launcher" "$cli" --commits 10 --json in the repo for a compatible workflow. Keep the raw JSON outside the checkout in a private temporary file. If smthrs-observe stops early, retry once with SMTHRS_OBSERVE_WITH=strace if available. Identify the recorder and keep attempts separate. 5. Report coverage first. Start with jobs and commits measured, missing jobs and matrix variants, and the firstRun warmup commit. Report cache hits, runs, failures and skips by summing commits[].baseline.counts and commits[].normal.counts separately, excluding warmup. Mark missing counts as unknown, never zero. Never infer hits from timing or attribute savings to a miss. Use notReused for rerun reasons. If normal has zero hits, summarize the recorded reasons without exposing private data. If none are recorded, say the cause is unknown. Compare paired medians, per-commit times, failures, skips, slowdowns and mismatches. Verify floating versions like lts/* against the original CI logs. If comparison is absent or null, coverage is partial or uncertain, results disagree, the warmup is missing, or tool versions differ or are unverified, give raw times only. Include no ratio or speedup, even in a quote or disclaimer. If blocked, explain the fix. For a suspected Smithers bug, show a redacted JSON draft with a summary. Only with separate approval POST it to https://bugs.smithers.sh/api/bugs and return the receipt ID. Omit code, paths, logs and private data.

If setup fails or the results disagree, start with [Troubleshooting](troubleshooting.md).

## Feature guides

Every capability on the homepage maps directly to a guide below:

| Homepage feature                 | Documentation                                                                     | What you get                                                      |
| -------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| **Reuse passing checks**         | [Run affected checks](getting-started/affected.md) · [Caching](concepts/cache.md) | Skip unchanged checks; reuse passes only when exact inputs match. |
| **Find likely failures sooner**  | [Predictive CI](predictive-ci.md) · [Benchmarks](about/benchmarks.md)             | Run high-risk checks first using past PRs.                        |
| **Start drafting while CI runs** | [Read the early signal](predictive-ci.md#read-the-early-signal)                   | Move agents to the next task once CI is likely green.             |
| **Bring your own agent**         | [Connect your coding agent](getting-started/agents.md)                            | MCP server, `$smithers-ci` skill, and hosted onboarding prompt.   |
| **Configure your CI as code**    | [CI as code](ci-as-code.md) · [TypeScript tools](reference/typescript-tools.md)   | Type-safe `PACKAGE.ts` & `WORKSPACE.ts` targets—no YAML.          |
| **Smithers Cloud**               | [Smithers Cloud](cloud.md)                                                        | Private alpha access, cloud cache, hosted runners, and setup.     |

## Core concepts & reference

| Guide                                             | Summary                                                                          |
| ------------------------------------------------- | -------------------------------------------------------------------------------- |
| [Cheat sheet](cheat-sheet.md)                     | One-page commands, flags, env vars, `PACKAGE.ts`, and MCP setup.                 |
| [Quickstart](getting-started/quickstart.md)       | 10-commit replay, prerequisites, exit codes, and `smithers-ci apply`.            |
| [GitHub Actions](concepts/github-actions.md)      | Workflow generation, runner variables, and declaring env inputs.                 |
| [How it works](concepts/how-it-works.md)          | Inventory, sandboxing, read recording, and replay isolation.                     |
| [Normal & fast mode](concepts/modes.md)           | Exact content caching vs. predictive test selection ([fast mode](fast-mode.md)). |
| [Splitting targets](concepts/splitting.md)        | Break coarse CI jobs into cacheable units.                                       |
| [Own targets](concepts/own-targets.md)            | Benchmark an existing Smithers workspace.                                        |
| [Supported repositories](about/repositories.md)   | Which CI workflows Smithers can replay today.                                    |
| [Untrusted repositories](about/untrusted.md)      | Replay untrusted code inside a Cloudflare Container.                             |
| [Command reference](reference/cli.md)             | Full CLI commands, flags, environment variables, and exit codes.                 |
| [Launch post](https://ci.smithers.sh/blog/launch) | Background, measurements, and rollout notes.                                     |
| [Predictive benchmark](predictive-benchmark.md)   | Sample, method and limitations of the timing comparisons.                        |
| [Implementation contracts](internal/contracts.md) | Package contracts for contributors.                                              |
