---
title: "Install"
description: "What smithers build requires, how the three packages reach a workspace, and how to ignore the cache directory before the first run."
sidebar:
  order: 1
---

smithers build is three packages: `@smthrs/build`, the install flow and the host
seams; [`@smthrs/targets`](https://github.com/smithersai/smithers/tree/main/packages/smithers/build/targets), the surface your declaration files
import; and [`@smthrs/build-cli`](https://github.com/smithersai/smithers/tree/main/packages/smithers/build/build-cli), which supplies the
`smithers-build` binary.

## Requirements

- The packages declare Node.js 22.19.0 or later in `engines`. Use Node.js
  26.15.1 or later for the workspace and pnpm declarations below.
- An npm-compatible package manager. Your workspace declaration names the one
  targets run their tools through: pnpm or Bun. The install flow
  runs under either; a Bun install needs Bun 1.4.1 or newer.
- Git, for the parts of a run that read the tree. Discovery prefers
  `git ls-files`; outside a worktree it falls back to a `.gitignore` walker.

## Add the dependencies

Install matching versions of the CLI and the authoring package at the
workspace root. Both accept a shared `effect` runtime in the `^4.1.1` range.
For the currently published prerelease, use the `next` tags.

```sh
pnpm add -D -E @smthrs/build-cli@next @smthrs/targets@next effect@4.1.1 --ignore-scripts
```

The flag skips dependency install scripts for this CLI check. When building
a project, follow its policy for approving dependency scripts.

The following pins describe this source revision, which can be ahead of npm.

```json
{
  "devDependencies": {
    "@smthrs/build-cli": "1.0.0-rc.30",
    "@smthrs/targets": "1.0.0-rc.30",
    "effect": "4.1.1"
  }
}
```

Install once. The `smithers-build` bin is then on `pnpm exec` at the workspace
root:

```bash
pnpm exec smithers-build --version
```

Declaration files import the authoring surface by bare specifier:

```ts
import { Smithers as S } from "@smthrs/targets"
```

## Run the CLI

```bash
# From the workspace root.
pnpm exec smithers-build query //...
```

Or point the CLI at a workspace explicitly, from anywhere:

```bash
smithers-build query //... --workspace /path/to/workspace
```

`--workspace` defaults to the process working directory. The current directory
also decides which package a relative `:target` label resolves in. See
[Labels](../concepts/labels.md).

## Ignore the cache directory

smithers build keeps its result cache and target scratch files under a
workspace-relative directory. The workspace declaration names it:

```ts
// .smithers/WORKSPACE.ts
import { Smithers as S } from "@smthrs/targets"

const packageJson = S.file("//package.json")
const runtime = S.Runtime.Node({ version: ">=26.15.1" })
const packageManager = S.PackageManager.Pnpm({ version: "11.21.0", runtime })

export const Workspace = S.Workspace("demo", {
  repository: "git+https://example.invalid/demo.git",
  cache: S.Cache({ directory: ".flows" }),
  runtime,
  packageManager,
  nodeModules: S.Npm.NodeModules({ packageJson })
})
```

Add that directory to your `.gitignore`. It is host state: discovery drops it,
globs refuse to descend into it, and its name never reaches a content key. See
[Configuration](../workspace/configuration.md).

The ordinary target verbs accept another configured directory through
`--cache-dir`. The dedicated `smithers-build install` verb requires `.flows`,
because its declared store boundary is fixed at `.flows/store/<manager>`.

## Next

- [First build](first-build.md)
- [Workspace structure](../workspace/structure.md)
