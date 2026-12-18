# Review a Bun workspace migration

Use TinyCloudLabs/js-sdk at `2b3ab5db2991aff5047ebde455620db565223b6f`.
The eval needs Git, Node 26.4+ for the Smithers source CLI, Bun 1.4.5, installed
Smithers development dependencies and registry access. Run in a disposable
environment suitable for building this public SDK. No token is needed.

From the Smithers repository root, pass an SDK clone containing the base and
optionally the proposed review commit as a second argument.

```sh
node packages/ci/evals/tinycloud/verify.mjs "$SDK" "$REVIEW_SHA"
```

Omit the second argument to compare two independent generations without a
review branch. The verifier uses disposable clones. It runs the pinned SDK's
build tools and selected tests, cleans its clones, and never pushes or
dispatches workflows.

To inspect the patch yourself, run the following in a pristine, disposable
SDK checkout at the pinned commit. Set `SMITHERS` to the Smithers checkout.

```sh
node "$SMITHERS/packages/ci/evals/tinycloud/setup.mjs"
git add -A
git diff --cached --stat
git write-tree
```

The adapter translates the SDK's existing command names, outputs, private
test launcher and release policies. It calls the real `smithers-ci setup --bun
--workflow=workspace.yml --workflow=web-sdk-tests.yml` command. The command
generates the workspace, script entry points, cheat sheet and composite action,
and replaces the selected Bun setup steps. The adapter handles the repository's
custom job commands and commits nothing.

## Reviewer checklist

Record the two SHAs, tool versions, generated tree, command exit codes and
links to both Actions runs. Mark a skipped or unrun item **unverified**.

- [ ] Run `verify.mjs` above. A second setup and an independent checkout must
      produce the same Git tree as the review SHA. Reject manual fixups.
- [ ] Verify frozen installs in both the root and `.smithers`. The npm CLI and
      targets have exact versions. Reject GitHub tarballs, a direct Turbo
      dependency, a surviving `turbo.json`, or a `scripts.smithers` entry.
- [ ] Check `scripts.all`, build, lint, test, dev and docs. Compare every package
      command and prerequisite edge to the original dry runs. Expect 19 executable
      workspace builds and 11 Web SDK builds. Include packages without scripts.
- [ ] Run `bun run check:workspace --plan --format json`. Require both build
      and lint roots, 19 distinct package builds and one lint command. Each
      shared prerequisite must appear once, even on a cold runner.
- [ ] Check the Web SDK list against the original job globs. Expect 154 files.
      A single test edit selects one. A shared source edit selects all 154.
- [ ] Verify a deliberately broken test exits 1 with the injected error, then
      passes after repair. Delete a built file and require a cache hit that
      restores the file. No tracked or untracked residue should remain.
- [ ] Inspect the GitHub diff. Keep triggers, job names, gates, permissions,
      merge group support, private test homes, the Node 20 smoke test, exports,
      vendor bundle and Playwright. Inspect release changes without publishing.
- [ ] Check both Actions runs against the exact review SHA. Require success for
      **Build and lint the whole workspace** and **Run web-sdk test files**.
      Confirm actual build, lint, Web SDK and browser steps ran. Record any
      fixture skips separately. A plan or a skipped gate is insufficient.
- [ ] Inspect the cheat sheet and use the commands from a fresh checkout.
      Report which tasks were planned versus executed, especially persistent
      development servers, documentation and release builds.
