---
title: Check first-run CI coverage on TypeScript projects
status: done
area: ci
owner: Codex (ci-onboarding-eval)
updated: 2026-12-17
links: [../../../../packages/ci/evals/inventory.eval.ts, ../../../../packages/ci/evals/public-inventory.eval.ts, ../../../../packages/ci/evals/installed-replay.ts]
---

A developer inspecting a four-job workflow saw commands for every check,
including an integration test that required a credential and both checks
downstream of it. Only lint could run. Now `smithers-ci inventory` explains
the exclusions and each broken prerequisite. Agents get the same job IDs
and reasons in the optional `staticExclusions` array of `inventory --json`.
The original jobs stay visible. Machine requirements and runtime failures
can still narrow coverage. Native workspaces use their own targets.

## Reproduce from packages/ci

- Run `pnpm exec vitest run --config evals/vitest.config.ts evals/inventory.eval.ts`.
  Each cold CLI invocation has a 15-second budget, including startup.
  Both formats must leave the repository unchanged and keep credential values private.
- Run `EFFECT_FUZZ_EXECUTIONS=1000 pnpm exec vitest run test/inventory/StaticExclusions.fuzz.test.ts`
  to compare both job orders against the expected transitive exclusions.
- Run `SMITHERS_CI_PUBLIC_EVAL=1 pnpm exec vitest run --config evals/vitest.config.ts evals/public-inventory.eval.ts`.
  Each sample reads one pinned workflow and related files into memory.
  Analysis has a one-second budget per sample, excluding downloads.
  The eval never installs or executes those projects.
- On Linux with Node 26, git, bwrap, strace and the installed candidate on PATH,
  run `node --test evals/installed-replay.ts`. The generated TypeScript project
  changes one test and leaves another alone across ten commits after warm-up.
  Require a clean checkout, zero mismatches, exactly ten reused checks and a
  complete comparison including the apply check in under three minutes.

## Observations on December 17

Nine of 66 jobs in the sampled workflows cleared static analysis. The pinned
shadcn-ui/ui workflow kept all three jobs and sindresorhus/ky kept both.
Hono, Playwright, Solid and Tailwind CSS kept one job each. The selected
Angular, Vue, SvelteKit, OpenAI Node, tRPC and Zod workflows kept none.
These counts describe specific workflow files before host checks.
A changelog job alone gives no evidence about a project's tests.

The installed 1.0.0-rc.23 comparison took 32.8 seconds on the generated
Linux fixture. Normal mode took 18.1 seconds against 4.1 seconds for baseline
despite reusing half the checks. Evaluate longer checks before drawing
conclusions about time savings.

The CLI fixtures use physical temporary paths so that Git, the shell and
the in-process CLI agree even when the system's temp path is a symlink.
The workspace replay test selects the host's runner so the inventory
hands both packages to the splitter on macOS and Linux. Keeping the Linux
runner for this test on macOS had correctly filtered out its only job.

## Exact Node pins in a project directory

A workflow that selects an exact version from a checked-out `.nvmrc`
can now use a literal project path or explicitly disable the package
manager cache. The additional reader recognizes setup-node v6 and v7
and full commit references. It requires three numeric components, allows
up to eight simple directory names and limits nested pins to 128 bytes.
It excludes missing, linked, dynamic and ambiguous inputs and respects
the same fresh checkout requirement as the existing root reader.

Run `pnpm exec vitest run --config evals/vitest.config.ts evals/node-pins.eval.ts`
in packages/ci. The cold CLI must identify three eligible jobs with distinct
root and workspace versions while explaining five exclusions, leave the
checkout unchanged and finish in under 15 seconds.
