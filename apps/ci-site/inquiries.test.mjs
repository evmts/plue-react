import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "playwright"
import { site, limit, start } from "./site.fixture.mjs"

const repository = "https://github.com/smithersai/smithers"
const invalidRepositories = [
  "https://example.com/team/repo", "https://github.com.example.com/team/repo",
  "https://github.com/team", "https://github.com/team/repo/issues", "https://github.com/team/..",
  "http://github.com/team/repo", "https://user@github.com/team/repo", "https://github.com/team/repo?token=value"
]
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

test("request a Cloud invite from the homepage or launch post with and without scripts", async t => {
  const { worker, origin } = await start(t)
  const inbox = await worker.getKVNamespace("INQUIRIES")
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH })
  t.after(() => browser.close())
  for (const scripts of [true, false]) {
    const page = await browser.newPage({
      javaScriptEnabled: scripts, colorScheme: scripts ? "light" : "dark",
      viewport: { width: scripts ? 1280 : 320, height: 850 }
    })
    page.setDefaultTimeout(5000)
    const events = []
    page.on("request", req => {
      if (req.url() === origin + "/api/funnel") events.push(req.postDataJSON())
    })
    await page.goto(origin + (scripts ? "/" : "/blog/launch"))
    await page.getByRole("link", { name: /Request an invite/ }).click()
    assert.equal(page.url(), origin + "/invite")
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), page.viewportSize().width)
    const form = page.locator(".invite form")
    await form.waitFor()
    const send = form.getByRole("button")
    const email = form.getByLabel("Email")
    const repo = form.getByLabel("Public GitHub repository URL")
    assert.equal(await form.locator("textarea").count(), 0)
    assert.equal(await form.locator("[required]").count(), 2)
    await send.click()
    assert.equal(await email.evaluate(el => el.validity.valueMissing), true)
    await email.fill("invalid")
    await send.click()
    assert.equal(await email.evaluate(el => el.validity.typeMismatch), true)
    await email.fill(fields.email)
    await send.click()
    assert.equal(await repo.evaluate(el => el.validity.valueMissing), true)
    for (const url of invalidRepositories) {
      await repo.fill(url)
      assert.equal(await repo.evaluate(el => el.validity.patternMismatch), true, url)
    }
    await repo.fill(repository)
    if (scripts) {
      await page.context().setOffline(true)
      await send.click()
      await form.getByText(/couldn’t confirm/).waitFor()
      assert.equal(await email.inputValue(), fields.email)
      assert.equal((await inbox.list()).keys.length, 0)
      assert.equal(await repo.inputValue(), repository)
      await page.context().setOffline(false)
    }
    await send.press("Enter")
    await page.getByText(/Request received.*Access is not automatic/).waitFor()
    assert.equal(await form.isVisible(), false)
    if (scripts) {
      assert.equal(await page.locator(".confirmation:focus").count(), 1)
      assert.deepEqual(events.filter(e => e.stage.startsWith("invite")).map(e => e.stage),
        ["invite", "invite_start", "invite_submit", "invite_submit", "invite_receipt"])
      for (const event of events) assert.deepEqual(Object.keys(event).sort(), ["stage", "visitor"])
      assert.ok(!JSON.stringify(events).includes(fields.email))
      assert.ok(!JSON.stringify(events).includes(repository))
    } else {
      assert.equal(await page.locator("main a").getAttribute("href"), "/invite")
      assert.ok(!(await page.content()).includes(fields.email))
    }
    await page.close()
  }
  const { keys } = await inbox.list()
  assert.equal(keys.length, 2)
  for (const { name, expiration } of keys) {
    assert.match(name, /^inquiry:[0-9a-f]{64}$/)
    assert.ok(Math.abs(expiration - Date.now() / 1000 - 90 * 86400) < 60)
    const { receivedAt, ...entry } = await inbox.get(name, "json")
    assert.deepEqual(entry, { email: fields.email, repository, service: "cloud-alpha" })
    assert.ok(Number.isFinite(Date.parse(receivedAt)))
  }
})

test("private repository owners can reach both services without sharing a repository", async t => {
  const { origin } = await start(t)
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage({ javaScriptEnabled: false })
  await page.goto(origin + "/invite")
  await page.getByText(/Private repository/).getByRole("link").click()
  assert.equal(page.url(), origin + "/contact")
  assert.equal(await page.getByRole("radio", { name: /Consulting|Forward-deployed engineering/ }).count(), 2)
  assert.equal(await page.locator('input[type="url"]').count(), 0)
})

test("Cloud intake requires a GitHub URL and cannot overwrite consulting or expose requests", async t => {
  const { worker, origin, endpoint } = await start(t)
  const url = origin + "/api/invitations"
  const inbox = await worker.getKVNamespace("INQUIRIES")
  assert.equal((await fetch(url)).status, 405)
  assert.equal((await post(url, {}, { Origin: "https://example.com" })).status, 403)
  for (const invalid of [{ email: "" }, { email: "me@host" }, { email: "a".repeat(250) + "@b.com" },
    { submissionId: "bad" }]) {
    assert.equal((await post(url, { repository, ...invalid })).status, 400)
  }
  for (const value of ["", " ", fields.message, ...invalidRepositories]) {
    assert.equal((await post(url, { repository: value })).status, 400, value)
  }
  const missing = await fetch(url, { method: "POST", body: new URLSearchParams({ email: fields.email }) })
  assert.equal(missing.status, 400)
  assert.match(await missing.text(), /GitHub repository URL/)
  assert.equal((await post(endpoint, { service: "cloud-alpha" })).status, 400)
  assert.equal((await inbox.list()).keys.length, 0)
  assert.equal((await post(endpoint)).status, 201)
  for (let i = 1; i < limit.simple.limit; i++) {
    const response = await post(url, { repository: "  https://github.com/example-org/repo_1.0/  " })
    assert.equal(response.status, 201)
    assert.equal(response.headers.get("Cache-Control"), "no-store")
    assert.deepEqual(await response.json(), { received: true })
  }
  assert.equal((await post(url, { repository })).status, 429)
  const { keys } = await inbox.list()
  assert.equal(keys.length, 2)
  const entries = await Promise.all(keys.map(({ name }) => inbox.get(name, "json")))
  assert.deepEqual(entries.map(e => e.service).sort(), ["cloud-alpha", "consulting"])
  const invite = entries.find(e => e.service === "cloud-alpha")
  assert.equal(invite.repository, "https://github.com/example-org/repo_1.0/")
  assert.equal(invite.message, undefined)
  assert.equal((await fetch(url + "/" + keys[0].name)).status, 404)
})

test("Cloud intake accepts email and repository and refuses a receipt when storage is down", async t => {
  for (const storage of [true, false]) {
    const { origin } = await start(t, storage)
    const response = await fetch(origin + "/api/invitations", {
      method: "POST", body: new URLSearchParams({ email: fields.email, repository }), headers: { Accept: "application/json" }
    })
    assert.equal(response.status, storage ? 201 : 503)
    assert.deepEqual(await response.json(), { received: storage })
  }
})
