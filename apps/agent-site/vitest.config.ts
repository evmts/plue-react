import { mergeConfig } from "vite"
import { defineConfig } from "vitest/config"
import site from "./vite.config.ts"

// A suite that needs a DOM asks for it with `// @vitest-environment happy-dom`; the bridge's suites need Node's own sockets.
export default mergeConfig(
  site,
  defineConfig({
    test: {
      environment: "node",
      include: ["test/**/*.test.{ts,tsx}"],
      testTimeout: 30_000,
      hookTimeout: 30_000,
      maxWorkers: 2
    }
  })
)
