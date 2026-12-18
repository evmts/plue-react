import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/Canary*.test.{ts,mjs}"],
    testTimeout: 30_000,
  },
})
