---
title: "Replay GitHub Actions locally"
description: "See which event Smithers uses, how it evaluates conditions and why a job might be missing."
---

Suppose your tests run only on pull requests. To decide whether to run them,
Smithers first picks an event for each commit. It evaluates conditions,
expands expressions such as `${{ github.ref }}` and passes files and
variables between steps.

If a job needs a value Smithers can't determine locally, Smithers leaves
the job out. Look for the job and the missing value in the report. Keep
running that job on GitHub.

## The event a replay stands for

A workflow runs for an event. A past commit is replayed as the event that
starts its workflow:

| The workflow starts on           | The commit is replayed as            |
| -------------------------------- | ------------------------------------ |
| `pull_request`                   | a pull request to the default branch |
| `push`, and no pull request      | a push to the default branch         |
| `merge_group`, and neither above | a merge group for the default branch |

Smithers uses the default branch reported by your remote. If the remote
doesn't name one, Smithers uses your current branch. When a workflow's
`branches` or `branches-ignore` filters exclude that branch, Smithers checks
the next event in the table.

| Event        | What is known                                                                                                                                                    |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pull request | Its head is the commit and its base is the commit's first parent, on the default branch. It has no labels, is not a draft, and comes from the repository itself. |
| Push         | `github.ref` is the default branch, `github.event.before` is the commit's first parent, and `github.event.after` is the commit.                                  |
| Merge group  | Its head is the commit and its base is the commit's first parent.                                                                                                |

When a pull request workflow explicitly lists `synchronize` in its activity
types, replay models a new commit on an existing pull request. Both
`github.event.action` and the event file report `synchronize`. For example,
a lint job guarded by `github.event.action != 'closed'` can run. If the
activity list is absent or excludes updates, the pull request action stays
unknown. A replay cannot establish that a job ran on the original event.

These values approximate past events. The first parent can differ from a
pull request’s base and from the start of a multi-commit push. A replay
cannot reconstruct all GitHub payload fields. Jobs that need unsupported
values stay in the original workflow.

### Generated workflows

For supported step expressions, `apply` uses the actual event at run time.
A pull request’s head SHA identifies its branch tip. The checkout SHA can
identify a merge commit. Push comparisons use the event’s `before` and
`after` revisions. Check both pull requests and pushes, including pushes
with several commits. If a job condition or payload field cannot be
reproduced, review `.smithers/ci/NOT-REPRODUCED.txt`. Keep the original
checks required until coverage and results agree.

## Expressions

`${{ }}` and `if:` are evaluated by GitHub's rules: the same literals, the same
operators in the same order, loose equality, text compared without case, and
the same values counted as false.

| Context    | What it holds                                                                                                                          |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `github`   | The event above, `sha`, `workspace`, `repository`, `job`, `workflow`, `run_id`, `run_number`, `run_attempt`. `actor` is `smithers-ci`. |
| `env`      | The `env:` of the workflow, the job and the step, and what earlier steps wrote to `GITHUB_ENV`.                                        |
| `matrix`   | The variant's values.                                                                                                                  |
| `inputs`   | What `with:` gives a local action or a called workflow, with its defaults. Empty for a push or a pull request, as on GitHub.           |
| `vars`     | Empty.                                                                                                                                 |
| `runner`   | `os` from `runs-on`, `arch`, `temp`, `tool_cache`. `name` is `smithers-ci` and `environment` is `self-hosted`.                         |
| `steps`    | Each earlier step's `outputs`, `outcome` and `conclusion`.                                                                             |
| `strategy` | `job-total`, and `job-index` for a job with no matrix.                                                                                 |
| `job`      | `status`.                                                                                                                              |

The functions are `contains`, `startsWith`, `endsWith`, `format`, `join`,
`toJSON`, `fromJSON`, `hashFiles` of files named without a wildcard, and the
status functions `success()`, `always()`, `failure()` and `cancelled()`.

During replay, Smithers fills in `github.event_name` when it reads the
workflow. What is known only while the job runs, such as
`steps.diff.outputs.base` or `github.sha`, is filled in by the step when it
starts, before its shell reads the script, as a runner does. A variable such as
`env.NODE_VERSION` is read from the file for a job's first step, and when the
step starts for every step after it: any step before may have set it anew
through `GITHUB_ENV`.

The values a local action is given with `with:` are worked out once, when the
action starts, whatever its steps change after.

Text is compared without case, as on GitHub. For text with letters beyond a
to z that differs, only GitHub can say whether it is equal: a step that makes
such a comparison while the job runs stops and says so.

`secrets` and `needs` are not read: a step that receives a secret is never run,
and a job that reads what another job gave is left out.

## The runner

