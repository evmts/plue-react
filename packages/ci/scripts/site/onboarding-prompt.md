# Onboard me onto Smithers CI

Smithers CI can reuse passing checks when their inputs stay the same. It can also run checks that are more likely to fail first.

Measure how Smithers CI performs on this repository’s actual history. Check that results agree with the baseline, explain what changed and tell me which jobs the comparison covers.

> Savings vary by repository. Report speedups, no change and slowdowns. Matching failures mean the two runs agree. Only passing checks count as successes.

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
5. Require isolated Linux with working `bubblewrap`, Git, and Node.js 26.15.1 (use a Linux VM on macOS/Windows; stop if isolation is unavailable). Check free space on the checkout and temporary volumes. Allow space for dependencies and build outputs. Replay reserves the greater of 5 GB or 2% of the disk. Stop if space is insufficient.

## 2. Inventory & Benchmark (10 Commits)

1. Before installing project dependencies, run:
   ```sh
   npx --yes smithers-ci@1.0.0-rc.28 inventory
   ```
   - If the repo enforces `pnpm` or `npx` reports `EBADDEVENGINES`, use `pnpm dlx` instead.
   - If `dlx` fails on a workspace override or a job needs a different Node version, install into an outside temp dir (`npm install --no-audit --no-fund --prefix "$tool" smithers-ci@1.0.0-rc.28`) and invoke `"$tool/node_modules/smithers-ci/bin/smithers-ci.mjs"` directly with Node 26.15.1 (putting the job's Node first on `PATH` when one version fits all selected jobs).
2. Check every CI job and dependency. Unsupported `uses` lines block that job; unsupported host-action lines alone do not. Do not replace blocked workflow jobs with standalone package scripts. If nothing can run and there are no Smithers workspace targets, stop and explain why.
3. Install only missing tools and prerequisites not installed by the workflow, then run:
   ```sh
   npx --yes smithers-ci@1.0.0-rc.28 --commits 10 --json
   ```
   - Save raw JSON in a private temporary file outside the checkout.
   - If `smthrs-observe` stops early, retry once with `SMTHRS_OBSERVE_WITH=strace` if available, keeping attempts separate and identifying the recorder.

## 3. Compare Results

1. **Report coverage first:** jobs and commits measured, missing jobs/matrix variants, and the `firstRun` warmup commit.
2. **Report exact counts** (excluding warmup) by summing `commits[].baseline.counts` and `commits[].normal.counts` separately: cache hits, runs, failures, and skips. Mark missing counts as `unknown` (never `0`), and never infer hits from timing.
3. **Compare rigorously:** paired medians, per-commit times, failures, skips, slowdowns, mismatches, and `notReused` reasons. Verify floating versions (like `lts/*`) against original CI logs. If coverage is partial/uncertain, warmup is missing, tool versions are unverified, or results disagree, report raw times only (no speedup ratio).
4. **Explain missed reuse.** Use `notReused` to distinguish changed inputs from checks that could not be recorded. Say when the cause is unknown. If the evidence supports a small improvement, such as splitting a large job, show the proposed diff and wait for my approval before modifying my checkout.
5. **Report a Smithers bug** if Smithers blocks an eligible job, reports an internal error, crashes or returns a result that disagrees with the baseline.
   - Draft a redacted JSON summary (omit code, file paths, logs, identifiers, and secrets).
   - Show me the exact draft and destination first.
   - Only with my explicit approval, `POST` it to `https://bugs.smithers.sh/api/bugs` (`Content-Type: application/json`) and confirm HTTP `201` with the receipt ID.
   - Payload format & details: `https://ci.smithers.sh/docs/getting-started/quickstart#report-a-smithers-ci-bug`

## 4. Walk Me Through Next Steps

Explain which options apply to my repository.

- **Local and self-hosted CI are free.** Run checks on my own machines, with local sandboxing, TypeScript CI as code, a self-hosted cache and my own classifier.
- **Smithers Cloud** is an invite-only private alpha. To join the private waitlist, I can request an invitation at https://ci.smithers.sh/invite with my email and a public GitHub repository URL. Joining the waitlist does not grant access. Do not submit a request for me.
