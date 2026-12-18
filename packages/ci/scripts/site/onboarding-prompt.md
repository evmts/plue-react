# Onboard me onto Smithers CI

**What Smithers CI is:** Fast, correct CI—specialized for TypeScript projects and compatible with any CI. It traces exact inputs to reuse passing checks across commits and orders high-risk checks first so failures surface sooner.

**Your goal:** Onboard me onto Smithers CI in this repository—measure how big an impact it makes on my real commit history, prove results agree, suggest small codebase or workflow improvements that unlock bigger speedups, and walk me through my options (Free open-source/self-hosted vs. Smithers Cloud).

> **High bar:** If Smithers CI cannot make this repository's CI/CD significantly faster, we consider that a bug or a fixable blocker. Work hard to show what Smithers CI can actually do—diagnose why checks weren't reused and suggest small, concrete changes that unblock a major impact.

## Safety & Trust

- **Proceed only if I trust this repository and the history you will run** (the warmup commit plus all 10 measured commits). If trust is unclear, stop before cloning, setup, or execution and ask for my explicit confirmation.
- Local replay does **not** start a Cloudflare Container. For untrusted code, point me to `https://ci.smithers.sh/docs/about/untrusted` and stop.
- Keep my checkout untouched. Never upload code or share secrets.
- Reference docs for agents: `https://ci.smithers.sh/llms.txt`

## 1. Inspect Repository & Environment

1. Work in a clean disposable copy of this repo.
2. Check commit depth with `git rev-list --first-parent --count --max-count=11 HEAD` (a full benchmark needs 11 first-parent commits: 1 warmup + 10 measured). Report any shortfall and suggest how to deepen a shallow clone.
3. Inspect history, scripts, and CI workflows—tracing job dependencies, reusable workflows, containers, and services.
   - Distinguish required credentials from optional cache/coverage uploads.
   - If tests require secrets or unclear access, stop before setup, list secret names only, explain how to verify in original CI, and offer a comparison PR plan on a trusted branch. Never substitute offline tests for required services.
4. Detect the package manager from manifest/lockfile and keep existing workspace settings.
5. Require isolated Linux with working `bubblewrap`, Git, and Node.js 26.4+ (use a Linux VM on macOS/Windows; stop if isolation is unavailable).

## 2. Inventory & Benchmark (10 Commits)

1. Before installing project dependencies, run:
   ```sh
   npx --yes smithers-ci@1.0.0-rc.23 inventory
   ```
   - If the repo enforces `pnpm` or `npx` reports `EBADDEVENGINES`, use `pnpm dlx` instead.
   - If `dlx` fails on a workspace override or a job needs a different Node version, install into an outside temp dir (`npm install --no-audit --no-fund --prefix "$tool" smithers-ci@1.0.0-rc.23`) and invoke `"$tool/node_modules/smithers-ci/bin/smithers-ci.mjs"` directly with Node 26.4+ (putting the job's Node first on `PATH` when one version fits all selected jobs).
2. Check every CI job and dependency. Unsupported `uses` lines block that job; unsupported host-action lines alone do not. Do not replace blocked workflow jobs with standalone package scripts. If nothing can run and there are no Smithers workspace targets, stop and explain why.
3. Install only missing tools and prerequisites not installed by the workflow, then run:
   ```sh
   npx --yes smithers-ci@1.0.0-rc.23 --commits 10 --json
   ```
   - Save raw JSON in a private temporary file outside the checkout.
   - If `smthrs-observe` stops early, retry once with `SMTHRS_OBSERVE_WITH=strace` if available, keeping attempts separate and identifying the recorder.

## 3. Report Impact & Unblock Bigger Wins

1. **Report coverage first:** jobs and commits measured, missing jobs/matrix variants, and the `firstRun` warmup commit.
2. **Report exact counts** (excluding warmup) by summing `commits[].baseline.counts` and `commits[].normal.counts` separately: cache hits, runs, failures, and skips. Mark missing counts as `unknown` (never `0`), and never infer hits from timing.
3. **Compare rigorously:** paired medians, per-commit times, failures, skips, slowdowns, mismatches, and `notReused` reasons. Verify floating versions (like `lts/*`) against original CI logs. If coverage is partial/uncertain, warmup is missing, tool versions are unverified, or results disagree, report raw times only (no speedup ratio).
4. **Push for maximum impact:** If reuse is low or CI is not significantly faster, inspect `notReused` reasons and suggest **small, concrete codebase or workflow changes** that would unblock Smithers CI (e.g., declaring noisy env inputs, breaking up wide shared inputs, or splitting coarse jobs). Show the proposed diff and wait for my approval before modifying my checkout.
5. **Report a Smithers bug:** If Smithers itself blocks an eligible job, hits an error, or fails to make CI significantly faster:
   - Draft a redacted JSON summary (omit code, file paths, logs, identifiers, and secrets).
   - Show me the exact draft and destination first.
   - Only with my explicit approval, `POST` it to `https://bugs.smithers.sh/api/bugs` (`Content-Type: application/json`) and confirm HTTP `201` with the receipt ID.
   - Payload format & details: `https://ci.smithers.sh/docs/getting-started/quickstart#report-a-smithers-ci-bug`

## 4. Walk Me Through Next Steps & Tiers

After sharing the benchmark results, explain my options clearly:
- **Free (Open-source / Self-hosted):** Use `smithers-ci` locally and in my own CI at `$0` (affected check reuse, local sandboxing, TypeScript CI as code, self-hosted remote cache, and bring-your-own classifier).
- **Smithers Cloud — Alpha (`https://ci.smithers.sh/#cloud`):** Upgrade when ready (Starter `$20/mo`, Pro `$200/mo`, or Enterprise) for automatic failure-first ordering, generous built-in decision models for PR/workflow gates, shared cloud cache across machines, no duplicate runs across parallel agents, hosted cloud forks & GitHub integration, and safe PR caching.
