import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const allocateFreePort = () =>
  new Promise((resolvePort, rejectPort) => {
    const probe = createServer()
    probe.once("error", rejectPort)
    probe.listen(0, "127.0.0.1", () => {
      const addr = probe.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      probe.close(() => resolvePort(port))
    })
  })

const postJson = async (url, body) => {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`Debugger POST ${url} failed (${res.status}): ${text}`)
  }
  return JSON.parse(text)
}

const waitForHealth = async (url) => {
  for (let i = 0; i < 150; i++) {
    try {
      const res = await fetch(`${url}/health`)
      if (res.ok) return
    } catch {
      // still booting
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`smithers-debugger did not become healthy at ${url}`)
}

/**
 * Boots the real `apps/debugger` loopback studio, seeds `release.vibe` and
 * `audit.vibe` runs, and drives live time-travel frame & failure inspection
 * inside Playwright Chromium.
 */
export const runUiDemo = async ({ page, repoRoot }) => {
  const bin = resolve(repoRoot, "apps/debugger/bin/smithers-debugger.mjs")
  const releaseSource = readFileSync(resolve(repoRoot, "apps/debugger/examples/release.vibe"), "utf8")
  const auditSource = readFileSync(resolve(repoRoot, "apps/debugger/examples/audit.vibe"), "utf8")
  const dataDir = mkdtempSync(join(realpathSync(tmpdir()), "smithers-debugger-demo-"))
  const port = await allocateFreePort()
  const baseUrl = `http://127.0.0.1:${port}`

  const server = spawn(process.execPath, [bin, "serve", "--port", String(port), "--data", dataDir, "--ui"], {
    cwd: repoRoot,
    stdio: ["ignore", "ignore", "pipe"]
  })

  try {
    await waitForHealth(baseUrl)

    // Seed both real .vibe example workflows and run them through the real FlowEngine.
    await postJson(`${baseUrl}/script/save`, { id: "release", source: releaseSource })
    await postJson(`${baseUrl}/script/save`, { id: "audit", source: auditSource })
    await postJson(`${baseUrl}/script/run`, {
      id: "release",
      input: JSON.stringify({ target: "web" }),
      wait: true
    })
    await postJson(`${baseUrl}/script/run`, {
      id: "audit",
      input: JSON.stringify({ project: "acme/payments" }),
      wait: true
    })

    // Beat 1: Open Debugger UI and inspect completed `release` run
    await page.goto(`${baseUrl}/`, { waitUntil: "networkidle" })
    await page.locator(".side .run").first().waitFor({ timeout: 15_000 })
    await page.waitForTimeout(1800)
    await page.locator(".side .run", { hasText: "release" }).first().click()
    await page.locator(".bar .pill", { hasText: "completed" }).waitFor({ timeout: 15_000 })
    await page.waitForTimeout(5400)

    // Beat 2: Step into child flow `release/build` and inspect flaky retry attempts
    await page.keyboard.press("i")
    await page.locator(".crumb.is-selected", { hasText: "release/build" }).waitFor({ timeout: 10_000 })
    await page.waitForTimeout(3200)
    await page.keyboard.press("j")
    await page.waitForTimeout(5400)

    // Beat 3: Step back out, then open failed `audit` run
    await page.keyboard.press("Escape")
    await page.locator(".crumb.is-selected", { hasText: /^release$/ }).waitFor({ timeout: 10_000 })
    await page.waitForTimeout(1400)
    await page.locator(".side .run", { hasText: "audit" }).first().click()
    await page.locator(".bar .pill", { hasText: "failed" }).waitFor({ timeout: 15_000 })
    await page.waitForTimeout(5800)

    // Beat 4: Step into `audit/scan` to pin the failing line & attempts
    await page.keyboard.press("ArrowRight")
    await page.locator(".crumb.is-selected", { hasText: "audit/scan" }).waitFor({ timeout: 10_000 })
    await page.waitForTimeout(6800)
  } finally {
    if (server.exitCode === null) {
      server.kill("SIGTERM")
      await new Promise((done) => server.once("exit", done))
    }
    rmSync(dataDir, { recursive: true, force: true })
  }
}
