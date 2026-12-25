# Quickstart

> Compare checks across ten commits with Smithers CI on your own Linux machine or self-hosted runner.

Run Smithers CI locally or on a self-hosted Linux runner for free. No signup or GitHub sign-in is required.

## Check your environment

Use Linux with working bubblewrap, Git, Node.js 26.15.1 and the tools your project uses in CI. On macOS or Windows, use a Linux VM or runner.

Replay executes repository commands in temporary copies. Start in a clean TypeScript checkout whose code and history you trust. For untrusted code, follow the [isolated workflow](https://ci.smithers.sh/docs/about/untrusted).

Run these checks as the user who will run CI.

```sh
set -e
bwrap --ro-bind / / true
bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc -- true
git rev-list --first-parent --count --max-count=11 HEAD
```

Both bubblewrap checks should succeed silently. Some containers allow the first check but block the private `/proc` mount that replay needs. If either fails, stop and use an isolated Linux runner where both pass. The Git command should print `11`. Fetch more history if needed for one warmup commit and ten measured commits.

## Inspect the jobs

```sh
npx --yes smithers-ci@1.0.0-rc.29 inventory
```

Review the jobs and any unsupported steps. If a job needs credentials, stop before setup and [review the prerequisites](https://ci.smithers.sh/docs/getting-started/quickstart). Install the project tools and dependencies the selected jobs need.

## Compare ten commits

```sh
npx --yes smithers-ci@1.0.0-rc.29 --commits 10
```

Check which jobs ran and whether the baseline and cached results agree. Compare times only for a complete run with matching results and tool versions. Keep your existing required checks enabled. The [benchmark guide](https://ci.smithers.sh/docs/getting-started/quickstart) covers partial reports and troubleshooting.

## Other ways to use Smithers

- Smithers Cloud is invite-only. [Join the private waitlist](https://ci.smithers.sh/invite) to request access. Joining does not start a run or grant access.
- For coding flows on macOS, follow [Run agents on your Mac](https://smithers.sh/docs/local-quickstart/).
- If your organization runs the separate Smithers web app (`apps/mvp`), use its address for [Settings](https://smithers.sh/docs/settings/), [personal flows](https://smithers.sh/docs/flows/) and [Chat commands](https://smithers.sh/docs/commands/).
