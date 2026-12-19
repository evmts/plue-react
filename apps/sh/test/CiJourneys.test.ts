import { chromium, expect, type Browser, type Page } from "@playwright/test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { createServer, type ViteDevServer } from "vite"
import { afterAll, afterEach, beforeAll, beforeEach, it } from "vitest"
import { digest } from "../worker/cloud/Cache.ts"
import { ciViews } from "../worker/cloud/CiView.ts"

const box = "workspace", request = "abc123"
const build = "//web:build", test = "//web:test", lint = "//:lint"
const key = (id: string) => digest(JSON.stringify([box, id]))
let browser: Browser, page: Page, server: ViteDevServer, cacheDir: string
let db: DatabaseSync, views: ReturnType<typeof ciViews>, clock: number
let errors: string[]

beforeAll(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "ci-journeys-"))
  server = await createServer({
    root: join(import.meta.dirname, ".."), configFile: false, cacheDir, logLevel: "error",
    server: { port: 0, hmr: false }, optimizeDeps: { entries: ["ci.html"] },
    plugins: [{
      name: "ci-run",
      configureServer(vite) {
        vite.middlewares.use("/api/ci/run", async (req, res) => {
          const params = new URL(req.url!, "http://localhost").searchParams
          const response = views.read(params.get("sandboxId") ?? "", params.get("requestId"))
          res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text())
        })
      },
    }],
  })
  await server.listen()
  browser = await chromium.launch()
}, 30000)

afterAll(async () => {
  await browser?.close()
  await server?.close()
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true })
})

function start(id: string) {
  db.prepare("INSERT INTO sh_ci_runs VALUES(?, ?, 90000, 60000, NULL)").run(key(id), box)
  views.start(key(id))
}

beforeEach(async () => {
  clock = 1000
  db = new DatabaseSync(":memory:")
  db.exec("CREATE TABLE sh_ci_runs(run TEXT PRIMARY KEY, box TEXT, expires INTEGER, deadline INTEGER, receipt TEXT)")
  views = ciViews({ exec(query, ...args) {
    const rows = db.prepare(query).all(...args as SQLInputValue[])
    return { toArray: () => rows }
  } }, () => clock)
  start(request)
  page = await browser.newPage({ reducedMotion: "reduce" })
  errors = []
  page.on("pageerror", error => errors.push(error.message))
})

afterEach(async () => {
  await page.close()
  db.close()
  expect(errors).toEqual([])
})

async function publish(events: unknown[], id = request, offset = 0) {
  const body = events.map(e => JSON.stringify(e) + "\n").join("")
  clock += 600
  const response = await views.upload(box, key(id), new Request("http://localhost/", {
    method: "POST", body, headers: { "content-length": String(Buffer.byteLength(body)), "x-progress-offset": String(offset) },
  }))
  expect(response.status).toBe(204)
  return Number(response.headers.get("x-progress-next-offset"))
}

function receipt(exitCode: number) {
  db.prepare("UPDATE sh_ci_runs SET receipt=? WHERE run=?").run(JSON.stringify({ exitCode, durationMs: 4321 }), key(request))
}

async function open(id?: string) {
  const url = new URL("ci.html", server.resolvedUrls!.local[0]!)
  url.searchParams.set("sandboxId", box)
  if (id) url.searchParams.set("requestId", id)
  await page.goto(url.href)
  await expect(page.getByRole("heading", { name: "Workspace checks" })).toBeVisible()
}

const button = (name: string) => page.getByRole("button", { name, exact: true })
const selected = () => page.locator(".ci-check[aria-pressed=true]")
const inspector = () => page.locator("#ci-inspector")
const check = (name: string) => page.locator(".ci-check").filter({ hasText: name })
const search = () => page.getByRole("searchbox")
const tree = () => page.locator(".ci-tree")
const details = () => page.locator(".ci-file-detail")
const indirect = () => page.getByLabel("Include dependencies")
const target = (label: string, paths: string[], dependencies: string[] = []) =>
  ({ label, dependencies, inputs: paths.map(path => ({ kind: "file", path })) })
async function load(index: unknown[]) {
  await page.locator("input[type=file]").setInputFiles({
    name: "target-index.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(index)),
  })
}
async function files(...index: unknown[]) {
  await publish([{ label: build, status: "running" }, { label: test, status: "ran" }])
  await open()
  await button("Files").click()
  await load(index)
  await expect(tree()).toBeVisible()
}

