import { randomUUID } from "node:crypto"
import { availableParallelism, tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import vibelang from "vibelang-vite"
import { defineConfig } from "vitest/config"

export default defineConfig({
  plugins: [vibelang({ project: "tsconfig.test.json" })],
  test: {
    globalSetup: [
      fileURLToPath(new URL("../../../repo-targets/test-utils/coverage-teardown.mjs", import.meta.url)),
      fileURLToPath(new URL("../../../repo-targets/test-utils/test-process-environment.mjs", import.meta.url))
    ],
    // The planner reads the inherited SDK from `process.env`, with no seam
    // to pass another, so each worker drops the host's selection.
    setupFiles: [fileURLToPath(new URL("test/helpers/HostSdkEnvironment.ts", import.meta.url))],
    environment: "node",
    include: ["test/**/*.test.{ts,vibe}"],
    // Execution fixtures launch real toolchains, containers, and child CLIs;
    // planner fixtures copy and fingerprint production implementation trees.
    // A four-CPU trial in November 2026 took 1,180s with two workers and
    // 661–744s with four. The containment checks now distinguish a live child from
    // one waiting for PID 1 to reap it. Cap concurrency even on large hosts
    // so toolchain and filesystem contention stays bounded.
    maxWorkers: process.platform === "linux" && availableParallelism() >= 4 ? 4 : 2,
    testTimeout: 120_000,
    hookTimeout: 120_000,
    coverage: {
      // Enabled so the thresholds below actually gate every run; without
      // this flag they were declared and never computed.
      enabled: true,
      reportOnFailure: true,
      autoAttachSubprocess: true,
      provider: "v8",
      reportsDirectory: join(tmpdir(), `flows-build-cli-coverage-${randomUUID()}`),
      include: ["src/**"],
      thresholds: {
        branches: 100,
        functions: 100,
        lines: 100,
        statements: 100
      }
    }
  }
})
