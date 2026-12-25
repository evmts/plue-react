---
title: "Optimize and verify your CI build graph"
description: "Compare your current CI with caching, check that the results agree and decide whether to change your workflow."
---

Compare fresh and reused checks in a TypeScript project. This replay measures
supported jobs. [Predictive CI](../predictive-ci.md) has its own setup.
Use Node.js 22.19 or newer for the CLI and match each job’s original tools.
On Node 26 use 26.15.1 or newer.
Replay runs repository commands in temporary copies. Use it only for a repository
and history you trust. For untrusted code, use the separate
[Cloudflare Container workflow](../about/untrusted.md). The local CLI does not
start a container for you.

**Before enabling caching**, review environment reads on each step.
Smithers detects static JS and TypeScript accesses such as
`process.env.GITHUB_SHA`. Dynamic lookups and native tools can otherwise
reuse a stale result. [Declare their inputs](../concepts/github-actions.md#declare-environment-inputs)
with `SMITHERS_CI_ENV_INPUTS` in the source workflow or `inheritEnv` in
a native target. This guidance applies to the current source revision.

## Start with your agent

The agent prompt and the manual examples below use the same pinned preview. Keep the version pin. If npm’s `latest` package has no executable, use the exact package shown here. If npm reports `could not determine executable to run`,
[run the pinned inventory command](#run-it) with npx or pnpm in your
trusted checkout.

Name the repository when you paste the prompt. If you trust the code in
all 11 commits, tell your agent so. Otherwise, use the
[isolated workflow](../about/untrusted.md). The agent optimizes the graph first, tests one pair, then checks a longer history. Ignore any speedup printed for
a partial run.

On Linux with working bubblewrap, paste the prompt below into your coding
agent. On macOS or Windows, use a Linux VM or runner. The benchmark can
download dependencies. You do not need a Smithers account.

> Optimize my build graph with Smithers CI before benchmarking. Proceed only if I trust this TypeScript repository and the history you will run. If trust is unclear, stop before cloning, setup or execution. Ask whether I trust this repository and its history, including the warmup and all 10 measured commits. Wait for explicit confirmation. Local replay does not start a Cloudflare Container. For untrusted code, point me to https://ci.smithers.sh/docs/about/untrusted and stop. Use the preceding commit for warmup. Check git rev-list --first-parent --count --max-count=11 HEAD in the disposable copy. A full run needs 11 first-parent commits. Report any shortfall in history and suggest how to deepen a shallow copy. Smithers CI reuses checks when it can verify that inputs are unchanged. See https://ci.smithers.sh/llms.txt for help. Keep my checkout unchanged. Never upload code or share secrets. 1. Start timing before checkout. Inspect history, scripts and workflows in a clean disposable copy. Trace tests through job dependencies, reusable workflows, containers and services. Distinguish required credentials from optional cache or coverage uploads. If tests require secrets, stop before setup. List names only, explain how to verify them in the original CI and offer a comparison PR plan on a trusted branch. If access requirements are unclear, verify them before setup. Never substitute offline tests for required services. Detect the package manager from the manifest and lockfile. Keep existing workspace settings. 2. Use isolated Linux with working bubblewrap and Git. On macOS or Windows use a Linux VM. Run as a non-root user, run bwrap --ro-bind / / true and then bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc -- true. Both must pass. If the private /proc mount fails, stop and use another isolated Linux runner. Then set export SMITHERS_CI_REQUIRE_JAIL=1. Stop if isolation is unavailable. Keep TMPDIR outside $HOME because replay masks the home directory. If TMPDIR points inside $HOME or /tmp is too small for replay, check df -h /var/tmp and use export TMPDIR=/var/tmp in every replay shell if the directory is writable and has enough space. Check free space on the checkout and temporary (TMPDIR, default /tmp) volumes, avoiding ignored path names like .cache or node_modules. Read the job's Node and package manager versions from each revision's workflow, version files, matrix and CI logs. In a fresh private temporary directory $tool outside the repo, run npm view smithers-ci@1.0.0-rc.29 version engines.node --json once. Verify the pinned version, record it as $preview and read engines.node from the same response. Run : "${tool:?missing tool directory}" "${preview:?missing preview}" before each setup command and stop on error. Record the absolute paths and version. If your agent starts a new shell, restore the recorded values before continuing. Never substitute another version. Keep SMITHERS_CI_REQUIRE_JAIL=1 exported in every shell that runs replay. Use the job's Node to launch Smithers if compatible with that engines.node requirement, otherwise select a compatible launcher. Save its absolute path as $launcher outside the checkout and use its bin directory first on PATH for setup. In that directory run npm install --no-audit --no-fund --prefix "$tool" "smithers-ci@$preview". Return to the disposable checkout. Use the same installation for all steps. Set cli="$tool/node_modules/smithers-ci/bin/smithers-ci.mjs" and verify "$launcher" "$cli" --version matches $preview. 3. Optimize the build graph before replay. Record elapsed time through the first validated plan and through the first paired result, including setup, failures and retries. Break out checkout, tool install, analysis, graph generation, environment setup, validation and replay. Record cold and warm runs separately. Reuse one verified tool installation and provision each distinct toolchain once. On retries within the same trusted session, check the exact CLI version again and reuse the private installation only if the repository could not have modified it. Otherwise reinstall. Never reuse unverified build outputs. Read the actual source, workspace manifests, TypeScript references, exports, test configuration, scripts and workflow dependencies. Map every required check to its inputs, outputs and prerequisites. Identify redundant work, independent packages and whole suites. Keep the original CI as the baseline. Record its exact commit and required jobs before experimenting. For an imported workflow, inspect the proposed graph at the same commit. A read-only preview needs no second checkout. For writes, use a detached worktree inside the disposable clone, never one linked to my checkout. If the installed release supports JSON plan inspection, run "$launcher" "$cli" apply --check --json once. Exit 1 with valid JSON means generated files would change. Use inventory, notReplayed, inventoryMs, planMs and targetMap.targets from that result. Group by job, variant and original step, then count distinct labels, shared labels and split parts. On earlier releases, run "$launcher" "$cli" inventory --json and "$launcher" "$cli" apply in the scratch copy and inspect the generated workspace and NOT-REPRODUCED.txt. For an existing native workspace, preserve it and inspect its own target definitions and exact CI patterns instead. Never overwrite authored files. Build and validate the best equivalent graph the installed tools support. Trace heavy commands through their scripts. Give independent checks separate targets when safe, share equivalent prerequisites and retain ordering for side effects. Use declaration-only edges only for eligible native typechecks. Runtime checks still need implementations. Preserve suite-wide setup, coverage, matrix variants, services, environment, lockfiles and outputs. Never split a suite if that changes its behavior. If this release supports Vitest shards, check the actual labels for eligible suites. For a suite after install hooks, first prove the hooks cannot change test discovery, configuration or commands. Only then try "smithersCi": { "vitestShards": true } in that package’s manifest in the scratch copy. Never disable hooks. Test all verdicts at equal CPU limits and keep sharding only when measured wall time improves. If automatic sharding regresses, verify the same graph with vitestShards set to false. Report unsupported optimizations explicitly. For each expensive step report the original command, actual target labels, remaining whole work and why. If the importer leaves an opportunity, implement a reusable configuration in the scratch copy, show its diff and test it there. Do not claim that importing a compiler command enables typed caching. Verify the graph before extending the benchmark. In isolated copies test an implementation-only edit, an exported type change where applicable, and a deliberately failing check. Compare each with the original CI on the same inputs. Confirm affected checks rerun, independent work is reused where safe, and the failure is caught. Record actual executions and cache hits. If the graph is wrong, fix it and repeat. If it adds overhead, profile recording, startup and invalidation, then remeasure. Report blockers and regressions. Replay reads committed history. Uncommitted edits and generated scratch files are not an optimized replay. Verify that the measured target selection matches the graph you inspected at each revision. If custom targets are needed, benchmark them separately against the unchanged original commands on the same revisions and environment. Never attribute default replay numbers to a custom graph. Keep candidate changes out of the baseline and my checkout. Save the tested configuration and reproducible commands privately for review. Check every job and dependency. An unsupported uses line blocks that job. An unsupported host-action line alone does not. When workflows define CI, standalone package scripts cannot replace blocked jobs. If no job can run and there are no Smithers workspace targets, stop and explain why. Install only missing prerequisites, matching every job-scoped entry in inventory --json (toolchains with a matching job). Put the job’s Node and package manager first on PATH for baseline and Smithers, and ensure any required tools under $HOME have their own bin directories on PATH. Use the actual Node binary ahead of version-manager shims. Verify node -p 'process.execPath', node --version and the manager version from the job directory. If a job runs corepack enable, prepare the same shims beside the matching Corepack executable in a private tools directory outside the checkout, pre-populate Corepack's cache (COREPACK_HOME or ~/.cache/node/corepack) with corepack prepare for the exact package manager version, and verify the job's corepack enable command succeeds inside a read-only bwrap --ro-bind / / check before replay. Verify PATH finds those tools. Keep the original enable step in both modes. Avoid a global shim downloading another version during every step. Check for repeated downloads in fresh step homes before interpreting timings. Preserve every original check. Check each job's runsOn and runners in inventory --json; on Linux, replay only Linux-compatible jobs and variants and report non-Linux coverage as omitted. Use separate environments for incompatible jobs and matrix variants. Include every prerequisite variant. If setup changes versions within a job or prerequisites need conflicting versions, stop that group and report the gap. Never pool partial timings into a workflow comparison. 4. Start with one paired commit after warmup using "$launcher" "$cli" --commits 1 --json when the selected graph is reproducible. Validate coverage, outputs and verdicts before expanding. Record time to this first verified result separately. Stop on mismatches and investigate. A pilot is a diagnostic, never a fleet speedup. Only after verification, run the longer history comparison separately. Run "$launcher" "$cli" --commits 10 --json in the repo for a compatible workflow (if an existing Smithers workspace cannot infer workflow target selection, pass --targets only with the exact targets the workflow runs). Keep the raw JSON outside the checkout in a private temporary file. If replay ends with stopped for the disk reserve, retry with a larger TMPDIR outside $HOME or --jobs 1 (equal concurrency for both modes) rather than dropping jobs. If smthrs-observe stops early, retry once with SMTHRS_OBSERVE_WITH=strace if available. Identify the recorder and keep attempts separate. 5. Report coverage first. Start with jobs and commits measured, missing jobs and matrix variants, and the firstRun warmup commit. Inspect top-level comparison, targets, toolVersions, notReplayedCommits, withheld, asked, cold, stopped, mismatches (count) and flaky (count); inspect jobs, notReplayed, notRead, runnerSteps and stepsLeftOut at both top level and on each commits[] entry; and on each commits[] entry inspect mismatches (list), baseline.ok, normal.ok, baseline.counts.skipped and normal.counts.skipped. Report cache hits, runs, failures and skips by summing commits[].baseline.counts and commits[].normal.counts separately, excluding warmup. Mark missing counts as unknown, never zero. Never infer hits from timing or attribute savings to a miss. Group commits[].normal.notReused[] into never-cached steps (kept: false, including network connections, missing lockfiles, privileged tools or recording failures), changed file inputs, and changed environment variables (such as GITHUB_RUN_ID or GITHUB_SHA, including unresolved dynamic environment reads), surfacing any fix field. If normal has zero hits, summarize the recorded reasons without exposing private data. If none are recorded, say the cause is unknown. Never suppress environment or network dependencies to manufacture hits. Itemize one-time setup, warmup (firstRun.baselineMs / firstRun.normalMs), apply-check (appliedMs), outer replayElapsedMs, total measured wall times (baselineWallMs / normalWallMs), paired medians, per-commit times, failures, skips, slowdowns and mismatches. Verify floating and major-only selectors (like lts/* or an unpinned major) against the original CI logs across all 11 commits. Give raw times only (include no ratio or speedup, even in a quote or disclaimer) if comparison is absent or null, cold, stopped or asked is present, any count (mismatches, flaky, commits[].baseline.counts.skipped or commits[].normal.counts.skipped) is nonzero (> 0), any exclusion/mismatch list (toolVersions, notReplayed, notRead, notReplayedCommits, runnerSteps, stepsLeftOut, withheld or commits[].mismatches) is non-empty, coverage is partial or uncertain (jobs missing without targets, jobs.total === 0, jobs.replayed !== jobs.total, or a commit's jobs.total exceeds top-level jobs.total), warmup is missing (firstRun or firstRun.normalMs absent), any commit fails in baseline (!baseline.ok) or disagrees (baseline.ok !== normal.ok), or tool versions differ or are unverified. Do not suppress a valid ratio when counts are 0 (such as flaky: 0, mismatches: 0 or counts.skipped: 0) or lists are empty ([]). If blocked, explain the fix. For a suspected Smithers bug, show a redacted JSON draft with a summary. Only with separate approval POST it to https://bugs.smithers.sh/api/bugs and return the receipt ID. Omit code, paths, logs and private data.

In the report, check **which jobs ran** and **whether their results match**.
Two failures count as a match. A short job can take longer to record than to
run again. For `--commits 20`, keep 21 first-parent commits including warmup.

[More prompts for GitHub, worktrees and troubleshooting](https://ci.smithers.sh/docs/getting-started/quickstart#prompts).

## Run it

Start timing before checkout. Record time to a verified graph and to the first
matching result separately from the longer comparison. A graph preview only
needs HEAD. A pilot needs one parent. Fetch more history for the full study.

Start with a clean copy of the commit you want to measure. Inspect the workflows
and [check for required credentials](#when-ci-needs-api-keys) before setup.
Check the history in your disposable copy before downloading tools.

```sh
git rev-list --first-parent --count --max-count=11 HEAD
```

Look for **11**. Smithers measures the newest ten first-parent commits and
uses the preceding commit for warmup. In a shallow copy, fetch the missing
history and check the count again. For a depth-one checkout, use
`git fetch --deepen=10`. With exactly ten commits, use `git fetch --deepen=1`.
A shallow boundary can hide the warmup commit. Verify the count even
when the CLI prints no warning. If the full repository has too little history, report the
shortfall and give raw times only.

Once you have 11 commits, list them in replay order.

```sh
git rev-list --first-parent --max-count=11 --reverse HEAD
```

The first line is the warmup. Compare it with `firstRun.commit` in the report.
The next ten lines should match `commits[].commit` in order, ending at `HEAD`.

For each revision, find the original CI run for that commit, job and matrix
variant. Check the Node and package manager versions in its setup logs.
A selector like `24.x` can resolve to different patch versions across those
commits. Checking only the latest run can miss a change. If a log is missing,
mark the version unverified. If versions differ or you cannot verify them,
report raw times only.

The default replay uses Linux with bubblewrap. On macOS or Windows, use a
Linux VM or runner. Before downloading the CLI, run this in the same environment
and as the same user that will run the replay.

```sh
set -e
bwrap --ro-bind / / true
bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc -- true
```

Both checks should succeed silently. The second checks that replay can start
a private process namespace and mount `/proc` inside it. Some containers allow
the first check but block that mount. If `bwrap` is missing, install
`bubblewrap` and retry. If either check fails, stop and use an isolated Linux
runner where both pass. Keep isolation enabled.

For file recording, use **Linux 5.19 or newer** on x86_64 or aarch64, or install
`strace` on older Linux.

Before installing project dependencies, check which jobs Smithers can read.

```sh
npx --yes smithers-ci@1.0.0-rc.29 inventory
```

If the project enforces pnpm through `devEngines.packageManager`, npm can
reject the command with `EBADDEVENGINES` before Smithers starts. In that case
use the project's pinned pnpm version for both commands. Leave the manifest
and package manager checks intact.

```sh
pnpm dlx smithers-ci@1.0.0-rc.29 inventory
```

A workspace override such as `incur@workspace:*` can also block `pnpm dlx`.
In that case, or if a job requires a different Node version, install the CLI
once in a fresh directory outside the repository. Start in the checkout with
a Node version compatible with the CLI on PATH. Run each step in the same shell and stop on error.

```sh
launcher=$(node -p 'process.execPath')
tool=$(mktemp -d /tmp/ci-tool.XXXXXXXX)
(cd "$tool" && npm install --no-audit --no-fund --prefix "$tool" smithers-ci@1.0.0-rc.29)
cli="$tool/node_modules/smithers-ci/bin/smithers-ci.mjs"
```

The subshell keeps npm outside the workspace and returns you to the checkout.
If all selected jobs use one Node version, put its bin directory first on PATH
before inventory and replay. For example, run `export PATH="/opt/node24/bin:$PATH"`
after saving the absolute launcher path if that directory holds the required
Node 24. A single PATH cannot reproduce several Node versions in a matrix.
Record any unresolved differences and report only raw timings.

```sh
"$launcher" "$cli" inventory
```

Inventory can exit successfully and list commands for a blocked job.
Read the warnings under each job and the jobs it depends on. A job
cannot run if a required job is blocked. Check for other
[workflow blockers](../about/repositories.md#what-it-does-not-run) too.

- `unsupported uses` blocks the job. For example, a custom setup action
  can block a test job even when inventory prints its test command.
- `unsupported host-action` alone does not block the job. Check for
  additional warnings under the same job.
- When workflows define CI, a listed `package.json:test` script cannot
  stand in for a blocked workflow.

An [existing Smithers workspace](../concepts/own-targets.md) can replay its
targets directly even when inventory lists `smithers-build` as unsupported.
For other projects, stop if installing missing tools would still leave
every job blocked. Report the reasons.

## Verify the build graph

In a second disposable copy of the same commit, inspect the source, package
scripts, dependencies and test configuration. Keep the baseline untouched.
For an imported workflow, run the pinned CLI's `apply` in that copy. Review
the generated workspace and any `NOT-REPRODUCED.txt`. In source builds
supporting [JSON plan inspection](../reference/cli.md#inspect-the-proposed-build-graph),
use `smithers-ci apply --check --json` instead to inspect inventory and target
labels together without writing files. For native projects, inspect the
existing targets and their dependency edges directly.

Trace each required command to its targets. Check whether independent work
can run separately and whether identical prerequisites share one label.
Preserve whole-suite coverage, side effects, runner versions and checks.
Review [splitting](../concepts/splitting.md) before changing boundaries.
Verify a private implementation edit, a public type change where applicable
and a failing check against the original CI. Inspect executed and reused
targets. Correct any disagreement before timing history.

Run a pilot with the same launcher and `--commits 1 --json`. Record checkout,
installation, graph planning, validation and time to the first paired result.
Include retries and keep raw reports outside the checkout. Confirm the pilot
uses the intended graph. Replay reads committed history and ignores scratch
edits. Measure custom configurations separately on identical inputs.
If you cannot reproduce the graph, report the gap.

## Validate across history

When a check can run, install any missing prerequisites in the isolated
environment. Avoid duplicating dependency setup already run by the workflow.
Choose **one** of the following commands, using the same launcher as for
inventory. Each saves a private report outside the checkout. It can contain
failure output, commands and paths. Keep this shell open to read the result.
For a terminal summary instead, omit the first line and end the command at
`--commits 10`.

**npm**

```sh
report=$(mktemp /tmp/smithers-ci.XXXXXXXX) &&
  npx --yes smithers-ci@1.0.0-rc.29 --commits 10 --json > "$report"
```

**pnpm**

```sh
report=$(mktemp /tmp/smithers-ci.XXXXXXXX) &&
  pnpm dlx smithers-ci@1.0.0-rc.29 --commits 10 --json > "$report"
```

**Separate installation**

Use the launcher saved above.

```sh
report=$(mktemp /tmp/smithers-ci.XXXXXXXX) &&
  "$launcher" "$cli" --commits 10 --json > "$report"
```

If the command fails, check the [exit code](../reference/cli.md#exit-codes)
before retrying. A failed attempt can leave an empty or partial report.
Keep each attempt separate. Remove its file with `rm -- "$report"` when
you finish inspecting it, even on failure. On success, [read the counts](#read-the-counts)
before comparing times.

Smithers reads your CI configuration and turns each command into a build
target in memory. It then runs each commit twice. The baseline runs
your existing commands. Normal mode can reuse earlier passing results.
The report compares elapsed time and pass or fail outcomes.

Smithers records which files each command reads. Docker can block the
recorder even when bubblewrap works. On supported Linux hosts, the recorder
needs `--cap-add SYS_PTRACE` inside Docker. If you cannot change the container,
install `strace` first (on Debian or Ubuntu, `sudo apt-get install strace`).
Without a recorder, commands that declare no inputs run on every commit.
Smithers prints the reason to standard error. If the recorder stops before
a step finishes, the attempt is incomplete. With `strace` installed, retry the
whole benchmark once with `SMTHRS_OBSERVE_WITH=strace` before the command.
Label the retry separately because recording overhead can change.

By default, both runs start with a warmup run on the preceding
commit. The report lists the warmup separately and excludes it from the
measured total. Use `--cold` to start with an empty cache.

The baseline runs your CI's commands once per replayed commit, so the command
takes a while. The published CLI defaults to 20 commits. Set `--commits 10` to match this guide.

```sh
bunx smithers-ci@1.0.0-rc.29 --commits 10 --json
```

A partial or shallow clone works too. In a clone made with
`git clone --filter=blob:none`, the replay fetches the files the replayed
commits need from the clone's remote, says how many, and leaves your clone as it
was. In a shallow clone, such as the one `actions/checkout` makes, it replays
the commits the clone holds, says how many that is, and prints the
`git fetch --deepen` command that gets the rest.

## What it needs on your machine

The replay runs your CI's commands here, with the tools you have. It downloads
no toolchain.

- A job that sets up a tool you do not have is left out, and the report names
  the tool to install.
- A tool you have at another version than a job asks for is used, and the
  report gives both versions.
- A job for another operating system is left out. A matrix that picks its
  runner with an expression, such as `${{ matrix.os || 'ubuntu-latest' }}`, is
  read for each variant: the variants for your system run, and the others are
  left out by name. When every job is for another system, the command names
  the system in one line and exits with code 3.
- A step that only sends results out, such as an upload to Codecov or
  `actions/upload-artifact`, is not run here; the report lists it under
  `not run here`, and the workflow `apply` writes runs it on your runner.
- A job that cannot pass here, because it needs Docker, a service or a
  credential, is left out too. A job that fails the first run, and fails again
  at the newest commit, is listed as failing on this machine, with the first
  line of its error and the commits, and runs at no commit. The numbers cover
  the jobs that passed. `--no-trial` skips this screening run. Unsupported jobs
  can still be omitted.
- Each job gets a checkout, home directory and temporary directory of its own.

[Setup actions](../concepts/how-it-works.md#setup-actions) has the rules.

A step that stops working fails in minutes. When a step's processes use no CPU
and print nothing for 10 minutes, the replay stops it and reports `it made no
progress for 10 minutes`. A step that waits that long on purpose needs a higher
limit: `--stall-minutes 30`.

If bubblewrap reports `Read-only file system` for a temporary path under
`$HOME`, replay may be trying to write inside the home directory it masks.
Keep isolation enabled. Choose a writable temporary directory outside
`$HOME`. For example, check `df -h /var/tmp` and, if it has enough space,
run `export TMPDIR=/var/tmp` in the shell where you retry replay.

A large job can use tens of gigabytes. Check free space before replay and
use `--jobs 1` to limit concurrent jobs. Smithers checks the disk holding
its temporary folder every two seconds. When free space falls
below 5 GB or 2% of the disk, whichever is larger, Smithers pauses new jobs.
It stops the replay if space stays low after cleanup or falls below half
that threshold. A low-space stop returns exit code 4.

The disk can still fill between checks. If Smithers cannot read free space
at startup, it silently skips this safeguard. When present, `diskHeldBytes`
in the JSON report gives the largest sampled size of the replay folder.

## Read the counts

The published CLI reports `jobs.replayed` and `jobs.total` for the run.
Individual commits can omit `jobs`. Check exclusions and matrix variants
separately. For a full ten-commit run, look for ten measured entries and
a distinct preceding commit in `firstRun`.

Run this in the same shell. It sums targets across measured commits only.
A missing count makes that total unknown. **INCOMPLETE** means you can
inspect the available counts but should report raw times only. Even without
a warning, verify the commit order, workflows and tool versions separately.

```sh
node --input-type=commonjs -e '
let report
try { report = JSON.parse(require("node:fs").readFileSync(0, "utf8")) } catch {}
if (!Array.isArray(report?.commits)) {
  console.error("No usable report")
  process.exit(1)
}
const { jobs, commits, firstRun, mismatches } = report
const warmup = firstRun?.commit
const history = [warmup, ...commits.map(c => c?.commit)]
console.log({ jobs, measured: commits.length, warmup, mismatches })
let incomplete = history.length !== 11 || !history.every(Boolean) || new Set(history).size !== 11 ||
  !Number.isSafeInteger(jobs?.total) || jobs.total < 1 || jobs.replayed !== jobs.total ||
  mismatches !== 0 || report.stopped
const outcomes = { bothPassed: 0, bothFailed: 0, split: 0, unknown: 0 }
for (const pair of commits) {
  const a = pair?.baseline?.ok
  const b = pair?.normal?.ok
  if (typeof a !== "boolean" || typeof b !== "boolean") outcomes.unknown++
  else if (a !== b) outcomes.split++
  else if (a) outcomes.bothPassed++
  else outcomes.bothFailed++
}
console.log(outcomes)
if (outcomes.unknown || outcomes.split) incomplete = true
for (const mode of ["baseline", "normal"]) {
  const totals = {}
  for (const key of ["hit", "ran", "failed", "skipped"]) {
    const values = commits.map(c => c?.[mode]?.counts?.[key])
    totals[key] = values.length && values.every(n => Number.isSafeInteger(n) && n >= 0)
      ? values.reduce((a, b) => a + b)
      : "unknown"
  }
  if (Object.values(totals).includes("unknown")) incomplete = true
  console.log(mode, totals)
  if (mode === "normal" && totals.hit === 0) {
    const explained = commits.some(c => Array.isArray(c?.normal?.notReused) &&
      c.normal.notReused.some(entry => typeof entry?.reason === "string" && entry.reason.trim()))
    console.log(explained ? "Zero hits. Check normal.notReused in the private report." :
      "Zero hits. No rerun reason recorded. Cause unknown.")
  }
}
if (incomplete) console.log("INCOMPLETE")
' < "$report"
```

### Did all ten pairs pass?

Check `bothPassed` even when `mismatches` is zero. A pair can fail in both
modes. A `split` means one mode passed and the other failed. Inspect
target mismatches separately, since the modes can fail on different steps.

For example, if nine pairs pass, one fails in both modes and there are no
mismatches, the target counts above cover all ten pairs. Compare `baselineWallMs`
and `normalWallMs` over the nine passing pairs. Show the failed pair separately and label how many pairs contributed
to each timing summary.

### Why were there zero hits?

Check the **normal** totals. Zero hits there means no target result was
reused over the measured commits. Inspect `commits[].normal.notReused`
locally. Group entries by step and reason. For example, a changed input can
require a fresh run, while a network request can prevent Smithers from
storing a result in the first place. If no reason was recorded, the cause
is unknown. A longer history gives more chances for reuse, without guaranteeing
a hit. Timing alone cannot tell you whether a target was reused.

After reviewing the results, remove
the report with `rm -- "$report"` and clean up any separate tool installation.

## What it prints

Read the coverage and verdicts first. Check every commit, job, matrix variant
and runner-only step. Look for missing workflows, unavailable remote caches
and differences between requested and installed tools. Two matching failures
still mean the checks failed. If coverage is incomplete or uncertain, versions
differ or results disagree, report only the raw times and limitations.
Ignore any speedup printed for a partial run. A value of `"comparison": null` in the JSON
report rules out a speedup claim even when the legacy `speedup` field is numeric.

Compare the baseline and normal wall times for the same commits. Report the
median of each column and keep the per-commit times, including slowdowns. Keep
setup, warmup and final verification separate. Allow time for both modes on each commit, the
warmup pair and verification. A timeout leaves the comparison unfinished.
Do not count a saved response to a repeated request as another run. The report gives each mode's first run separately.

`the first run, with an empty cache, took 4m 10s as the baseline and 5m 02s in normal mode; it happens once and is in none of these times`.
A line gives the CPU time each way's steps used, which on a busy machine says
more than the time on the clock. Smithers CI starts once for each commit; when
normal mode took longer than your CI and that start is more than a twentieth
of your CI's time for a commit, a line gives both times:
`your CI takes 5.8s for a commit and Smithers CI takes 3.2s to start, so only a commit that reuses results is faster here`.
When no commit was faster and even a commit that reused every step cannot be,
it says so:
`your CI takes 1.1s for a commit and Smithers CI takes 1.4s to start, so your CI is already shorter than Smithers CI's start and there is nothing to gain here`.
The measured times include each start. The report gives one line for each
commit: the files it changed, and whether each way passed, with its wall
time. Under them it lists:

- every commit it did not replay because that commit had no CI it can run,
  with the reason;
- every step that failed, with its commit, the ways it failed in, its exit code
  and the line of its output that says what failed, or
  `` `eslint` is not installed on this machine `` when its program is
  missing. A value shaped like a credential is withheld;
- every step normal mode ran and did not reuse, with its command, the reason,
  and how many commits it ran at for that reason. A reason is a file the step
  read that those commits changed, or, after `never reused`, what keeps the
  step's result from ever being used again. A step that lacks a lockfile says
  what to commit:

  ```text
  steps not reused
  2 of 2 commits  ci.yml:test:1  npm install  never reused: it opened a network connection (npm to 104.16.4.34 port 443). Commit package-lock.json and install with npm ci.
  1 of 2 commits  ci.yml:lint  npm run lint  src/index.ts changed
  ```

- every mismatch: a target whose pass or fail in normal mode differs from the
  baseline, with its commit;
- every CI job it did not replay, with the reason, and every file it could not
  read;
- every tool your machine has at another version than a job asks for.

`--json` also gives, for each commit and each way, its CPU time, its work time
(the sum of every target's own time), how many targets were cache hits, ran, failed or
were skipped, each failed step's name, exit code, command and the line that
says what failed, and each step that was not reused with its reason. The HTML page has a line for each commit with its times, `fail` beside
the time of a run that failed, its mismatches and its failed steps.

To keep a copy or feed it to another program:

```sh
bunx smithers-ci@1.0.0-rc.29 --commits 10 --out report.html
bunx smithers-ci@1.0.0-rc.29 --commits 10 --json
```

`--out` also writes the report as an HTML file. `--json` prints the report as
JSON instead of text.

## What it does not touch

- **Your repository.** Every replayed run happens in a copy. The command writes
  no file, commit or branch to the repository you run it in. The one
  exception is the file `--out` names, when you point it inside the
  repository; the report's last line then names it.
- **Your uncommitted changes.** A replay runs commits. Changes you have not
  committed are not replayed, and the command says so on standard error.
- **Your CI.** Replay leaves workflows alone. Both `apply` and `setup` can write CI files.
- **Your secrets.** It records a secret your CI uses by name only, never its
  value.

## When CI needs API keys

Trace each test through its setup steps, prerequisite jobs, reusable workflows,
service containers and job container. A registry login may be needed before a
test can start. A credential used only to upload coverage or populate an
optional cache may be unrelated to the tests. Verify the dependency in the
original workflow and check which tests actually ran. A passing job that
silently skipped online tests is insufficient evidence.

If a credential is required or its role remains unclear, stop before setup.
Local replay cannot supply secrets, even on a GitHub runner. Keep the original
tests online and propose a [trusted comparison](#compare-on-a-pull-request).

For example, WhatsABI runs ethers, viem and web3 with `ONLINE=1`. The owner
can verify `INFURA_API_KEY`, `ETHERSCAN_API_KEY` and `BLOCKSCOUT_API_KEY` under
**Settings → Secrets and variables → Actions** and confirm the test step maps
each name. Never copy values into chat or a patch. A fork needs its own keys.

## Compare on a pull request

Available in the release candidate source. Check that your installed CLI lists
`compare` before using it. Have your agent preview the workflow, review the
diff, then open a draft PR on a trusted branch in your own repository.
Keep your existing checks required. The command prints YAML and never pushes.

| Project                                                          | Preview                          | What the PR measures                                                      |
| ---------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------- |
| pnpm with a pinned package manager and reproducible local checks | `smithers-ci compare`            | Ten commits on the same Linux runner, including median and slower changes |
| WhatsABI at the reviewed workflow revision                       | `smithers-ci compare --whatsabi` | Each provider online, full Vitest versus two parallel shards              |

The ten-commit replay requires a separate warmup. Keep at least 11 first-parent
commits. The comparison workflow installs the CLI version named in its
YAML. Check that version is published before running it.

Save the reviewed YAML as `.github/workflows/smithers-comparison.yml`.
The read-only MCP operation `compare({whatsabi:true})` returns the same preview.
Never overwrite an existing workflow. Review the scripts and dependencies before
pushing. Fork PRs skip the comparison. The report job alone requests comment
access. Results also appear in the Actions summary.

For WhatsABI, first protect the `smithers-comparison` environment with required
reviewers and trusted branch restrictions. Confirm the three Actions secrets
above. The generated workflow checks the original test workflow fingerprint,
and blocks on missing credentials. It runs nine jobs with fresh caches. It
compares the identities of both passing and intentionally skipped tests and reports the longest
shard alongside the baseline. This uses more machines. It measures test
execution, excluding setup, runner queues and the separate docs workflow.
It does not measure incremental cache reuse. Review a changed test workflow
before updating the template. Never authorize unknown PR code to use secrets.

Use real code changes to measure speed. A setup-only change can be unusually
fast. Remove the comparison workflow after the trial. Adoption is separate.

## Try fast mode

Fast mode also skips what the model that predicts which tests a change cannot
break says is safe to skip. Give the command a way to reach that model: set
`AI_GATEWAY_API_KEY`, run `claude auth login` with `ANTHROPIC_API_KEY` unset, or
run `codex login` with `SMITHERS_OPENAI_AUTH=chatgpt`. Then measure both modes
on the same commits:

```sh
bunx smithers-ci@1.0.0-rc.29 --mode both
```

Each commit then also gets a fast-mode entry, the total gives the fast-mode
wall time, and the report adds how well the skipping did: test recall, change
recall and selection rate with the counts behind them, how many questions the
model answered and how long that took, and every target fast mode skipped with
the reason. See [Normal mode and fast mode](../concepts/modes.md).

The command asks the model one small question before it copies or runs
anything. When the model cannot answer, the command exits `4` at once and says
what is missing and how to supply it.

When the model stops answering during the replay, your time is not lost. The
baseline and normal mode finish for every commit, the report prints in full and
says fast mode was not measured and why, and the command exits `4`.

## Exit codes

[Diagnose a failed run](../troubleshooting.md) before changing required checks.

| Code | Meaning                                                                                                                       |
| ---- | ----------------------------------------------------------------------------------------------------------------------------- |
| `0`  | The run finished.                                                                                                             |
| `1`  | A target's pass or fail in a mode differs from the baseline, or `apply --check` found a file `apply` would change.            |
| `2`  | The command line was wrong.                                                                                                   |
| `3`  | The directory is not a Git repository with a commit, its CI cannot be replayed here, or its CI does not pass on this machine. |
| `4`  | A step of the command could not finish.                                                                                       |

Code `3` also means your CI does not pass on this machine: no job passed the
first run or the run after it, so there is nothing to measure. The
program prints no speedup. It prints the first failure, with the step, its
command, its exit code and the line of its output that says what failed:

```text
smithers-ci: replay: this repository's CI does not pass on this machine, so there is no speedup to measure. No job passed at adbc881.
First failure at adbc881:
  step     test.yml:lint:1
  command  eslint .
  exit     127
  error    `eslint` is not installed on this machine
```

For a missing tool, install it and run the benchmark again.

If the failing step is `(install)` and the message starts with
`smthrs ci --plan exited`, the package install may have succeeded. The number
comes from the planning step. For `126`, check that the installed launcher is
executable and that its links and scripts resolve inside the replay checkout.
A launcher that points back to your development checkout can work locally
and fail in isolation. For `127`, check the command and its interpreter on
the replay `PATH`. Keep isolation enabled. Retry on Linux with working
bubblewrap before drawing conclusions about cache reuse.

If `pnpm install` ends with `. prepare: Failed`, check the preceding script
output. A Git hook installer such as Lefthook can refuse to run because
Smithers sets `core.hooksPath` to prevent pushes during replay. Leave that
protection in place. Check how the original CI handles hook installation.
If you cannot reproduce its setup safely, report the job as blocked and
leave cache hits and timings unknown.

A mismatch is the result to look at first: it means a mode would have changed
what your CI reports. A target that failed and then passed when run again is
flaky: it counts as a pass, is counted apart, and is no mismatch.

## Make it your CI

Generate a workflow alongside your current checks in a clean, trusted checkout.

```sh
bunx smithers-ci@1.0.0-rc.29 apply
```

`apply` generates jobs it can reproduce from this checkout. It can omit a
job and its dependents even when the command succeeds. Review the generated
workflow and `.smithers/ci/NOT-REPRODUCED.txt` if present. Keep your existing
checks required until you have compared coverage and results on pull requests
and pushes.

| File                                | What it holds                                                          |
| ----------------------------------- | ---------------------------------------------------------------------- |
| `.github/workflows/smithers-ci.yml` | The workflow GitHub runs                                               |
| `.smithers/WORKSPACE.smithers`      | Steps Smithers could reproduce                                         |
| `.smithers/.npmignore`              | One line that keeps `.smithers/` out of the package `npm pack` builds  |
| `.smithers/ci/legs.txt`             | Which machine runs which step, when steps need different tool versions |
| `.smithers/ci/NOT-REPRODUCED.txt`   | What your CI does that the new workflow does not, when there is any    |

The cache stays outside your checkout. You can leave `.gitignore` unchanged.
`apply` refuses to overwrite files it did not generate. It can remove
[obsolete generated files](../reference/cli.md#commands). Run your usual
checks on the diff before committing. A tool that scans the entire repository
can pick up new files.

### When your repository changes

The generated workflow runs `smithers-ci apply --check` after setting up Node.
This command compares the committed files with what `apply` would generate
for the checkout. It leaves your files unchanged. If the files differ, the
check fails before the generated jobs run. It names each file that needs an
update and prints a message like this one.

```text
.smithers/WORKSPACE.smithers is out of date: run smithers-ci apply
```

The generated workflow installs Smithers tools using
the runner's temporary directory as the npm prefix. This lets the commands
run in a checkout that requires pnpm. If you use a registry mirror, configure
it for the runner. The checkout's `.npmrc` does not apply to these downloads.

When the generated files would change, run `bunx smithers-ci@1.0.0-rc.29 apply`,
review the diff and commit the updates. A passing check confirms only that
the generated files are current. Check that the generated jobs cover new
packages and tests. Review `.smithers/ci/NOT-REPRODUCED.txt` if present.

You can run the check yourself before pushing.

```sh
bunx smithers-ci@1.0.0-rc.29 apply --check
```

It exits `0` and prints `smithers-ci: the generated files are up to date` when
`apply` would change nothing. If you gave `apply` a `--cache` URL, give the
check the same URL. The generated workflow does this for you.

### When one of your tools reads a generated file

A tool told to read every file, dot directories included, reads the files
above. `cspell --dot` is one.

Smithers rechecks passing steps in a temporary copy of your newest commit
with the files generated for replay. Replay picks one representative event
per workflow, so these files can differ from what `apply` generates for
live events. A step that fails only in this copy is a mismatch. The report
shows the reason below the step.

```text
3f2a1c9  normal  //:ci.yml-lint-1  pass → fail
  cspell read .smithers/WORKSPACE.smithers, which Smithers CI wrote. Add .smithers to "ignorePaths" in the cspell configuration.
```

Add the path to the tool's ignore list and run the report again. If a step
fails without naming a file, the report lists the files generated for replay.

The report shows the extra check's time separately and excludes it from
the totals. Use `--no-apply-check` to skip it.

```bash
bunx smithers-ci@1.0.0-rc.29 --no-apply-check
```

No tool reads the cache: it is never in your checkout
(see [Where the cache is on a machine](../concepts/cache.md#where-the-cache-is-on-a-machine)).

## Report a live check on GitHub

In a trusted pnpm workspace
with Smithers CI installed as a development dependency, confirm that
`pnpm exec smithers-ci check --help` works. Then add one step after checkout
and installation.

```yaml
- name: Smithers CI
  run: pnpm exec smithers-ci check --fast
```

Keep the original checks required while comparing results. To roll back,
remove this step. Smithers uses the existing target graph in `.smithers/`
and `PACKAGE.ts`. On GitHub, set `fetch-depth: 0` on checkout so it can
compare the PR merge commit to its first parent. Without that history it
runs the full graph. A clean local checkout runs the full graph too. Local
edits trigger affected checks against HEAD.

| Option          | Effect                                                                       |
| --------------- | ---------------------------------------------------------------------------- |
| `--base REF`    | Check changes since the merge base with REF.                                 |
| `--fast`        | Run likely failures early using history and duration. Verify all checks.     |
| `--jobs N`      | Limit concurrent targets per machine.                                        |
| `--workers N`   | Let up to N machines in the remote pool take work as they finish.            |
| `--remote POOL` | Use an already configured worker pool. Review what leaves the machine first. |
| `--no-cache`    | Run without cached results.                                                  |
| `--json`        | Emit a machine-readable report.                                              |

For a workspace with a configured pool named `boxes`, use one coordinator
step in GitHub Actions. Each free machine takes more work until the queue
is empty. This example uses up to eight machines and two concurrent targets
per machine. The test runner may use additional threads within each target.

```sh
smithers-ci check --remote boxes --workers 8 --jobs 2
```

The first failure appears on stderr with a retry command while other
checks finish. With `--json`, stdout stays a single final report.
A changed revision or working tree at completion returns exit 2 and
`stale: true`. Rerun before relying on the result. Stale runs leave
scheduling history untouched. Ignore generated build files in Git to
keep them out of the comparison.

### One report per pull request

On a trusted repository, preview `smithers-ci setup --check`, then run
`smithers-ci setup`. Before committing, open `.github/workflows/smithers-ci.yml`
and find the `smithers-ci@` version in the install step. Check that npm has
published that version and that it supports `github start` and `github finish`.

If your project has no Smithers workspace, setup can also add
`.smithers/WORKSPACE.smithers` for supported root scripts. Keep your original
checks required. To roll back, revert the files that setup added.

The workflow runs **Verify** with read-only access. Two separate jobs with
`pull-requests: write` and `checks: write` publish a running report and replace
it with the result. Neither writer checks out code. Forks run verification
without writers. The writers take the job result and a bounded receipt
for the tested PR head commit. Verify checks out the exact event head SHA
and compares it with the event base via `--base`. Both writers use the
same head SHA for Checks, annotations and reproduction. A missing receipt,
a merge-commit receipt or an inconsistent result cannot pass for that head.
Default-branch pushes and manual runs use the default checkout. Pushes to
other branches and tags skip verification. An existing workflow that
checks a merge commit continues reporting the merge revision it tested.
Reporting outages leave the verification result and local job summary intact.

The generated installer detects the active Yarn version. With a lockfile,
Yarn Classic uses `--frozen-lockfile` and Yarn 2 or newer uses `--immutable`.
Commit a lockfile to keep dependency installation reproducible.

The pull request comment links to the run. The Checks tab shows the verified
counts, first failure time and up to ten file annotations when a failed check
emits a relative source location such as `src/app.ts:12:3`. Logs, labels and
diagnostic messages stay out of the report. On a clean checkout of the tested
revision, run the displayed `smithers-ci reproduce <sha>` command. Without a
matching local failure receipt, this checks the full graph without cache.

For an existing **trusted** single-job setup, `smithers-ci check` can also
post intermediate progress and the first failure. Bind the Actions job token
to `SMITHERS_PR_TOKEN` only for that step, grant pull request write access, and
set `SMITHERS_CI_CHECKS=true` with Checks write access for a native check run.
Use this only when all code in that job is trusted. For untrusted code and
forks use the separate jobs above. Serialize reporters per PR and use one
reporter per run. An initially dirty checkout gets only the job summary.

Smithers checks that the PR is open in the same repository and both the
trigger and tested revision still match its head or merge commit. A new
push leaves the PR comment for the next run and cancels the old attempt's
open check. If the local checkout changes while a live report is open,
the reporter marks it stale. A hard-killed runner can leave a pending
report. The next attempt replaces its comment and gets a new check.

## Next

- [How it works](../concepts/how-it-works.md)
- [Command reference](../reference/cli.md)

## Report a Smithers CI bug

On any CI guide, open **Report an issue** below the title. Describe what
you expected and what happened. Select **Send report** and keep your receipt.
[Email support](mailto:support@smithers.sh) if you need a reply.

If Smithers crashes or gives a different verdict on the same checks, first rule
out missing tools and flaky tests. Show the user the exact report and destination.
Only send a report with the user’s explicit permission.

If you work in the Smithers source repository, the
[report-ci-bug flow](https://github.com/smithersai/smithers/blob/main/apps/mvp/docs/features/ci.md#report-a-smithers-ci-issue)
prepares a draft and waits for approval. Agents in other repositories can
use the API directly.

Send one JSON object to `POST https://bugs.smithers.sh/api/bugs` with
`Content-Type: application/json`. Only a short, nonempty `summary` is required
(up to 500 characters). For example:

```json
{
  "source": "smithers-ci-docs",
  "reporter": "agent",
  "page": "/docs/getting-started/quickstart",
  "summary": "Smithers CI replay omitted a failing check on the second commit",
  "platform": "linux-arm64"
}
```

Describe expected and actual behavior. Leave out code, raw logs, paths,
repository names, private identifiers, personal data and credentials.
Redact these details throughout your reply, including any notes outside
the JSON draft. Never repeat a credential when advising someone to rotate it.
On HTTP 201, give the user the returned `id`. If the request fails or times
out, say that submission is unconfirmed and keep the draft. Avoid duplicate reports.
