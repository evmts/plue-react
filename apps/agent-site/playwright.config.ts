import { defineConfig } from "@playwright/test"
import { NO_NETWORK } from "./e2e/browser.ts"

// Real Chromium against the built site, served on this machine with the response headers the deployment gets
// (e2e/server.ts), and against the real bridge process. `BASE_URL` selects a deployed site instead; the checks that need
// to break the server are then skipped. `AGENT_SITE_BUILT=1` uses `dist/` as it is.

const remote = process.env.BASE_URL !== undefined
const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH ?? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH

export default defineConfig({
  testDir: "./e2e",
  ...(remote || process.env.AGENT_SITE_BUILT === "1" ? {} : { globalSetup: "./e2e/build.ts" }),
  forbidOnly: process.env.CI !== undefined,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  // A flaky check is a defect, so nothing is retried.
  retries: 0,
  workers: 1,
  reporter: "list",
  use: {
    viewport: { width: 1280, height: 800 },
    trace: "off",
    launchOptions: {
      ...(executablePath === undefined ? {} : { executablePath }),
      args: remote ? [] : NO_NETWORK,
    },
  },
})