`runs-on` is read for each variant of the matrix, with the values the workflow
file gives: the variant's `matrix` values, text, `||`, `&&`, `==`, `!=`,
`format`, and `fromJSON` of text. `inputs` gives what a calling job passes and
the defaults the called workflow declares. `vars` gives nothing here: a
repository variable is set outside the file.

| A variant's runner                              | What happens                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------ |
| A label GitHub hosts for your machine's system  | The variant is replayed, and the workflow `apply` writes runs it on that label |
| A label GitHub hosts for another system         | The variant is left out of the replay, with `other-system`                     |
| `self-hosted`                                   | The variant is left out of the replay; `apply` keeps it on its labels          |
| A repository variable, or what another job gave | The variant is left out, with `runner` and the expression                      |

So `runs-on: ${{ matrix.os || 'ubuntu-latest' }}` runs each variant that names
no `os` on `ubuntu-latest`, and leaves out a variant with `os: windows-latest`
on Linux. A variant left out with `runner` stays in your own workflow, and
`.smithers/ci/NOT-REPRODUCED.txt` names it.

## Conditions

A step or a job whose `if:` is false for the event is left out, and the report
lists it with the condition. As on GitHub, an `if:` with text around its
`${{ }}`, even a line end after it, is text and so is true: write `if: ${{ x }}`
on one line, or `if: x`. A step kept for a release, or for a push to one
branch, is not run for a pull request, here or on GitHub.

A condition that depends on a step's output is decided when the step is
reached. A step it turns off prints `not run, its condition is false` and
passes, and `steps.<id>.outcome` reads `skipped`.

After a step fails, no later step of its job runs, in the baseline and in the
replay alike. So wherever a step is reached, `success()` and `always()` are true
and `failure()` and `cancelled()` are false: a step that runs only after a
failure, such as one that collects logs, is left out.

## Time limits

A step with `timeout-minutes` is stopped when it runs longer, together with
every program it started, and has failed, as on GitHub. The step prints
`stopped, it ran longer than the 10 minutes its timeout-minutes allows`. The
step and its programs are asked to stop and have ten seconds; what is still
there is then ended. Stopping the replay itself stops a step the same way.

A job's `timeout-minutes` holds each of its steps: a step that alone runs
longer than its job may is stopped. A step of a local action is held to the
limit of the step that uses the action.

Any step is stopped after six hours, so a limit of 360 minutes or more adds
nothing.

The value is a positive whole number, written out or given by an expression
that is known when the workflow is read. Any other value, such as a fraction
or a matrix value, leaves the job out: no limit is guessed.

## What a step is given

