import { randomUUID } from "node:crypto"
import { availableParallelism, tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import vibelang from "vibelang-vite"
import { configDefaults, defineConfig } from "vitest/config"

export default defineConfig({
  plugins: [vibelang({ project: "tsconfig.test.json" })],
  test: {
    globalSetup: [
      fileURLToPath(new URL("../../../repo-targets/test-utils/coverage-teardown.mjs", import.meta.url)),
      fileURLToPath(new URL("../../../repo-targets/test-utils/test-process-environment.mjs", import.meta.url))
    ],
    include: ["test/**/*.test.{ts,vibe}"],
    exclude: [...configDefaults.exclude],
    environment: "node",
    // Suites here spawn processes and wait on the 5 s platform teardown
    // timer, so Vitest's 5 s default fails them on a loaded host. Assertions
    // include causal, count-based and elapsed-time checks. Allow scheduling
    // headroom while keeping every budget finite so a real hang still fails.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Each worker can launch multiple real subprocesses. Bound contention when
    // the Node coverage and Bun suites share a host, including smaller runners.
    maxWorkers: Math.min(4, availableParallelism()),
    coverage: {
      enabled: true,
      provider: "v8",
      // Isolate both reports and V8's .tmp scratch files by coordinator PID,
      // as plan and control do, so another run cannot clean this run's files.
      reportsDirectory: join(tmpdir(), `flows-sandbox-coverage-${randomUUID()}`),
      include: ["src/**/*.{ts,vibe}"],
      thresholds: { branches: 100, functions: 100, lines: 100, statements: 100 }
    }
  }
})
