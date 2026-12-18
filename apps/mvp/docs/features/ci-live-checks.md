# Free CI for coding agents

Start with a trusted pnpm TypeScript checkout. Install this build in the
workspace. The published replay example on the website does not include
these new commands. Ask the agent to show the scripts before it runs them.

> Compare the last ten commits using Smithers CI. Use the preceding
> commit for warmup and report any shortfall in history. Keep the original checks.
> Show coverage, cache hits, reasons for reruns, paired medians and every
> slower change. Stop on a mismatch. Show a proposed workflow diff before
> editing anything.

Use `smithers-ci bench --commits 10` in the foreground or
`smithers-ci bench --background --commits 10` to save the run ID.

## Saved runs

Resuming keeps the original receipts and measures again in a fresh cache.
Timing receipts cannot restore the cache that later
commits depend on. An interrupted launch with a saved plan can resume.
One worker owns each run. A damaged entry produces a warning while other
reports stay visible. If HEAD moves, a completed report must still match
the original tip and plan. Skips or partial evidence need investigation.

## Timing goal

The two-minute goal, including setup, applies only to the default three-commit
preview. Use the measured time for the ten-commit run.

## Keep the checks

Use the existing workspace and package files. In an unconfigured checkout,
review `apply --check` before approving generation. For an existing workspace,
add the following after dependency installation in a trusted Actions job.
Use full checkout history for affected selection.

```yaml
- name: Smithers CI
  run: pnpm exec smithers-ci check --fast
```

Keep the current workflow authoritative until the team verifies agreement.
A missing merge parent falls back to the full graph. Supply an explicit base
for other runners. Clean local runs check the whole graph. Uncommitted edits
use HEAD. An invalid base fails. The local failure history under the Git
directory keeps the last 20 runs. Fast mode ranks ready checks by recent
failures and runtime. A result loses half its weight every five runs.
Short checks get a bounded advantage. Skips and cache hits add no new
evidence. A new runner starts in ordinary order. No history is uploaded.

Watch stderr for the first failed target and its retry command while the
rest finish. Only the final receipt verifies a run. JSON stdout stays a
single document. If HEAD or visible working files change between planning
and completion, the command returns 2 with `stale: true`. Run it again.
Stale results do not train the scheduler. An active report marks checkout
changes as a failure. Keep generated local files in ignored directories.
This check compares endpoints and cannot detect edits reverted before completion.

## GitHub feedback

The [CLI workflow](../../../../packages/ci/docs/getting-started/quickstart.md#one-report-per-pull-request)
from `smithers-ci setup` leaves checkout and verification read-only. Separate
jobs start and finish a single PR comment and a native check run, only on
same-repository PRs. They require the pinned CLI release. Keep Verify required.
A missing receipt cannot pass and reporting failures leave Verify unchanged.

The job summary and report include elapsed time and counts. A failed run
links to the job and shows `smithers-ci reproduce <sha>`. Checks can point
to ten source locations from failing targets. They omit logs and diagnostic
text. An explicitly trusted single-job reporter can also update progress
every 15 seconds and on first failure. Never give its write token to
untrusted jobs. Remove the generated workflow to roll back.

The SDK traces GitHub calls. The reporter span `smithers.ci.github`
records the phase. The counter `smithers_ci_github_reports` and debug logs
record channel and outcome, including unavailable, ambiguous and stale updates
without repository contents or credentials. The pool option requires an
existing configured worker pool. There is no background cloud enrollment.

See [local views and MCP](ci-local-views.md) and
[replay feedback](../work/ci-replay-terminal.md).

## macOS replay

Use a job that actually targets macOS. A Linux-only workflow needs a Linux
runner. The macOS sandbox runs offline. Put the repository's exact standalone
pnpm version on PATH before launching the benchmark. A package-manager shim
that tries to download its own binary cannot work offline. The launcher can
read a standalone pnpm installation under node_modules/pnpm without granting
access to the rest of the tools directory. Project dependencies still need to
be available offline. Without a file-read recorder, undeclared inputs disable
reuse. A replay can be slower than the original checks.

## Bun workspace setup

For a trusted Bun workspace, preview with `smithers-ci setup --bun --check`.
Use `--workflow=check.yml` for each existing read-only job file to connect.
Inspect the planned paths, then repeat without `--check`. Existing root
script conflicts need an explicit migration. Projects without Actions get a
read-only workflow. Unselected workflows keep their contents.

Review the new declarations and run `bun install --cwd .smithers --ignore-scripts`.
Commit the tool lock and ignore local `.flows/` results. Install both lockfiles
in frozen mode on subsequent runs. Use `bun run build --plan` to inspect the
graph. The [reviewer checklist](../../../../packages/ci/evals/tinycloud/README.md)
covers a real migration with existing required jobs.
