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

const { Miniflare } = createRequire(new URL("../sh/package.json", import.meta.url))("miniflare")
const script = await build({
  bundle: true, write: false, format: "esm", external: ["cloudflare:*"],
  stdin: {
    resolveDir: import.meta.dirname,
    contents: `
    import { funnel, funnelSummary } from "./funnel.ts"
    export { FunnelStore } from "./funnel-store.ts"
    export default {
      async fetch(request, env) {
        const url = new URL(request.url)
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

async function start(t, { limit = 120, enabled = true, browser = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "ci-funnel-"))
  if (browser) writeSite(directory, await render())
  const worker = new Miniflare({ workers: [{ config: {
    name: "ci-funnel", compatibilityDate: "2026-10-01",
    manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: script.outputFiles[0].text } } },
    ...(browser ? { assets: { directory, hasUserWorker: true } } : {}),
    env: {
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
  return { origin, endpoint, counts, post }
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

test("a visitor can explore, copy prompts and opt out without disclosing URLs, text or cookies", async t => {
  const { origin, endpoint, counts } = await start(t, { browser: true })
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage({ permissions: ["clipboard-read", "clipboard-write"] })
  page.setDefaultTimeout(4000)
  await page.context().addCookies([{ name: "private", value: "test", url: origin }])
  const requests = []
  const errors = []
  page.on("pageerror", error => errors.push(error.message))
  page.on("request", req => {
    if (req.url() === endpoint) requests.push(req)
  })
  const visit = async (stage, action) => {
    const seen = page.waitForResponse(r => r.url() === endpoint && r.request().postDataJSON().stage === stage)
    await action()
    assert.equal((await seen).status(), 204)
  }
  await visit("home", () => page.goto(origin + "/?private=must-stay-local#demo"))
  await visit("demo", () => page.getByRole("radio", { name: "profile.ts" }).check())
  await visit("benchmark_copy", () => page.getByRole("button", { name: "Copy Prompt", exact: true }).click())
  await visit("docs", () => page.goto(origin + "/docs"))
  await visit("quickstart", () => page.goto(origin + "/docs/getting-started/quickstart"))
  await visit("contact", () => page.goto(origin + "/contact"))
  await visit("inquiry_start", () => page.locator('[name="email"]').fill("private@example.com"))
  assert.equal((await counts()).visitors, 1)
  assert.deepEqual((await counts()).stages.docs, { visitors: 1, events: 2 })
  assert.deepEqual((await counts()).stages.prompt_copy, { visitors: 1, events: 1 })
  assert.equal((await counts()).stages.inquiry_receipt.visitors, 0)
  for (const req of requests) {
    const headers = await req.allHeaders()
    assert.equal(headers.cookie, undefined)
    assert.equal(headers.referer, undefined)
    assert.deepEqual(Object.keys(req.postDataJSON()).sort(), ["stage", "visitor"])
    assert.ok(stages.includes(req.postDataJSON().stage))
    assert.doesNotMatch(req.postData(), /private/)
  }
  await page.getByText("Site measurement", { exact: true }).click()
  const visits = page.getByLabel("Count my visits and actions")
  const returns = page.getByLabel("Count return visits within seven days")
  assert.equal(await returns.isChecked(), false)
  assert.equal(await page.evaluate(() => localStorage.getItem("ci.return-day")), null)
  await visit("return_opt_in", () => returns.check())
  const today = Math.floor(Date.now() / 86400000)
  for (const gap of [0, 1, 7, 8]) {
    // A returning browser retains its local preference. The server sees a new visitor ID.
    await page.evaluate(day => {
      localStorage.setItem("ci.return-day", String(day))
      localStorage.setItem("ci.daily", day + ":" + crypto.randomUUID())
    }, today - gap)
    const returning = gap === 1 || gap === 7
    await visit(returning ? "return_7d" : "return_opt_in", () => page.goto(origin + "/docs"))
    assert.equal(await page.evaluate(() => localStorage.getItem("ci.return-day")), String(today))
  }
  assert.equal((await counts()).stages.return_7d.visitors, 2)
  await page.getByText("Site measurement", { exact: true }).click()
  await visits.uncheck()
  assert.equal(await returns.isDisabled(), true)
  assert.deepEqual(await page.evaluate(() => Object.keys(localStorage)), ["ci.disabled"])
  const before = requests.length
  await page.goto(origin)
  await page.getByRole("button", { name: "Copy Prompt", exact: true }).click()
  await page.getByText("Copied", { exact: true }).waitFor()
  assert.equal(requests.length, before)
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

test("the quickstart shares one voluntary outcome only after confirmation, even after a failed send", async t => {
  const { origin, endpoint, counts } = await start(t, { browser: true })
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 320, height: 640 } })
  page.setDefaultTimeout(4000)
  await page.goto(origin + "/docs/getting-started/quickstart?query=private")
  const answer = page.getByLabel("Replay outcome")
  const send = page.getByRole("button", { name: "Share my answer" })
  const status = page.locator(".outcome [role=status]")
  assert.deepEqual(await answer.locator("option").evaluateAll(items => items.map(item => item.value)), ["", ...outcomes])
  await answer.selectOption("mismatch")
  assert.equal((await counts()).stages.mismatch.events, 0)
  await page.context().setOffline(true)
  await send.click()
  await status.getByText(/couldn’t confirm/).waitFor()
  assert.equal(await answer.inputValue(), "mismatch")
  await page.context().setOffline(false)
  const request = page.waitForRequest(r => r.url() === endpoint && r.postDataJSON().voluntary)
  const before = performance.now()
  await send.click()
  await status.getByText(/Thanks for sharing/).waitFor()
  const elapsed = performance.now() - before
  t.diagnostic("local voluntary feedback click to confirmation " + elapsed.toFixed(1) + "ms")
  assert.ok(elapsed < 2000, "click to visible receipt exceeded 2s on local workerd")
  const payload = (await request).postDataJSON()
  assert.deepEqual(payload, { visitor: payload.visitor, stage: "mismatch", voluntary: true })
  assert.equal(await send.isVisible(), false)
  assert.deepEqual((await counts()).stages.mismatch, { visitors: 1, events: 1 })
  await page.reload()
  await answer.selectOption("partial")
  await send.click()
  await status.getByText(/already received/).waitFor()
  assert.equal((await counts()).stages.partial.events, 0)
})

test("opening docs and copying a prompt stay responsive while measurement requests are stalled", async t => {
  const { origin, endpoint, counts } = await start(t, { browser: true })
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage({ permissions: ["clipboard-read", "clipboard-write"] })
  page.setDefaultTimeout(4000)
  // Hold real requests until after the copy, then release them to the actual worker.
  const blocked = Promise.withResolvers()
  await page.route(endpoint, async route => {
    await blocked.promise
    await route.continue()
  })
  const received = stage => page.waitForResponse(response =>
    response.url() === endpoint && response.request().postDataJSON().stage === stage)
  const delivery = Promise.all([received("quickstart"), received("benchmark_copy")])
  try {
    const start = performance.now()
    await page.goto(origin + "/docs/getting-started/quickstart")
    await page.getByRole("button", { name: "Copy benchmark prompt" }).click()
    await page.getByText("Copied", { exact: true }).waitFor()
    const elapsed = performance.now() - start
    t.diagnostic("quickstart to copy with stalled measurement " + elapsed.toFixed(1) + "ms")
    assert.ok(elapsed < 3000, "local navigation and copy exceeded 3 seconds")
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await page.locator("#prompt-benchmark").textContent())
    assert.equal((await counts()).visitors, 0)
  } finally {
    blocked.resolve()
  }
  assert.deepEqual((await delivery).map(response => response.status()), [204, 204])
  const report = await counts()
  assert.equal(report.visitors, 1)
  assert.deepEqual(report.stages.benchmark_copy, { visitors: 1, events: 1 })
})
