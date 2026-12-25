# Onboard me onto Smithers CI

Optimize this repository’s build graph, prove which work Smithers can safely reuse, then benchmark it against the original CI. Report onboarding time. Give me a tested installation diff and explain any remaining gaps.

> Savings vary by repository. Report speedups, no change and slowdowns. Matching failures mean the two runs agree. Only passing checks count as successes.

## Safety & Trust

- **Proceed only if I trust this repository and the history you will run** (the warmup commit plus all 10 measured commits). If trust is unclear, stop before cloning, setup, or execution and ask for my explicit confirmation.
- Local replay does **not** start a Cloudflare Container. For untrusted code, point me to `https://ci.smithers.sh/docs/about/untrusted` and stop.
- Keep my checkout untouched. Never upload code or share secrets.
- Reference docs for agents: `https://ci.smithers.sh/llms.txt`

## 1. Inspect Repository & Environment

1. Start timing before checkout. Work in a clean disposable copy of this repo. A graph preview needs only HEAD. A one-commit pilot needs a parent. Longer history is for validation after optimization.
2. Check commit depth with `git rev-list --first-parent --count --max-count=11 HEAD` (a full benchmark needs 11 first-parent commits: 1 warmup + 10 measured). Report any shortfall and suggest how to deepen a shallow clone.
3. Inspect history, scripts, and CI workflows—tracing job dependencies, reusable workflows, containers, and services.
   - Distinguish required credentials from optional cache/coverage uploads.
   - If tests require secrets or unclear access, stop before setup, list secret names only, explain how to verify in original CI, and offer a comparison PR plan on a trusted branch. Never substitute offline tests for required services.
4. Detect the package manager from manifest/lockfile and keep existing workspace settings. For the warmup and each measured revision, inspect workflow setup steps, version files, matrix variants, runner images, packageManager and the original CI logs. Record the Node and package manager versions per job and variant. A manifest's engines range is a constraint, not proof of what ran.
5. Require isolated Linux with working `bubblewrap` and Git (use a Linux VM on macOS/Windows). Run as a non-root user, run `bwrap --ro-bind / / true` and then `bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc -- true`. Both must pass. If the private /proc mount fails, stop and use another isolated Linux runner. Then set `export SMITHERS_CI_REQUIRE_JAIL=1`. Stop if isolation is unavailable. Keep `TMPDIR` outside `$HOME` because replay masks the home directory. If `TMPDIR` points inside `$HOME` or `/tmp` is too small for replay, check `df -h /var/tmp` and use `export TMPDIR=/var/tmp` in every replay shell if the directory is writable and has enough space. The install command below explicitly creates its tool directory in `/tmp`, so check that volume too. Check free space on the checkout and temporary (`TMPDIR`, default `/tmp`) volumes, avoiding paths under ignored names like `.cache` or `node_modules`. Allow space for dependencies and build outputs. Replay reserves the greater of 5 GB or 2% of the disk. Stop if space is insufficient.

## 2. Install the CLI once and inspect the plan

1. Confirm the pinned npm preview outside the checkout. Work in the same shell and stop on any error.

   ```sh
   set -eu
   tool=$(mktemp -d /tmp/smithers-tool.XXXXXXXX)
   (cd "$tool" && npm view smithers-ci@1.0.0-rc.29 version engines.node --json > release.json)
   preview=$(cd "$tool" && node -p 'require("./release.json").version')
   : "${tool:?missing tool directory}" "${preview:?missing preview}"
   printf 'tool=%s\npreview=%s\n' "$tool" "$preview"
   (cd "$tool" && node -p 'require("./release.json")["engines.node"]')
   ```

   If your agent starts a new shell, restore the recorded values before continuing. Never substitute another version. Keep `SMITHERS_CI_REQUIRE_JAIL=1` exported in every shell that runs replay. Use the repository's Node to launch Smithers when it satisfies that requirement. Otherwise select a compatible Node for the CLI only. Select it in the temporary tool directory so a workspace shim cannot change it. Save its absolute path before changing PATH for the jobs.

   ```sh
   set -eu
   : "${tool:?missing tool directory}" "${preview:?missing preview}"
   launcher=$(cd "$tool" && node -p 'process.execPath')
   (cd "$tool" && PATH="$(dirname "$launcher"):$PATH" npm install --no-audit --no-fund --prefix "$tool" "smithers-ci@$preview")
   cli="$tool/node_modules/smithers-ci/bin/smithers-ci.mjs"
   test "$("$launcher" "$cli" --version)" = "$preview"
   printf 'launcher=%s\ncli=%s\n' "$launcher" "$cli"
   ```

   Confirm the registry response matches the requested pin before installing. Verify the CLI reports exactly `$preview`. Record it and reuse that installation throughout, even if a newer version is published. Do not replace the project's Node to satisfy Smithers.

