# Bun workspace preview

Run `smithers-bun init` to preview build edges and `init --write` to create
a project configuration. An agent can run `smithers-bun affected` after edits
and use `--dry-run --explain` to inspect test selection. Required CI runs
the configured suite. Only trusted workers should opt into incremental CI.

See the [configuration guide](../../../../packages/smithers/build/build-cli/bun/README.md)
for scope, CLI flags, supported compilers and cache requirements.

For onboarding, use the [Bun prompt](../../../../packages/ci/docs/getting-started/affected.md#optimize-a-bun-workspace)
in a trusted disposable checkout. After the frozen install, run
`bun run smithers-bun optimize --jobs=4`. Open
`.smithers-cache/profile-optimization.json` to see how long each target
took and which checks, builds and tests ran again. Use the control run to
see which standalone checks delay completion on a warm worker.

The optional edit probes temporarily change tracked files. They measure
affected selection after a test edit, an implementation edit and a shared
dependency edit. The test probe also introduces a failure and checks the
fix. Investigate any missing consumers or differences from fresh results.
A generic setup only profiles builds and lint.
