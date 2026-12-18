// node --test apps/ci-site/funnel.eval.mjs
// Only this isolated local workerd fixture exposes a read endpoint.
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { build } from "esbuild"
import { chromium } from "playwright"
import { build as render, writeSite } from "../../packages/ci/scripts/site/build.mjs"
import { outcomes, stages } from "./funnel.ts"
import { mountJourney } from "./journey-preview.js"

const { Miniflare } = createRequire(new URL("../sh/package.json", import.meta.url))("miniflare")
const instant = "2026-12-18T12:00:00.000Z"
const day = instant.slice(0, 10)
const script = await build({
  // Keep the browser, collector and SQLite fixture on one UTC day even in midnight CI runs.
  define: { Date: "FixtureDate" },
  banner: { js: `class FixtureDate extends Date {
    static now() { return ${Date.parse(instant)} }
    constructor(value = FixtureDate.now()) { super(value) }
  }` },
  bundle: true, write: false, format: "esm", external: ["cloudflare:*"],
  stdin: {
    resolveDir: import.meta.dirname,
    contents: `
    import { funnel, funnelSummary, journeyReport } from "./funnel.ts"
    export { FunnelStore } from "./funnel-store.ts"
    export default {
      async fetch(request, env) {
        const url = new URL(request.url)
        if (url.pathname === "/journey") {
          const reader = url.searchParams.has("readerOnly") ? { ...env, CI_VOLUNTARY_RUNS: "enabled" } : env
          try { return Response.json(await journeyReport(reader, url.searchParams.get("day") ?? "${day}")) }
          catch { return new Response(null, { status: 503 }) }
        }
        // Simulate an event already validated by the site just before midnight.
        if (url.pathname === "/delayed") {
          const store = env.FUNNEL_DB.getByName("ci-voluntary-v1")
          return Response.json(await store.participate("2026-12-17", "synthetic", "interest"))
        }
        if (url.pathname === "/api/funnel") return funnel(request, env)
        if (url.pathname === "/counts") {
          const day = url.searchParams.get("day") ?? new Date().toISOString().slice(0, 10)
          try { return Response.json(await funnelSummary(env, day)) }
          catch { return new Response(null, { status: 503 }) }
        }
        return new Response(null, { status: 404 })
      }
    }`
  }
})

async function start(t, { limit = 120, enabled = true, browser = false, preview = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "ci-funnel-"))
  if (browser) writeSite(directory, await render())
  const worker = new Miniflare({ workers: [{ config: {
    name: "ci-funnel", compatibilityDate: "2026-10-01",
    manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: script.outputFiles[0].text } } },
    ...(browser ? { assets: { directory, hasUserWorker: true } } : {}),
    env: {
      ...(preview ? { CI_VOLUNTARY_RUNS: { type: "text", value: "enabled" } } : {}),
      ...(enabled ? { FUNNEL_DB: { type: "durable-object", worker: "ci-funnel", exportName: "FunnelStore" } } : {}),
      FUNNEL_LIMIT: { type: "rate-limit", namespace: "31000", simple: { limit, period: 60 } }
    },
    exports: { FunnelStore: { type: "durable-object", storage: "sqlite" } }
  } }] })
  t.after(async () => {
    await worker.dispose()
    await rm(directory, { recursive: true, force: true })
  })
  const { origin } = await worker.ready
  const endpoint = origin + "/api/funnel"
  const post = (body, headers = {}) => fetch(endpoint, {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json", ...headers }, body
  })
  const counts = async () => (await fetch(origin + "/counts")).json()
  const report = async () => (await fetch(origin + "/journey")).json()
  return { origin, endpoint, counts, post, report }
}

