---
title: "Commands"
description: "Every smithers-build command, argument, option, exit code, and error code, plus the global flags incur adds and the environment variables the CLI reads."
---

```text
smithers-build <command> [arguments] [options]
```

`makeCli` registers 26 commands, including the alias for `git-hooks` and grouped
`cache`, `nix`, and `show` surfaces. `normalizeArgv` adds another spelling: an argv
whose first token starts with `//` or `:` is rewritten to `target <label>`, so
`smithers-build //packages/api:lint` runs the bare-label form.

Every command refuses a positional argument it does not consume with the
`UNEXPECTED_ARGUMENT` error, before it reads the workspace.

Option names are the kebab-case form of their schema key, so `cacheDir` is
`--cache-dir`. A boolean option that defaults to true is turned off with its
`--no-` form, so `--cache` becomes `--no-cache`.

## Workspace options

The `owners` command also accepts absolute paths inside the workspace and
resolves them to workspace-relative paths. It rejects paths outside the
workspace before resolving ownership.

Every command takes these.

| Option             | Alias | Type   | Default                | Meaning                                                                                             |
| ------------------ | ----- | ------ | ---------------------- | --------------------------------------------------------------------------------------------------- |
| `--workspace`      | `-w`  | string | the working directory  | A directory inside the workspace. Discovery walks up from it.                                       |
| `--cache-dir`      |       | string | the declared directory | Cache directory, overriding the declaration.                                                        |
| `--workspace-file` |       | path   | none                   | Read the workspace declaration from this plain workspace file, which may lie outside the workspace. |

A workspace-relative `--cache-dir` must be non-empty and free of `..` segments.
An absolute path, or a relative path that starts with `..` and is read from the
workspace root, names a directory outside the workspace; one that holds the
workspace is refused. Precedence is the flag, then the `S.Cache({ directory })`
in the workspace declaration, then `.flows`. See
[Caching](./concepts/caching.md).

