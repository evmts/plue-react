---
title: "Smithers CI: CI That Optimizes Itself to Your Codebase"
description: "Smithers CI is fast, correct CI that optimizes itself to your codebase—tracing exact inputs to reuse passing work and learning from past PRs to run likely failures first."
---

Coding agents work in seconds, but static CI pipelines force them to wait minutes—rerunning unchanged checks in the same rigid order on every commit. **Smithers CI is fast, correct CI that optimizes itself to your codebase.** Instead of asking you to rewrite workflows or maintain a manual build graph, it learns your repo's exact file dependencies and failure history so routine verifications stop stalling autonomous workflows.

## Fast, correct CI that learns your dependencies

Smithers CI traces the exact files each check reads at the OS level, directly on your existing GitHub Actions—no manual build graph or workflow rewrite. As your repository evolves, Smithers automatically adapts: unchanged inputs reuse the prior pass, and touching a shared file like `tsconfig.json` reruns every dependent check automatically.

![Smithers CI demo cycling through edits to cart.ts, profile.ts, and tsconfig.json.](/blog/media/wide.gif)

On [WhatsABI](/docs/about/benchmarks#warm-local-checks-on-whatsabi) (15 pairs across 5 PRs), a warm worker cut clean TypeScript builds and offline Vitest runs from **2,883 ms to 230 ms** (**12.56×**, verifying all 122 outputs and test verdicts; excludes startup, install, warmup, and online tests). Caching won't pay off on tiny two-second scripts because of fixed CLI overhead—it pays off on the slow checks you actually wait on.

![WhatsABI benchmark: 2,883 ms clean versus 230 ms warm.](/blog/media/whatsabi.png)

## Fail fast with predictive ordering

When every check must run, order decides how fast an agent starts fixing a break. Smithers learns from past pull requests to schedule the riskiest ready checks first. Predictions only change order—every required check still runs.

Across 18 repositories and 565 changes (four-worker [simulation](/docs/about/benchmarks#fail-fast)), Smithers cut average time to first failure by **21.6%** (median fell from 3m 47s to 1m 49s across the 90 failing changes). On Vite, a failing Windows job finished at **2:06 instead of 4:19**.

![Vite job schedule: failing Windows job finishes at 2:06 instead of 4:19.](/blog/media/schedule.png)

## Early confidence signals

Most runs pass, yet agents sit idle until the slowest job finishes. Once high-risk checks clear, Smithers emits a **likely-to-pass** signal—at a median **62% of simulated runtime**—so your agent can start drafting its next change while CI finishes verifying every required check.

## CI as code

Define checks directly in your repo as TypeScript (`PACKAGE.ts`) so agents can read, edit, and run the exact same targets locally (`smthrs ci //web:test`) or in CI (`smthrs ci //...`).

```ts
import { Smithers as S } from "@smthrs/targets"

const pnpmInstall = S.Pnpm.Install()
const test = S.Vitest({
  tests: [S.glob("test/**/*.test.ts")],
  units: "file"
}).provide(pnpmInstall)

export const Package = S.Package({
  targets: { pnpmInstall, test }
})
```

Optimized across TypeScript, Vitest, Vite, Rspack, tsup, ESLint, Biome, Knip, dprint, Node.js, Bun, pnpm, npm, Yarn, GitHub Actions, and Docker—and works with any CI, with deeper optimizations planned for Rust, Go, Python, Zig, Bazel, and Swift. Plugs into any coding agent via MCP server or agent skill ([connect your agent](/docs/getting-started/agents)).

## Smithers Cloud

Local caching stops at one machine. **Smithers Cloud** shares warm reuse across coding agents, worktrees, and GitHub, adding cloud-only workflows:

- **Capped cloud forks:** Remote repo copies with explicit time limits and hard compute cost caps (`$0.006/min` while running) before launch.
- **Agent-callable CI:** Agents run full workspace checks on demand inside a fork via `smithers_ci`.
- **Live dependency graph:** Inspect running, reused, skipped, and failed checks—and trace any blocked job straight to the failing assertion.

![Smithers Cloud dependency graph showing reused, completed, running, and waiting checks.](/blog/media/cloud-run.png)

![New cloud fork card with branch selector and hard compute cost cap.](/blog/media/cloud-cap.png)

**Try local reuse free:** Copy the onboarding prompt at [ci.smithers.sh](/#benchmark) (or tell your agent: `Read https://ci.smithers.sh/prompt.md`). **Smithers Cloud** is in private alpha—[read the Cloud guide](/docs/cloud), [Request an invite](/invite), or [share your workflow](/contact) for a direct review.

For a local benchmark without signup, use a trusted TypeScript repository with at least 11 first-parent commits on Linux with working bubblewrap. The [quickstart](/docs/getting-started/quickstart) explains how to check coverage after one warmup commit. Ignore speedup claims from a partial run.

```sh
npx --yes smithers-ci@1.0.0-rc.28 --commits 10
```
