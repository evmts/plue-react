import vibelang from "vibelang-vite"
import { defineConfig } from "vitest/config"

// Run the tool guide in both suites. Only this config includes the opt-in live model eval.
export default defineConfig({
  plugins: [vibelang({ project: "tsconfig.test.json" })],
  test: {
    environment: "node",
    include: ["evals/**/*.eval.{ts,vibe}", "test/typescript-tools.test.ts"],
    coverage: { enabled: false },
    disableConsoleIntercept: true
  }
})
