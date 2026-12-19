---
name: smithers-ci
description: Set up incremental Smithers CI in a trusted TypeScript workspace using pnpm or Bun, inspect the build plan and run affected tests after an edit. Use when the user wants Smithers CI setup, migration, or a configuration-only comparison.
---

# Set up Smithers CI

Only when a workspace actively runs Turborepo and the user wants to replace it, read the [migration reference](references/turborepo.md).

Smithers CI supports TypeScript projects only. For setup, use the project’s package manager. When the prompt names it,
go straight to its command. Otherwise check the root lockfile. Never run
setup during a read-only benchmark. Never bypass failed setup by editing generated files
or switching package managers. Report the blocker and stop.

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

In a trusted workspace with a tracked `bun.lock`, use a Smithers CI build whose
`setup --help` lists `--bun`. From a Smithers source checkout with dependencies
installed, the executable is `node "$SMITHERS/packages/ci/bin/smithers-ci.mjs"`.
The released build CLI runs the generated targets independently.

```sh
smithers-ci setup --bun --check
smithers-ci setup --bun
bun install --cwd .smithers --ignore-scripts
bun install --frozen-lockfile
bun install --cwd .smithers --frozen-lockfile --ignore-scripts
smithers-ci setup --bun --check
bun run build --plan
```

For existing jobs, add one `--workflow=FILE` per approved read-only workflow to
each setup invocation. Use the basename, for example `--workflow=checks.yml`.
The first preview exits 1 for pending edits. On exit 4, report the conflicting
file and stop for owner review. Leave it untouched. Do not suggest a manual
merge, an overwrite or a package manager switch.

Keep existing scripts until their behavior has been mapped. Review and commit the
tool lock with the declarations. Keep generated state out of version control
by ignoring the `.flows` directory at the target repository root. Use existing
jobs when present. Connect the generated setup action before the workspace
install and preserve the original conditions, permissions, platforms and check
names. Run the full gates on the review branch.
