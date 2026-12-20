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
4. Detect the package manager from manifest/lockfile and keep existing workspace settings. For the warmup and each measured revision, inspect workflow setup steps, version files, matrix variants, runner images, packageManager and the original CI logs. Record the Node and package manager versions per job and variant. A manifest's engines range is a constraint, not proof of what ran.
5. Require isolated Linux with working `bubblewrap` and Git (use a Linux VM on macOS/Windows). Run as a non-root user and set `export SMITHERS_CI_REQUIRE_JAIL=1`. Stop if isolation is unavailable. Check free space on the checkout and temporary volumes. Allow space for dependencies and build outputs. Replay reserves the greater of 5 GB or 2% of the disk. Stop if space is insufficient.

## 2. Match CI and run the benchmark

1. Resolve the current npm preview once outside the checkout. Work in the same shell and stop on any error.

   ```sh
   set -eu
   tool=$(mktemp -d /tmp/smithers-tool.XXXXXXXX)
   preview=$(cd "$tool" && npm view smithers-ci@next version)
   : "${tool:?missing tool directory}" "${preview:?missing preview}"
   printf 'tool=%s\npreview=%s\n' "$tool" "$preview"
   (cd "$tool" && npm view "smithers-ci@$preview" engines.node)
   ```

   If your agent starts a new shell, restore the recorded values before continuing. Never resolve the tag again. Use the repository's Node to launch Smithers when it satisfies that requirement. Otherwise select a compatible Node for the CLI only. Select it in the temporary tool directory so a workspace shim cannot change it. Save its absolute path before changing PATH for the jobs.

   ```sh
   set -eu
   : "${tool:?missing tool directory}" "${preview:?missing preview}"
   launcher=$(cd "$tool" && node -p 'process.execPath')
   (cd "$tool" && PATH="$(dirname "$launcher"):$PATH" npm install --no-audit --no-fund --prefix "$tool" "smithers-ci@$preview")
   cli="$tool/node_modules/smithers-ci/bin/smithers-ci.mjs"
   test "$("$launcher" "$cli" --version)" = "$preview"
   printf 'launcher=%s\ncli=%s\n' "$launcher" "$cli"
   ```

   Verify the CLI reports exactly `$preview`. Record it and reuse that installation throughout, even if the tag moves. Do not replace the project's Node to satisfy Smithers.
2. Before installing project dependencies, run `"$launcher" "$cli" inventory --json` in the disposable checkout. Check every job and its dependencies. An unsupported uses line blocks that job. An unsupported host-action line alone does not. Standalone package scripts cannot replace blocked jobs. Stop if no CI job or existing Smithers target can run.
3. Provision only missing prerequisites in the isolated environment. Put the job's Node and exact package manager first on PATH for both baseline and Smithers. Use the actual Node binary ahead of version-manager shims. Verify `node -p 'process.execPath'`, `node --version` and the manager version from the job directory. If a job runs `corepack enable`, prepare the same shims beside the matching Corepack executable in a private tools directory outside the checkout before replay. Verify PATH finds those tools. Keep the original enable step in both modes. Avoid a global shim downloading another version during every step. Check for repeated downloads in fresh step homes before interpreting timings. Inventory is static. Check the actual executables and confirm the replay reports no tool differences. Keep workflow installs, lockfiles, services, test commands, concurrency and required checks unchanged. Never suppress network or environment inputs to manufacture hits.
4. If jobs require different versions, use separate environments for each compatible job group. Check the installed CLI's help for `--job` and `--variant`. Include all dependencies and every matrix variant. A variant selection retains all prerequisite variants. Only run groups whose prerequisites fit the same environment. For a supported single-variant diagnostic, use one job ID and repeat `--variant key=value` for every axis with `--no-apply-check`. If setup changes Node within a job, versions conflict within a group or versions change across history, stop that group and report the gap. Never silently use the launcher's Node, omit a variant or combine separate timings into a whole-CI speedup.
5. Run `"$launcher" "$cli" --commits 10 --json` for the full workflow when all jobs share a compatible environment. Allow time for both modes, trial, warmup and generated-file checks. Keep a long run attached to a durable terminal. Save raw JSON privately outside the checkout. If only partial diagnostics are possible, label each scope and omitted job. If `smthrs-observe` stops early, retry once with `SMTHRS_OBSERVE_WITH=strace` if available. Identify the recorder and keep attempts separate.

## 3. Compare Results

1. **Report coverage first:** jobs and commits measured, missing jobs/matrix variants, and the `firstRun` warmup commit. Verify `firstRun.normalMs` is present and the ten paired SHAs match first-parent history after the warmup. Inspect `toolVersions`, `notReplayed`, `runnerSteps` and `stepsLeftOut` across the report and individual commits.
2. **Report exact counts** (excluding warmup) by summing `commits[].baseline.counts` and `commits[].normal.counts` separately: cache hits, runs, failures, and skips. Mark missing counts as `unknown` (never `0`), and never infer hits from timing.
3. **Compare rigorously:** paired medians, per-commit times, failures, skips, slowdowns, mismatches, and `notReused` reasons. Verify floating versions (like `lts/*`) against original CI logs. If comparison is missing or null, coverage is partial or uncertain, warmup is missing, tool versions differ or are unverified, or results disagree, report raw times only (no speedup ratio).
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
