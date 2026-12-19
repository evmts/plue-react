# Deploy through a pull request

Run this controller on one persistent, trusted Smithers deployment host.
Ordinary changes to GitHub main update a deployment PR. Only merging the
deployment PR authorizes delivery. A push to a fork, a changed package
version or a hand-edited manifest cannot authorize it on its own.

## Review

The controller compares main with the last accepted deployment. A branch
named `smithers/deploy-<baseline SHA>` carries the source SHA, baseline,
ordered stack names and optional npm candidate in `.smithers/deployment.json`.
The controller rebuilds the proposal from current main and appends to the
branch without force pushing. Reserve that branch for the controller.
Closing the PR without merging pauses that proposal. Reopen it to resume.

Review the exact diff. Squash merge with the generated `release:` subject
so the changelog can omit its own cut. A merge that races another change
to main cannot authorize a different tree. The controller checks GitHub's
merged PR, both repositories, branch names, first parent, selected targets
and the entire reviewed tree. A stale merge needs a new proposal.
The next poll recovers missed merges in first-parent order.

| Change                                            | Delivery                                                            |
| ------------------------------------------------- | ------------------------------------------------------------------- |
| Cloud app, deployment engine, TUI, site and docs  | App and Astro docs through the existing rollback and smoke workflow |
| Flows, Bazel, Factory, CI, CI observer, redirects | Corresponding Alchemy stacks with plan and live verification        |
| Shell, language site and build cache              | Project deploy scripts and their gates                              |
| Bug Worker                                        | Qualified immutable artifact through the leased Cloud host          |
| Packages                                          | All stacks, plus the synchronized npm release                       |
| Shared build tools, lockfile, site infrastructure | All stacks                                                          |

The shared release roster uses the existing `cut-release.mjs` routine for
versions, dependency pins, lockfiles, generated docs, changelog and checks.
It prepares a diff without tagging. The controller keeps an unused RC or
advances beyond the highest remote RC tag. It accepts only `1.0.0-rc.N`.
After the merge it requires passing Fable evidence for the exact commit,
rechecks versions and the changelog, then pushes one annotated tag.
The trusted GitHub [Release workflow](../../../.github/workflows/release.yml)
owns npm OIDC publication and the `next` channel. No npm token goes to this
host. The controller waits for a matching successful run and publish receipt.
A conflicting tag stops publication. If publication failed, follow the
[archive procedure](../release/release-resume.md) on the same tag and
source. Never move tags or rebuild a partially published candidate.

## Open a draft before activating the production runner

The `review` command fetches GitHub main and needs Git and GitHub CLI
access to push the proposal branch and write a PR. Use a trusted checkout,
a configured Git author and an absolute state directory outside the repo.
For an initial preview, use a known first-parent comparison commit such as
the last release. Keep preview state separate from production. A release
tag alone says nothing about which revision each service is running.

```sh
runner=.smithers/flows/rollout/main.ts
preview="$HOME/.local/state/smithers-preview"
node --import vibelang/register "$runner" plan "$BASE_SHA"
node --import vibelang/register "$runner" init "$preview" "$BASE_SHA"
node --import vibelang/register "$runner" review "$preview"
```

Run `init` only once. Repeat `review` to refresh the same draft as main
advances. It leaves ready and closed PRs alone. A merged proposal waits
for delivery. Review never imports a private adapter, enqueues jobs,
advances the cursor, merges the PR or pushes tags.

When main already carries the selected RC, draft preparation checks the
version roster and frozen pnpm and Bun lockfiles and refreshes the changelog.
It rejects other tracked changes. Run the full release gates before marking
the draft ready. Verify the production baseline matches the proposal and
switch to the private controller below before merging. Stop any independent
preview loop when production takes over.

## Install on the private host

Use a dedicated, full clone of the canonical repository at
`$HOME/smithers-delivery`. Keep the controller pinned to a reviewed version.
Upgrade it separately when deployment logic changes. A temporary checkout
supplies the exact application revision for each job. Install the repository
toolchain and frozen dependencies, the [deployment prerequisites](../../../apps/mvp/docs/infrastructure.md#deploy),
Bun, browser engines, Git and the GitHub CLI. Configure a bot identity with
branch and tag push, PR write and Actions read access. Its tag pushes must
trigger Release. Keep the service user's environment free of deployment
tokens. Supply credentials only inside the private host layer.

Implement the default export of `$HOME/.config/smithers-delivery/host.mjs`
against [Production](production.ts). Keep it and all installation values
outside the repository. The host must provide these operations.

- `withLease(job, work)` acquires the exclusive production lease, checks the
  release gate for the exact main SHA, calls `work(lease)` and releases the
  lease on exit. Protect the lease across all deployment mechanisms.
- `lease.probe()` returns `verified` only for a matching live revision with
  passing checks. Include the docs route for the app. Return `safe` only
  after reconciling interrupted writes, checking provider state, preserving
  resources and validating the installation settings. Otherwise return
  `unknown` to prevent a write.
- `lease.environment()` supplies the selected stack's complete environment,
  including the production stage, existing names, domains, routes, secrets
  and durable Alchemy state. The app requires the same production settings
  as manual rollout. Never fall back to preview defaults.
- `lease.worker()` supplies the [qualified artifact and ports](worker.ts)
  for the Bug Worker. Keep replacement and adoption checks in force.
- `fablePassed(sha)` verifies trusted review evidence and resolution of
  blocking findings for this exact release source. No caller-supplied flags.

Start with the last known delivered first-parent SHA. Review the read-only
plan before recording it. Initialization records no jobs. It refuses to
overwrite an existing cursor.

```sh
cd "$HOME/smithers-delivery"
runner=.smithers/flows/rollout/main.ts
state="$HOME/.local/state/smithers-delivery"
host="$HOME/.config/smithers-delivery/host.mjs"
node --import vibelang/register "$runner" plan "$BASE_SHA"
node --import vibelang/register "$runner" init "$state" "$BASE_SHA"
node --import vibelang/register "$runner" once "$state" "$host"
mkdir -p "$HOME/.config/systemd/user"
cp .smithers/flows/rollout/smithers-delivery.{timer,service} "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now smithers-delivery.timer
```

Keep the service manager running across logout and reboot. On other hosts
schedule the same `once` command every minute in the dedicated clone.
Pause new timer runs with `touch "$HOME/.config/smithers-delivery/paused"`.
Let any active deployment finish. Inspect the service journal, Smithers
runs in `engine.db`, rollback receipts in `rollout/` and this read-only query.

```sh
sqlite3 -readonly "$state/delivery.db" 'select target,sha,version,status,attempts from jobs order by rowid desc limit 30'
```

The cursor and queued jobs commit atomically. One SQLite writer lock prevents
overlapping ticks. A new process probes live state before retrying. A newer
approved revision can supersede failed app jobs. Immutable releases stay
ordered. Preserve the state directory and authenticated provider receipts
across restarts. A proposed PR, queued workflow or successful tag push alone
does not establish that a deployment succeeded.