test("reject unsolicited or private fields, respect browser privacy preferences and never report a failed store as zero", async t => {
  const { origin, endpoint, post, counts } = await start(t)
  const event = { visitor: crypto.randomUUID(), stage: "docs" }
  const body = JSON.stringify(event)
  assert.equal((await fetch(endpoint)).status, 405)
  assert.equal((await post(body, { Origin: "" })).status, 403)
  assert.equal((await post(body, { Origin: "https://example.com" })).status, 403)
  assert.equal((await post(body, { "Content-Type": "text/plain" })).status, 415)
  assert.equal((await post(body, { DNT: "1" })).status, 403)
  assert.equal((await post(body, { "Sec-GPC": "1" })).status, 403)
  for (const bad of ["", "not-json", "null", "[]", "{}", '{"visitor":44}', JSON.stringify({ ...event, email: "p@example.com" }),
    JSON.stringify({ ...event, visitor: "invalid" }), JSON.stringify({ ...event, stage: "paid" })]) {
    assert.equal((await post(bad)).status, 400)
  }
  assert.equal((await post("x".repeat(129))).status, 413)
  assert.equal((await counts()).visitors, 0)
  for (const day of ["invalid", "2001-01-01", "2039-02-29"]) {
    assert.equal((await fetch(origin + "/counts?day=" + day)).status, 503)
  }
  const unavailable = await start(t, { enabled: false })
  assert.equal((await unavailable.post(body)).status, 503)
  assert.equal((await fetch(unavailable.origin + "/counts")).status, 503)
  const limited = await start(t, { limit: 1 })
  assert.equal((await limited.post(body)).status, 204)
  const retry = await limited.post(body)
  assert.equal(retry.status, 429)
  assert.equal(retry.headers.get("Retry-After"), "60")
  assert.deepEqual((await limited.counts()).stages.docs, { visitors: 1, events: 1 })
})

test("seeded concurrent funnel eval counts distinct visitors, overlapping stages and repeated actions", async t => {
  const { post, counts } = await start(t, { limit: 1000 })
  const ids = Array.from({ length: 9 }, () => crypto.randomUUID())
  let seed = 1217
  const next = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % n
  }
  const passive = stages.filter(stage => !outcomes.has(stage))
  const expected = []
  const timings = []
  for (let i = 0; i < 32; i++) {
    await Promise.all(Array.from({ length: 8 }, async () => {
      const event = { visitor: ids[next(ids.length)], stage: passive[next(passive.length)] }
      const invalid = next(5) === 0
      const payload = invalid ? { ...event, stage: event.stage + "-" + next(1000) } : event
      const before = performance.now()
      const response = await post(JSON.stringify(payload))
      timings.push(performance.now() - before)
      assert.equal(response.status, invalid ? 400 : 204, JSON.stringify(payload))
      if (!invalid) expected.push(event)
    }))
  }
  const report = await counts()
  const unique = rows => new Set(rows.map(event => event.visitor)).size
  assert.equal(report.visitors, unique(expected))
  for (const name of passive) {
    const included = name === "docs" ? ["quickstart", "predictive", "benchmarks"]
      : name === "prompt_copy" ? ["benchmark_copy", "setup_copy"] : []
    const rows = expected.filter(event => event.stage === name || included.includes(event.stage))
    assert.ok(rows.length > 0, name)
    assert.deepEqual(report.stages[name], { visitors: unique(rows), events: rows.length }, name)
  }
  assert.ok(ids.every(id => !JSON.stringify(report).includes(id)))
  const p95 = timings.sort((a, b) => a - b)[Math.ceil(timings.length * 0.95) - 1]
  t.diagnostic("256 events at concurrency 8, local workerd POST p95 " + p95.toFixed(1) + "ms")
  assert.ok(p95 < 500, "local POST p95 exceeded 500 ms")
})