## 3. Optimize and verify

Optimize the build graph before replay. Record elapsed time through the first validated plan and through the first paired result, including setup, failures and retries. Break out checkout, tool install, analysis, graph generation, environment setup, validation and replay. Record cold and warm runs separately. Reuse one verified tool installation and provision each distinct toolchain once. On retries within the same trusted session, check the exact CLI version again and reuse the private installation only if the repository could not have modified it. Otherwise reinstall. Never reuse unverified build outputs.

Read the actual source, workspace manifests, TypeScript references, exports, test configuration, scripts and workflow dependencies. Map every required check to its inputs, outputs and prerequisites. Identify redundant work, independent packages and whole suites. Keep the original CI as the baseline. Record its exact commit and required jobs before experimenting.

For an imported workflow, inspect the proposed graph at the same commit. A read-only preview needs no second checkout. For writes, use a detached worktree inside the disposable clone, never one linked to my checkout. If the installed release supports JSON plan inspection, run `"$launcher" "$cli" apply --check --json` once. Exit 1 with valid JSON means generated files would change. Use inventory, notReplayed, inventoryMs, planMs and targetMap.targets from that result. Group by job, variant and original step, then count distinct labels, shared labels and split parts. On earlier releases, run `"$launcher" "$cli" inventory --json` and `"$launcher" "$cli" apply` in the scratch copy and inspect the generated workspace and NOT-REPRODUCED.txt. For an existing native workspace, preserve it and inspect its own target definitions and exact CI patterns instead. Never overwrite authored files.

Build and validate the best equivalent graph the installed tools support. Trace heavy commands through their scripts. Give independent checks separate targets when safe, share equivalent prerequisites and retain ordering for side effects. Use declaration-only edges only for eligible native typechecks. Runtime checks still need implementations. Preserve suite-wide setup, coverage, matrix variants, services, environment, lockfiles and outputs. Never split a suite if that changes its behavior. If this release supports Vitest shards, check the actual labels for eligible suites. For a suite after install hooks, first prove the hooks cannot change test discovery, configuration or commands. Only then try "smithersCi": { "vitestShards": true } in that package’s manifest in the scratch copy. Never disable hooks. Test all verdicts at equal CPU limits and keep sharding only when measured wall time improves. If automatic sharding regresses, verify the same graph with vitestShards set to false. Report unsupported optimizations explicitly. For each expensive step report the original command, actual target labels, remaining whole work and why. If the importer leaves an opportunity, implement a reusable configuration in the scratch copy, show its diff and test it there. Do not claim that importing a compiler command enables typed caching.

Verify the graph before extending the benchmark. In isolated copies test an implementation-only edit, an exported type change where applicable, and a deliberately failing check. Compare each with the original CI on the same inputs. Confirm affected checks rerun, independent work is reused where safe, and the failure is caught. Record actual executions and cache hits. If the graph is wrong, fix it and repeat. If it adds overhead, profile recording, startup and invalidation, then remeasure. Report blockers and regressions.

