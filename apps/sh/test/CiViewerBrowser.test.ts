import { chromium, expect as browserExpect } from "@playwright/test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { createServer } from "vite"
import { expect, it } from "vitest"
import { digest } from "../worker/cloud/Cache.ts"
import { ciViews } from "../worker/cloud/CiView.ts"

it("follows the live SQLite projection and lets the keyboard inspect a blocked check", async () => {
  const db = new DatabaseSync(":memory:")
  const box = "cloud-test"
  const requestId = crypto.randomUUID()
  const id = digest(JSON.stringify([box, requestId]))
  db.exec("CREATE TABLE sh_ci_runs(run TEXT PRIMARY KEY, box TEXT, expires INTEGER, deadline INTEGER, receipt TEXT)")
  db.prepare("INSERT INTO sh_ci_runs VALUES(?, ?, 60000, 60000, NULL)").run(id, box)
  let now = 1000
  const views = ciViews({ exec(query, ...args) {
    const rows = db.prepare(query).all(...args as SQLInputValue[])
    return { toArray: () => rows }
  } }, () => now)
  const events: unknown[] = []
  const publish = async (...rows: unknown[]) => {
    now += 1000
    events.push(...rows)
    const body = events.map(row => JSON.stringify(row)).join("\n") + "\n"
    const response = await views.upload(box, id, new Request("http://localhost/", {
      method: "POST", headers: { "content-length": String(Buffer.byteLength(body)) }, body,
    }))
    expect(response.status).toBe(204)
  }
  const cacheDir = await mkdtemp(join(tmpdir(), "sh-ci-view-"))
  const vite = await createServer({
    configFile: false, cacheDir, root: join(import.meta.dirname, ".."), logLevel: "error",
    server: { port: 0, hmr: false },
    plugins: [{
      name: "ci-projection",
      configureServer(server) {
        server.middlewares.use("/api/ci/run", async (req, res) => {
          const params = new URL(req.url!, "http://localhost").searchParams
          const result = views.read(params.get("sandboxId") ?? "", params.get("requestId"))
          res.writeHead(result.status, Object.fromEntries(result.headers)).end(await result.text())
        })
      },
    }],
  })
  const browser = await chromium.launch()
  try {
    await vite.listen()
    const url = vite.resolvedUrls!.local[0]!
    const page = await browser.newPage({ reducedMotion: "reduce" })
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.message))
    await page.goto(url + "ci/?sandboxId=" + box + "&requestId=" + requestId)
    await browserExpect(page.getByRole("status")).toContainText("No CI run yet")
    views.start(id)
    const schema = "//:schema", build = "//web:build", test = "//web:test"
    await publish(
      { plan: [{ label: schema }, { label: build, needs: [schema] }] },
      { label: schema, status: "hit", durationMs: 6 },
      { label: build, status: "running" },
    )
    const selected = page.locator(".ci-check[aria-pressed=true]")
    await browserExpect(selected).toContainText(build)
    await browserExpect(page.locator(".ci-summary")).not.toContainText("previous work")
    await selected.press("Home")
    await browserExpect(selected).toContainText(schema)
    await publish(
      { plan: [{ label: test, needs: [build] }] },
      { label: build, status: "failed", durationMs: 900 },
      { label: test, status: "skipped", reason: "Upstream check failed" },
    )
    await browserExpect(page.locator(".ci-check")).toHaveCount(3)
    await browserExpect(page.locator(".ci-wires path")).toHaveCount(2)
    await browserExpect(selected).toContainText(schema)
    await page.keyboard.press("End")
    await browserExpect(selected).toContainText(test)
    await browserExpect(page.locator("#ci-inspector")).toContainText("Blocked by")
    await page.keyboard.press("Escape")
    await browserExpect(selected).toContainText(build)
    const files = page.getByRole("button", { name: "Files", exact: true })
    const search = page.getByRole("searchbox", { name: "Find a file or folder" })
    await files.click()
    const picker = page.locator("input[type=file]")
    const load = (text: string) => picker.setInputFiles({
      name: "target-index.json", mimeType: "application/json", buffer: Buffer.from(text),
    })
    await browserExpect(search).toHaveAttribute("data-slot", "input")
    await load("broken")
    await browserExpect(page.getByRole("alert")).toContainText("valid target-index.json")
    await load(JSON.stringify([
      { label: schema, inputs: [{ kind: "file", path: "schema/cart.json" }], dependencies: [] },
      { label: build, inputs: [{ kind: "glob", pattern: "src/**/*.ts", exclude: ["src/gen/**"] }], dependencies: [schema] },
    ]))
    await page.getByRole("button", { name: "*.ts", exact: true }).click()
    await browserExpect(page.locator(".ci-file-detail")).toContainText("Excludes src/gen/**")
    await page.getByLabel("Include dependencies").check()
    await search.fill("CART")
    await page.getByText("cart.json", { exact: true }).click()
    await browserExpect(page.locator(".ci-file-detail")).toContainText("Via dependency")
    await browserExpect(page.locator(".ci-owner")).toContainText(schema)
    await page.getByRole("combobox").selectOption(test)
    await browserExpect(page.locator(".ci-tree")).toContainText("Check missing")
    await page.getByRole("button", { name: "Graph", exact: true }).click()
    await browserExpect(selected).toContainText(test)
    await page.goto(url + "test/ci/?at=7")
    await browserExpect(page.locator(".ci-example")).toHaveText("Example")
    await browserExpect(page.locator(".ci-summary")).toContainText("55.1s of previous work reused")
    await page.emulateMedia({ colorScheme: "dark" })
    await page.setViewportSize({ width: 360, height: 800 })
    await browserExpect(page.locator(".ci-vertical .ci-check")).toHaveCount(7)
    expect(await page.locator(".ci-stage").evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true)
    await page.locator(".ci-needs button").first().click()
    await browserExpect(selected).toContainText("web:build")
    await files.click()
    await page.getByRole("combobox").selectOption("web:test")
    await page.getByRole("button", { name: "cart.test.tsx", exact: true }).click()
    await browserExpect(page.locator(".ci-file-detail")).toContainText("test/web/cart.test.tsx")
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360)
    expect(errors).toEqual([])
  } finally {
    await browser.close()
    await vite.close()
    db.close()
    await rm(cacheDir, { recursive: true, force: true })
  }
})
