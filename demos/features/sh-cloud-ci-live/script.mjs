import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { createServer } from "node:http"
import { extname, join, resolve } from "node:path"

const CONTENT_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2"
}

const buildProgressiveCiRun = (tick) => {
  if (tick <= 1) {
    return {
      id: "run-wave2-4091",
      title: "smthrs ci //...",
      status: "running",
      durationMs: 1420,
      revision: 1,
      results: [
        { label: "core:build", status: "hit", durationMs: 6, savedMs: 4200 },
        { label: "ci:lint", status: "hit", durationMs: 4, savedMs: 1850 },
        { label: "ci:typecheck", needs: ["core:build"], status: "running", durationMs: 740 },
        { label: "sh:build", needs: ["core:build"], status: "waiting" },
        { label: "ci:test", needs: ["core:build", "ci:typecheck"], status: "waiting" }
      ]
    }
  }
  if (tick === 2) {
    return {
      id: "run-wave2-4091",
      title: "smthrs ci //...",
      status: "running",
      durationMs: 2450,
      revision: 2,
      results: [
        { label: "core:build", status: "hit", durationMs: 6, savedMs: 4200 },
        { label: "ci:lint", status: "hit", durationMs: 4, savedMs: 1850 },
        { label: "ci:typecheck", needs: ["core:build"], status: "hit", durationMs: 5, savedMs: 3120 },
        { label: "sh:build", needs: ["core:build"], status: "running", durationMs: 410 },
        { label: "ci:test", needs: ["core:build", "ci:typecheck"], status: "running", durationMs: 620 }
      ]
    }
  }
  if (tick === 3) {
    return {
      id: "run-wave2-4091",
      title: "smthrs ci //...",
      status: "running",
      durationMs: 3310,
      revision: 3,
      results: [
        { label: "core:build", status: "hit", durationMs: 6, savedMs: 4200 },
        { label: "ci:lint", status: "hit", durationMs: 4, savedMs: 1850 },
        { label: "ci:typecheck", needs: ["core:build"], status: "hit", durationMs: 5, savedMs: 3120 },
        { label: "sh:build", needs: ["core:build"], status: "ran", durationMs: 552 },
        { label: "ci:test", needs: ["core:build", "ci:typecheck"], status: "running", durationMs: 1090 }
      ]
    }
  }
  return {
    id: "run-wave2-4091",
    title: "smthrs ci //...",
    status: "passed",
    durationMs: 3890,
    revision: 4,
    results: [
      { label: "core:build", status: "hit", durationMs: 6, savedMs: 4200 },
      { label: "ci:lint", status: "hit", durationMs: 4, savedMs: 1850 },
      { label: "ci:typecheck", needs: ["core:build"], status: "hit", durationMs: 5, savedMs: 3120 },
      { label: "sh:build", needs: ["core:build"], status: "ran", durationMs: 552 },
      { label: "ci:test", needs: ["core:build", "ci:typecheck"], status: "ran", durationMs: 1240 }
    ]
  }
}

const ensureShBuilt = (repoRoot) => {
  const shDir = resolve(repoRoot, "apps/sh")
  const distDir = join(shDir, "dist")
  if (!existsSync(join(distDir, "ci.html")) || !existsSync(join(distDir, "pricing.html"))) {
    execFileSync("pnpm", ["--filter", "@smthrs/sh", "build"], {
      cwd: repoRoot,
      stdio: "inherit"
    })
  }
  return distDir
}

const startShPreviewServer = async (distDir) => {
  let ciPollCount = 0
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const pathname = url.pathname

    if (pathname === "/api/ci/run") {
      ciPollCount += 1
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
      res.end(JSON.stringify(buildProgressiveCiRun(ciPollCount)))
      return
    }
    if (pathname === "/api/session") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
      res.end(JSON.stringify({ authenticated: false, user: null }))
      return
    }

    const fileRel = pathname === "/"
      ? "index.html"
      : pathname === "/pricing"
      ? "pricing.html"
      : pathname === "/ci"
      ? "ci.html"
      : pathname.replace(/^\/+/, "")
    const candidate = resolve(distDir, fileRel)
    if (!candidate.startsWith(distDir) || !existsSync(candidate)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
      res.end("Not Found")
      return
    }
    const contentType = CONTENT_TYPES[extname(candidate)] ?? "application/octet-stream"
    res.writeHead(200, { "Content-Type": contentType })
    res.end(readFileSync(candidate))
  })

  await new Promise((resolveReady, rejectReady) => {
    server.once("error", rejectReady)
    server.listen(0, "127.0.0.1", () => resolveReady())
  })
  const address = server.address()
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind ephemeral loopback port for apps/sh UI demo")
  }
  return { server, baseUrl: `http://127.0.0.1:${address.port}` }
}

/**
 * Drives the real built `apps/sh` UI (landing, interactive `/pricing` estimator,
 * and live `/ci` DAG viewer) for the Playwright UI recorder adapter.
 */
export const runUiDemo = async ({ page, repoRoot }) => {
  const distDir = ensureShBuilt(repoRoot)
  const { server, baseUrl } = await startShPreviewServer(distDir)

  try {
    // Beat 1: smithers.sh landing page
    await page.goto(`${baseUrl}/`, { waitUntil: "networkidle" })
    await page.waitForTimeout(3200)
    await page.evaluate(() => window.scrollBy({ top: 320, behavior: "smooth" }))
    await page.waitForTimeout(2600)
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }))
    await page.waitForTimeout(1600)

    // Beat 2: Interactive /pricing per-second calculator
    await page.goto(`${baseUrl}/pricing`, { waitUntil: "networkidle" })
    await page.waitForTimeout(1800)
    const slider = page.getByRole("slider", { name: "Stop after", exact: true })
    await slider.focus()
    for (let i = 0; i < 4; i++) {
      await slider.press("ArrowLeft")
      await page.waitForTimeout(320)
    }
    await page.waitForTimeout(1200)
    await page.getByRole("radio", { name: /60 min/ }).check()
    await page.waitForTimeout(1400)
    for (let i = 0; i < 8; i++) {
      await slider.press("ArrowRight")
      await page.waitForTimeout(260)
    }
    await page.waitForTimeout(1800)

    // Beat 3: Live /ci DAG streaming cache hits + execution
    await page.goto(`${baseUrl}/ci?sandboxId=sb-wave2&requestId=req-wave2`, { waitUntil: "networkidle" })
    await page.waitForTimeout(5400)

    // Beat 4: Inspect cached node and freshly executed test node
    await page.locator("button.ci-check[title='core:build']").click()
    await page.waitForTimeout(2600)
    await page.locator("button.ci-check[title='ci:test']").click()
    await page.waitForTimeout(3200)
    await page.locator("button.ci-check[title='sh:build']").click()
    await page.waitForTimeout(2600)
  } finally {
    await new Promise((done) => server.close(() => done()))
  }
}
