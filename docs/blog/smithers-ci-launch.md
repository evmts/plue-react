---
title: "Smithers CI: CI That Optimizes Itself to Your Codebase"
description: "Compare fresh and reused TypeScript checks on ten commits, then decide which checks to keep running in your existing CI."
---

A README edit rarely changes a test result. An edit to `tsconfig.json` can change hundreds. Smithers CI records which files a check reads and can reuse a previous pass when its inputs match.

## Compare checks on your own commits

The free [local benchmark](/docs/getting-started/quickstart) runs supported checks twice in disposable copies of a trusted TypeScript repository. It leaves your workflows alone. Start with inventory, check which jobs ran and keep existing checks required. [Declare dynamic environment inputs](/docs/concepts/github-actions#declare-environment-inputs) before enabling caching.

![Smithers CI demo cycling through edits to cart.ts, profile.ts, and tsconfig.json.](/blog/media/wide.gif)

On [WhatsABI](/docs/about/benchmarks#warm-local-checks-on-whatsabi) (15 pairs across 5 PRs), a warm worker cut clean TypeScript builds and offline Vitest runs from **2,883 ms to 230 ms** (**12.56×**, verifying all 122 outputs and test verdicts; excludes startup, install, warmup, and online tests). Recording can cost more than rerunning a short check. In a separate [small test](/docs/about/benchmarks), a grep check took 0.57 seconds without caching and 4.33 seconds with caching.

![WhatsABI benchmark: 2,883 ms clean versus 230 ms warm.](/blog/media/whatsabi.png)

## Fail fast with predictive ordering

Set up [Predictive CI](/docs/predictive-ci) separately to change the order of ready checks. Smithers learns from past pull requests to schedule the riskiest ready checks first. Predictions only change order—every required check still runs.

Across 18 repositories and 565 changes (four-worker [simulation](/docs/about/benchmarks#fail-fast)), Smithers cut average time to first failure by **21.6%** (median fell from 3m 47s to 1m 49s across the 90 failing changes). The simulated outcomes, rounded to whole seconds, were 43 earlier, 32 tied and 15 later. We tuned the scheduler on this history. On Vite, a failing Windows job finished at **2:06 instead of 4:19**.

![Vite job schedule: failing Windows job finishes at 2:06 instead of 4:19.](/blog/media/schedule.png)

## Early confidence signals

In the [simulation](/docs/predictive-benchmark), the early signal arrived at a median **62% of simulated runtime**. Of 342 runs still in progress with no failures at that point, 339 passed and three failed or flaked later. Wait for every required check before merging.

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

Optimized across TypeScript, Vitest, Vite, Rspack, tsup, ESLint, Biome, Knip, dprint, Node.js, Bun, pnpm, npm, Yarn, GitHub Actions, and Docker. [Connect your coding agent](/docs/getting-started/agents) via MCP or an agent skill.

## Smithers Cloud

Smithers Cloud is an **invite-only private alpha**. We’re testing shared caches, time-limited workspaces and a live view of checks across coding agents and GitHub. You can [join the private waitlist](/invite) with your email and a public GitHub repository URL. We review each request. Joining the waitlist does not grant access.

![Smithers Cloud dependency graph showing reused, completed, running, and waiting checks.](/blog/media/cloud-run.png)

[Request an invite](/invite) or [read the Cloud guide](/docs/cloud).

## Try Smithers CI locally

Local and self-hosted CI are free. [Copy the onboarding prompt](/#benchmark) or ask your agent to read `https://ci.smithers.sh/prompt.md`.

For a local benchmark without signup, use a trusted TypeScript repository with at least 11 first-parent commits on Linux with working bubblewrap. The [quickstart](/docs/getting-started/quickstart) explains how to check coverage after one warmup commit. A zero exit code can include matching failures. Check both verdicts. For a partial run or a null `comparison`, use raw times only.

```sh
npx --yes smithers-ci@1.0.0-rc.28 --commits 10 --json
```