`--workspace-file` names a plain workspace file: a JavaScript module that
exports `Workspace` and may export `Package`, the root package `//`, as
`.smithers/WORKSPACE.smithers` does, whatever the file's name. The path is
absolute or relative to the process working directory. With it, `--workspace`
is the workspace root itself, and the workspace's own `.smithers/WORKSPACE.ts`,
`.smithers/WORKSPACE.smithers`, root `WORKSPACE.ts` and `.smithers/FACTORY.ts`
are not read. `review` does not take it, and `ci --remote` refuses it: a
machine receives the workspace tree, which does not hold the file. See
[A declaration outside the workspace](/pkg/build/workspace/structure#a-declaration-outside-the-workspace).

## Private dependencies

Targets omitted from a `Package` map remain private: patterns and queries
cannot select them as roots. Execution gives each private target a
`__private_` label derived from its declaring package and a canonical
position in the complete declaration graph. The label stays the same across
build and test plans, root selections, and traversal orders, so `ci` can
merge compatible execution views that share private dependencies. Distinct private
declarations keep distinct labels even when their attrs are identical.

Named labels remain the package path and map key. Private execution labels
are internal identities, not names to use in declarations or CLI selectors.

## Test lifecycle

Targets can declare `lifecycle: "artifact"` with a required one-line `summary`.
Omitted or `"evergreen"` lifecycle preserves ordinary behavior. Lifecycle is
metadata, never a cache-key attribute; `smthrs index //...` and the generated
`.smithers/target-index.json` show artifact rows.

The repository chooses behavior in `.smithers/FACTORY.ts`:

```ts
export const factory = S.Factory({
  summary: "Repository checks",
  lifecycle: S.Lifecycle.Policy({
    tests: { artifact: { blocking: false, run: "ci" } }
  })
})
```

Both `blocking` and `run` are required. With `blocking: false`, failed artifact
targets print `advisory red (artifact lifecycle): <label>` and do not fail
`test`, `ci`, or `affected`. Their results-file rows retain `status: "failed"`
and add `blocking: false` and `failureDigest: "sha256:…"`; raw diagnostics are
never included. Evergreen failures still block. Artifact labels are refused
in `--known-red` lists: they need no temporary quarantine entry.

`run: "ci"` keeps normal selection. `run: "never"` omits artifacts from bare
wildcards; an explicit label still runs. `test`, `ci`, `affected`, and `docs`
accept `--lifecycle evergreen|artifact|all` to filter selected roots. Omitted
means all lifecycles; wildcard omission still applies. Dependencies remain
required regardless of the root filter.

There is no default factory policy. Without one, artifacts run and block as
before, and `smthrs doctor` warns. `//:factoryProjection` includes a declared
policy in `.smithers/factory.json`.

## Execution options

`affected`, `clean`, `watch`, `build`, `test`, `lint`, `docs`, `run`,
`target`, and `ci` add these to the workspace options.

| Option                   | Alias | Type       | Default          | Meaning                                                                 |
| ------------------------ | ----- | ---------- | ---------------- | ----------------------------------------------------------------------- |
| `--plan`                 |       | boolean    | `false`          | Print the plan and skip target bodies.                                  |
| `--verbose`              |       | boolean    | `false`          | Show plain progress for agents and pipe consumers.                      |
| `--jobs`                 | `-j`  | integer 1+ | host parallelism | Maximum concurrent targets.                                             |
| `--include-exclusive`    |       | boolean    | `false`          | Include exclusive targets in wildcard `ci` and `test` selections.       |
| `--skip-other-hosts`     |       | boolean    | `false`          | Omit explicitly named targets whose declared `hosts` exclude this host. |
| `--cache` / `--no-cache` |       | boolean    | `true`           | Consult the cache before running. `--no-cache` still publishes.         |
| `--known-red`            |       | path       | none             | JSON list of reviewed failures; unmatched failures fail.                |
| `--fail-fast`            |       | boolean    | `false`          | Stop at the first failure that fails the run; cancel the rest.          |
| `--results-file`         |       | path       | none             | Also write the summary, one status per label, as JSON to a new file.    |

`affected`, `build`, `test`, `lint`, `docs`, and `ci` also take:

| Option    | Type              | Default | Meaning                                                                      |
| --------- | ----------------- | ------- | ---------------------------------------------------------------------------- |
| `--shard` | `<index>/<count>` | none    | Run one shard of the planned targets, counted from 0; see [Shards](#shards). |

`ci` also takes:

| Option      | Type             | Default | Meaning                                                                                                       |
| ----------- | ---------------- | ------- | ------------------------------------------------------------------------------------------------------------- |
| `--remote`  | name             | none    | Run the parts on the machines an `S.Remotes` entry declares; see [Remote machines](#remote-machines).         |
| `--timings` | path, repeatable | none    | Durations for `ci --shard` or `ci --remote` from a results file or a JSON map under `durationMs`.             |
| `--workers` | integer          | none    | Opt into dynamic work sharing across up to this many machines of `--remote` (`1` to the declared pool count). |

Exclusive targets run alone after ready ordinary work drains, regardless of
`--jobs`. Dependencies keep their ordering. Explicit labels, including
`//packages/...:faults`, select exclusive targets without an opt-in flag.
The nonrecursive `//package:*` wildcard selects that package's public targets
with the same manual, exclusive and host policy as `//package/...`. It does
not select child packages; `//package` still names its declared `default`.
Wildcards also omit targets whose `hosts` excludes the host; naming one
there refuses the plan.
`--plan` applies the same selection rules and skips target bodies. It still
evaluates trusted declarations, reads the workspace, and may run tool probes
or resolve and build declared environments. See
[Planning requirements](./guides/inspect-a-workspace.md#see-what-a-run-would-do)
for required tools and possible host and cache writes.

### Results file

`--results-file <path>` writes the run's summary, the same object
`--format json` prints with one `{label, status, key}` row per target, to a new
file, and leaves the human output unchanged. It is written whether the run
passes or fails, with any known-red judgment included. The file must not exist.
Generated CI passes it on every step when `GithubCiGen` sets `results: true`,
and each job uploads the files as the artifact
`smthrs-results-<job>-<index>-<attempt>`. A check receipt reads a label's
status from that artifact, never from the log (`.specs/engineering/checks/README.md`).
`hit` appears only for cached green results, and `cancelled` only under
`--fail-fast`. A row carries `notStored`, the reason, when its run found that a
green result could not be stored. The record carries `notStored`, a list of
`{ reason, count }`, when any green result was not stored
([reasons](../../docs/workspace/caching.md#why-a-result-was-not-stored)). A row
carries `notReused` when the target had a stored result and ran again: the
first thing that result read that changed, such as `src/a.ts changed`.
When a confined attempt fails and the fallback passes, the row's
`parts.ms.failedConfinement` measures just the discarded attempt in
milliseconds. It overlaps the target duration. A previously remembered
failure adds `, on an earlier run` to the storage reason and has no timer.
Older receipts without a timer cannot establish the discarded duration.

Vitest targets and NodeTest entrypoints that emit Vitest file timings can
include `slowestTest`. When an entrypoint runs several backends, the result
identifies the longest single file run across them. The times for the same
file on different backends stay separate. Its `key` is the lowercase
SHA-256 hex digest of the package-relative path with forward slashes.
Its `ms` is the longest file time of at least one second reported in the
final attempt. Match the key against files in the tested revision. This
optional measurement excludes discarded attempts and can be absent if
the reporter emits no recognizable file rows. File times overlap target
time and should never be added to it.

A file batch uses the first file as its target label. When another file
fails, the terminal names the relative paths reported by Vitest before
the original error. This hint comes from redacted output and never changes
the target identity or verdict. A failed Vitest target can include
`failedTestKey` in its results file. This lowercase SHA-256 hex digest
identifies the first recognized failing test path in the final attempt.
Match it against UTF-8 package-relative paths with forward slashes at the
tested revision. A failed group’s duration includes all its files.

When the discarded run reports failed suites, the current `not cached`
line lists recognized relative test paths from Vitest and storage matrix
summaries. It omits test titles and assertions. The fallback still determines
the verdict. A remembered failure has no new test output to report.
If a path was recognized, `discardedTestKey` is the lowercase hex SHA-256
of the first such package-relative path (UTF-8 with forward slashes).
Match it only against tests in the target package at the recorded revision.
When the storage matrix identifies a case for that file, `discardedCase`
adds the `backend` (`sqlite` or `postgres`), one-based `index` and `total`
cases reported for the file. Use the same revision and backend when
reproducing the failure. Case positions can change between revisions.
This diagnostic identifies a reported file. It does not establish a cause
or change the verdict. No path, assertion or title is copied into this field.

The record carries `recorder`, `{ name, why? }`, when the run had a target
that asks to be observed: what recorded the files it read (`smthrs-observe`,
`strace`, or `none`), and why when it is not `smthrs-observe` on x86_64 or
aarch64 Linux ([recorders](../../docs/workspace/caching.md#results-reused-from-what-a-run-read)).
The summary a person reads ends with the same as a `recorder:` line.

### Shards

`--shard <index>/<count>` runs one shard of the plan, so `count` machines each
run a shard and together run every planned target once:

```sh
smthrs ci //... --shard 0/2   # first machine
smthrs ci //... --shard 1/2   # second machine
```

- `index` counts from 0, and `count` is 1 to 1024.
- By default a shard owns the targets whose label hashes to `index`. The hash is 32-bit
  FNV-1a over the label's UTF-16 code units, modulo `count`. Every machine
  plans the same commit, so they agree on the split without talking to each
  other. `smithers-ci` uses the same rule, and both are tested against
  `packages/ci/test/fixtures/shard-labels.json`.
- For a timed split, give every machine the same plan and the same timing
  files. For example, run `smthrs ci //... --shard 0/2 --timings last-run.json`
  on one machine and use `1/2` on the other. You can also commit a file like
  `{"durationMs":{"//lib:build":3200,"//app:test":8100}}`.
  Every machine places the most expensive dependency chains first, counting
  shared prerequisites once per machine. An unmeasured top-level job gets the
  median known cost and an unmeasured prerequisite gets a weight of 1 ms.
  Very dense graphs fall back to balancing individual labels. The scheduler
  runs longer remaining chains first when explicit priorities tie.
- A shard runs the targets it owns and their dependencies. A dependency that
  another shard owns is replayed when the cache holds it and runs again when
  it does not, so machines share work only through a
  [shared cache](./guides/share-a-remote-cache.md).
- The summary and the `--results-file` record carry
  `"shard": { "index": 0, "count": 2 }`.
- A shard that owns no selected target runs nothing and passes. `--plan`
  prints the shard: its own targets as `roots`, with their dependencies.

A value that is not `<index>/<count>` with `0 <= index < count <= 1024` is
refused before any declaration loads. `--timings` requires `ci --shard` or
`ci --remote`. `--workers` requires `--remote`.

### Remote machines

`ci --remote <name>` places the parts on machines itself. The workspace
declares them as an `S.Remotes` entry, one argv prefix per machine:

```ts
remotes: S.Remotes({
  boxes: S.Remote.Command({
    machines: [["ssh", "ci-1"], ["ssh", "ci-2"]],
    workdir: "/var/tmp/smthrs-ci",
    setup: ["pnpm install --frozen-lockfile"]
  })
})
```

```sh
smthrs ci //... --remote boxes --timings last-run.json --results-file this-run.json
```

The coordinator plans locally and splits the roots across the machines by
measured duration. A root weighs the `durationMs` of its last `ran` or
`failed` row in the `--timings` files, a later file winning; a root no file
measured weighs the median of the measured roots. Roots are placed longest
first, each on the lightest machine so far. For each machine with roots, at
the same time, it sends the
workspace tree as one tar archive, runs `setup`, runs `ci` on that machine's
roots, and reads its results file back. Every line a machine prints is
streamed prefixed with `machine <n>:`.

- The parts merge into one summary in the local plan's order. A label several
  machines ran keeps its worst status and its longest duration; counts and
  `ok` are recomputed. The coordinator's `--results-file` records it and is a
  valid `--timings` file for the next run.
- A lost machine (its transport failed, or its results file is missing,
  unreadable, or leaves out a root it was given) runs its part once more on a
  fresh session. A second loss reports each of
  the part's roots `failed` with `machine <n> was lost: <reason>`.
- `--plan` prints the plan and `remote.machines`, the roots each machine would
  run, and contacts no machine.
- With `--workers <n>`, the coordinator switches from static splitting to
  dynamic work sharing across at most `n` worker sessions (capped at both the
  selected root count and the remote's declared machines). Each worker unpacks
  the tree and runs `setup` once per session, then pulls longest-estimated
  batches as it finishes earlier ones while `--jobs` independently controls
  target concurrency inside each worker. Each worker executes every claimed
  root's dependencies locally; reuse across workers uses existing remote cache
  support rather than separate distributed artifact transfer. Exclusive roots
  run alone in singleton batches after ready ordinary work drains. Under
  `--plan`, `remote` reports `{ name, mode: "dynamic", workers, maxWorkers, queue, exclusive }`.
- Interrupting the run ends every machine's command and closes every session.
  In dynamic mode, `--fail-fast` also stops starting new batches, cancels
  in-flight commands, and marks uncompleted roots `cancelled`.

An undeclared name, `--remote` with `--shard`, `--remote` with `--known-red`,
`--workers` without `--remote`, and `--workers` outside `1..machines` refuse
the run before any target runs. `--known-red` is refused
because a machine's results file carries no failure diagnostics to
fingerprint. See [Run CI on other machines](./guides/run-ci-on-other-machines.md)
for every option and the limits.

### Known-red targets

`--known-red <file>` names a JSON list of targets that already fail, each with
an owner, a reason, the issue that tracks the fix, a last day, and a
`failureDigest` of the reviewed diagnostic. The command still runs and reports
those targets. It exits nonzero when a failure does not match the listed digest,
when a listed target fails after its `expires` day, or when a target outside the list
is skipped because a dependency failed: an entry excuses its own failure, not
the consumers it kept from running. Paths resolve from `--workspace`.

```json
{
  "entries": [
    {
      "label": "//packages/example:test",
      "platforms": ["win32"],
      "owner": "will",
      "reason": "path separators in snapshot names",
      "issue": "https://github.com/smithersai/smithers/issues/1",
      "expires": "2026-10-09",
      "failureDigest": "sha256:253379cf8835d1a7559d89ddee8faa65e06dd0aa69c08f640385716e3cbd9ffd"
    }
  ]
}
```

Run with `--known-red` (an empty list works) and copy the digest from
`observed failure: //target sha256:...` after reviewing the diagnostic. These
hashes come from the original error before output redaction. Do not hash a
redacted log. Alternatively use `KnownRed.fingerprint(result.error)` from
`packages/smithers/build/build-cli/src/KnownRed.ts` on unredacted execution data.
The example above hashes `snapshot path mismatch`. Digests must be `sha256:`
plus 64 lowercase hex digits; missing digests and wildcards are rejected.
Missing or blank diagnostics never match. Several reviewed digests may name
the same target. Listed skipped dependents retain label-based excusal because
they have no failure diagnostic of their own.

Normalization v1 strips ANSI controls, converts CRLF to LF, and replaces UTC
ISO timestamps at the start of log lines with `<timestamp>`. It also normalizes
Effect log timestamps and Vitest's `Start at`, `Duration`, per-result durations,
and worker timing hints, and Go's `--- FAIL|PASS|SKIP: Name (1.23s)` and
`FAIL|ok <package> 1.23s` durations. Test names, statuses, counts and all stdout/stderr
failure content remain significant. It replaces
Smithers temporary roots (`smthrs-` or `flows-` names ending in six random
alphanumeric characters under `/tmp`, macOS `/var/folders/.../T`, or Windows
`Users/.../AppData/Local/Temp`) with `<tmp>/<name>-<id>`, preserving the remaining
path with `/` separators. Under a temporary root, a path segment ending in the
6 to 10 random digits Go's `os.MkdirTemp` and `t.TempDir` append keeps its
name and loses the digits, so `/tmp/scope-3317712936/` matches
`/tmp/scope-639925459/`. JSON string values are normalized independently.
Other paths, dates, diagnostic timings, exit codes, filenames, assertions and additional
errors remain significant. Matching is exact, never a substring or pattern.

The Windows migration pins six complete diagnostics from
[CI run 36275726412](https://github.com/smithersai/smithers/actions/runs/36275726412).
Thirteen label-only exceptions with redacted or truncated diagnostics were
removed. Their repairs remain tracked in
[#1974](https://github.com/smithersai/smithers/issues/1974); restoring an exception
requires a complete reviewed diagnostic. Changes outside the documented
normalization, including reordered output or appearing/disappearing slow-test
lines, count as newly red until reviewed.

`platforms` is optional and matches Node's `process.platform`. Each finding
prints one line to standard error: `known red`, `newly red`, `not run`,
`observed failure` (for known and new failures), `expired entry`, or `green again, remove from`. Delete an entry in the change that fixes its
target.

### Fail-fast

By default a run keeps going: a failure skips only the targets that depend on
it, and every other target still runs. `--fail-fast` stops at the first target
whose outcome would fail the command, as Bazel does without `--keep_going`.
Nothing new starts, running targets are interrupted and their process groups
killed, and the command reports the failure and exits 1. A typical use is a
merge-queue gate, where a red batch only needs to be known red before the
queue can bisect it.

Every target that did not finish is reported with the status `cancelled`:
`cancelled: --fail-fast stopped the run after <label> failed` for an
interrupted target, and `not started: ...` for one never dispatched. The
results file lists them too, and its `counts` gains `cancelled`. A run with a
cancelled target never passes.

A failure that `--known-red` or a non-blocking artifact lifecycle excuses does
not stop the run, and neither does a skip that the list excuses; the stop
applies the same rule as the final verdict. A target skipped for a red
dependency that the list does not name stops it.

## Global options

`--audience <auto|human|agent>` selects the consumer experience; `auto` detects
verified harness markers and terminal capabilities. `SMITHERS_AUDIENCE` supplies
the environment override and must be `auto`, `human`, or `agent`; any other
value stops the command with one `smithers-build:` line on stderr and exit 1.
An explicit `--audience` wins over the variable. Humans receive progress eagerly; agents receive
concise Incur results and useful next commands, with progress silent by default.

`--silent` suppresses progress, not results or failures. The public CLI retains
`--quiet` on commands that previously supported it; it is not a global target
option. Execution commands accept `--verbose` to enable plain progress for agents.
`--ui <auto|tty|stream|plain>` chooses the target-progress style within the
audience policy: it does not override silence or alter result encoding.
See [Output and renderers](./concepts/output.md).

The CLI is built on [incur](https://github.com/wevm/incur), which supplies the
rest on every command: `--help`, `--version`, `--json`,
`--format <toon|json|yaml|md|jsonl>`, `--filter-output`, `--full-output`,
`--schema`, `--llms`, and the `--token-count`, `--token-limit`, and
`--token-offset` trio. Output is TOON by default. Run
`smithers-build <command> --help` for the list a given version serves.

## Execution commands

Each takes one or more patterns and workspace options. Commands other than
`review` also accept the execution options. Several patterns run their union
in one plan.

| Command  | Argument        | Options                                                                                                                                                                                                                                                   |
| -------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build`  | `<patterns...>` | `--workspace`, `--cache-dir`, `--workspace-file`, `--verbose`, `--plan`, `--jobs`, `--include-exclusive`, `--skip-other-hosts`, `--cache`, `--known-red`, `--fail-fast`, `--results-file`, `--shard`                                                      |
| `test`   | `<patterns...>` | `--workspace`, `--cache-dir`, `--workspace-file`, `--verbose`, `--plan`, `--jobs`, `--include-exclusive`, `--skip-other-hosts`, `--cache`, `--known-red`, `--fail-fast`, `--results-file`, `--lifecycle`, `--shard`                                       |
| `bench`  | `<patterns...>` | `--workspace`, `--cache-dir`, `--workspace-file`, `--verbose`, `--plan`, `--jobs`, `--include-exclusive`, `--skip-other-hosts`, `--cache`, `--known-red`, `--fail-fast`, `--results-file`, `--lifecycle`, `--shard`, `--compare`, `--fail-on-regression`  |
| `lint`   | `<patterns...>` | `--fix`, `--workspace`, `--cache-dir`, `--workspace-file`, `--verbose`, `--plan`, `--jobs`, `--include-exclusive`, `--skip-other-hosts`, `--cache`, `--known-red`, `--fail-fast`, `--results-file`, `--shard`                                             |
| `docs`   | `<patterns...>` | `--write`, `--workspace`, `--cache-dir`, `--workspace-file`, `--verbose`, `--plan`, `--jobs`, `--include-exclusive`, `--skip-other-hosts`, `--cache`, `--known-red`, `--fail-fast`, `--results-file`, `--lifecycle`, `--shard`                            |
| `review` | `<patterns...>` | `--policy-revision` (required), `--revision`, `--plan`, `--required`, `--findings-store`, `--credential-receiver`, `--workspace`, `--cache-dir`                                                                                                           |
| `ci`     | `<patterns...>` | `--workspace`, `--cache-dir`, `--workspace-file`, `--verbose`, `--plan`, `--jobs`, `--include-exclusive`, `--skip-other-hosts`, `--cache`, `--known-red`, `--fail-fast`, `--results-file`, `--lifecycle`, `--shard`, `--timings`, `--remote`, `--workers` |
| `run`    | `<patterns...>` | `--name, -n`, `--message, -m`, `--sweep`, `--input, -i`, `--workspace`, `--cache-dir`, `--workspace-file`, `--verbose`, `--plan`, `--jobs`, `--include-exclusive`, `--skip-other-hosts`, `--cache`, `--known-red`, `--fail-fast`, `--results-file`        |
| `target` | `<labels...>`   | `--write`, `--fix`, `--message, -m`, `--sweep`, `--input, -i`, `--workspace`, `--cache-dir`, `--workspace-file`, `--verbose`, `--plan`, `--jobs`, `--include-exclusive`, `--skip-other-hosts`, `--cache`, `--known-red`, `--fail-fast`, `--results-file`  |

### build, test, lint

Execute the targets a pattern selects under that kind. A target participates
in a verb when its rule declares that kind, so `lint` over a package selects
its linters and its drift checks and nothing else. A verb that cannot execute
a selected target reports the unsupported rule rather than returning a false
green.

```bash
pnpm exec smithers-build test '//packages/...'
pnpm exec smithers-build lint '//packages/api:lint'
```

`--fix` lets an agent lint target write inside its declared `fixes` write set.
Without it the target checks and reports.

### docs

Executes documentation parity checks, `Docs.Check` freshness checks, and
`Docs.Page` writers selected by the pattern.

`Docs.Page` runs the declared model CLI and needs its executable and
credentials on the host. It writes the declared output page after its gates
accept the candidate, without `--write`. An explicit `docs` invocation,
including a wildcard pattern, can therefore invoke a model and rewrite pages.
Use `--plan` to inspect the selection without executing it.

`Docs.Check` checks page and input freshness against a recorded stamp without
invoking a model. `docs --write` refreshes the selected `Docs.Check` stamps
from the existing pages and current inputs; it does not regenerate those pages.
A missing page must be generated before it can be stamped. This flag does not
control `Docs.Page` writes. `ci` excludes attended `Docs.Page` writers from its
selection and checks freshness without refreshing stamps.

```bash
pnpm exec smithers-build docs '//:page'
pnpm exec smithers-build docs '//:pageCheck'
pnpm exec smithers-build docs '//:pageCheck' --write
```

### review

Reviews committed source with policy read as data from an approved commit.
The command never imports candidate `PACKAGE.ts`, `WORKSPACE.ts`, or policy modules.

```sh
smithers-build review '//...' --policy-revision <approved-commit-sha> --revision <candidate-commit-sha>
```

`--policy-revision` is required and accepts only a full commit SHA. The approved
commit must contain a generated `.smithers/target-index.json` with review policy.
`--revision` defaults to `HEAD`; dirty files are excluded. `--plan` shows selected
files, policy labels, and pinned revisions without inference. Proposed declaration
and index policy changes receive separate reviews and never replace approved policy.

`--required` fails every selected review, policy reviews included, that selects
no files or cannot run, instead of passing it. `--findings-store` names the
absolute private directory that keeps review runs and findings; it defaults to
`smithers/review-findings` in the repository's Git directory, which is never
committed. The command prints each finding's disclosable summary; the findings
themselves stay in the store.

`--credential-receiver` names an absolute executable that receives each review's
credential discoveries before inference: the reviewed revision and each
discovery's file, line and credential name as JSON on stdin, never a value. The
receiver runs without arguments in the workspace root with the command's
environment, and its output is discarded. A nonzero exit fails that review. The
Review credentials guide describes the document.

Both engines use tool-free provider requests. Claude requires `ANTHROPIC_API_KEY`;
Codex requires `OPENAI_API_KEY`. Missing credentials and incomplete reviews fail.
Run an installed, approved CLI from a trusted host; executing the candidate's CLI
or installing its dependencies would cross the trust boundary before review starts.

### ci

Plans `lint`, `build`, `test`, and `docs` over one merged graph and executes
it once, so a target two verbs select runs a single time.

```bash
pnpm exec smithers-build ci '//packages/...'
```

Plans merge in that order. Views with the same label and `keyPreview` are
deduplicated. When keys differ, the lint view takes priority regardless of
plan order; conflicting non-lint views are rejected. A generator selected by
both `build` and `lint` therefore uses its non-mutating lint form.

The merge retains planned services and key-only dependencies for lookup.
Services are acquired by their consumers after readiness succeeds and released
when those consumers finish; they are not scheduled as ordinary CI targets.
The same rule applies to `affected ci` selections.

`review` requires an explicitly approved policy revision and provider credentials
on a trusted host. `run` can mutate the tree. Neither is part of the aggregate;
ask for either by name.

If a verb has no targets under the pattern, `ci` continues with the rest. If
none of the four has any, the command fails with the first refusal.

### run

Executes run targets: generators in their writing form, publishes, agent
tasks, and commits.

```bash
pnpm exec smithers-build run '//:changelog'
pnpm exec smithers-build run '//packages/api:publish'
```

`--name` supplies a package name to scaffold targets. The three invocation
flags below apply here and to `target`.

### target

Executes one label under the verb its rule flavour implies, and is what a bare
label resolves to:

```bash
pnpm exec smithers-build target '//packages/api:lint'
pnpm exec smithers-build '//packages/api:lint'
```

It is the one way to run a `review` target without naming the verb, and the
one way to reach a target whose kind you would otherwise have to remember.

`--write` applies `Diff`, `Generate`, and `CiGen` targets instead of checking
them for drift.

### The invocation flags

`run` and `target` take three flags that change what an outward or agent
target does.

- `--message, -m <text>` overrides the declared commit message of a
  `Git.Commit` target.
- `--sweep` lets a `Git.Commit` target with no declared path scope commit the
  whole working tree. Without it, such a target refuses with
  `unrelated_changes` and names the paths the commit does not own.
- `--input, -i name=value` is repeatable and becomes an agent target's
  payload. A value without `=`, or a name repeated, fails the command.

## Workspace commands

These take the workspace options and execute no targets.

| Command     | Argument    | Options                                                                            |
| ----------- | ----------- | ---------------------------------------------------------------------------------- |
| `install`   |             | `--workspace`, `--cache-dir`, `--workspace-file`                                   |
| `query`     | `<expr>`    | `--workspace`, `--cache-dir`, `--workspace-file`                                   |
| `index`     | `<pattern>` | `--workspace`, `--cache-dir`, `--workspace-file`                                   |
| `graph`     | `<pattern>` | `--mermaid, -m`, `--workspace`, `--cache-dir`, `--workspace-file`                  |
| `owners`    | `[paths…]`  | `--diff, -d`, `--workspace`, `--cache-dir`, `--workspace-file`                     |
| `git-hooks` |             | `--write`, `--workspace`, `--cache-dir`, `--workspace-file`                        |
| `gitHooks`  |             | Alias for `git-hooks`; `--write`, `--workspace`, `--cache-dir`, `--workspace-file` |

### install

Plans and executes the install flow the root `PACKAGE.ts` declares, under the
runtime and package manager the workspace declaration names. It takes no
label.

```bash
pnpm exec smithers-build install
pnpm exec smithers-build install --workspace /path/to/checkout
```

The root package must declare exactly one `Install` target. Zero or more than
one fails the command before anything runs.

### query

Lists labels, or evaluates one of three functions.

```bash
pnpm exec smithers-build query '//packages/...'
pnpm exec smithers-build query 'deps(//packages/api:lib)'
pnpm exec smithers-build query 'rdeps(//packages/api:lib)'
pnpm exec smithers-build query 'owners(//packages/api:lib)'
```

A label or pattern lists each selected target with its rule, its kinds, and
the one-line summary its declaration carries. `deps(<label>)` prints the
transitive closure below a target with its edges, `rdeps(<label>)` prints
every target that depends on it, and `owners(<label>)` prints the owners,
their roles and reasons, the package's agent policy, and its upstream
packages. All three functions need a single exact or default target and refuse
a pattern that resolves to several.

A `Repo.Target` row that a child workspace could not answer for carries a
`refusal`, rendered for a person and carried in the envelope.

### index

Lists every target a pattern selects as its declaration states it.

```bash
pnpm exec smithers-build index '//...'
pnpm exec smithers-build index '//packages/api/...' --format json
```

Each row carries the label, the declaring package and target name, the rule,
the kinds, the summary and featured flag, the generator mode when the rule
declares one, `"exclusive": true` when the target is in the exclusive tier
that wildcard `test` and `ci` selections omit, whether the target is cacheable, the declared inputs as `kind`
records (`file`, `glob`, `pnpm-workspace`, `git-diff`) with their paths
resolved from the declaring package, the workspace-relative paths the
target writes, its labeled dependencies, and the PACKAGE.ts that declared it.
A row carries no cache key, no content digest, no line number, and no host
fact, so the same declarations index the same way on every machine. For a
person the listing is aligned `LABEL`, `RULE`, and `KINDS` columns with the
outputs after an arrow and a star on a featured row. The root `//:targetIndex`
target (`Smithers.TargetIndex`) commits the same rows as
`.smithers/target-index.json`: `target //:targetIndex --write` writes the
file and `lint '//:targetIndex'` fails on drift. Both refuse with
`declared_input_missing` when a declared file, glob static prefix or
Actionlint workflow is absent, listing each path with the target label and
the `PACKAGE.ts` that declares it.

### graph

Prints the target graph a pattern selects without executing it.

```bash
pnpm exec smithers-build graph '//packages/...'
pnpm exec smithers-build graph '//packages/...' --mermaid > graph.mmd
```

`--mermaid` renders a Mermaid flowchart instead of a text tree. Mermaid is
meant for a file or a renderer, so that form is always returned as data and
never drawn to the terminal.

### owners

Resolves owners, reasons, and the agent policy for workspace paths, or for
every path a diff touches.

```bash
pnpm exec smithers-build owners packages/api/src/server.ts
pnpm exec smithers-build owners --diff main
```

`--diff <base>` adds every path changed since that base revision: both names
of a rename and every untracked file included, the same set `affected --base`
discovers, so the package a file leaves keeps its owners and agent policy in
the answer. With `--diff`, paths resolve against the ownership the base
revision declared, so a change that edits its own `owners` is still reported
under the owners and agent policy it had; without it, they resolve against the
checkout. The base is a Git revision, or a Jujutsu revision in a workspace
without `.git`. The command needs at least one path, from the argument list or
from `--diff`.

### git-hooks

`gitHooks` remains an alias for `git-hooks`.

Renders the hook scripts the workspace declaration binds and compares them
byte for byte against the directory returned by `git rev-parse --git-path hooks`.
This supports linked worktrees and relative or absolute `core.hooksPath` settings.
A `core.hooksPath` outside the workspace root and the repository's git directory
is refused with `hooks_path_outside_repository`, because that directory is
shared with other repositories. An existing hook that smthrs did not generate is
copied to `<hook>.bak` before `--write` replaces it.
Both checking and installation resolve symlinks before checking containment,
including existing parents of directories that have not been created yet.
A repository-local symlink cannot authorize an external hooks directory.
If Git is unavailable, the command falls back to `.git/hooks` under the workspace
root; that fallback requires a `.git` directory.

```bash
pnpm exec smithers-build git-hooks
pnpm exec smithers-build git-hooks --write
```

Drift is a red exit that names each drifting file and its status, like every
other generated file. `--write` installs the rendered scripts and reports what
it wrote. A generated script for a removed binding is reported as `stale`;
`--write` removes it. Unbound handwritten hooks, backups, and unsupported hook
names are preserved.

## Inspection and maintenance

These commands inspect the workspace or operate on explicitly bounded local
state.

| Command          | Arguments              | Options                                                                                                                                                                                                                                                                                           |
| ---------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cache`          |                        | Subcommands listed below.                                                                                                                                                                                                                                                                         |
| `nix`            |                        | Expose native Nix derivations.                                                                                                                                                                                                                                                                    |
| `nix export`     |                        | Write `.smithers/nix.json`. Use `--check` to verify it without writing. Accepts `--workspace` (`-w`).                                                                                                                                                                                             |
| `show`           |                        | Subcommands listed below.                                                                                                                                                                                                                                                                         |
| `cache status`   |                        | `--workspace`, `--cache-dir`, `--workspace-file`                                                                                                                                                                                                                                                  |
| `cache prune`    |                        | `--older-than-days`, `--max-size`, `--keep-used-minutes`, `--dry-run`, `--yes`, `--workspace`, `--cache-dir`, `--workspace-file`                                                                                                                                                                  |
| `cache clear`    |                        | `--dry-run`, `--yes`, `--workspace`, `--cache-dir`, `--workspace-file`                                                                                                                                                                                                                            |
| `show target`    | `<label>`              | `--verb`, `--workspace`, `--cache-dir`, `--workspace-file`                                                                                                                                                                                                                                        |
| `show workspace` |                        | `--workspace`, `--cache-dir`, `--workspace-file`                                                                                                                                                                                                                                                  |
| `targets`        | `[pattern]`            | `--workspace`, `--cache-dir`, `--workspace-file`                                                                                                                                                                                                                                                  |
| `info`           |                        | `--workspace`, `--cache-dir`, `--workspace-file`                                                                                                                                                                                                                                                  |
| `explain`        | `<label>`              | `--verb`, `--workspace`, `--cache-dir`, `--workspace-file`                                                                                                                                                                                                                                        |
| `affected`       | `<verb> [patterns...]` | `--base`, `--head`, `--files`, `--list`, `--workspace`, `--cache-dir`, `--workspace-file`, `--verbose`, `--plan`, `--jobs`, `--include-exclusive`, `--skip-other-hosts`, `--cache`, `--known-red`, `--fail-fast`, `--results-file`, `--lifecycle`, `--shard`, `--compare`, `--fail-on-regression` |
| `units`          | `<label>`              | `--base`, `--head`, `--files`, `--all`, `--list`, `--closures`, `--compiler`, `--jobs`, `--results-file`, `--workspace`, `--cache-dir`, `--workspace-file`                                                                                                                                        |
| `clean`          | `[patterns...]`        | `--workspace`, `--cache-dir`, `--workspace-file`, `--verbose`, `--plan`, `--jobs`, `--include-exclusive`, `--skip-other-hosts`, `--cache`, `--known-red`, `--fail-fast`, `--results-file`                                                                                                         |
| `watch`          | `<verb> [patterns...]` | `--debounce-ms`, `--once`, `--workspace`, `--cache-dir`, `--workspace-file`, `--verbose`, `--plan`, `--jobs`, `--include-exclusive`, `--skip-other-hosts`, `--cache`, `--known-red`, `--fail-fast`, `--results-file`                                                                              |

`cache status` reports the local action-result count and size plus the remote
endpoint without exposing credentials. Its `goBuild` field reports the
workspace's Go compile cache: the directory, whether it exists, and the count
and size of the compile results in it. `cache prune` selects entries older
than 30 days by default; `cache clear` selects all entries. Deletion requires
`--yes`, while `--dry-run` writes nothing. Only individual local action-result
files are removed; durable runs, artifacts, stores, and directories remain.
Deletion is irreversible and fails closed if a path changes mid-operation.

`cache prune --max-size <size>` also caps the cache: the local action results
plus the Go compile cache. The size is a byte count or a number with a unit,
such as `40GiB` or `500MB`. Entries past the retention window go first, then
the least recently used entries until the total fits. A compile cache entry a
running tool may be reading is never removed, so the result can stay above
the cap; the report's `goBuild.inUse` and `goBuild.inUseBytes` say how much
was kept for that reason, and `size` gives the limit and the total before and
after. Without `--max-size`, the compile cache is left alone.

`--keep-used-minutes <n>` (default and minimum 60) also keeps every compile
cache entry used within the last `n` minutes. Targets hold a lease while they
run and need no window. Raise it when a `go` that `smthrs` did not start uses
the same directory: such a process is safe while it runs for less than `n`
minus 60 minutes.

`show target` reports the rule, kinds, dependencies, owners, inputs, outputs,
planned key, and local cache state for one target. `explain` returns the same
report. `show workspace` and `info` report resolved workspace and host
configuration. These commands do not execute targets or probe the remote
cache. `targets` lists the available target surface and defaults to `//...`.

`affected` accepts `build`, `test`, `lint`, `docs`, `run`, or `ci`.
It compares `--base` (default `HEAD`) with `--head`, or with the working tree
and untracked files when `--head` is absent. Paths are relative to the workspace
root; a workspace nested inside a repository ignores changes outside that root.
Repeatable `--files` bypasses Git
discovery, and `--list` explains the selection without executing it. Unknown
or ambient inputs conservatively select the graph, and so does a changed
declaration: a `PACKAGE.ts` or `PACKAGE.vibe`, or any workspace module one
evaluates, whether imported by relative path or by package name, directly or
through another such module. A helper builds targets in other packages exactly
as a `PACKAGE.ts` does, so its edit is never confined to the package that holds
it. For a workspace package imported by name, its entry module's source directory
is global too, including newly added files. `--list` reports these paths in `globalInputs`. Any change selects every
uncacheable target and its dependents, because only a cache key declares
complete inputs. Lockfiles select the graph: `pnpm-lock.yaml`,
`package-lock.json`, `yarn.lock`, `bun.lock`, `bun.lockb`, `Cargo.lock`,
`flake.lock`, `go.sum`, and names ending in `.lock`. Other filenames containing
`lock`, such as `clock.ts`, follow their declared inputs.

`--list` returns a factored explanation whose size grows with the selection,
not with roots times changed files. `changes` holds each distinct (file, cause)
record once, sorted by file, then `kind`, then input: `kind` is
`declared-input`, `ambient-input`, `uncacheable`, `package`, `empty`,
`sandbox-input`, or `indirect-input`, with `input` for a declared input and
`readPath` for a readable directory. `changeSets` holds each distinct set of
change indexes once, ascending; a source gets one set per cause, so targets
with the same cause over the same files share a set. `sources` holds one entry
per directly affected target, with its `label`, `rule`, and `changes`,
ascending indexes into `changeSets`. Each selected target lists `sources`,
ascending indexes of the sources whose change reaches it. `edges` maps every
target reachable from a source to its direct dependents inside the selected
closure, sorted, each edge once; a target with no dependents has no key. Three
tests in one package, where `own/0.txt` and two sources changed:

```json
{
  "pattern": "//...",
  "files": ["cases/own/0.txt", "cases/src/a.ts", "cases/src/b.ts"],
  "conservative": false,
  "globalInputs": [],
  "globalCauses": [],
  "targets": [
    { "label": "//cases:t0", "sources": [0] },
    { "label": "//cases:t1", "sources": [1] },
    { "label": "//cases:t2", "sources": [2] }
  ],
  "sources": [
    { "label": "//cases:t0", "rule": "Shell.Test", "changes": [0, 1] },
    { "label": "//cases:t1", "rule": "Shell.Test", "changes": [1] },
    { "label": "//cases:t2", "rule": "Shell.Test", "changes": [1] }
  ],
  "changeSets": [[0], [1, 2, 3]],
  "changes": [
    { "file": "cases/own/0.txt", "kind": "declared-input", "input": { "_tag": "File", "path": "own/0.txt" } },
    { "file": "cases/own/0.txt", "kind": "package" },
    { "file": "cases/src/a.ts", "kind": "package" },
    { "file": "cases/src/b.ts", "kind": "package" }
  ],
  "edges": {}
}
```

A target's changed-path reasons are the files of `changes[i]` for every `i` in
`changeSets[s]`, for every `s` in each of its sources' `changes`, and a route
from a source to a target is any path through `edges`. A gate can therefore ask
exactly whether some cause reaches a target without passing through a given set
of labels, which a single route per source could not answer. A conservative
selection names each global or unowned file once in `globalCauses`
(`global-input` or `unknown-input`, sorted by file), lists targets by `label`
alone, and leaves `sources`, `changeSets`, `changes`, and `edges` empty.
Without `--list`, each target keeps its changed-path `reasons`.

Native `Shell.Build`, `Shell.Test`, and `Shell.Run` omit the `package`
cause when every kind retains confinement and the workspace explicitly declares
a default sandbox mechanism other than `S.Sandbox.None()`. A missing host
mechanism fails the target closed, without changing selection. An absent
workspace mechanism or `sandbox: "none"` keeps the package cause.
`Filegroup`, `Cargo.AppSet`, `Go.Packages`, `Suite`, and `Alias` also
omit it because their own reads are declared files or dependency results.
Output directories and output-file parents remain readable mounts, as do the
execution cache and dependency directories. A change under one of these literal
paths selects the target with a `sandbox-input` cause and `readPath`, including
cross-package mounts. Workspace package-manager files select globally regardless
of their filenames. Symbolic-link source inputs retain an any-change
`indirect-input` fallback: the link's referent can change a key without matching
its declared spelling. An incomplete or unreadable bounded link scan also keeps
this conservative fallback.
External dependency installation links keep their manifest and lockfile
identities; pointing outside the workspace does not add an any-change cause.

Other rules retain package selection, including generated-output checks,
services that run unconfined, host-side implementations, and dynamic input discovery.
`PACKAGE.ts` and declaration helper changes still select globally.

Each detail names the file and selection mechanism; target-local causes also
name the culprit's label and rule and a shortest `dependencyPath` from the
selected root to that culprit. Ambient inputs include their declaration, such
as a `PnpmWorkspace` tag and path. Private `__private_` labels are local to this
list and may differ from a later plan's labels. `conservative` describes only
the global/unknown-file fallback; ambient and uncacheable causes can select
every target while it remains `false`. Incomplete input contracts retain the
any-change fallback; these diagnostics neither enable caching nor narrow it.

Each Git invocation has a 60-second deadline and a 16 MiB limit on each output
stream. Cancellation interrupts discovery as well as target execution. A Git
timeout, invalid output, or nonzero exit fails `affected`; it never becomes an
empty changed-file list. Embedded callers can pass `signal` and `timeoutMs`
to `Affected.changedPaths` and inspect its typed `AffectedGitError`.

`affected`, `clean`, and `watch` select the union of their patterns, which
default to `//...`. `clean` executes only declared `Clean` targets and refuses
an empty selection.
`watch` runs the selected verb in fresh child processes, cancels stale work,
and replans after a change. It ignores `.git`, `node_modules`, cache state, and
declared outputs. It also rescans the workspace every second, so an edit the
file-system notifier drops still starts a cycle. `--debounce-ms` defaults to
200 with a minimum of 20; `--once` performs one cycle. Each cycle uses
`--known-red` and `--fail-fast`. `--results-file` requires `--once`: a results
file must be new for each run. Relative `--known-red` and `--results-file`
paths resolve against `--workspace`. Watch is deliberately unavailable through MCP.

On POSIX, stopping a cycle sends SIGTERM to its process group, escalates to
SIGKILL after five seconds if any member survives, and waits for the group to
disappear before reporting completion or starting a replacement. A leader that
exits early does not cancel escalation. If the group remains five seconds after
SIGKILL or signalling fails, watch reports a cleanup failure and stops. This
also cleans up descendants left by a completed cycle. These command-scoped
processes have no durable flow host identity or process journal; recovery after
the watch parent itself is killed is outside this contract. Windows uses the
Node spawner's process-tree termination and does not provide the POSIX group
absence check.

For a cacheable Vitest target with `units: "file"`, ordinary `smthrs test`
runs can reuse individual test results. An edit to a private helper reruns
the tests that import it. Shared setup files affect every test. When a test
can read an unknown path, Smithers keeps the target's full inputs for that
test. Coverage runs group files that need those same inputs into one Vitest
invocation. If the configuration cannot be traced or every test needs the
full inputs, the suite runs together.

Coverage thresholds apply to the merged reports of the current tests.
Smithers restores cached reports before merging and leaves deleted tests
out. Vitest records absolute paths, so coverage results are reusable only
at the same checkout path.

`units <label>` runs the test files of one `Vitest` target that declares
`units: "file"`, each as its own unit. It reads the change as `affected` does
and runs only the units that read a changed file. `--all` runs every unit.
`--list` prints every unit and why it is selected, with each unit's dependency
closure under `--closures`, and runs nothing. Add `--compiler` to trace
TypeScript symbols, including ambient declarations and module augmentations.
The first compiler pass can be expensive. Subsequent runs validate the files,
directory listings and missing paths TypeScript consulted before reusing its
analysis locally. For example, inspect which tests depend on a global type:

```sh
smthrs units //pkg:test --compiler --files globals.d.ts --list --closures
```

A run prints a run record with
one result per unit and, when every unit has stored coverage, one for the
target, which merges them and judges the coverage thresholds.
`--results-file` writes the record as JSON. `--jobs` defaults to 4. `units`
does not build the target's dependencies. See
[test units](/pkg/build/concepts/test-units).

## Exit codes

The CLI exits `0` or `1`. There is no third code.

| Code | When                                                                                                |
| ---- | --------------------------------------------------------------------------------------------------- |
| `0`  | The command completed: every executed target settled green, or the command only read the workspace. |
| `1`  | A target failed, a command refused, argument parsing failed, or a signal interrupted the run.       |

A red run exits 1 whether the failure is reported as a structured error on
standard output or as rendered text on standard error. When a human renderer
has already explained what failed, only the exit code remains to record, so
the envelope's error block is not printed twice.

A refused command prints the refusal's own sentence. A failure the CLI did not
design prints `Something went wrong on our side. Not your fault.`, followed by
the redacted failure tag, message and `Diagnostics:` log path. Logs are private
temporary files containing only that bounded diagnostic, without stacks, error
payloads, command arguments or environment dumps. A failed log write is reported
as `Diagnostics: unavailable`; the original failure still exits 1.

`SIGINT` and `SIGTERM` abort every running target and set the exit code to 1,
whatever the command was about to report. The second interrupt stops the
process at once. See [The invocation pipeline](./concepts/invocation.md).

## Error codes

A structured failure carries a code alongside its message.

| Code                                                                                                                     | Meaning                                                            |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `targets_failed`                                                                                                         | An executed graph went red. The message counts failures and skips. |
| `build_failed`, `test_failed`, `lint_failed`, `docs_failed`, `review_failed`, `run_failed`, `ci_failed`, `target_failed` | The command threw before or during execution.                      |
| `install_failed`                                                                                                         | Install planning or execution failed.                              |
| `query_failed`, `index_failed`, `graph_failed`, `owners_failed`                                                          | The workspace could not be read, or the expression was rejected.   |
| `units_failed`                                                                                                           | A unit failed, or the label names no target split into units.      |
| `git_hooks_failed`                                                                                                       | Rendering or installing the hooks failed.                          |
| `git_hooks_drift`                                                                                                        | Checked hooks differ from the declaration.                         |
| `UNEXPECTED_ARGUMENT`                                                                                                    | A positional argument that no command argument consumes.           |

## Environment

| Variable                                | Read by                                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `SMITHERS_CACHE_URL`                    | Overrides the declared remote-cache endpoint for this process.                                               |
| `SMITHERS_GO_CACHE`                     | An absolute directory that replaces the workspace's `go-build` as the Go compile cache for unconfined tools. |
| `SMITHERS_CACHE_TOKEN`                  | The default remote-cache credential.                                                                         |
| `SMITHERS_CACHE_NAMESPACE`              | The trust domain results publish into. Unset means the trusted domain.                                       |
| `SMITHERS_CLOUD_API_URL`                | Overrides the Smithers Cloud API base that zero-config cache discovery reads.                                |
| `SMITHERS_CLOUD_HOSTS`                  | Extra comma-separated hosts whose git remotes identify a Smithers Cloud repository.                          |
| `SMITHERS_NPM_CREDENTIAL_HOSTS`         | Registry hosts a project `.npmrc` may bind credentials to, comma-separated.                                  |
| `SMTHRS_UI`                             | The renderer, when `--ui` is `auto`.                                                                         |
| `SMTHRS_SHARD`                          | `<index>/<total>` selecting one shard of a sharded target.                                                   |
| `SMTHRS_AGENT_FAKE`                     | A script file that replaces the real agent CLI, for deterministic tests.                                     |
| `SMTHRS_AGENT_TIMEOUT_MS`               | The agent session timeout.                                                                                   |
| `SMTHRS_DEBUG_KEYS`                     | A file every node's key material is appended to, for cache-key forensics.                                    |
| `NO_COLOR`, `TERM`, `CI`, `FORCE_COLOR` | Renderer selection under `--ui auto`.                                                                        |

`SMITHERS_CACHE_URL` and `SMITHERS_CACHE_TOKEN` are read once by the process
entry point and deleted from the environment before any declaration module
evaluates, so no workspace file can read them. Both names, and every name a
workspace marks sensitive, are also stripped from the environment of every
spawned tool, in both phases. Planning strips them once, before it captures the
host environment, so the tools it consults over workspace-controlled input
never see them either: `forge config`, `go version`, `go env`, `go list`, `nix
develop`, `docker info`, `docker buildx ls`, and each declared executable's
version probe. Execution also withholds these names from `Git.Commit` git
commands and hooks, and from both `Memory.Retain` ref resolution and the
`smthrs memory` subprocess.

Child-repository queries and commit/status probes have a 60-second deadline.
A query that times out refuses its parent target and names the command.
Git commit commands and both memory subprocesses have a 60-second deadline.
Plan-time `go list` has a 60-second deadline; fallback `nix develop` tool
resolution has a five-minute deadline. Each receives the run's abort signal.
Git commands disable terminal credential prompts and interactive editors.

## Runtime

The package requires Node 22.19.0 or later. `src/main.js` installs the Effect
module resolution hook and boots the programmatic `tsx` loader that ships as a
CLI dependency, which then loads the CLI's own modules and the workspace's
`WORKSPACE.ts` and `PACKAGE.ts` declarations. See
[Installation](./installation.md).
