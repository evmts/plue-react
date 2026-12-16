# Bun workspace preview

Run `smithers-bun init` to preview build edges and `init --write` to create
a project configuration. An agent can run `smithers-bun affected` after edits
and use `--dry-run --explain` to inspect test selection. Required CI runs
the configured suite. Only trusted workers should opt into incremental CI.

See the [configuration guide](../../../../packages/smithers/build/build-cli/bun/README.md)
for scope, CLI flags, supported compilers and cache requirements.
