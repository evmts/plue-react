---
name: smithers-ci
description: Set up incremental Smithers CI in a trusted TypeScript workspace using pnpm or Bun, inspect the build plan and run affected tests after an edit. Use when the user wants Smithers CI setup or a configuration-only comparison with Turbo.
---

# Set up Smithers CI

Smithers CI supports TypeScript projects only. For setup, use the project’s package manager. When the prompt names it,
go straight to its command. Otherwise check the root lockfile. Never run
setup during a read-only benchmark. Never patch the output by hand or
switch package managers on failure. Report the blocker and stop.

## pnpm setup

For a trusted pnpm checkout, run this one command at the repository root
using the project's Node and pnpm versions. Report the summary and stop.
The preview recognizes WhatsABI, Effect and T3 Code by their manifests and
test settings. It adds a pinned `scripts.smithers` entry and configuration to
`package.json` (a global `smthrs` install does not include these preview
commands). It leaves the lockfile and workflows untouched.

```sh
XDG_CACHE_HOME="$PWD/node_modules/.cache" PNPM_HOME="$PWD/node_modules/.cache/smithers-pnpm" pnpm --package=https://codeload.github.com/smithersai/smithers/tar.gz/d2a65ce682cc2f0161bc7980d71cc5d937dba63f dlx smithers init --write --pin=d2a65ce682cc2f0161bc7980d71cc5d937dba63f
```

For checks after setup, run `pnpm install --frozen-lockfile`. In a temporary
Bash or zsh session for this project, define `smthrs() { pnpm run smithers "$@"; }` once, then run
`smthrs affected`. WhatsABI rebuilds ESM, CommonJS and declarations
and reruns offline Vitest cases since the last successful check. Keep the
online provider matrix uncached in CI. Effect traces changed declarations to
core and isolated Vitest files. It runs concurrent cases serially inside
each worker. You can test your first edit before committing setup.
Keep Vitest’s timeout unless the caller explicitly chooses a deadline.
For Effect comparisons, pass the same timeout to both commands.
T3 Code runs the Web unit project. Both compare local
edits against HEAD, including staged and untracked files. Use
`--base REV --dry-run` to inspect a committed change or
`smthrs check` to run the entire configured test project.
Keep other CI jobs required. Never present a project result as full CI.

## Bun setup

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

## Run Bun checks when requested

Install with `bun install --frozen-lockfile`. Use `bun run smithers-bun check`
for build and lint. With a configured test suite, run
`bun run smithers-bun affected` after edits. Add `--dry-run --explain` to
inspect test selection. Run `bun run smithers-bun ci` for all configured
checks. Reserve `ci --incremental` for trusted warm workers after comparing
fresh test results. Keep browser, secret-dependent and release jobs intact.