test("public pages omit site measurement UI, replay survey, browser storage and funnel requests", async t => {
  const { origin, endpoint, counts } = await start(t, { browser: true })
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage({ permissions: ["clipboard-read", "clipboard-write"] })
  page.setDefaultTimeout(4000)
  const requests = []
  const errors = []
  page.on("pageerror", error => errors.push(error.message))
  page.on("request", req => {
    if (req.url() === endpoint) requests.push(req)
  })
  for (const path of ["/", "/docs", "/docs/getting-started/quickstart", "/contact", "/invite"]) {
    await page.goto(origin + path)
    assert.equal(await page.locator(".measurement, .outcome").count(), 0, path)
    assert.equal(await page.getByText("Site measurement").count(), 0, path)
  }
  await page.goto(origin + "/docs/getting-started/quickstart")
  await page.getByRole("button", { name: "Copy benchmark prompt" }).click()
  await page.getByText("Copied", { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await page.locator("#prompt-benchmark").textContent())
  assert.deepEqual(await page.evaluate(() => Object.keys(localStorage)), [])
  assert.deepEqual(requests, [])
  assert.equal((await counts()).visitors, 0)
  assert.deepEqual(errors, [])
})

test("all replay outcomes require explicit consent, including concurrent retries of the same answer", async t => {
  const { post, counts } = await start(t)
  const outcomesFor = async stage => {
    const visitor = crypto.randomUUID()
    const submit = (value, voluntary) => post(JSON.stringify({ visitor, stage: value, voluntary }))
    assert.equal((await submit(stage)).status, 400)
    assert.equal((await submit(stage, false)).status, 400)
    const retries = await Promise.all([submit(stage, true), submit(stage, true)])
    assert.deepEqual(retries.map(r => r.status), [204, 204])
    assert.equal((await submit(stage === "blocked" ? "partial" : "blocked", true)).status, 409)
  }
  await Promise.all([...outcomes].map(outcomesFor))
  const report = await counts()
  for (const stage of outcomes) assert.deepEqual(report.stages[stage], { visitors: 1, events: 1 })
})

test("isolated opt-in report deduplicates overlapping paths and distinguishes missing results", async t => {
  const ids = Array.from({ length: 4 }, () => crypto.randomUUID())
  const payload = (i, stage, extra) => JSON.stringify({ visitor: ids[i], day, stage, consent: true, ...extra })
  const off = await start(t)
  assert.equal((await off.post(payload(0, "interest"))).status, 400)
  const window = { observedAt: instant, day, partial: true, collectionCoverage: "unknown" }
  assert.deepEqual(await off.report(), { status: "disabled", ...window })
  assert.deepEqual(await (await fetch(off.origin + "/journey?readerOnly")).json(), { status: "no-data", ...window })
  const { post, report, counts } = await start(t, { preview: true })
  assert.deepEqual(await report(), { status: "no-data", ...window })
  for (const extra of [{ consent: false }, { consent: undefined }, { day: "2000-01-01" }, { repo: "x" }]) {
    assert.equal((await post(payload(0, "interest", extra))).status, 400)
  }
  assert.equal((await post(payload(0, "interest"), { "Sec-GPC": "1" })).status, 403)
  assert.equal((await post(payload(0, "interest"), { DNT: "1" })).status, 403)
  assert.equal((await post(payload(0, "local_success"))).status, 409)
  assert.deepEqual(await report(), { status: "no-data", ...window })
  const record = async (i, ...stages) => {
    for (const stage of stages) assert.equal((await post(payload(i, stage))).status, 204)
  }
  await Promise.all([
    record(0, "interest", "copy", "local_start", "local_success", "waitlist_click", "waitlist_submit", "waitlist_receipt"),
    record(1, "interest", "copy", "waitlist_click"),
    record(2, "interest", "local_start", "waitlist_submit"),
    record(3, "interest", "local_blocked")
  ])
  await Promise.all([record(0, "local_success"), record(0, "local_success", "waitlist_receipt")])
  assert.equal((await post(payload(0, "local_blocked"))).status, 409)
  const summary = await report()
  assert.equal(summary.status, "observed")
  assert.equal(summary.observedAt, instant)
  assert.equal(summary.partial, true)
  assert.equal(summary.collectionCoverage, "unknown")
  assert.equal(summary.counts.interest, 4)
  assert.equal(summary.counts.local_success, 1)
  assert.equal(summary.counts.successAndReceipt, 1)
  assert.deepEqual(summary.coverage, { allVisitors: null, reportedResultsPerStart: 0.5, resultsWithoutStart: 1 })
  assert.deepEqual(summary.missing, {
    interestWithoutCopy: 2, copyWithoutStart: 1, startWithoutResult: 1,
    successWithoutReceipt: 0, clickWithoutSubmit: 1, submitWithoutReceipt: 1
  })
  assert.doesNotMatch(JSON.stringify(summary), /[a-f0-9]{8}-|[a-f0-9]{64}/)
  assert.equal((await counts()).visitors, 0)
})

test("late delivery preserves the validated day and reports respect the retention boundary", async t => {
  const { origin } = await start(t, { preview: true })
  const read = date => fetch(origin + "/journey?day=" + date)
  assert.equal(await (await fetch(origin + "/delayed")).json(), true)
  const yesterday = await (await read("2026-12-17")).json()
  assert.equal(yesterday.status, "observed")
  assert.equal(yesterday.partial, false)
  assert.equal(yesterday.counts.interest, 1)
  assert.equal(yesterday.coverage.reportedResultsPerStart, null)
  assert.equal((await (await read(day)).json()).status, "no-data")
  assert.equal((await (await read("2026-11-18")).json()).status, "no-data")
  assert.equal((await read("2026-11-17")).status, 503)
  const missing = await start(t, { enabled: false, preview: true })
  assert.equal((await fetch(missing.origin + "/journey")).status, 503)
})

test("local preview shares only after consent and stops across navigation", async t => {
  const { origin, endpoint, report } = await start(t, { browser: true, preview: true })
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage({ permissions: ["clipboard-write"] })
  page.setDefaultTimeout(6000)
  await page.clock.setFixedTime(new Date(instant))
  const events = []
  page.on("request", req => {
    if (req.url() === endpoint) events.push(req)
  })
  const open = async path => {
    await page.goto(origin + path)
    await page.evaluate(mountJourney, await page.evaluateHandle(() => document.body.appendChild(document.createElement("aside"))))
  }
  const click = name => page.getByRole("button", { name, exact: true }).click()
  const share = async action => {
    const response = page.waitForResponse(endpoint)
    await action()
    assert.equal((await response).status(), 204)
  }
  await open("/docs/getting-started/quickstart")
  await click("Copy benchmark prompt")
  await page.getByText("Copied", { exact: true }).waitFor()
  assert.deepEqual(events, [])
  assert.equal(await page.evaluate(() => sessionStorage.length), 0)
  await share(() => click("Start sharing"))
  await share(() => click("Copy benchmark prompt"))
  assert.equal((await report()).counts.local_success, 0)
  await share(() => click("I started a local run"))
  await share(() => click("My local run succeeded"))
  await open("/pricing")
  // Navigation may detach the old document before Playwright can see the
  // keepalive response. Verify delivery against the store on the next page.
  await page.locator('a[href="/invite"]').first().click()
  await page.waitForURL(origin + "/invite")
  await open("/invite")
  assert.equal((await report()).counts.waitlist_click, 1)
  assert.equal((await report()).counts.waitlist_receipt, 0)
  // Synthetic UI notifications only. Never fill or submit the invitation form.
  await share(() => page.evaluate(() => window.dispatchEvent(new Event("smithers:invite_submit"))))
  await share(() => page.evaluate(() => window.dispatchEvent(new Event("smithers:invite_receipt"))))
  assert.equal((await report()).counts.successAndReceipt, 1)
  await click("Stop sharing")
  await open("/")
  await page.evaluate(() => window.dispatchEvent(new Event("smithers:prompt_copy")))
  assert.equal(await page.evaluate(() => sessionStorage.length + localStorage.length), 0)
  assert.deepEqual(events.map(req => req.postDataJSON().stage),
    ["interest", "copy", "local_start", "local_success", "waitlist_click", "waitlist_submit", "waitlist_receipt"])
  for (const req of events) {
    assert.deepEqual(Object.keys(req.postDataJSON()).sort(), ["consent", "day", "stage", "visitor"])
    assert.ok(!req.headers().referer)
  }
})
