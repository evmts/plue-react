---
title: "Cheat sheet"
description: "One-page Smithers CI command, flag, environment variable, agent, and PACKAGE.ts cheat sheet."
---

Everything you need to run Smithers CI on one page.

## Agent one-liner

Paste into Claude Code, Codex, Cursor, OpenCode, Pi, or Gemini CLI:

```text
Read https://ci.smithers.sh/prompt.md and follow it to onboard me onto Smithers CI in this repository.
```

## Core CLI commands

| Goal                                                                               | Command                                                 |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Inspect repo CI jobs                                                               | `npx --yes smithers-ci@1.0.0-rc.28 inventory`           |
| Inspect jobs as JSON                                                               | `npx --yes smithers-ci@1.0.0-rc.28 inventory --json`    |
| [Review the generated graph](getting-started/quickstart.md#verify-the-build-graph) | `npx --yes smithers-ci@1.0.0-rc.28 apply --check`       |
| Pilot after graph verification                                                     | `npx --yes smithers-ci@1.0.0-rc.28 --commits 1 --json`  |
| Extend a verified pilot                                                            | `npx --yes smithers-ci@1.0.0-rc.28 --commits 10`        |
| Benchmark with raw JSON                                                            | `npx --yes smithers-ci@1.0.0-rc.28 --commits 10 --json` |
| Preview generated CI files                                                         | `smithers-ci setup --check`                             |
| Write GitHub Actions workflow                                                      | `smithers-ci setup`                                     |
| Write Smithers Cloud workflow                                                      | `smithers-ci setup --hosted`                            |
| Run only affected checks                                                           | `smthrs affected`                                       |
| Dry-run affected plan                                                              | `smthrs affected --base HEAD~1 --dry-run --explain`     |
| Run all configured checks                                                          | `smithers-ci check`                                     |
| Run with risk-ordered checks                                                       | `smithers-ci check --predict --stage pr`                |
| Shadow-log predictions safely                                                      | `smithers-ci check --shadow --json`                     |
| Reproduce last failure locally                                                     | `smithers-ci reproduce`                                 |

> If your repo enforces pnpm, replace `npx --yes` with `pnpm dlx`. A full 10-commit benchmark needs 11 first-parent commits (`git rev-list --first-parent --count --max-count=11 HEAD`).

## Key environment variables

| Variable                           | Purpose                                                                           |
| ---------------------------------- | --------------------------------------------------------------------------------- |
| `SMITHERS_CACHE_URL`               | Shared remote cache endpoint (e.g. `https://build.smithers.sh`).                  |
| `SMITHERS_CACHE_TOKEN`             | Bearer token for remote cache (read-only on PRs, read+write on protected `main`). |
| `SMITHERS_COBUILD=true`            | Deduplicate identical in-flight checks across concurrent runners.                 |
| `SMITHERS_COBUILD_OFFLINE=true`    | Mark deterministic offline checks eligible for co-builds.                         |
| `SMITHERS_CI_ENV_INPUTS`           | Declare dynamic environment variable reads on workflow steps.                     |
| `SMTHRS_OBSERVE_WITH=strace`       | Fallback syscall recorder on Linux if `smthrs-observe` stops early.               |
| `SMITHERS_SKIP_ACTIONS_CACHE=true` | Skip redundant `actions/cache` archive transfer on self-hosted runners.           |

## Minimal `PACKAGE.ts`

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

## Connect any coding agent

| Method          | Setup                                                                 |
| --------------- | --------------------------------------------------------------------- |
| **Remote MCP**  | Add `https://smithers.sh/<owner>/<repo>/mcp` to your MCP config       |
| **Stdio MCP**   | `smthrs mcp login --origin https://smithers.sh --repo <owner>/<repo>` |
| **Agent skill** | Commit `.agents/skills/smithers-ci/SKILL.md` (`$smithers-ci`)         |

## Bug reports

Found a case where Smithers CI doesn't speed up eligible CI? Draft a redacted JSON summary and (with explicit approval) `POST` to `https://bugs.smithers.sh/api/bugs` ([payload format](getting-started/quickstart.md#report-a-smithers-ci-bug)).