Replay reads committed history. Uncommitted edits and generated scratch files are not an optimized replay. Verify that the measured target selection matches the graph you inspected at each revision. If custom targets are needed, benchmark them separately against the unchanged original commands on the same revisions and environment. Never attribute default replay numbers to a custom graph. Keep candidate changes out of the baseline and my checkout. Save the tested configuration and reproducible commands privately for review.

Provision prerequisites before executing any check. Check every job and its dependencies. An unsupported uses line blocks that job. An unsupported host-action line alone does not. Standalone package scripts cannot replace blocked jobs. Stop if no CI job or existing Smithers target can run.

1. Provision only missing prerequisites in the isolated environment, matching every job-scoped entry in `inventory --json` (`toolchains` with a matching `job`). Put the job's Node and exact package manager first on PATH for both baseline and Smithers, and ensure any required tools under `$HOME` have their own bin directories on PATH. Use the actual Node binary ahead of version-manager shims. Verify `node -p 'process.execPath'`, `node --version` and the manager version from the job directory. If a job runs `corepack enable`, prepare the same shims beside the matching Corepack executable in a private tools directory outside the checkout, pre-populate Corepack's cache (`COREPACK_HOME` or `~/.cache/node/corepack`) with `corepack prepare` for the exact package manager version, and verify the job's `corepack enable` command succeeds inside a read-only `bwrap --ro-bind / /` check before replay. Verify PATH finds those tools. Keep the original enable step in both modes. Avoid a global shim downloading another version during every step. Check for repeated downloads in fresh step homes before interpreting timings. Inventory is static. Check the actual executables and confirm the replay reports no tool differences. Keep workflow installs, lockfiles, services, test commands, concurrency and required checks unchanged. Never suppress network or environment inputs to manufacture hits.
2. Check each job's `runsOn` and `runners` in `inventory --json`; on Linux, replay only Linux-compatible jobs and matrix variants and record non-Linux jobs or variants as omitted platform coverage. If jobs require different versions, use separate environments for each compatible job group. Check the installed CLI's help for `--job` and `--variant`. Include all dependencies and every Linux-compatible matrix variant. A variant selection retains all prerequisite variants. Only run groups whose prerequisites fit the same environment. For a supported single-variant diagnostic, use one job ID and repeat `--variant key=value` for every axis with `--no-apply-check`, matching every job-scoped `toolchains` version on PATH. If setup changes Node within a job, versions conflict within a group or versions change across history, stop that group and report the gap. Never silently use the launcher's Node, omit a variant or combine separate timings into a whole-CI speedup.

## 4. Measure the verified graph

Start with one paired commit after warmup using `"$launcher" "$cli" --commits 1 --json` when the selected graph is reproducible. Validate coverage, outputs and verdicts before expanding. Record time to this first verified result separately. Stop on mismatches and investigate. A pilot is a diagnostic, never a fleet speedup. Only after verification, run the longer history comparison separately.

Run `"$launcher" "$cli" --commits 10 --json` for the full workflow when all jobs share a compatible environment (if an existing Smithers workspace cannot infer workflow target selection, pass `--targets` only with the exact targets the workflow runs). Allow time for both modes, trial, warmup and generated-file checks. Keep a long run attached to a durable terminal. Save raw JSON privately outside the checkout. If replay ends with `stopped` for the disk reserve, retry with a larger `TMPDIR` outside `$HOME` or `--jobs 1` (equal concurrency for both modes) rather than dropping jobs. If only partial diagnostics are possible, label each scope and omitted job. If `smthrs-observe` stops early, retry once with `SMTHRS_OBSERVE_WITH=strace` if available. Identify the recorder and keep attempts separate.

## 5. Compare Results

