/**
 * Targets for `smithers-sh` and the Always-On 5-Minute Canary Pipeline.
 *
 * @since 1.0.0
 */
import { Smithers } from "@smthrs/targets"

const cwd = "apps/sh"

const canarySources = [
  Smithers.glob("//apps/sh/src/canary/**/*.ts"),
  Smithers.file("//apps/sh/worker/CanaryCore.ts"),
  Smithers.file("//apps/sh/worker/CanaryWorker.ts"),
  Smithers.file("//apps/sh/alchemy.canary.run.ts"),
  Smithers.file("//apps/sh/tsconfig.json"),
  Smithers.file("//apps/sh/worker/tsconfig.json"),
]

const canaryTests = [
  Smithers.file("//apps/sh/src/canary/previous-run.mjs"),
  Smithers.glob("//apps/sh/test/Canary*.test.ts"),
  Smithers.glob("//apps/sh/test/Canary*.test.mjs"),
  Smithers.file("//apps/sh/vitest.canary.config.ts"),
  Smithers.file("//apps/sh/eslint.config.js"),
]

/**
 * Run the live Always-On Canary suite on demand (`smthrs target //apps/sh:canary`).
 * Declared as `ToolRun` so confined builds without external network never execute it automatically.
 *
 * @since 1.0.0
 * @category test
 */
const canary = Smithers.ToolRun({
  command: "node",
  args: ["src/canary/cli.ts", "--json"],
  inputs: canarySources,
  cwd,
})

/**
 * Unit tests for the canary probes, SLA/timeout/content assertions, anti-flap SQLite state,
 * multi-channel alerts, Cloudflare Worker handlers, and Alchemy cron config.
 *
 * @since 1.0.0
 * @category test
 */
const canaryTest = Smithers.Vitest({
  tests: [Smithers.glob("test/Canary*.test.ts"), Smithers.glob("test/Canary*.test.mjs")],
  sources: [...canarySources, ...canaryTests, Smithers.file("//.github/workflows/canary.yml")],
  config: Smithers.file("vitest.canary.config.ts"),
  environment: "node",
  coverage: false,
  passWithNoTests: false,
  cwd,
})

/**
 * Typecheck and lint the canary runner, worker, Alchemy config, and tests.
 *
 * @since 1.0.0
 * @category build
 */
const canaryCheck = Smithers.Shell.Test({
  summary: "Typecheck and ESLint-check the apps/sh canary pipeline with zero warnings.",
  shell: "cd apps/sh && pnpm run typecheck && pnpm run lint",
  data: [...canarySources, ...canaryTests],
  timeout: "5m",
})

export const Package = Smithers.Package({
  targets: {
    canary,
    canaryTest,
    canaryCheck,
  },
})
