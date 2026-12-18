---
title: "Configure your CI as code"
description: "Write type-safe CI pipelines in TypeScript with WORKSPACE.ts and PACKAGE.ts that run identically locally and in CI."
---

Define checks in TypeScript instead of YAML. The same typed target graph runs on your laptop, in coding agents, and in CI—with exact input tracking and caching built in.

{{ci-as-code}}

## File roles

| File           | Scope           | What it declares                                                                                  |
| -------------- | --------------- | ------------------------------------------------------------------------------------------------- |
| `WORKSPACE.ts` | Repository root | Runtime (Node/Bun), package manager, cache directory, and optional remote cache endpoint.         |
| `PACKAGE.ts`   | Per package     | Typed targets (`S.Vitest`, `S.Typecheck`, `S.EsLint`, `S.TsBuild`, etc.) wired with `.provide()`. |

## Example `PACKAGE.ts`

```ts
import { Smithers as S } from "@smthrs/targets"

const pnpmInstall = S.Pnpm.Install()

const test = S.Vitest({
  tests: [S.glob("test/**/*.test.ts")],
  units: "file"
}).provide(pnpmInstall)

const types = S.Typecheck({
  srcs: [S.glob("src/**/*.ts")],
  tsconfig: S.file("tsconfig.json"),
  buildMode: false,
  incremental: false
}).provide(pnpmInstall)

export const Package = S.Package({
  targets: { pnpmInstall, test, types }
})
```

## Common commands

| Goal                             | Command                                                             |
| -------------------------------- | ------------------------------------------------------------------- |
| Preview generated CI files       | `smithers-ci setup --check`                                         |
| Run only affected targets        | `smthrs affected`                                                   |
| Run all configured checks        | `smithers-ci check`                                                 |
| Benchmark your workspace targets | [Benchmark an existing Smithers workspace](concepts/own-targets.md) |

## References

- [Full targets API reference](https://smithers.sh/docs/reference/api/targets/)
- [Supported TypeScript tools](reference/typescript-tools.md)
- [Splitting coarse jobs into finer targets](concepts/splitting.md)