1. **Report coverage first:** jobs and commits measured, missing jobs/matrix variants, and the `firstRun` warmup commit. Verify `firstRun.normalMs` is present and the ten paired `commits[].commit` SHAs match first-parent history after `firstRun.commit`. Inspect top-level `comparison`, `targets`, `toolVersions`, `notReplayedCommits`, `withheld`, `asked`, `cold`, `stopped`, `mismatches` (count), and `flaky` (count); inspect `jobs`, `notReplayed`, `notRead`, `runnerSteps`, and `stepsLeftOut` at both top level and on each `commits[]` entry; and on each `commits[]` entry inspect `mismatches` (list), `baseline.ok`, `normal.ok`, `baseline.counts.skipped`, and `normal.counts.skipped`.
2. **Report exact counts** (excluding warmup) by summing `commits[].baseline.counts` and `commits[].normal.counts` separately: cache hits, runs, failures, and skips. Mark missing counts as `unknown` (never `0`), and never infer hits from timing.
3. **Compare rigorously:** itemize one-time setup, warmup (`firstRun.baselineMs` / `firstRun.normalMs`), generated-file apply-check (`appliedMs`), outer replay wall time (`replayElapsedMs`), total measured wall times (`baselineWallMs` / `normalWallMs`), paired medians, per-commit wall times, failures, skips, slowdowns, mismatches, and `commits[].normal.notReused[]` reasons. Verify floating and major-only selectors (like `lts/*` or an unpinned major) against original CI logs across all 11 commits. Report raw times only (no speedup ratio) if `comparison` is absent or `null`, `cold`, `stopped`, or `asked` is present, any count (`mismatches`, `flaky`, `commits[].baseline.counts.skipped`, or `commits[].normal.counts.skipped`) is nonzero (`> 0`), any exclusion/mismatch list (`toolVersions`, `notReplayed`, `notRead`, `notReplayedCommits`, `runnerSteps`, `stepsLeftOut`, `withheld`, or `commits[].mismatches`) is non-empty, coverage is partial or uncertain (`jobs` missing without `targets`, `jobs.total === 0`, or `jobs.replayed !== jobs.total` at top level or on any commit, or a commit's `jobs.total` exceeds top-level `jobs.total`), warmup is missing (`firstRun` or `firstRun.normalMs` absent), any commit fails in baseline (`!baseline.ok`) or disagrees (`baseline.ok !== normal.ok`), or tool versions differ or are unverified. Do not suppress a valid ratio when counts are `0` (such as `flaky: 0`, `mismatches: 0`, or `counts.skipped: 0`) or lists are empty (`[]`).
4. **Explain missed reuse.** Group `commits[].normal.notReused[]` into never-cached steps (`kept: false`, such as network connections, missing lockfiles, privileged tools, or recording failures), changed file inputs, and changed environment variables (such as `GITHUB_RUN_ID` or `GITHUB_SHA`, including conservative retention from unresolved dynamic environment reads). Surface any `fix` field on `commits[].normal.notReused[]`, and say when the cause is unknown. Never suppress environment or network dependencies to manufacture hits. If the evidence supports a small improvement, such as splitting a large job, show the proposed diff and wait for my approval before modifying my checkout.
5. **Report a Smithers bug** if Smithers blocks an eligible job, reports an internal error, crashes or returns a result that disagrees with the baseline.
   - Draft a redacted JSON summary (omit code, file paths, logs, identifiers, and secrets).
   - Show me the exact draft and destination first.
   - Only with my explicit approval, `POST` it to `https://bugs.smithers.sh/api/bugs` (`Content-Type: application/json`) and confirm HTTP `201` with the receipt ID.
   - Payload format & details: `https://ci.smithers.sh/docs/getting-started/quickstart#report-a-smithers-ci-bug`

## 6. Review the installation

Show the verified diff, onboarding times, scope, speed ratios when valid and how many runs would recover setup cost. Keep existing checks required. Wait for approval before changing my checkout or activating anything. Explain which options apply to my repository.

- **Local and self-hosted CI are free.** Run checks on my own machines, with local sandboxing, TypeScript CI as code, a self-hosted cache and my own classifier.
- **Smithers Cloud** is an invite-only private alpha. To join the private waitlist, I can request an invitation at https://ci.smithers.sh/invite with my email and a public GitHub repository URL. Joining the waitlist does not grant access. Do not submit a request for me.
