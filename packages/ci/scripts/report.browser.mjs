// node --test packages/ci/scripts/report.browser.mjs
import assert from "node:assert/strict"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { build as bundle } from "esbuild"
import { chromium } from "playwright"
import { build, indexes } from "./site/build.mjs"

const pages = await build()
const endpoint = "https://bugs.smithers.sh/api/bugs"
const origin = "https://ci.smithers.sh"

test("a developer can report a problem or contact support on every guide, including the launch article", () => {
  for (const [path, html] of pages) {
    if (path === "index.html" || path === "contact.html" || path === "invite.html") continue
    for (const marker of ['id="report-issue"', 'href="/contact"', 'href="mailto:support@smithers.sh"', endpoint]) {
      assert.ok(html.includes(marker), path + " is missing " + marker)
    }
  }
  const index = indexes(pages)["llms.txt"]
  assert.ok(index.includes(endpoint))
  assert.match(index, /explicit permission/)
  for (const path of ["docs.html", "docs/getting-started/quickstart.html", "blog/launch.html"]) {
    const html = pages.get(path)
    assert.match(html, /partial run/)
    assert.match(html, /smithers-ci@\d+\.\d+\.\d+(?:-rc\.\d+)?\b/)
  }
})

// Exercise the production handler, validation, rate limiter and KV contract.
// Route every browser request locally. Never send a test report to production.
async function intake() {
  const result = await bundle({
    stdin: {
      resolveDir: fileURLToPath(new URL("../../../apps/bug-worker/", import.meta.url)),
      contents: `
        import worker from "./src/worker.ts"
        import { memoryKv } from "./tests/helpers/memoryKv.ts"
        import { memoryRateLimits } from "./tests/helpers/memoryDurableObjects.ts"
        export const store = memoryKv()
        const env = { BUGS: store, RATE_LIMITS: memoryRateLimits(store), BUG_ADMIN_TOKEN: "test" }
        export const handle = request => worker.fetch(request, env)
      `
    },
    bundle: true, write: false, format: "esm", platform: "node"
  })
  return import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64"))
}

test("readers preview the scope, submit once, get a real receipt, and retain failed drafts", async t => {
  const { handle, store } = await intake()
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH })
  t.after(() => browser.close())
  const plain = await browser.newPage({ javaScriptEnabled: false })
  await plain.route("**/*", route => route.abort())
  await plain.setContent(pages.get("docs.html"))
  await plain.locator("#report-issue summary").click()
  assert.ok(await plain.locator('#report-issue a[href="mailto:support@smithers.sh"]').isVisible())
  assert.ok(await plain.locator("#report-issue form").isHidden())
  await plain.close()
  const page = await browser.newPage({ viewport: { width: 320, height: 780 }, serviceWorkers: "block" })
  page.setDefaultTimeout(4000)
  let attempts = 0
  let send
  const path = "/docs/getting-started/quickstart"
  await page.route("**/*", async route => {
    const request = route.request()
    if (request.url() === origin + path + "?private=omit") {
      return route.fulfill({ contentType: "text/html", body: pages.get(path.slice(1) + ".html") })
    }
    if (request.url() !== endpoint) return route.abort()
    assert.equal(request.method(), "POST")
    assert.equal(request.headers().referer, undefined)
    attempts++
    const response = await send(new Request(endpoint, {
      method: "POST", headers: request.headers(), body: request.postData()
    }))
    await route.fulfill({
      status: response.status, headers: Object.fromEntries(response.headers), body: await response.text()
    })
  })
  await page.goto(origin + path + "?private=omit#dont-share")
  const events = []
  await page.exposeFunction("saved", name => events.push(name))
  await page.evaluate(() => {
    for (const name of ["open", "accepted"]) {
      window.addEventListener("smithers:report-" + name, () => window.saved(name))
    }
  })
  await page.locator("#report-issue summary").press("Enter")
  const form = page.locator("#report-issue")
  const field = form.getByRole("textbox")
  const submit = form.getByRole("button", { name: "Send report" })
  const status = form.getByRole("status")
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320)
  for (const unsafe of ["  ", "a@b.test", "https://example.com", "token=abc", "/home/test", "C:\\Users\\sample"]) {
    await field.fill(unsafe)
    await submit.click()
    assert.equal(await field.evaluate(input => input.checkValidity()), false)
  }
  assert.equal(attempts, 0)
  const summary = "Replay left out the first lint check."
  await field.fill(summary)
  for (const [code, message] of [[503, "not confirmed"], [429, "later"], [201, "not confirmed"]]) {
    send = () => Response.json({ id: "<bad receipt>" }, { status: code, headers: { "access-control-allow-origin": "*" } })
    await submit.click()
    await page.waitForFunction(word => document.querySelector("#report-issue [role=status]").textContent.includes(word), message)
    assert.equal(await field.inputValue(), summary)
  }
  assert.equal(attempts, 3)
  assert.deepEqual(events, ["open"])
  let release
  const held = new Promise(resolve => { release = resolve })
  send = async input => {
    await held
    return handle(input)
  }
  await Promise.all([page.waitForRequest(req => req.url() === endpoint), submit.press("Enter")])
  assert.ok(await submit.isDisabled())
  await form.locator("form").evaluate(node => node.requestSubmit())
  const start = performance.now()
  release()
  await page.waitForFunction(() => document.querySelector("#report-issue [role=status]").textContent.includes("Receipt"))
  const elapsed = performance.now() - start
  t.diagnostic("Local handler to visible receipt " + elapsed.toFixed(0) + " ms")
  assert.ok(elapsed < 2000)
  const id = (await status.textContent()).match(/Receipt ([0-9a-z]{26})/)[1]
  assert.equal(attempts, 4)
  assert.equal(store.dump().size, 1)
  assert.deepEqual(JSON.parse(await store.get("bug:" + id)).report, {
    summary, source: "smithers-ci-docs", reporter: "human", page: path
  })
  assert.deepEqual(events, ["open", "accepted"])
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320)
})
