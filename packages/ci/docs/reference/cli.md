---
title: "Command reference"
description: "Find commands, flags, exit codes and environment variables for Smithers CI."
---

The examples with a bare `smithers-ci` assume you already have that command
on your PATH. For a one-off run, use the [quickstart](../getting-started/quickstart.md).
Keep the version pin. If npm’s `latest` package has no executable, use the exact package shown here.

From the source checkout, `node packages/ci/bin/smithers-ci.mjs --version` prints
the package version. For a registry install, record the version in your install command.

Run `smithers-ci [command] [flags]` from anywhere in a Git checkout.
Smithers finds the repository root and works on the whole project.

- **Inspect CI** with `smithers-ci inventory`.
- [Verify the graph](../getting-started/quickstart.md#verify-the-build-graph), then **pilot one pair** with `bunx smithers-ci@1.0.0-rc.29 --commits 1`.
  Specify the count explicitly on older releases, which may default to 20.
- **Prioritize live checks** with [Predictive CI](../predictive-ci.md).
  Check for `predict` in your build's help before using those examples.

A shallow clone limits the replay to the commits you have. For a partial
clone, Smithers fetches missing files from the remote.

The package tests check the reference tables against `src/contract/Command.vibe`.

## Set up live verification

Check that your build supports `smithers-ci setup --help` and `smithers-ci reproduce --help`.

- Run `smithers-ci setup --check` to preview files. Exit 1 means files
  would be created. Run `smithers-ci setup` to write
  `.github/workflows/smithers-ci.yml`. Review the changes before committing.
- Add `--hosted` to either setup command to generate
  `.smithers/workflows/ci.ts` and `.smithers/factory.json` for Smithers machines.
  Install the Smithers GitHub App on a deployment with hosted CI enabled,
  then merge the reviewed files on the default branch.
- In either setup mode, a project without a Smithers workspace gets
  `.smithers/WORKSPACE.smithers` for supported root package scripts.
  Setup lists the scripts and the original workflow jobs it leaves out.
  An unreadable job list appears as `jobs unknown`. Compare with `inventory`
  and keep existing checks required. Use `apply --check` to preview importing
  supported jobs from Actions instead.
  Each script runs independently and always runs fresh. Setup refuses to
  replace conflicting files.
- Run `smithers-ci reproduce [COMMIT_SHA] [--json]` in a trusted checkout
  with the original dependencies installed. Without a SHA, the revision,
  working tree and runtime must match the last recorded failure. With a
  full SHA, check out that clean revision first. If there is no matching
  receipt, Smithers reruns the entire graph. Neither mode fetches code,
  changes branches, uses cached passes or updates GitHub.

## Commands

| Command                 | What it does                                                                                              |
| ----------------------- | --------------------------------------------------------------------------------------------------------- |
| `smithers-ci`           | Compare supported checks on past commits. Writes nothing to the repository. Use `--out` to save a report. |
| `smithers-ci apply`     | Generate a workspace and workflow for jobs Smithers can reproduce from this checkout.                     |
| `smithers-ci inventory` | Print what the repository's CI does today.                                                                |
| `smithers-ci replay`    | Replay past commits and print the replay report.                                                          |

Replay leaves your checkout alone unless you direct `--out` there.

### Inspect the proposed build graph

Run `smithers-ci apply --check --json` in a source build that lists
`--json` in `apply --help`. The command writes nothing. Exit 1 means the
listed files would change. Exit 0 means the generated files already match.
`apply --json` without `--check` exits 2 to prevent accidental writes.

The result includes the final `inventory`, `notReplayed` jobs, file `changes`
and `targetMap.targets`. Group entries by job, variant and original step.
Distinct labels within one group show how the generator split it. A repeated
label across groups identifies shared work. A label alone says nothing about
cache hits. `inventoryMs` measures reading CI and `planMs` measures splitting,
generating, checking paths and validating the build plan, including replans.
Measure total wall time separately to include startup and tool installation.
An existing native workspace keeps its own targets. Use `inventory --json`
and inspect those targets directly.

Both `setup` and `apply` can write CI files. `apply` checks every path
before it writes any, so a refusal (exit `3`) leaves nothing written. It
refuses, and names the path, when:

- a file it would replace is not one `smithers-ci` generated. A generated file
  starts with `Generated by smithers-ci.` in a comment;
- a build file of your own is where Smithers build would read it beside the
  generated ones: a root `PACKAGE.ts` or `PACKAGE.vibe`, or
  `.smithers/WORKSPACE.ts`;
- a link in the path leads outside the repository, or to nothing;
- a file is where a directory must go, or a directory where the file must go;
- a Smithers workspace `smithers-ci` did not write is there: `WORKSPACE.ts`,
  `.smithers/WORKSPACE.ts` or `.smithers/WORKSPACE.smithers`. `apply` leaves
  it alone and says how to go on:

```text
smithers-ci: inventory: .smithers/WORKSPACE.smithers was not written by smithers-ci, so apply leaves it alone: run this repository's Smithers build with smthrs ci, or remove .smithers/WORKSPACE.smithers to have apply write its files
```

`apply` plans the generated files in a copy of the latest commit. A successful
command can still omit jobs. When Smithers build refuses a job, it also drops
the jobs that depend on it from the generated workflow. Review
`.smithers/ci/NOT-REPRODUCED.txt` for reasons such as `build-refused`.
Keep your existing checks required until you have compared coverage and results.
`apply --check` plans the same way. Each invocation has its own temporary
home and result cache. When Node runs the Smithers CLI directly, the launcher
can reuse compiled JavaScript from its private temporary directory. Set
`NODE_DISABLE_COMPILE_CACHE=1` to turn this off. Every invocation still
checks the latest commit and plans the generated targets.

`apply` writes those files and nothing else. It adds no line to your
`.gitignore`: the cache is never in your checkout (see
[Where the cache is on a machine](../concepts/cache.md#where-the-cache-is-on-a-machine)).

Every file it writes is under `.smithers/`, except the workflow, whose place
GitHub fixes. [Make it your CI](../getting-started/quickstart.md#make-it-your-ci)
lists them. An earlier `smithers-ci` wrote a `PACKAGE.ts` at the repository's
root, `.smithers/WORKSPACE.ts`, `.smithers/ci-targets.json` and
`.smithers/ci/NOT-REPRODUCED.md`. `apply` removes each of those that
`smithers-ci` generated, and prints `removed` and the path: what they held is
in the files it writes now. A second `apply` writes the same bytes.

`apply --check` writes nothing. It works out the same files `apply` would
write, from the same repository, and compares them byte for byte with the
files there. It prints one line for each file `apply` would change and exits
`1`:

```text
.smithers/WORKSPACE.smithers is out of date: run smithers-ci apply
.smithers/ci/legs.txt is missing: run smithers-ci apply
PACKAGE.ts is no longer used: run smithers-ci apply
```

When nothing would change, it prints
`smithers-ci: the generated files are up to date` and exits `0`. It refuses
what `apply` refuses, with the same line and exit `3`. Give it the `--cache`
URL you gave `apply`: the workflow holds that URL, so the files differ without
it. The workflow `apply` writes runs this check as its first step; see
[When your repository changes](../getting-started/quickstart.md#when-your-repository-changes).

## Saved local runs

Use `smithers-ci report list` to find a run ID, `smithers-ci status <id>` for its summary and
`smithers-ci report <id>` for target results. The read-only MCP server exposes the same records
through `status({id})` and `report({id})`.

A new branch with no commits shows `unborn`. If Git was unavailable or the saved evidence is
incomplete, the revision shows `unknown`. In JSON, a null commit alone does not identify an
unborn branch. A missing or null `dirty` value means the working tree was not verified.
A detached checkout can still have a known commit and uncommitted changes.

## Flags

| Flag               | Commands                                                                          | Default  | What it does                                                                                                                                                                                        |
| ------------------ | --------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--commits`        | `smithers-ci`, `smithers-ci replay`                                               | `1`      | How many past commits to replay.                                                                                                                                                                    |
| `--mode`           | `smithers-ci`, `smithers-ci replay`                                               | `normal` | normal, fast, or both.                                                                                                                                                                              |
| `--jobs`           | `smithers-ci`, `smithers-ci replay`                                               | none     | Most jobs to run at once, in the baseline and in each mode; the default is this machine's core count divided by 4, at least 1, as a GitHub runner gives each job 4 cores.                           |
| `--cache`          | `smithers-ci`, `smithers-ci replay`, `smithers-ci apply`                          | none     | URL of a shared cache, with no user name or password; its token is read from SMITHERS_CACHE_TOKEN.                                                                                                  |
| `--job`            | `smithers-ci`, `smithers-ci replay`                                               | none     | A CI job to replay, by the id `inventory --json` gives it; give it again for more. The jobs it needs come with it; the others are not asked for. The default is every job.                          |
| `--variant`        | `smithers-ci`, `smithers-ci replay`                                               | none     | One key=value of a single --job matrix. Give every key once. Requires --no-apply-check and normal mode without --cache. Checks setup versions on the initial PATH. Prerequisites keep all variants. |
| `--targets`        | `smithers-ci`, `smithers-ci replay`                                               | none     | Smithers build patterns to replay, separated by commas, on a repository that already builds with Smithers build; the default is what its CI runs.                                                   |
| `--no-trial`       | `smithers-ci`, `smithers-ci replay`                                               | `false`  | Skip the trial run that screens out jobs failing on this machine. Unsupported jobs can still be omitted.                                                                                            |
| `--no-apply-check` | `smithers-ci`, `smithers-ci replay`                                               | `false`  | Skip the extra check of the newest commit with files generated for replay.                                                                                                                          |
| `--cold`           | `smithers-ci`, `smithers-ci replay`                                               | `false`  | Count from an empty cache: skip the run before the first counted commit that fills the caches a CI run finds.                                                                                       |
| `--reruns`         | `smithers-ci`, `smithers-ci replay`                                               | `1`      | How many times a failed step runs again to tell a flaky failure from a broken one; 0 turns it off.                                                                                                  |
| `--stall-minutes`  | `smithers-ci`, `smithers-ci replay`                                               | `10`     | Stop a step whose processes use no CPU and print nothing for this many minutes; it counts as failed.                                                                                                |
| `--out`            | `smithers-ci`, `smithers-ci replay`                                               | none     | Also write the report as an HTML file here.                                                                                                                                                         |
| `--json`           | `smithers-ci`, `smithers-ci apply`, `smithers-ci inventory`, `smithers-ci replay` | `false`  | Print the document as JSON.                                                                                                                                                                         |
| `--allow-root`     | `smithers-ci`, `smithers-ci replay`                                               | `false`  | Replay even when run as root, where a past commit's commands could change this machine.                                                                                                             |
| `--check`          | `smithers-ci apply`                                                               | `false`  | Write nothing; name each file apply would change, and exit 1 if there is one.                                                                                                                       |
| `--allow-docker`   | `smithers-ci`, `smithers-ci replay`, `smithers-ci apply`                          | `false`  | Take the jobs that run docker or podman too, and let a replayed step reach a container daemon, which can read and write every file of this machine.                                                 |

A flag's value is the next argument, as in `--commits 10`. `--no-trial`, `--no-apply-check`, `--cold`, `--json`, `--allow-root`, `--check` and `--allow-docker` take no value.
`--help` and `-h` are accepted on every command and print its commands and flags.

Of the commits `--commits` counts, one that had no CI the program can run is not
replayed; the report lists it with the reason.

Both `--mode fast` and `--mode both` add fast replay to the baseline and normal runs. See
[Normal mode and fast mode](../concepts/modes.md). `--cache` is described in
[The cache](../concepts/cache.md); a URL with a user name or a
password in it is a usage error (exit `2`), because `apply` writes the URL into
the workflow. With `--json`, `inventory` prints the inventory and the other two
commands print the replay report.

By default, detected Docker, Compose, Podman and nerdctl commands keep a
job out of replay and generation. On Linux, bubblewrap hides local daemon
sockets, but the network remains open. Services listening on network ports
may still be reachable. With `--allow-docker`, eligible jobs can access
the local daemon and potentially read or write any host file. Use it only
with trusted history. Offline macOS replay refuses the flag. See
[What a step can reach](../concepts/how-it-works.md#what-a-step-can-reach).

### One job

`--job` replays the jobs you name and nothing else of your CI: your slowest job,
or the one you are changing. Give it once for each job, with the id
`smithers-ci inventory --json` prints:

```sh
smithers-ci replay --job ci.yml:test --commits 10
```

The jobs a named job needs come with it, as they do on your runner. The other
jobs are counted separately from jobs that cannot run. Report times only
for the selected jobs. The report lists the selection on one line
(`asked` under `--json`).

```text
asked for ci.yml:test · with ci.yml:build, which ci.yml:test needs · 47 other jobs of the CI not asked for
```

An id that names no job is a usage error (exit `2`) that lists the jobs there
are. `--job` replays normal mode only: with `--mode fast` or `--mode both` it is
a usage error, and so it is beside `--targets`. `apply` takes no `--job`. It considers all jobs in the checkout
and generates the ones it can reproduce.

If `inventory` lists `smithers-build`, the repository has its own Smithers
workspace. The workflow jobs in the inventory describe the source CI.
Replay runs the repository's [own targets](../concepts/own-targets.md).
Leave out `--job` and `--variant`. Use `--targets` to restrict the run.

### One matrix variant

Copy every key and value from one variant in `inventory --json`. For example, with
the job's Node 22 first on `PATH`, launch the CLI through Node 26.15.1.

```sh
"$NODE26" "$CLI" replay --job ci.yml:test --variant node=22 --variant os=ubuntu-latest --no-apply-check
```

If a TypeScript job runs `denoland/setup-deno` only for a nonempty version,
include the version axis in every variant. At least one variant must
specify a supported version such as `v2.9.6` or `2.x`. For variants that skip
setup, pass an empty value such as `--variant deno=`. Use only the `deno-version`
input. Use the same string axis for that input and the `!= ''` guard, even
through a local composite action. The generated GitHub workflow leaves out
jobs that require this conditional setup.

The baseline and normal mode run the same variant and its prerequisite jobs.
The filter installs nothing. For the selected job and its prerequisites, every
explicit setup version must match the tool initially on PATH. Use a numeric
version or a wildcard such as `22.x`. For a Node prerelease, specify its exact
version including the prerelease suffix, with or without the leading `v`.
A stable version or wildcard cannot match a prerelease. Node and Bun setup
actions must supply a version. Prerequisites keep their matrices,
so conflicting requirements block the run. Check axes without setup actions and
any PATH changes made by workflow steps separately. Run this in the foreground.
A saved job cannot resume a variant selection. A missing or ambiguous
variant blocks the newest commit and skips an older commit with a reason. The
report lists the selection and omitted variants. Use raw times only. Each invocation
uses its own local cache. Fast mode, shared caches and apply checks are unavailable
for this filter.

### Reusing the build process

During a replay, each mode can keep one Smithers process running between
commits that use the same generated workspace declaration. Each commit still
gets its own verdict. A changed declaration starts a new process. Repository
build declarations and runs with a cache token use isolated processes.
Set `SMITHERS_CI_NO_COORDINATOR=1` to start a fresh process for each command
when diagnosing a difference between a replay and a single run.

### The first run

A CI run starts with what the run before it left. So before the first counted
commit, the baseline, normal mode and fast mode each run once at the commit
before the oldest replayed one, each in a home of its own. That run fills what
the way keeps from one commit to the next: its cache of results and what its
jobs save with `actions/cache`. It is in no commit's
time and not in the speedup. The report gives its time in each way on one line
(`firstRun` under `--json`):

```text
the first run, with an empty cache, took 4m 10s as the baseline and 5m 02s in normal mode; it happens once and is in none of these times
```

A step that fails in a mode's first run stops nothing: the cache holds what
passed. `--cold` skips the first run and counts from an empty cache. When no
commit comes before the oldest replayed one, or that commit has no CI that runs
on this machine, the replay starts with an empty cache and the report says so
(`cold` under `--json`). On a repository with
[its own targets](../concepts/own-targets.md), the same holds.

### A short CI

Smithers CI starts once for each commit. When normal mode took longer than your
CI and that start is more than a twentieth of your CI's time for a commit, the
report gives both times on one line (`startCost` under `--json`, with
`commitMs` and `startMs`). When a commit was faster than your CI, only reuse
makes Smithers CI faster:

```text
your CI takes 5.8s for a commit and Smithers CI takes 3.2s to start, so only a commit that reuses results is faster here
```

When no commit was faster, and the start alone takes your CI's time, there is
nothing to gain on this repository:

```text
your CI takes 1.1s for a commit and Smithers CI takes 1.4s to start, so your CI is already shorter than Smithers CI's start and there is nothing to gain here
```

When the start is shorter than your CI but a commit where every step was
reused still took longer, the line names that commit and its two times:

```text
your CI takes 1.1s for a commit and Smithers CI takes 900ms to start; at cb5e4c0, where it reused every step, it took 1.7s against your CI's 1.1s, so there is nothing to gain here
```

Both times are a mean over the measured commits. The wall times include
each start.

### Jobs that cannot pass here

The baseline's first run finds the jobs that cannot pass on this machine. A job
that fails it runs once more, at the newest commit, in a home no counted run
reads. One that passes there was flaky, or broken at that one commit, and is
replayed. One that fails again is not replayed at any commit: the report lists it
as failing on this machine with the step that failed, its exit code, the first
line of its error and the commits it failed at (`fails-here` under `--json`), and
says the same of every job that needs it. For a matrix job this holds per variant.
On a repository with [its own targets](../concepts/own-targets.md), the same
holds for each target.

A step that starts a program whose file asks for rights, as `/usr/bin/ping` asks
for `cap_net_raw`, gets none of them in the replay's jail and fails, where a
runner gives them. When a run of `smthrs ci` names such a program, its job, or
its matrix variant, is not replayed from that commit on, and the report lists it
as failing on this machine: ``runs `ping`, which needs rights this machine's jail
takes away``. That commit runs again without it, in every way, and earlier
commits keep their numbers. A job omitted from local replay may still appear
in the generated workflow.

`fails-here` means the job did not pass on this machine in two runs, and so is
compared in no way: it says nothing of whether Smithers CI runs that job right.
Check how many jobs ran (`jobs` under `--json`). A partial run may include raw
times for the jobs that ran. When half or more of the jobs that could run here are
left out, the program prints no report: standard error lists each of them with
why, and it exits `3`.

With `--cold`, or when there is no commit to run first, the baseline runs once
more for this, at the oldest replayed commit, in a home of its own. A line gives
the time that run took, which is in no other number.

A job that passes the first run and fails at a later commit is a failed baseline
at that commit. `--no-trial` skips the initial screening for local failures.
Unsupported jobs can still be omitted. `apply` plans jobs independently of
these trial results. Verify the generated jobs on your runners.

A step that only sends the job's results out, such as `codecov/codecov-action`
or `actions/upload-artifact`, is not run in any way; the job's other steps are,
and the report lists the step under `not run here` (`runnerSteps` under
`--json`). See [results a job sends out](../concepts/github-actions.md#results-a-job-sends-out).

A matrix variant is left out on its own when its runner is for another system
(`other-system`), or is a value only GitHub has, such as a repository variable
(`runner`, with the expression). `runs-on` is read for each variant: see
[the runner](../concepts/github-actions.md#the-runner).

### Steps that fail

A step that fails runs once more, in the baseline and in each mode. When it
passes then, it is `flaky`; when it fails again, it failed. `--reruns` sets how
many times it runs again, and `--reruns 0` turns that off. A step that fails
with the exit code and the first line of error it failed with at the commit
before, or in the first run, is not run again: twice the same is broken, not
flaky. No such run is in a commit's time or in the speedup. The report says how
many there were and what they took (`reruns` under `--json`):

```text
2 failed steps ran again, which took 50m 10s and is in none of these times
```

### CPU time

The report gives the CPU time each way's steps used beside its wall time, on
one line, and for each commit and way under `--json` (`cpuMs`; `baselineCpuMs`,
`normalCpuMs` and `fastCpuMs` over the commits the wall times cover):

```text
the steps used 26m 10s of CPU time as the baseline and 4m 02s in normal mode (6.5× less)
```

It is read from each step's processes while the step runs: four times a second
on Linux, every two seconds on macOS. A machine whose processes cannot be read
gives a report with no CPU time.

### What recorded the steps

A step that names no inputs is recorded while it runs
([How it works](../concepts/how-it-works.md#2-targets)). The report names what
recorded the files the steps read on one line (`recorder` under `--json`, with
`name`: `smthrs-observe`, `strace` or `none`, and `why`):

```text
what the steps read was recorded by smthrs-observe
what the steps read was recorded by strace: smthrs-observe cannot run here: this machine refuses pidfd_getfd, which reads a socket a step binds: Operation not permitted; a container allows it with CAP_SYS_PTRACE
what the steps read was not recorded: reads cannot be observed on macOS
```

On x86_64 and aarch64 Linux a line that names `strace` says why
`smthrs-observe` did not record: the installation holds no `smthrs-observe` for
the machine, or `smthrs-observe` refused to run here. A replay whose steps all
name their inputs has no such line.

### Steps that stop making progress

A step whose whole process tree uses less than one hundredth of a CPU core and
prints nothing for `--stall-minutes` is stopped and fails with `it made no
progress for 10 minutes`, in the baseline and in every mode. It is not run again.
A step that waits that long on purpose, such as a test that sleeps, needs a
higher limit. The value may be a fraction. A value that is not above 0 is a usage
error (exit `2`). The program reads CPU time from `/proc` on Linux and from `ps`
on macOS; when it cannot read them, it stops no step this way. The limit of six
hours for one step still applies.

### Fast mode and its model

Fast mode needs the model that predicts which tests a change cannot break.
`--mode fast` and `--mode both` ask it one small question before anything is
copied or run. When it cannot answer, the program prints one line on standard
error that says what is missing and how to supply it, prints no report, and
exits `4`.

The report gives fast mode's test recall, change recall and selection rate with
their counts (`selection` under `--json`), how many questions the model answered
during the replay and how long that took (`model`), and each target fast mode
skipped, with its commit and the reason its score carries (`skipped` in each
commit, with `skipReason` always `predicted-safe`). The time the model took for
a commit is in that commit's fast-mode time and in `model` of the commit:

```text
fast mode
test recall      92%  11 of 12 failures
change recall    92%  11 of 12 failed changes
selection rate   63%  120 of 192 targets
the model answered 24 questions in 3m 05s, which is in fast mode's times
over the commits these times cover, fast mode's runs took 1m 42s less than normal mode's and asking the model took 1m 31s
```

When the model stops answering during the replay, the program stops using it.
The baseline and normal mode still run for every commit. The report is printed
in full with no fast-mode numbers, not even for the commits fast mode finished,
and it says fast mode was not measured and why. With `--json` the reason is the
report's `fastNotMeasured` field. The same line goes to standard error, and the
program exits `4`, also when the report lists a mismatch.

Smithers samples free space on the disk holding the replay folder. The disk
can fill between checks. If Smithers cannot read free space at startup,
it runs without this safeguard. When a low-space check stops the replay,
the report includes the commits already completed. The first line shows
where Smithers ran and how much space it used. For example, you might see
`the replay stopped before the disk filled: the disk that holds /tmp/smithers-ci-replay-x has 2.4 GB free, under the 5.0 GB a replay leaves free (5 GB, or 2% of the disk when that is more); the replay held 47 GB there, 41 GB of it in its jobs' machines. Run it with fewer jobs at once (--jobs) or with more free space`.
What is free is rounded down and the floor up, so the first number is always
under the second. Fewer jobs at once is advised only when the jobs' machines
held space it would give back; otherwise the line says how much to free, as in
`Free 1.0 GB more on that disk, or set TMPDIR to a folder on a disk with more room`.
With `--json` that line is the report's `stopped` field. The same line goes to
standard error, and the program exits `4`.

On macOS, replay uses `/private/tmp` by default. To use a different disk,
choose a writable temporary folder on a trusted mounted volume. For example,
if the volume is named `Scratch`, create a private folder with
`mkdir -m 700 /Volumes/Scratch/ci` and run `export TMPDIR=/Volumes/Scratch/ci`.
The resolved folder must start with `/Volumes/` and fit in 27 bytes so that
the planner's Unix socket path fits. Longer paths and unavailable volumes
fall back to `/private/tmp`. The planner keeps a small private directory in
`/private/tmp` for process control. Check available space with `df -h "$TMPDIR"`.

On Linux, keep `TMPDIR` outside `$HOME`. Bubblewrap can report
`Read-only file system` when the replay folder is inside the masked home
directory. Check `df -h /var/tmp` and, if that directory is writable and has
enough room, run `export TMPDIR=/var/tmp` before retrying in the same shell.

When available, `diskHeldBytes` in the JSON report gives the largest sampled
size of the replay folder in bytes. Smithers removes each job's machine after
its last step. Use `--jobs` to limit how many run at once.

Before each measured commit, Smithers can copy its caches to retry the
commit if the jail denies a program the rights it needs. Normal mode
can skip this copy when you select a single `--job` with `--no-apply-check`
and no shared cache. The job must have no dependencies or matrix at
both that commit and the tip. If the job requires those rights, there
is nothing left to run. The free-space checks still apply.

When `smthrs-observe`, which records what a step reads, stops before the step
ends, as an out-of-memory kill stops it, the step's run says nothing about the
step, and the replay stops the same way. The report holds the commits replayed
before the one it stopped in, and its first line names the step:
`the replay stopped at 3f2a1c9: smthrs-observe, which records what ci.yml:test:1 reads, stopped before the step ended, so its run says nothing about the step. Run the replay again, or set SMTHRS_OBSERVE_WITH=strace to record with strace`.
The same line goes to standard error, and the program exits `4`.

When the replay meets an error of its own, such as a directory a step left that
it cannot remove, or a run of Smithers build that ends without its record, it
stops the same way. The report holds the commits replayed before the one it
stopped in, and its first line says what the error was, with its kind and
details:
`the replay stopped at 3f2a1c9 on an error of its own: could not make a directory: Unknown: FileSystem.remove (/tmp/smithers-ci-replay-x/...)`.
The same line goes to standard error, and the program exits `4`. When it stops
at its first commit there is no report, only the line.

A replay the disk stops at its first commit or before it, or whose recorder
stops at its first commit, still prints its report: it holds no commit, and its
first line is the line that says where it stopped, why, and what to do.

## Saved benchmarks

These shortcuts belong to this build's executable. Check the installed
program's help before using them with an older registry version. Each command
below follows `smithers-ci`.

1. [Verify the graph](../getting-started/quickstart.md#verify-the-build-graph) first.
   Use `bench` or `bench --background` and save the ID it prints. Both default to
   one measured commit after a separate warmup. Verify matching results before
   using `bench --commits 10` or `bench --background --commits 10`. Both need
   11 first-parent commits. Override the count with `--commits N` (1–100 in
   the background). Only run a
   repository whose scripts you trust. The normal replay protections apply.
2. Check `status ID` for elapsed time, progress and completed pairs. An
   unknown health state means the worker missed its heartbeat. Wait and
   check again before starting another benchmark.
   If a saved replay stops to preserve disk space, free space on the
   temporary volume before starting a new benchmark. Replay reserves the
   larger of 5 GB or 2% of that volume. Allow extra room for the work itself.
3. Use `report ID` for a completed comparison, or `report list` to find IDs
   in this checkout. Reports describe the saved revision. Compare its hash
   with your current checkout before drawing conclusions. A mismatch keeps
   its report and returns exit code 1.
4. Use `stop ID` to request cancellation. It polls for up to about
   a minute. If the run is still active, the command exits with code 4.
   Check `status ID` again. Stopping twice is safe. Use
   `resume ID` after a stop or interruption. Smithers verifies the revision,
   commit count, runner code, platform, Node version, search path and
   confinement choice. Changes require a new run. Each attempt keeps its
   completed pairs, but begins the comparison again with a fresh cache.
   Mixing partial runs would distort the speedup.

Add `--json` for machine-readable output. Background runs save the plan,
per-attempt journal, progress log, completed pairs and report under
`$XDG_STATE_HOME/smithers-ci/runs` (default `~/.local/state/smithers-ci/runs`),
grouped by checkout and run ID. Keep this directory outside the repository.
Logs may include project output. Keep them private.

## Output

The report goes to standard output. While a replay runs, standard error gets one line as each mode of each commit starts:

```
smithers-ci: 2/5 3f2a1c9 baseline
smithers-ci: 2/5 3f2a1c9 normal
```

Every ten seconds during replay, standard error shows the current phase and
elapsed time. After a full commit, Smithers estimates the remaining time from
the pace of completed commits. A skip, retry or overrun can make the estimate
unavailable. The next update still arrives in ten seconds.

Some reports include a qualified ratio, for example
`over 2 of 3 jobs`. Check coverage and versions before using
any comparison. For partial runs, use only the times of the work that ran.
The main branch labels these totals **Totals for replayed work only** and
omits the ratio. In the generated comparison workflow on main, you can add
a second `actions/setup-node` step between CLI installation and replay if
the project needs a different Node version. The CLI keeps its own launcher.

Read **Median CI time** first. Each bar compares the same set of passing
commits, once with the existing checks (baseline) and once with Smithers
(normal). The mean, slowest normal run, number of normal runs within five
seconds and number of slowdowns show what the median hides. The commit table
shows both verdicts and times. Its bars share one scale across all changes.
On main, a commit that failed in both modes rules out a speedup for the
window. The report counts the passing commits and shows their raw medians
and totals under **Totals for replayed work only**. It omits the fast total
if any passing commit lacks a fast run. A mismatch, a flaky verdict, an
early stop or no passing pair suppresses the medians.

`--json` puts the full summary in `comparison`. It is `null` for partial
results even when the report shows raw medians. The legacy numeric `speedup`
field alone cannot establish a speedup.
`commits`, `slower` and `withinFiveSeconds` are counts. `baselineMedianMs`,
`normalMedianMs`, `baselineMeanMs`, `normalMeanMs` and `normalSlowestMs` are
durations. The separate `replayElapsedMs` measures the whole replay, including
preparation and verification. It excludes CLI startup and inventory.

A replay runs commits. When the working tree has changes that are not
committed, standard error says first that they are not replayed. When this
machine cannot record what a step reads, standard error says so once, with the
reason.

`--out` is read from the directory you run the command in. When the file is
inside the repository, it is the one file the command writes there, and the
report's last line names it; otherwise that line says the run wrote nothing to
the repository. The last line also says what the replay ran: targets generated
from the newest commit, or the repository's
[own targets](../concepts/own-targets.md).

`smithers-ci inventory` prints, under the first line, each file it could not
read and each thing that belongs to no job, as `unsupported <feature>: <detail>`.
A workflow that does not parse is listed there and nowhere else.

## Exit codes

These codes describe replay and workflow generation. A successful replay
means the verdicts agreed. Inspect both `baseline.ok` and `normal.ok` for each
commit before claiming the checks passed. A comparison also needs full job
coverage at every revision. For live checks, `check` returns 1 when a
required check fails and 2 when the checkout changes during the run.

| Code | Name          | Meaning                                                                                                                                                                                                                       |
| ---- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | `ok`          | The command finished.                                                                                                                                                                                                         |
| `1`  | `mismatch`    | A replayed target's verdict in a mode differs from its baseline verdict, or `apply --check` found a file `apply` would change. A flaky target, which passed on a rerun, agrees with a pass and does not make the exit code 1. |
| `2`  | `usage`       | The command line was wrong: an unknown command or flag, a bad value, or a replay as root without --allow-root.                                                                                                                |
| `3`  | `unsupported` | The repository cannot be replayed: it is not a Git repository with a commit, it uses something Smithers CI cannot run, or its CI does not pass on this machine.                                                               |
| `4`  | `failed`      | A step of the command could not finish.                                                                                                                                                                                       |

A replay also exits `3` when a commit it replays, or the commit its first run
starts from, holds a file whose name is not UTF-8. Smithers build reads every
file name as UTF-8, so the line names the file as git shows it:

```text
smithers-ci: replay: the file "data/caf\351.txt" at 35bae0d has a name that is not UTF-8, which Smithers build cannot read; rename the file to replay this repository
```

Exit `3` also means the repository's CI does not pass on this machine: no job
passed the first run or the run after it, or, with `--no-trial`, no
step passed in the baseline of any replayed commit. The program then prints no
report and no speedup. Standard error gives the first failure: the step, its
command, its exit code and the line of its output that says what failed. That
line is the replay's own when it stopped the step, as it stops a push, else the
last one that reports an error, never a progress line, a line of counts, a
line of a stack trace below its error, or a line a package manager writes
around a script, such as npm's `> xo && ava` or pnpm's `[ELIFECYCLE] Test
failed.`; when no line reports one, it is the last line the step printed. A
step that printed nothing is reported with `it printed nothing`. When only some
jobs or commits fail, the program can exit `0` and list the failures. Check
[coverage and results](../getting-started/quickstart.md#what-it-prints)
before comparing times.

A mismatch is defined in [How it works](../concepts/how-it-works.md#3-replay).
A report where normal mode's result differs from the baseline's has no speedup:
it leads with the number of mismatches and what to do, and `speedup` is 0 over 0
commits under `--json`. If a step fails only with the files generated for
replay, the report gives a reason (`cause` under `--json`). These files
reflect the representative event for each workflow. Use `apply --check`
to compare your checkout with what `apply` generates for live events.
The raw times remain available, and main withholds the speedup.

A target that failed and then passed on a rerun is `flaky`. The report counts
flaky verdicts apart from mismatches, and they never make the exit code `1`.

Ctrl-C (`SIGINT`) and `SIGTERM` stop the program: the step it is running is
stopped, its temporary copies are removed, and it exits `130` or `143`, as a
shell reports a program ended by that signal. A second signal ends it at once.

The program always ends with a line and one of the codes on this page. When
its own work stops before it has a result, because it waits for an answer that
never comes or meets an error of its own, it stops the step it is running,
removes its temporary copies, says on standard error where it was, and exits
`4`:

```text
smithers-ci: replay: stopped without an answer while running normal mode at 3f2a1c9
```

## Why a job is not replayed

The report and the exit-`3` line give one of these sentences for each job left
out. `--json` gives the name in the first column. A word in capitals stands for
what the job names.

| Name                   | What the report says                                                                                                                     |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `attribute`            | is a recipe with an attribute that changes how it runs                                                                                   |
| `automatic-variable`   | uses a variable only Make can fill in                                                                                                    |
| `build-refused`        | is refused by Smithers build: WHY; the job stays in your CI as it is                                                                     |
| `changes-machine`      | changes the machine it runs on: WHAT                                                                                                     |
| `checkout`             | requests WHAT from actions/checkout, which this replay cannot reproduce                                                                  |
| `computed-name`        | sets a Make variable whose name is computed                                                                                              |
| `condition`            | runs only when a condition holds that a replay cannot check                                                                              |
| `condition-false`      | does not run on this kind of change                                                                                                      |
| `conditional`          | depends on a Make conditional                                                                                                            |
| `container`            | runs inside a container, which only GitHub starts; the job stays in your CI as it is                                                     |
| `continue-on-error`    | may fail without failing the run, so its result says nothing                                                                             |
| `default-rule`         | relies on the Makefile's default rule                                                                                                    |
| `define`               | uses a Make `define` block                                                                                                               |
| `dependency-arguments` | passes arguments to a recipe it depends on                                                                                               |
| `docker`               | runs PROGRAM, and a container daemon can reach every file of this machine; pass --allow-docker to replay it                              |
| `double-colon`         | has a Make double-colon rule                                                                                                             |
| `duplicate-recipe`     | is defined more than once in the Justfile                                                                                                |
| `empty-command`        | has a step with no command                                                                                                               |
| `environment`          | deploys to an environment                                                                                                                |
| `expansion`            | expands to more of the Makefile                                                                                                          |
| `expression`           | depends on a value known only while the CI runs                                                                                          |
| `fails-here`           | fails on this machine: ERROR                                                                                                             |
| `file-target`          | has the name of a file in the repository, so Make may skip it                                                                            |
| `function`             | calls a Make function                                                                                                                    |
| `grouped-targets`      | is built together with other Make rules                                                                                                  |
| `host-action`          | only prepares the CI machine, which a replay does itself                                                                                 |
| `ignored-failure`      | ignores a failing command, so its result says nothing                                                                                    |
| `implicit-rule`        | depends on a file Make builds by its own rules                                                                                           |
| `include`              | includes a Makefile that was not read                                                                                                    |
| `interpreter`          | runs in an interpreter other than a plain shell                                                                                          |
| `left-running`         | leaves a program running for its later steps, which this machine cannot keep until the job ends: STEP; the job stays in your CI as it is |
| `load`                 | loads a Make extension                                                                                                                   |
| `long-running`         | keeps running until it is stopped                                                                                                        |
| `make-setting`         | sets something that changes how Make runs                                                                                                |
| `malformed-env`        | sets an environment variable to a list or mapping                                                                                        |
| `malformed-file`       | is in a file that cannot be read; fix the file                                                                                           |
| `malformed-job`        | is written in a way that cannot be read                                                                                                  |
| `malformed-script`     | is a script that is not text                                                                                                             |
| `malformed-step`       | has a step that cannot be read                                                                                                           |
| `matrix`               | has a matrix known only while the workflow runs                                                                                          |
| `missing-prerequisite` | needs a file that no rule builds and the repository lacks                                                                                |
| `missing-tool`         | needs TOOL, which this machine does not have; install it and run smithers-ci again                                                       |
| `module`               | needs a recipe from a Justfile module that was not read                                                                                  |
| `needs`                | needs JOB, which is not replayed                                                                                                         |
| `no-command`           | has no command to run: all its steps only prepare the CI machine                                                                         |
| `no-target`            | has a step Smithers CI could not turn into a build step                                                                                  |
| `not-selected`         | runs builds `--targets` did not name; add them to `--targets`                                                                            |
| `not-smithers-build`   | runs nothing from Smithers build                                                                                                         |
| `other-system`         | runs only on SYSTEM; run smithers-ci on that system                                                                                      |
| `package-turbo`        | is in a package whose Turborepo settings were not read                                                                                   |
| `pattern-rule`         | depends on a Make pattern rule                                                                                                           |
| `platform`             | does not run on this operating system                                                                                                    |
| `positional-arguments` | reads the arguments of its recipe                                                                                                        |
| `recipe-argument`      | needs a value for a recipe argument                                                                                                      |
| `recursive-make`       | runs Make on itself                                                                                                                      |
| `release-trigger`      | runs for a release, never for a change                                                                                                   |
| `runner`               | picks its runner while the workflow runs                                                                                                 |
| `runner-variable`      | reads a variable only the CI machine sets                                                                                                |
| `second-expansion`     | uses Make's second expansion                                                                                                             |
| `secret`               | receives the secret SECRET, which a replay never has                                                                                     |
| `secret-env`           | builds a variable from a secret, which a replay never has                                                                                |
| `secret-value`         | holds a value shaped like a secret                                                                                                       |
| `self-hosted`          | runs on a self-hosted runner, which has things this machine does not                                                                     |
| `services`             | needs service containers, which only GitHub starts; the job stays in your CI as it is                                                    |
| `setting`              | depends on a Justfile setting that changes how recipes run                                                                               |
| `shell`                | runs in a shell other than bash or sh                                                                                                    |
| `smithers-build`       | already builds with Smithers build                                                                                                       |
| `subsequent-recipes`   | runs recipes after itself                                                                                                                |
| `substitution`         | rewrites a value with a Make substitution                                                                                                |
| `suffix-rule`          | relies on Make suffix rules                                                                                                              |
| `syntax`               | uses Make syntax that cannot be read                                                                                                     |
| `target-variable`      | sets a Make variable for one rule                                                                                                        |
| `trigger-filter`       | runs only for some branches or paths                                                                                                     |
| `uncommitted-changes`  | differs from its commit; commit the changes to replay them                                                                               |
| `unkept-result`        | has a step that sends its results out which the workflow apply writes leaves out                                                         |
| `unreadable-file`      | is in a file that could not be opened                                                                                                    |
| `uses`                 | uses the action ACTION, which Smithers CI does not run                                                                                   |
| `variable`             | reads a Make variable that has no value here                                                                                             |
| `variant-not-asked`    | has matrix variants outside the requested scope (VARIANTS)                                                                               |
| `vpath`                | uses Make's `vpath` search                                                                                                               |
| `working-directory`    | runs in a directory it cannot name inside the repository                                                                                 |
| `workspace-pattern`    | is in a workspace pattern that was not read                                                                                              |
| `write-permission`     | may write to the repository, so a replay never runs it                                                                                   |

## Environment

The program reads these environment variables and no others. It never prints a
value. All but `PATH`, `SMITHERS_CACHE_TOKEN` and `SMTHRS_OBSERVE_WITH` choose
fast mode's model or how it reaches the model.

| Variable                          | What it is                                                                                                                                |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `PATH`                            | Where the program finds Node.js to run Smithers build, and `claude` for fast mode.                                                        |
| `HOME`                            | Where fast mode finds this machine's Claude Code and Codex logins.                                                                        |
| `USER`                            | The user whose Claude Code login fast mode uses. On macOS Claude Code keeps its login in that user's keychain.                            |
| `SMITHERS_CACHE_TOKEN`            | The token sent to the shared cache that `--cache` names.                                                                                  |
| `SMTHRS_OBSERVE_WITH`             | How Smithers build records what a step reads on Linux: `smthrs-observe`, its default where it runs, or `strace`. Another value exits 2.   |
| `AI_GATEWAY_API_KEY`              | The key for the model that predicts which tests a change cannot break. Without it, fast mode uses the model this machine is signed in to. |
| `AI_GATEWAY_API_KEY_FILE`         | A file that holds that key, read when `AI_GATEWAY_API_KEY` is empty.                                                                      |
| `ANTHROPIC_API_KEY`               | When set, fast mode does not use this machine's Claude Code login. Unset it to use that login.                                            |
| `ANTHROPIC_API_KEY_FILE`          | A file that holds that key, read when `ANTHROPIC_API_KEY` is empty.                                                                       |
| `CLAUDE_CONFIG_DIR`               | Where Claude Code keeps its login, when that is not its default directory.                                                                |
| `CODEX_HOME`                      | Where Codex keeps its login, when that is not `~/.codex`.                                                                                 |
| `SMITHERS_OPENAI_AUTH`            | `chatgpt` lets fast mode use this machine's Codex login.                                                                                  |
| `OPENROUTER_API_KEY`              | A key for OpenRouter, which fast mode uses when no subscription can answer.                                                               |
| `OPENROUTER_API_KEY_FILE`         | A file that holds that key, read when `OPENROUTER_API_KEY` is empty.                                                                      |
| `SMITHERS_ACCOUNT_POOL_URL`       | The address of a Smithers account pool, which fast mode can use.                                                                          |
| `SMITHERS_ACCOUNT_POOL_KEY`       | The key for that account pool.                                                                                                            |
| `SMITHERS_ACCOUNT_POOL_PROVIDERS` | The providers that account pool serves, separated by commas.                                                                              |
| `SMITHERS_EVALUATOR_BASE_URL`     | Another address for the model, in place of the AI Gateway.                                                                                |
| `SMITHERS_MODEL_PROXY_URL`        | A proxy that carries fast mode's requests to its model.                                                                                   |
| `SMITHERS_MODEL_PROXY_PROVIDERS`  | The providers that proxy carries, separated by commas.                                                                                    |
| `HTTP_PROXY`                      | The proxy for fast mode's HTTP requests; `http_proxy` also works.                                                                         |
| `HTTPS_PROXY`                     | The proxy for fast mode's HTTPS requests; `https_proxy` also works.                                                                       |
| `NO_PROXY`                        | The hosts fast mode reaches without a proxy; `no_proxy` also works.                                                                       |

To sign this machine in instead of setting a key, run `claude auth login` with
`ANTHROPIC_API_KEY` unset, or `codex login` with `SMITHERS_OPENAI_AUTH=chatgpt`.
With neither a key nor a sign-in, `--mode fast` and `--mode both` exit `4` before
they copy or run anything.

## Predictive checks in a trusted workspace

Run `smithers-ci check --shadow` to record outcomes and prioritize likely
failures. Add `--json` to inspect the plan summary or `--no-cache` for fresh
results. Smithers also treats `--predict` as advisory. Every required
check still runs or needs a valid cache hit. The optional `--stage` accepts
`agent`, `local`, `draft`, `pr`, `merge` and `release`. A detected stricter
stage takes precedence.

Set `SMITHERS_PREDICTIVE_CI=off` or `SMITHERS_CI_PREDICTIVE_OFF=1` to
disable predictive prioritization. To avoid analysis and recording entirely,
omit both predictive flags.

Use `smithers-ci predict impact --commit HEAD --json` for affected test
paths. Use `smithers-ci predict --help` for all subcommands and see the
[predictive CI guide](../predictive-ci.md) for training and replay.
