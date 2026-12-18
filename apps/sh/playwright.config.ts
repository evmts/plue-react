import { defineConfig } from "@playwright/test"
import { resolve } from "node:path"

const baseURL = process.env.BASE_URL ?? "http://127.0.0.1:4173"
const isRemote = Boolean(process.env.BASE_URL)
const distDir = resolve(import.meta.dirname, "dist")

export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  retries: 0,
  workers: 1,
  reporter: "list",
  use: {
    baseURL,
    viewport: { width: 1280, height: 800 },
    trace: "off",
  },
  ...(isRemote
    ? {}
    : {
        webServer: {
          command: `pnpm run build && PORT=4173 SMITHERS_SH_DIST=${JSON.stringify(distDir)} pnpm run dev:server --temporary`,
          env: {
            SH_PUBLIC_APPROVED_REPOSITORIES: "smithersai/smithers,e2e/virtual-mono,e2e/awaiting-setup",
            SH_REPOSITORY_PROVISIONERS: "will",
            AUTH_DEV_MODE: "true",
          },
          url: "http://127.0.0.1:4173/api/session",
          reuseExistingServer: false,
          timeout: 60_000,
        },
      }),
})
