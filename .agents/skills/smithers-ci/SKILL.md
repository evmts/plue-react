---
name: smithers-ci
description: Set up incremental Smithers CI in a trusted Bun workspace, inspect the build plan and run affected tests after an edit. Use when the user wants Smithers CI setup or a configuration-only comparison with Turbo.
---

# Set up Smithers CI

For a setup request in a trusted Bun workspace, run only the command
below from its root. Report the CLI summary and stop. No version control
operation or separate inventory is needed. The CLI checks for bun.lock
and an existing config itself. Use Bun 1.4.1+ and a POSIX shell. The CLI reads workspaces, checks supported workflow fingerprints,
validates the plan, pins the preview without lifecycle scripts and ignores
its local cache. Keep the temp and cache paths together, including inside a
coding sandbox. No flow, extra agents, remote runner or web research is
needed for this step. A read-only benchmark request never authorizes setup.

```sh
mkdir -p .smithers-cache/tmp && pkg=@smthrs/bun-workspace@https://codeload.github.com/smithersai/smithers/tar.gz/cf8dd2825a38f48b5be8e7e45a0b8b8e986f5c50 && TMPDIR="$PWD/.smithers-cache/tmp" BUN_INSTALL_CACHE_DIR="$PWD/.smithers-cache/bun" bunx --package="$pkg" smithers-bun init --write --pin="$pkg"
```

The only setup outputs are
`smithers.bun.json`, `package.json`, `bun.lock` and `.gitignore`. Keep existing
scripts and workflows working. Never copy an example by hand or patch the
generated files to make a trial pass. If the config already exists, inspect
it instead of overwriting it. On failure report the failing command and
reason. Do not bypass dependency integrity checks.

A named example covers the jobs the CLI lists. A generic draft covers build
and lint. For a custom migration, compare the draft to the current workflows
before switching. When delegation is authorized, use inexpensive readers such
as Luna or Haiku in parallel. Have one check build outputs and prerequisites
and one check test globs, commands and credential names only. One writer owns
the config and validation. Suggest performance changes outside Smithers
separately. Never change product code, compiler settings or tests during setup.

## Run checks when requested

Install with `bun install --frozen-lockfile`. Use `bun run smithers-bun check`
for build and lint. With a configured test suite, run
`bun run smithers-bun affected` after edits. Add `--dry-run --explain` to
inspect test selection. Run `bun run smithers-bun ci` for all configured
checks. Reserve `ci --incremental` for trusted warm workers after comparing
fresh test results. Keep browser, secret-dependent and release jobs intact.
