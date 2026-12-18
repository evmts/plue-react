import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "playwright"
import { site, start } from "./site.fixture.mjs"
import { snapshot } from "./status.ts"
import { DEFAULT_CANARY_PROBES } from "../sh/src/canary/probes.ts"

const names = [
  "homepage and pinned CLI", "default npm executable", "npm preview executables", "quickstart", "contact form",
  "inquiry validation", "bug intake", "measurement", "registry scan",
  "workspace hub", "cloud API", "build cache", "session sign-in required", "billing sign-in required"
]
const checks = names.map((name, i) => ({ name, ok: 1, ms: i * 10 }))

test("every probe is required for a fresh passing result", () => {
  const now = Date.now()
  for (const at of [undefined, null, "yesterday", now + 1, now - 300_000, Number.NaN]) {
    const report = snapshot({ at, checks }, now)
    assert.equal(report.overall, "unknown")
    assert.ok(report.checks.every(({ ok, ms }) => ok === null && ms === null))
  }
  assert.equal(snapshot({ at: now - 299_999, checks }, now).overall, "passing")
  for (const row of checks) {
    const other = checks.filter(item => item !== row)
    for (const invalid of [null, ...[undefined, true, "1", 2].map(ok => ({ ...row, ok })),
      ...[null, -1, Infinity, NaN, {}, ""].map(ms => ({ ...row, ms }))]) {
      assert.equal(snapshot({ at: now, checks: [...other, invalid] }, now).overall, "unknown")
    }
    assert.equal(snapshot({ at: now, checks: [...checks, row] }, now).overall, "unknown")
    assert.equal(snapshot({ at: now, checks: [{ ...row, ok: 0 }] }, now).overall, "degraded")
  }
})

test("the status reader works without a binding and cannot write", async t => {
  const { origin } = await start(t, false)
  for (const path of ["/api/status", "/status"]) {
    const response = await fetch(origin + path)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("Cache-Control"), "no-store")
    assert.match(await response.text(), /unknown/i)
    assert.equal((await fetch(origin + path, { method: "HEAD" })).status, 200)
    assert.equal((await fetch(origin + path, { method: "PUT" })).status, 405)
  }
})

test("a reader can check CI from the guides without scripts or exposing operator data", async t => {
  assert.ok(site.env.CI_STATUS)
  const { origin, worker } = await start(t)
  const store = await worker.getKVNamespace("CI_STATUS")
  const api = () => fetch(origin + "/api/status").then(res => res.json())
  await store.put("health", "{")
  assert.equal((await api()).overall, "unknown")
  const at = Date.now()
  const privateValue = "<b>private</b>"
  const raw = [...checks.map(row => ({ ...row, detail: privateValue })), { name: privateValue, ok: 0, ms: 12 }]
  await store.put("health", JSON.stringify({ at, checks: raw, error: privateValue }))
  assert.deepEqual(await api(), { at, checks, overall: "passing" })

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage({ javaScriptEnabled: false, viewport: { width: 320, height: 840 } })
  page.setDefaultTimeout(4000)
  await page.goto(origin + "/docs/getting-started/quickstart")
  await page.getByRole("link", { name: "CI status", exact: true }).click()
  assert.equal(page.url(), origin + "/status")
  // Exercise the deployed probe contract against the actual rendered page.
  const probe = DEFAULT_CANARY_PROBES.find(p => p.id === "status:ci-html")
  assert.ok(probe?.mustContain?.length)
  const html = await (await fetch(origin + "/status")).text()
  for (const marker of probe.mustContain) assert.ok(html.includes(marker), "Missing canary marker " + marker)
  assert.equal(await page.getByRole("link", { name: "Billing support" }).getAttribute("href"), "mailto:support@smithers.sh")
  assert.match(await page.locator("main").innerText(), /don’t test payments/)
  assert.equal(await page.getByRole("rowheader").count(), checks.length)
  assert.equal(await page.getByRole("rowheader", { name: "Summary storage readable" }).count(), 1)
  assert.equal(await page.getByRole("cell", { name: "Passed" }).count(), checks.length)
  assert.doesNotMatch(await page.content(), /private/)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  raw[0].ok = 0
  await store.put("health", JSON.stringify({ at, checks: raw }))
  assert.equal((await api()).overall, "degraded")
  await page.reload()
  assert.equal(await page.getByRole("cell", { name: "Failed" }).count(), 1)
  await store.put("health", JSON.stringify({ at: at - 300_000, checks: raw }))
  assert.equal((await api()).overall, "unknown")
  await page.reload()
  assert.equal(await page.getByRole("cell", { name: "Unknown" }).count(), checks.length)
  await page.getByRole("link", { name: "Report an issue" }).click()
  assert.equal(page.url(), origin + "/docs#report-issue")
  assert.equal(await page.locator("#report-issue").count(), 1)

  await store.put("health", JSON.stringify({ at, checks }))
  const timings = []
  for (let i = 0; i < 40; i++) {
    const before = performance.now()
    const response = await fetch(origin + "/status")
    assert.match(await response.text(), /All availability checks passed/)
    timings.push(performance.now() - before)
  }
  const p95 = timings.sort((a, b) => a - b)[37]
  t.diagnostic("40 local workerd status requests, p95 " + p95.toFixed(1) + "ms")
  assert.ok(p95 < 500, "local status page p95 exceeded 500 ms")
})
