import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { join } from "node:path"
import test from "node:test"
import { Effect } from "effect"
import { build } from "esbuild"
import { chromium } from "playwright"
import { deployment } from "./alchemy.run.ts"

// Use the same workerd runtime as the main site tests.
const { Miniflare } = createRequire(new URL("../sh/package.json", import.meta.url))("miniflare")
const site = Effect.runSync(deployment)
const limit = site.env.INQUIRY_LIMIT
const bundle = await build({
  entryPoints: [join(import.meta.dirname, site.main)], bundle: true, write: false, format: "esm", external: ["cloudflare:*"]
})

async function start(t, storage = true) {
  const worker = new Miniflare({ workers: [{ config: {
    name: site.name, compatibilityDate: "2026-10-01", // Pinned workerd predates the hosted compatibility date.
    manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    assets: { directory: join(import.meta.dirname, site.assets.directory), hasUserWorker: true },
    env: {
      ...(storage ? { INQUIRIES: { type: "kv", id: "test-inquiries" } } : {}),
      FUNNEL_DB: { type: "durable-object", worker: site.name, exportName: "FunnelStore" },
      FUNNEL_LIMIT: { type: "rate-limit", namespace: site.env.FUNNEL_LIMIT.namespaceId, simple: site.env.FUNNEL_LIMIT.simple },
      INQUIRY_LIMIT: { type: "rate-limit", namespace: limit.namespaceId, simple: limit.simple }
    },
    exports: { FunnelStore: { type: "durable-object", storage: "sqlite" } }
  } }] })
  t.after(() => worker.dispose())
  const { origin } = await worker.ready
  return { worker, origin, endpoint: origin + "/api/inquiries" }
}

const fields = { name: "Alex Li", email: "alex+ci@example.com", message: "Cut our build time in half." }

test("submit both services from the landing page, with and without scripts", async t => {
  const { worker, origin } = await start(t)
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH })
  t.after(() => browser.close())
  const inbox = await worker.getKVNamespace("INQUIRIES")
  for (const [service, width] of [["consulting", 1280], ["embedded", 320]]) {
    const page = await browser.newPage({ javaScriptEnabled: width > 320, viewport: { width, height: 850 } })
    page.setDefaultTimeout(4000)
    await page.goto(origin)
    await page.getByRole("link", { name: "Work with us" }).click()
    assert.equal(page.url(), origin + "/contact")
    const form = page.locator(".inquiry form")
    const send = form.getByRole("button")
    await send.click()
    assert.equal(await form.evaluate(el => el.checkValidity()), false)
    await form.locator('[value="' + service + '"]').check()
    for (const [key, value] of Object.entries(fields)) await form.locator('[name="' + key + '"]').fill(value)
    if (width > 320) {
      await form.getByLabel("Name").fill("  ")
      await send.click()
      assert.equal(await form.getByLabel("Name").evaluate(el => el.validity.customError), true)
      await form.getByLabel("Name").fill(fields.name)
      await page.context().setOffline(true)
      await send.click()
      await page.getByText(/couldn’t confirm/).waitFor()
      assert.equal(await form.getByLabel("Work email").inputValue(), fields.email)
      await page.context().setOffline(false)
    }
    await send.focus()
    await page.keyboard.press("Enter")
    await page.getByText(/Thanks for reaching out/).waitFor()
    assert.equal(await form.isVisible(), false)
    if (width > 320) assert.equal(await page.locator(".confirmation:focus").count(), 1)
    await page.close()
  }
  const { keys } = await inbox.list()
  assert.equal(keys.length, 2)
  const services = []
  for (const { name, expiration } of keys) {
    assert.match(name, /^inquiry:[0-9a-f]{64}$/)
    assert.ok(Math.abs(expiration - Date.now() / 1000 - 90 * 86400) < 60)
    const { service, receivedAt, ...stored } = await inbox.get(name, "json")
    assert.ok(Number.isFinite(Date.parse(receivedAt)))
    assert.deepEqual(stored, fields)
    services.push(service)
  }
  assert.deepEqual(services.sort(), ["consulting", "embedded"])
})

const valid = { ...fields, service: "consulting", submissionId: crypto.randomUUID() }
const post = (url, overrides = {}, headers = {}) => fetch(url, {
  method: "POST", body: new URLSearchParams({ ...valid, ...overrides }), headers: { Accept: "application/json", ...headers }
})

test("the write-only endpoint validates, deduplicates retries and throttles submissions", async t => {
  const { worker, endpoint } = await start(t)
  const inbox = await worker.getKVNamespace("INQUIRIES")
  assert.equal((await fetch(endpoint)).status, 405)
  assert.equal((await post(endpoint, {}, { Origin: "https://example.com" })).status, 403)
  assert.equal((await post(endpoint, {}, { "Content-Type": "text/plain" })).status, 415)
  assert.equal((await post(endpoint, { message: "a".repeat(25000) })).status, 413)
  for (const invalid of [{ name: " " }, { service: "jobs" }, { email: "me@" }, { message: " " },
    { message: "x".repeat(2001) }, { submissionId: "bad" }]) {
    assert.equal((await post(endpoint, invalid)).status, 400)
  }
  assert.equal((await inbox.list()).keys.length, 0)
  for (let i = 0; i < limit.simple.limit; i++) {
    const response = await post(endpoint, { ignored: "discard" })
    assert.equal(response.status, 201)
    assert.deepEqual(await response.json(), { received: true })
  }
  const limited = await post(endpoint)
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get("Retry-After"), "60")
  const { keys } = await inbox.list()
  assert.equal(keys.length, 1)
  assert.equal((await inbox.get(keys[0].name, "json")).ignored, undefined)
  assert.equal((await fetch(endpoint + "/" + keys[0].name)).status, 404)
})

test("missing storage never returns a receipt", async t => {
  const { endpoint } = await start(t, false)
  const response = await post(endpoint)
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { received: false })
})

test("the deployed worker keeps the analytics and private inquiry stores separate", async t => {
  const { worker, origin } = await start(t)
  assert.notEqual(site.env.FUNNEL_LIMIT.namespaceId, limit.namespaceId)
  const endpoint = origin + "/api/funnel"
  const response = await fetch(endpoint, {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ visitor: crypto.randomUUID(), stage: "docs" })
  })
  assert.equal(response.status, 204)
  assert.equal((await fetch(endpoint)).status, 405)
  assert.equal((await (await worker.getKVNamespace("INQUIRIES")).list()).keys.length, 0)
})