The table lists the
[GitHub runner variables](https://docs.github.com/en/actions/reference/workflows-and-actions/variables#default-environment-variables)
Smithers sets during a local replay. A test that reads `process.env.GITHUB_SHA`
finds the commit being replayed.

| Variable                                                                                                                         | Value                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `CI`, `GITHUB_ACTIONS`                                                                                                           | `true`. A workflow that sets `CI` itself keeps its own value.                          |
| `GITHUB_WORKSPACE`                                                                                                               | The repository root                                                                    |
| `GITHUB_SHA`, `GITHUB_WORKFLOW_SHA`                                                                                              | The commit                                                                             |
| `GITHUB_RUN_ID`, `GITHUB_RUN_NUMBER`, `GITHUB_RUN_ATTEMPT`                                                                       | An id of 11 digits made from the commit, the number of commits up to it, and `1`       |
| `GITHUB_EVENT_NAME`                                                                                                              | The event                                                                              |
| `GITHUB_EVENT_PATH`                                                                                                              | A file holding what is known of the event as JSON                                      |
| `GITHUB_REPOSITORY`, `GITHUB_REPOSITORY_OWNER`                                                                                   | From your remote. `local` and the directory's name when there is none.                 |
| `GITHUB_REF`, `GITHUB_REF_NAME`                                                                                                  | The default branch, for a push. `refs/pull/1/merge` and `1/merge`, for a pull request. |
| `GITHUB_BASE_REF`, `GITHUB_HEAD_REF`                                                                                             | The default branch and `smithers-ci`, for a pull request. Empty for any other event.   |
| `GITHUB_REF_TYPE`, `GITHUB_REF_PROTECTED`                                                                                        | `branch` and `false`                                                                   |
| `GITHUB_JOB`, `GITHUB_WORKFLOW`                                                                                                  | The job's key and the workflow's name                                                  |
| `GITHUB_WORKFLOW_REF`                                                                                                            | The workflow's file and `GITHUB_REF`                                                   |
| `GITHUB_ACTION`                                                                                                                  | The step's `id`, or `__run` with its place in the job                                  |
| `GITHUB_ACTOR`, `GITHUB_TRIGGERING_ACTOR`, `RUNNER_NAME`                                                                         | `smithers-ci`                                                                          |
| `GITHUB_ACTOR_ID`, `GITHUB_REPOSITORY_ID`, `GITHUB_REPOSITORY_OWNER_ID`                                                          | `1`                                                                                    |
| `GITHUB_SERVER_URL`, `GITHUB_API_URL`, `GITHUB_GRAPHQL_URL`                                                                      | The addresses of github.com                                                            |
| `GITHUB_RETENTION_DAYS`                                                                                                          | `90`                                                                                   |
| `RUNNER_OS`, `RUNNER_ARCH`                                                                                                       | The system `runs-on` names, and this machine's architecture                            |
| `RUNNER_ENVIRONMENT`                                                                                                             | `self-hosted`                                                                          |
| `RUNNER_TEMP`, `RUNNER_TOOL_CACHE`                                                                                               | Directories of the job under `/tmp`, emptied when the job starts                       |
| `GITHUB_ENV`, `GITHUB_PATH`, `GITHUB_OUTPUT`, `GITHUB_STEP_SUMMARY`, `GITHUB_STATE`, `GITHUB_ARTIFACTS`, `GITHUB_ARTIFACTS_LIST` | A fresh file for each step                                                             |

What your own shell holds under one of these names never reaches a step: with
`CI=1` in your shell, a step still finds `CI=true`.

A tool's report of its use and its check for a newer version are switched off
where the tool documents a switch. A step that reaches the network runs again
at every commit, and neither call decides anything the step does. So a step is
also given these switches, which a GitHub runner does not set:

| Variable                           | What the tool then leaves out                                |
| ---------------------------------- | ------------------------------------------------------------ |
| `DO_NOT_TRACK=1`                   | Turborepo's report of its use, and any tool that honors it   |
| `WRANGLER_SEND_METRICS=false`      | Wrangler's usage metrics                                     |
| `WRANGLER_HIDE_BANNER=true`        | Wrangler's banner, and with it its check for a newer version |
| `NPM_CONFIG_UPDATE_NOTIFIER=false` | npm's background check for a newer release                   |
| `NO_UPDATE_NOTIFIER=1`             | `update-notifier` background version checks                  |
| `DENO_NO_UPDATE_CHECK=1`           | Deno's background release check                              |
| `YARN_ENABLE_TELEMETRY=0`          | Yarn Berry's usage telemetry                                 |

A workflow, job or step that sets one of them keeps its own value.

No step is given a token: `GITHUB_TOKEN` and the `ACTIONS_` credentials are not
set. `GITHUB_ACTION_REPOSITORY` and `RUNNER_DEBUG` are not set either, as a
runner leaves them for a script with debug logging off. `GITHUB_ACTION_PATH` is
set inside an action.

A local replay uses placeholders for values it cannot recover. For example,
a replayed commit stands for pull request `1` from the branch `smithers-ci`.
If a script or expression explicitly needs a value that only GitHub knows,
Smithers omits the job from the replay.

A step that writes `NAME=value`, or `NAME<<MARK` with the value on the lines up
to `MARK`, to `GITHUB_ENV` sets that variable for every later step of its job.
A line it writes to `GITHUB_PATH` goes first on `PATH` for later steps. What it
writes to `GITHUB_OUTPUT` is its `steps.<id>.outputs`. As on GitHub, a step's
own `env:` wins over `GITHUB_ENV`, and a step may not set `NODE_OPTIONS` for
later steps.

A step is given what the steps before it wrote, and nothing else. When a
change makes one step of a job run again and the steps around it are reused,
the step does not see what a later step wrote the last time the job ran.

The commit, the run's id, number and attempt, and the event file are another at
every commit, and every step is given them. A step that used none of them is
reused at the next commit while the files it read are unchanged. A step that
used one runs again: its result is that commit's. See
[when a step used a runner's variable](how-it-works.md#a-runners-variables).

In [generated workflows](#generated-workflows), GitHub supplies the commit,
run ID, run number, attempt and event file. The event name, refs, actor and
repository also come from GitHub. For example, `GITHUB_HEAD_REF` on a pull
request names the actual source branch. Smithers includes the event fields
used by supported expressions in the cache key.

Each job runs its own steps, in a checkout, a home and a temporary directory of
its own: see [A job is a machine](how-it-works.md#a-job-is-a-machine). Two
jobs that start with the same step each run it, and each is told its own
`GITHUB_JOB`.

A step that only installs system packages, such as `sudo apt-get install -y zsh`,
is left out when your machine already has them. So it takes no part in what the
steps pass to one another: it is given what earlier steps set, a step that reads
its `outputs` or `outcome` leaves the job out, and one that writes to
`GITHUB_ENV`, `GITHUB_PATH` or `GITHUB_OUTPUT` stops and says so.

`RUNNER_ENVIRONMENT` is `self-hosted` because your machine is not one of
GitHub's. A step a workflow keeps for GitHub's own machines, such as one that
deletes system directories to free disk space, is left out.

A script that names a `GITHUB_` or `RUNNER_` variable outside GitHub's list
leaves its job out: no runner gives it.

### Declare environment inputs

Smithers imports workflow, job and step `env` settings and tracks supported
Actions expressions. It detects static reads such as `process.env.GITHUB_SHA`
in TypeScript and JS inputs. **Declare dynamic or indirect reads
before relying on cache hits.** A tool can branch on a value without printing
it, and the kernel trace cannot see that branch.

For example, if `check.ts` chooses a run variable at runtime, list every
possible name on the original workflow step before generating targets.

```yaml
- run: node check.ts
  env:
    SMITHERS_CI_ENV_INPUTS: "GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT"
```

Use literal names separated by commas. This step will rerun when either
value changes. The declaration cannot grant access to additional host
variables or secrets. Generation rejects unknown names. Keep the declaration
in the source workflow so it survives regeneration.

In a native `S.Shell.Test`, put dynamic names in
`inheritEnv: ["GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"]`. List other candidate
inputs in `observe.env` or `given.env` and keep those lists disjoint from
`inheritEnv`. Each variable must already be available to the build process.
[How Smithers tracks each variable](how-it-works.md#a-runners-variables).

### When a project selects its own Node version

A job that checks generated files and selects a project Node version installs
the pinned releases of `smithers-ci` and `@smthrs/cli` together under
`$RUNNER_TEMP/smithers-cli`. It runs `apply --check` before setting up the
project tools. Smithers keeps the runner's Node for the CLI while project
scripts use the version selected by the workflow. A separate portable planner
runs its own check. Publishers and jobs that rely on that planner install
only the CLI they need.

### Software a runner comes with

GitHub runners provide paths to installed software. For browser tests, examples
include `CHROMEWEBDRIVER`, `EDGEWEBDRIVER` and `GECKOWEBDRIVER`. When set on
your machine, these values reach the baseline and the generated targets.

A step that sets one of them itself keeps its own value. Smithers CI installs
none of this software. A job that needs what your machine lacks fails in the
first run, and the report lists it with the line of its output that says what failed. Install
the software and set its variable, then run again.

## Actions

| A step that uses                                                             | Becomes                                                                                                                                                                |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actions/checkout`                                                           | Nothing to run: the replay made the checkout. One that asks for another repository, directory or commit, or for submodules, leaves the job out.                        |
| A setup action, such as `actions/setup-node` or `oven-sh/setup-bun`          | Nothing to run. Smithers CI installs no tool: it looks for the tool on your machine before it runs the job. See [setup actions](how-it-works.md#setup-actions).        |
| `actions/cache`, `actions/cache/restore`, `actions/cache/save`               | A command that restores and one that saves, in a store on your machine. See [Caches](#caches).                                                                         |
| An action that sends the job's results out, such as `codecov/codecov-action` | Nothing to run here. The job's other steps run, and the workflow `apply` writes runs the step on your runner. See [Results a job sends out](#results-a-job-sends-out). |
| A local action, `./path`, that is composite                                  | Its own steps, with its `inputs` and `outputs`.                                                                                                                        |
| A local workflow, `./.github/workflows/x.yml`, called by a job               | Its jobs, with its `inputs`. The calling job waits for all of them. A matrix of calls is not read, and its job is left out.                                            |
| Any other action, `actions/download-artifact` included                       | Nothing: the job is left out.                                                                                                                                          |

The [Markdown lint problem matcher](https://github.com/xt0rted/markdownlint-problem-matcher/blob/1a5fabfb577370cfdf5af944d418e4be3ea06f27/action.yml)
registers annotations on GitHub. For that exact revision, replay runs the
install and lint commands and reports the missing matcher in `stepsLeftOut`.
A failing lint command still fails. Use the original workflow for annotations.
The matcher must be a top-level step with only `uses` and an optional static
name, without an `INPUT_ACTION` override. The generated workflow excludes
this job because the matcher must run before lint.

Smithers CI recognizes the [wevm pnpm installer](https://github.com/wevm/actions/blob/e0e99cfdac7c74eadc3ee7281015c0bf0496d6ac/.github/actions/pnpm/action.yml)
at that exact revision for replay. It requires a fresh checkout, an exact
`pnpm@x.y.z` pin in the root `package.json` and `skip-cache: true`.
It checks for pnpm and Node on the machine and runs `pnpm install` in Bash.
Omitting `node-version` selects the action's default of `22.18.0`. An explicit
version must give all three numbers. The generated workflow leaves this
setup out of scope. The two reviewed copies of Codecov v4.6.0 in wevm/actions
at `6b4fb98` and `e0e99cf` follow the same result upload rules as Codecov.
Matching requires the full commit and action path.

A job that calls `pkg-pr-new publish` can upload a preview package even on
a pull request. Smithers CI leaves the job out with the reason `publish`.
This check reads commands in the inventory. It cannot inspect every program
a script might call. Only replay code and history you trust.

Some setup actions define additional variables for later steps. If a step
depends on a value Smithers cannot reproduce, it leaves the job out.

## Results a job sends out

A step that uploads an artifact, a coverage report or test results gives
nothing back to the steps after it, so a replay runs the job without it and
compares the job's result from the steps it ran. The report lists each such
step under `not run here`. The workflow `apply` writes runs the step on your
runner, after the steps it follows, with the `with`, `if`, `env`,
`continue-on-error` and `timeout-minutes` your workflow gives it, and the
secrets it names. It finds the files your job's steps left, also when those
steps reused their results.

| Action                                     | What it does with the results                         |
| ------------------------------------------ | ----------------------------------------------------- |
| `actions/upload-artifact`                  | Stores files for other jobs and for people            |
| `actions/upload-artifact/merge`            | Merges artifacts already stored                       |
| `actions/upload-pages-artifact`            | Packs a site for a deploy job that runs after its own |
| `codecov/codecov-action`                   | Sends coverage to Codecov                             |
| `codecov/test-results-action`              | Sends test results to Codecov                         |
| `coverallsapp/github-action`               | Sends coverage to Coveralls                           |
| `codacy/codacy-coverage-reporter-action`   | Sends coverage to Codacy                              |
| `github/codeql-action/upload-sarif`        | Sends findings to code scanning                       |
| `EnricoMi/publish-unit-test-result-action` | Publishes test results as a check                     |
| `mikepenz/action-junit-report`             | Publishes test results as a check                     |

A job is left out, as with any other action, when a later step reads what the
step gave (`steps.<id>.outputs` or `steps.<id>.outcome`), or when the action
can fail on what it reports: `EnricoMi/publish-unit-test-result-action` with
`action_fail: true`, `mikepenz/action-junit-report` with
`fail_on_failure: true`, and `dorny/test-reporter`, which fails when a test
failed.

A required upload can also fail if no files exist. For
[upload-artifact v7.0.2 at this exact revision](https://github.com/actions/upload-artifact/blob/cf430e030ddbb5b0abf93d22962f4752f3646cd9/action.yml),
replay of Ubuntu jobs checks for files at the original step, even after a cache hit.
Use `ubuntu-latest` or a label such as `ubuntu-24.04` with `/usr/bin/python3`.
The job can have at most one matrix variant. Put the single upload step
directly in the job, outside composite actions, and run it unconditionally.
Smithers must be able to resolve the environment. Do not override action
inputs with `INPUT_*` variables. The step must have only `uses`, an optional
static label and these three inputs. Use a simple name and a single literal
path relative to the workspace.

```yaml
- uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9
  with:
    name: dist
    path: dist
    if-no-files-found: error
```

One visible, readable regular file, even an empty one, is enough. Hidden files and
directories are ignored. Missing or empty directories fail the check.
Replay stops the job on visible links, special files or unreadable trees.
Replay checks file presence only. GitHub can still reject an upload for
invalid filenames or a duplicate artifact name. For example, two jobs
that call the same build workflow can upload the same name. Replay
checks each job independently and lists the omitted upload in
`stepsLeftOut`. Keep the original workflow for this job and any job
that downloads the artifact. The generated workflow excludes the
required upload job.

An optional reporting step never costs its job when the workflow `apply` writes cannot run it
as you wrote it: it reads a value that workflow does not have (another step's
outputs, `env`, `needs`, `inputs`), a value that is not text, or one shaped
like a secret. The replay runs the job's other steps, the report lists the step
under `left out of the workflow apply writes`, and `apply` leaves it out of the
workflow with one line in `NOT-REPRODUCED.txt` naming the step and why. A value
from the matrix, `secrets`, `github`, `runner` or `vars` is one that workflow
has.

## Caches

A cache step restores files an earlier run saved under a key, and saves them
again when its job has passed. Smithers CI keeps those files in a store of its
own on your machine, outside your checkout and outside the step's home. What
one commit's run saved is there for the next commit, as on GitHub, so a build
tool finds its own cache and the baseline takes the time your CI takes. Each
way of running a commit, the baseline and each mode, has a store of its own.

The jobs of a run start together on GitHub, each on its own machine, and a
cache is saved when its job ends. So a job restores what an earlier run saved,
or what a job it waits for (`needs`) saved, and never what a job beside it
saves in the same run. A replay runs your jobs one after another and holds
them to the same rule. At a commit that changes a lockfile, every job of a
matrix installs from the network, as in your CI; without the rule only the
first would, and the baseline would be faster than the CI it stands for.

`actions/cache` restores where the step stands and saves after the job's other
steps. `actions/cache/restore` only restores, and `actions/cache/save` only
saves.

| What                                | How                                                                                                                                                              |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An entry is found                   | Under `key` itself, or else the newest entry whose key starts with one of `restore-keys`, in the order written. Only entries saved for the same `path` are read. |
| `cache-hit`                         | `true` for `key` itself, `false` for one of `restore-keys`, empty when nothing was found. `cache-primary-key` and `cache-matched-key` are set too.               |
| What a job sees                     | The entries saved before its run began, and those of the jobs it waits for. What a run's jobs saved is there for the next run.                                   |
| An entry is saved                   | Once. A job that restored its own `key` saves nothing, and neither does a job with a failed step.                                                                |
| `path`                              | Files and directories of the checkout, of the home (`~/...`) and of `RUNNER_TEMP`.                                                                               |
| `fail-on-cache-miss`, `lookup-only` | As on GitHub.                                                                                                                                                    |
| An entry that cannot be unpacked    | A warning and a miss, as on GitHub. The job goes on.                                                                                                             |
| A file that cannot be read          | A warning, and nothing is saved, as on GitHub. The job passes.                                                                                                   |
| What is restored                    | Every file, directory and link that was saved, with its mode and modification time, at the path the job saved it from.                                           |
| The step's log                      | How many entries and bytes it restored or saved, the key, and the paths.                                                                                         |

In a cache step's `key`, `hashFiles` also takes patterns, such as
`hashFiles('**/package-lock.json', '!vendor/**')`: the files they name are
hashed in sorted order. The key is another than GitHub's, where the runner
decides the order, and it is the same from one run on your machine to the
next, which is all a key has to be.

A cache step restores and saves nothing, as after a miss, when its `path` is a
pattern (`dist/**`, `!dist/tmp`) or leads outside those three places. So does
one whose `key` or `path` cannot be worked out on your machine, such as one
that reads a secret. Its job is replayed all the same.

Replay treats `Swatinem/rust-cache` as a cache miss. Its `cache-hit` output
is empty, so a step that requires a hit stays out of the replay. If a job
mixes Rust and TypeScript, compare the steps that ran on GitHub with the
replayed steps before using the timing to estimate savings.

A setup action that keeps its package manager's cache is read the same way,
with the same store. With `cache: npm`, `pnpm` or `yarn`, `actions/setup-node`
restores the cache before the step and saves it after the job. Smithers asks
the tool for its cache directory and hashes the lockfile or the files in
`cache-dependency-path`. Without a matching file, setup stops. The
`cache-hit` output is `true` or `false`. A tool that cannot say where its cache
is gives no cache, and the job goes on. Any other output of a setup action is
unknown, so what reads one leaves the job out.

Where the store is: in a replay, in the replay's own working directory, which
is removed when the replay ends. When you run the generated targets yourself,
in the directory Smithers build keeps its cache in, so the generated workflow
carries it from one run to the next with that cache.

## A program a step leaves running

A server a step starts in the background lives until the job's last step has
ended, as on a runner, and the job's later steps reach it on its port or its
socket. Everything the job started ends when the job does. On macOS such a job
stays in your workflow as it is.
[A program a step leaves running](how-it-works.md#a-program-a-step-leaves-running)
has the rules.

## On a self-hosted runner

If your runner pool mixes operating systems, specify the OS in the original
workflow before running `apply`. For example, use `runs-on: [self-hosted, linux]`
for a Linux job. Smithers preserves those labels. With `self-hosted` alone,
GitHub can send a generated shell script to a Windows runner. Keep Windows
checks in the original workflow.

The workflow `apply` writes installs bubblewrap, and lifts Ubuntu's
restriction on the namespaces bubblewrap makes
(`kernel.apparmor_restrict_unprivileged_userns`), only on a runner GitHub
hosts and removes after the job. On a self-hosted runner it changes nothing:
where bubblewrap is missing or cannot start, the job stops with one line that
names what the machine's owner must install or set, and why.

Recording what a step reads needs nothing installed on a Linux runner, x86_64
or arm64: Smithers CI records with a program of its own, which ships in its
package. A self-hosted runner that runs jobs in a Docker container needs
`--cap-add SYS_PTRACE` on that container, or `strace` in it. Where neither is
there, the run says which recorder it used and why, and a step that names no
inputs runs on every change.

## Skip a runner for a portable check

A documentation edit should leave an offline check of unchanged sources alone. To let the generated workflow decide before starting a matrix runner, mark the check in the original workflow and regenerate with `smithers-ci apply`.

```yaml
- run: node --test src/check.test.mjs
  env:
    SMITHERS_COBUILD_OFFLINE: "true"
    SMITHERS_CI_PORTABLE: "true"
    SMITHERS_CI_INPUTS: "src/**,package.json"
```

For a single imported command, list every input as a comma-separated, repository-relative path or glob. The generated target enforces that scope. Checks which already declare inputs keep those declarations. Use this only for deterministic checks with declared inputs, no side effects and no need for the current commit, clock, event, mutable services or inherited settings. Confirm that the generated target actually declares those inputs and runs with the network closed. Set the repository variable `SMITHERS_CI_PLATFORM` to an immutable identifier for your runner images, tools, configuration and environment. Change it whenever any of them changes. Leave it empty if you cannot guarantee that contract. Trust cache writers on your default branch just as you trust the checks they run.

On every event a single `ubuntu-latest` planner runs `apply --check` for the workflow. On a default branch push it fingerprints each eligible matrix entry. Every step in that entry must qualify, including setup. Symlinks or submodules prevent reuse. Workflows with more than 48 entries or oversized planning data use the ordinary matrix. On default-branch pushes an exact GitHub cache lookup can confirm an earlier success without downloading that job's artifacts. Only a successful check saves a receipt. The planner always retains ordinary checks and uncertain results. A changed file under the fixed directory prefix of a declared glob can cause an extra run. Pull requests run every entry. Unset the platform variable to stop accepting receipts, or change it to start with a cold cache.

## Download a producer archive only on demand

Set `SMITHERS_CI_LAZY_ARCHIVES: "true"` in the original step's environment and regenerate the workflow. This selects separate output archives for the generated workflow. Use it for observed jobs where restoring install or build directories takes longer than starting the executor again. It requires a CLI release with archive probing.

The runner first restores records, manifests, a small index and the compile cache. A complete hit needs no retained output archive. If a later step must run, the executor requests the producers it needs before starting any step. The workflow checks their SHA-256 digests and runs the executor again with the available files. An evicted or corrupt archive causes a rebuild. Each transfer covers one producer's files together, with up to eight transfers in either direction per job. Larger jobs recompute any remaining missing outputs. Unchanged archived bytes need no new upload.

## Cooperative builds and runner archive cache

Use matching builds of
`smithers-ci` and `smthrs`. Check that the generated workflow contains
`SMITHERS_COBUILD_CONTEXT` before enabling cooperation. For separate runners,
the shared cache service also needs the [lease migration](https://github.com/smithersai/smithers/blob/main/packages/smithers/build/infra/README.md).
An older server can still serve ordinary cache hits.

The generated verification job uses the read-only credential
`SMITHERS_CACHE_READ_TOKEN`. For publication, follow the
[protected cache setup](cache.md#point-ci-at-the-cache). Restrict the
`cache-publish` environment to the trusted default branch and keep
`SMITHERS_CACHE_WRITE_TOKEN` only in that environment. Set the repository
variable `SMITHERS_CACHE_PUBLISH` to the full repository name, such as
`owner/repo`, only after configuring those protections.

A separate `cache-publish` job can rerun eligible standalone, confined Linux
checks after verification succeeds on a default-branch push. It needs a
shared cache URL. Look for this job in the generated workflow before enabling
cooperative builds. Verification remains read-only.

| Optional variable             | Value     | Effect                                                        |
| ----------------------------- | --------- | ------------------------------------------------------------- |
| `SMITHERS_COBUILD`            | `true`    | Share eligible checks within a publication attempt.           |
| `SMITHERS_COBUILD`            | `commits` | Share eligible checks across pushes to the default branch.    |
| `SMITHERS_SKIP_ACTIONS_CACHE` | `true`    | Skip GitHub archive transfers on qualifying self-hosted runs. |

### Share work across commits

When a second push arrives before the first finishes, set `SMITHERS_COBUILD` to `commits` to let identical eligible checks join across default-branch pushes. The workflow supplies `SMITHERS_COBUILD_DOMAIN` scoped to the repository and branch. Only use this on a trusted shared cache with write access. Checks still need a complete matching cache key and the offline declaration below. A canceled or failed owner does not publish a reusable failure across commits. Followers can take over or run locally. A superseded follower can stop waiting without canceling the owner.

Use `true` instead to share within one attempt. Leave the variable unset to disable both modes.

### Cooperative builds

To share work between eligible publishing jobs, mark a deterministic
check in your original workflow that needs no network, credentials or
side effects.

```yaml
- run: node --test src/check.test.mjs
  env:
    SMITHERS_COBUILD_OFFLINE: "true"
```

Run `smithers-ci apply` again. Look for `sandbox: { network: false }` on each
marked check in `.smithers/WORKSPACE.smithers`. That setting closes the network
on every run of those generated checks, even with cooperation off. Use the
marker only on the intended step. If Smithers splits it, the marker applies
to every part. Remove it and regenerate to restore network access.

Run the generated checks before relying on them. Some package managers read
sibling manifests even when you select one package. If a check tries to read
outside its declared files, the sandbox fails the check.

Only checks with declared inputs and no private job machine can opt in.
Observed steps, setup, cache transfers and unmarked checks keep their existing
network settings and take no lease. If the declaration is missing, keep
running the check normally. To coordinate eligible checks with identical
cache keys, set the repository variable with this command.

```sh
gh variable set SMITHERS_COBUILD --body true
```

With `SMITHERS_COBUILD=true`, eligible publishers share a
`SMITHERS_COBUILD_CONTEXT` of `github:<repository>:<run_id>:<run_attempt>`.
A rerun gets a fresh context. With `commits`, publishers use
`SMITHERS_COBUILD_DOMAIN` across commits. These identifiers contain no
secrets. Pull requests, tags, non-default branches, manual dispatches
and schedules cannot publish to the shared cache.

If the context is malformed, the runner warns you and runs without cooperation.

Where a target does cooperate, a leg that waited for it fails when the leg that
ran it failed, without running it. `Re-run failed jobs` starts a new attempt
with a new context, so the target runs again.

### Skipping GitHub Actions archive transfers

By default, verification uses `actions/cache` to restore and save Smithers build's
local state (`cache`, `cas`, `kept` and `node-compile-cache`) under
`${{ runner.temp }}/smithers-ci`. On self-hosted runners with a remote shared
cache, downloading and re-uploading that GitHub Actions archive on every run
can add transfer overhead without helping confined targets that already read
from the remote cache.

Set `SMITHERS_SKIP_ACTIONS_CACHE=true` to opt out of `actions/cache` on those
runners.

```sh
gh variable set SMITHERS_SKIP_ACTIONS_CACHE --body true
```

The `actions/cache` step is skipped when all four conditions hold.

- `vars.SMITHERS_SKIP_ACTIONS_CACHE` is `true`.
- The runner is not GitHub-hosted (`runner.environment != 'github-hosted'`).
- A shared cache URL is configured (`vars.SMITHERS_CACHE_URL` or `apply --cache`).
- The run is a `push` event on a branch (`github.ref_type == 'branch'`) whose name matches a non-empty `github.event.repository.default_branch`.

GitHub-hosted runners (`runner.environment == 'github-hosted'`), pull
requests, non-default branches, tags and repositories without a shared cache
URL continue running `actions/cache` as before.

Both `actions/cache` and the remote
shared cache remain optional, `--cache-dir` stays isolated per job under
`${{ runner.temp }}/smithers-ci`, and pull requests never receive write access
to the shared cache.

Skipping the archive has three costs, so compare them with the transfer time first.

- A skipped run starts with no local state. GitHub empties `runner.temp` for
  each job, on a self-hosted runner too, so only targets the shared cache holds
  are reused. Unconfined targets (steps without declared inputs) never reach
  it, and run on every push to the default branch.
- A skipped run saves no archive either. Pull requests restore the archive the
  default branch saved, so they start from their own branch's archive alone.
- A step condition cannot read a secret, so the step is skipped where the URL
  is set even if `SMITHERS_CACHE_READ_TOKEN` is missing. Check the reader credential first.

## What leaves a job out

`smithers-ci inventory` shows each of these under its job, and the report lists
every job left out with the matching
[sentence](../reference/cli.md#why-a-job-is-not-replayed).

| Reason            | The job                                                                             |
| ----------------- | ----------------------------------------------------------------------------------- |
| `condition`       | has an `if:` that is false for the event, or that reads what only GitHub knows      |
| `expression`      | has a step whose `${{ }}` reads what only GitHub knows, or what another job gave    |
| `secret`          | has a step that receives a secret                                                   |
| `uses`            | uses an action that is none of those above                                          |
| `checkout`        | needs another repository, directory or ref, submodules, LFS or a partial checkout   |
| `runner-variable` | has a script that names a runner variable no runner gives, or one only GitHub knows |
| `services`        | starts service containers                                                           |
| `needs`           | needs a job that is left out                                                        |

If you see `checks out something other than the commit being replayed`,
inspect the checkout options and confirm which matrix variants ran.

For a matrix that spans systems, the report lists the variants left out.
A run on macOS can cover Mac variants. Windows variants stay in GitHub Actions.
A matrix key such as `${{ matrix.platform.shell }}` can name the shell if
every non-Windows variant names the same `bash` or `sh` shell. A missing
key, a different shell or a mix of the two leaves the job out.

A job left out is not run in the baseline either, so the times compare the same
work on both sides.
