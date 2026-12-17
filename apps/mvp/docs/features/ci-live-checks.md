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
Stale results neither train the scheduler nor update PR comments. Keep
generated local files in ignored directories. This check compares endpoints
and cannot detect temporary edits reverted before completion.

Check the job summary first. The optional PR comment requires an explicit
bot token and a current same-repository pull request. Never grant that token
to untrusted jobs. Comment failure cannot turn a failed check green. Remove
the step to roll back. The pool option requires an existing configured
worker pool. There is no background cloud enrollment.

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