it("follows a newly dispatched run from an empty plan into its first check", async () => {
  await open()
  await expect(page.getByText("Waiting for checks…")).toBeVisible()
  await publish([{ label: test, status: "running" }])
  await expect(selected()).toContainText(test)
  await expect(page.locator(".ci-summary strong")).toHaveText("1 check")
})

it("reopens a specific older run even with a newer run on the same workspace", async () => {
  await publish([{ label: lint, status: "failed" }])
  start("next")
  await publish([{ label: build, status: "running" }], "next")
  await open(request.toUpperCase())
  await page.reload()
  await expect(selected()).toContainText(lint)
  await expect(check(build)).toHaveCount(0)
})

it("drops the old index and file selection when following the latest run", async () => {
  await files(target(build, ["one.ts"]))
  await button("one.ts").click()
  await expect(details()).toContainText("one.ts")
  start("next")
  await publish([{ label: test, status: "running" }], "next")
  await expect(selected()).toContainText(test)
  await button("Files").click()
  await expect(page.getByText(/Paths stay in this tab/)).toBeVisible()
  await expect(tree()).toHaveCount(0)
})

it("removes the graph and inspector after the viewed run expires", async () => {
  await publish([{ label: build, status: "running" }])
  await open(request)
  await check(build).click()
  clock = 90000
  await expect(page.getByRole("status")).toHaveText("No CI run yet.")
  await expect(inspector()).toHaveCount(0)
  await expect(page.locator(".ci-graph")).toHaveCount(0)
})

it("replaces provisional successes with an interrupted view after the deadline", async () => {
  await publish([{ label: lint, status: "ran" }])
  await open()
  await expect(selected()).toContainText("Ran")
  clock = 60001
  await expect(page.getByRole("status")).toHaveText("interrupted")
  await expect(page.locator(".ci-clock")).toHaveText("59.0s")
  await expect(page.getByText("No checks recorded")).toBeVisible()
})

it("shows the host verdict and timing after a provisional failure is superseded", async () => {
  await publish([{ label: test, status: "failed", reason: "Cancelled" }])
  await open()
  await expect(inspector()).toContainText("Cancelled")
  await expect(page.getByRole("status")).toHaveText("running")
  views.finish(key(request), [{ label: test, status: "ran", durationMs: 88 }])
  receipt(0)
  await expect(page.getByRole("status")).toHaveText("passed")
  await expect(page.locator(".ci-clock")).toHaveText("4.3s")
  await expect(inspector()).toContainText("88ms")
  await expect(inspector()).not.toContainText("Cancelled")
})

it("follows corrected receipt dependencies and retains a matching failure explanation", async () => {
  await publish([{ plan: [{ label: test, needs: [lint] }] }, { label: test, status: "failed", reason: "Recorded inputs changed" }])
  views.finish(key(request), [
    { label: test, status: "failed", durationMs: 600 }, { label: build, status: "ran", durationMs: 20 },
  ], [{ label: test, needs: [build] }])
  receipt(1)
  await open()
  await expect(inspector()).toContainText("Recorded inputs changed")
  await expect(page.getByRole("status")).toHaveText("failed")
  await button(build + ", Ran").click()
  await expect(selected()).toContainText(build)
})

it("automatically follows a newly failed check while another check keeps running", async () => {
  const offset = await publish([{ label: build, status: "running" }])
  await open()
  await expect(selected()).toContainText(build)
  await publish([{ label: lint, status: "failed" }], request, offset)
  await expect(selected()).toContainText(lint)
  await expect(check(build)).toContainText("Running")
})

it("leaves only unfinished blockers actionable", async () => {
  await publish([{ plan: [{ label: test, needs: [build, lint, lint, "//:fmt"] }] },
    { label: build, status: "hit" }, { label: lint, status: "running" }, { label: "//:fmt", status: "ran" }])
  await open()
  await check(test).click()
  await expect(page.locator(".ci-needs button")).toHaveCount(1)
  await button(lint + ", Running").click()
  await expect(selected()).toBeFocused()
  await expect(selected()).toContainText(lint)
})

it("turns an unresolved prerequisite name into a navigable edge when it arrives", async () => {
  const offset = await publish([{ plan: [{ label: test, needs: [build] }] }])
  await open()
  await check(test).click()
  await expect(page.locator(".ci-needs code")).toHaveText(build)
  await publish([{ label: build, status: "hit" }], request, offset)
  await button(build + ", Reused").click()
  await expect(selected()).toContainText(build)
  await expect(page.locator(".ci-wires path")).toHaveCount(1)
})

