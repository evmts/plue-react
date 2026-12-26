import { defineConfig } from "vitest/config"

// Every operation flushes to disk, which a busy machine can make slow.
export default defineConfig({ test: { include: ["test/*.test.ts"], testTimeout: 60_000 } })
