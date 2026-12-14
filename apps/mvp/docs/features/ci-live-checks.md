# Free CI for coding agents

Start with a trusted pnpm TypeScript checkout. Install this build in the
workspace. The published replay example on the website does not include
these new commands. Ask the agent to show the scripts before it runs them.

> Compare the last three commits using Smithers CI. Keep the original checks.
> Show the median of paired passing runs, every slower change, and any
> disagreement. Stop on a mismatch. Show a proposed workflow diff before
> editing anything.

Use `smithers-ci bench` once, or `bench --background` to get a saved ID.
The three-commit target of under two minutes includes setup. This is a goal,
not a measured guarantee. A resume keeps the original receipts but measures
again in a fresh cache. Skips or partial evidence need investigation.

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
directory keeps the last 20 runs.
No training data leaves the machine. A new runner has no history.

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