it("reorients arrow navigation after resizing without losing the pinned check", async () => {
  await publish([{ plan: [{ label: build }, { label: test, needs: [build] }] }])
  await open()
  await check(build).press("ArrowRight")
  await expect(selected()).toContainText(test)
  await page.setViewportSize({ width: 390, height: 780 })
  await expect(page.locator(".ci-vertical")).toBeVisible()
  await selected().press("ArrowUp")
  await expect(selected()).toContainText(build)
  await expect(selected()).toBeFocused()
})

it("keeps files pinned through new failures and rejoins the live run on demand", async () => {
  const offset = await publish([{ label: build, status: "running" }])
  await open()
  await button("Files").click()
  await load([target(build, ["app.ts"])])
  await button("app.ts").click()
  await publish([{ label: lint, status: "failed" }], request, offset)
  await expect(page.locator(".ci-summary")).toContainText("1 failed")
  await expect(details()).toContainText("app.ts")
  await button("Graph").click()
  await button("Follow run").click()
  await expect(selected()).toContainText(lint)
  await expect(selected()).toBeFocused()
})

it("paginates past 160 paths then restores the first page when filtering ends", async () => {
  await files(target(build, Array.from({ length: 165 }, (_, i) => "spec" + (1000 + i))))
  await expect(button("spec1164")).toHaveCount(0)
  await button("Show more").click()
  await button("spec1164").click()
  await expect(details()).toContainText("spec1164")
  await search().fill("1164")
  await expect(button("Show more")).toHaveCount(0)
  await search().clear()
  await expect(button("Show more")).toBeVisible()
  await expect(button("spec1164")).toHaveCount(0)
})

it("traces shared ownership through a diamond without repeating the common dependency", async () => {
  await files(target(build, ["shared"], [test, lint]), target(lint, [], ["//:core"]),
    target(test, [], ["//:core"]), target("//:core", ["shared"]))
  await button("shared").click()
  await indirect().check()
  const owners = details().locator(".ci-owner")
  await expect(owners).toHaveCount(2)
  await expect(owners.first()).toContainText("Declared by" + build)
  await expect(owners.last()).toContainText("Via dependency//:core")
})

it("withdraws a transitive file’s details when returning to direct inputs", async () => {
  await files(target(build, [], [lint]), target(lint, ["rules.json"]))
  await indirect().check()
  await button("rules.json").click()
  await expect(details()).toContainText(lint)
  await indirect().uncheck()
  await expect(tree()).toContainText("No file inputs declared")
  await expect(details()).not.toContainText("rules.json")
})

it("distinguishes identically named files after collapsing one branch", async () => {
  await files(target(build, ["app/lib/common.ts", "other/lib/common.ts"]))
  await tree().getByTitle("app/lib/", { exact: true }).click()
  await button("common.ts").click()
  await expect(details()).toContainText("other/lib/common.ts")
  await tree().getByTitle("app/lib/", { exact: true }).click()
  await expect(tree().getByTitle("other/lib/common.ts")).toHaveAttribute("aria-pressed", "true")
})

it("recovers from an empty search by matching a parent directory with padded text", async () => {
  await files(target(build, ["src/Feature/item.ts", "outside.ts"]))
  await search().fill("absent")
  await expect(tree()).toContainText("No matching paths")
  await search().fill("  FEATURE/  ")
  await button("item.ts").click()
  await expect(details()).toContainText("src/Feature/item.ts")
  await expect(button("outside.ts")).toHaveCount(0)
})

it("clears the previous tree when the replacement index has duplicate labels", async () => {
  await files(target(build, ["old.ts"]))
  await button("old.ts").click()
  await load([target(build, ["new.ts"]), target(build, [])])
  await expect(page.getByRole("alert")).toBeVisible()
  await expect(details()).toHaveCount(0)
  await expect(button("old.ts")).toHaveCount(0)
})

it("resets dependency and search controls when switching checks", async () => {
  await files(target(build, ["entry.ts"]), target(test, ["suite.ts"]))
  await search().fill("entry")
  await indirect().check()
  await button("entry.ts").click()
  await page.getByRole("combobox").selectOption(test)
  await expect(search()).toHaveValue("")
  await expect(indirect()).not.toBeChecked()
  await expect(button("suite.ts")).toBeVisible()
  await expect(details()).not.toContainText("entry.ts")
})

it("uses local index data for this tab only and starts fresh after reload", async () => {
  await files(target(build, ["draft.ts"]))
  await button("draft.ts").click()
  await expect(details()).toContainText("draft.ts")
  await page.reload()
  await button("Files").click()
  await expect(page.getByText(/Paths stay in this tab/)).toBeVisible()
  await expect(page.getByText("draft.ts")).toHaveCount(0)
})
