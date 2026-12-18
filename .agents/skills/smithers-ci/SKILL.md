---
name: smithers-ci
description: Set up incremental Smithers CI in a trusted TypeScript workspace using pnpm or Bun, inspect the build plan and run affected tests after an edit. Use when the user wants Smithers CI setup or a configuration-only comparison with Turbo.
---

# Set up Smithers CI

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

Configure a Bun workspace with ordinary TypeScript declarations inside `.smithers/`:

1. Declare the runtime and package manager in `.smithers/WORKSPACE.ts`:

   ```ts
   import { Smithers as S } from "@smthrs/targets"

   const runtime = S.Runtime.Bun({ version: ">=1.4.0" })

   export const Workspace = S.Workspace("my-workspace", {
     repository: "git+https://github.com/org/repo.git",
     cache: S.Cache({ directory: ".flows" }),
     runtime,
     packageManager: S.PackageManager.BunPackages({ runtime }),
     nodeModules: S.Npm.NodeModules({ packageJson: S.file("//package.json") })
   })
   ```

2. Declare installs, builds, tests and packs in `.smithers/PACKAGE.ts` using `S.Bun`:

   ```ts
   import { Smithers as S } from "@smthrs/targets"

   const install = S.Bun.Install()
   const build = S.Bun.Build({
     script: "build",
     data: [install, S.glob("//src/**/*.ts")],
     outDirs: ["dist"]
   })
   const test = S.Bun.Test({
     data: [install, build, S.glob("//test/**/*.test.ts")]
   })

   export const Package = S.Package({ targets: { install, build, test } })
   ```

Run targets with `smthrs` (for example `smthrs check //.smithers:...` or `smthrs affected`) or `smithers-ci check`. Keep existing CI jobs required until results match.
