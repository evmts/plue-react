---
title: Check this repository on Smithers Cloud
status: in-progress
area: ci
owner: Codex Flows
updated: 2026-12-19
links: [../features/ci.md]
---

Run the generated workspace check on the exact pushed or proposed commit.
Keep the current checks until Cloud reports a verified result on both event types.
Check native platform coverage separately before retiring platform jobs.

The committed plan comes from the workspace generator in
`packages/ci/src/live/Hosted.ts`. The projection keeps existing flow
bindings. The QuickJS suite checks the plan against the Cloud worker's
command policy, including shard coverage and the events that start it.

[Local plan and test output](evidence/smithers-cloud-repo-ci/plan.png)

Production acceptance requires a matching installed repository, an
invitation under the scoped hosted policy, available capacity and the
pending-launch migration. Preserve the existing GitHub checks until
the Cloud runs are recorded. Do not grant broad custom-flow privileges
to turn on a single generated check.

## Linux tools for the workspace check

The [optional image](../../infra/hosted-ci/Dockerfile) extends the default
Smithers branch image on Linux amd64. It adds Zig, Forge, Solidity 0.8.20,
ripgrep and strace. Only the builder fetches release archives. The final
check compiles Zig and Solidity as the workspace user with networking off.

To reproduce on a Linux amd64 builder, set `BASE` to a Smithers sandbox
image built from this revision, pinned by digest. From the repository root run

```sh
docker build --platform linux/amd64 --build-arg SANDBOX_IMAGE="${BASE:?}" \
  -t smithers-ci-tools:local apps/mvp/infra/hosted-ci
git archive HEAD packages/smithers/build/build-cli/test/fixtures/chain-exec \
  packages/ci/test/fixtures/closure-zig/project |
  docker run --platform linux/amd64 --rm --network none -i --entrypoint sh \
    smithers-ci-tools:local -ec '
      cd /tmp
      tar xf -
      cd /tmp/packages/smithers/build/build-cli/test/fixtures/chain-exec
      forge build
      forge test
      forge fmt --check
      cd /tmp/packages/ci/test/fixtures/closure-zig/project
      zig build test-alpha test-beta test-gamma -j2 --summary all'
```

[Offline tool and fixture results](evidence/smithers-cloud-repo-ci/linux.png)

The image adds roughly 526 MiB of unpacked tool files plus Debian packages.
Selecting its registry digest via `SANDBOX_IMAGE` changes **every default
machine on that deployment**, including branch workspaces. Check capacity,
cold starts, registry access and the host's tracing and namespace support
before rollout. Preserve the previous digest for rollback. This extension
does not enable repository dispatch, grant capabilities or provide native
macOS, Windows, Rust or Docker-in-Docker coverage.

## Dispatch verification

With the local test Postgres running, from `apps/mvp` run

```sh
node node_modules/vitest/vitest.mjs run worker/ci/Hosted.test.ts \
  worker/ci/HostedPolicy.test.ts worker/ci/Realm.test.ts \
  worker/ci/Dispatch.test.ts worker/ci/Triggers.test.ts \
  --coverage.enabled=false --maxWorkers=1 --reporter=verbose
```

The [local run](evidence/smithers-cloud-repo-ci/dispatch.png) passed 88 tests
on PostgreSQL 17.11. The repository manifest selects both `ci` and `gate`
for main and pull requests. A merge-queue branch selects only `gate`.
Generated hosted admission selects only `ci` for the invited test repository.

The test uses the checked-in manifest and workflow with the test GitHub
installation. Concurrent push and pull request events for one commit return
one execution ID, use one quota slot and send one launch request without
repository secrets. QuickJS plans the frozen install and all eight checks.
The launch adapter records requests locally. Production admission, machine
execution and status delivery still require separate verification.
