import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { chromium } from "playwright"
import { service } from "./service.mjs"
import { listen } from "./server.mjs"
import { exportStack, tree, feed } from "./output.mjs"

// Run in Smithers. A detached worktree pins the inputs and isolates all reviews and drafts.
test(
  "A reviewer can diagnose a missing input, revise it, verify and export exact bytes",
  { timeout: 180000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), "smithers-ui-"))
    const checkout = join(temp, "repo")
    const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim()
    git("worktree", "add", "--detach", "--quiet", checkout, "HEAD")
    t.after(() => {
      git("worktree", "remove", checkout)
      rmSync(temp, { recursive: true, force: true })
    })
    const app = service(checkout, new URL("../../../../.smithers/flows/factory/stack.json", import.meta.url))
    const { server, reviewUrl } = await listen(app, 0)
    const url = "http://127.0.0.1:" + server.address().port
    const browser = await chromium.launch()
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    const errors = []
    page.on("pageerror", (e) => errors.push(e.message))
    try {
      const denied = await fetch(url + "/api/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}"
      })
      assert.equal(denied.status, 403)
      await page.emulateMedia({ colorScheme: "dark" })
      await page.goto(reviewUrl)
      const click = (action) =>
        page
          .locator('[data-do="' + action + '"]')
          .first()
          .click()
      const visible = (selector) => page.locator(selector).first().waitFor({ timeout: 50000 })
      const close = () => click("close")
      await visible(".source-box")
      const appearance = page.locator(".top [data-do=theme]")
      await visible(".night .skyline .stars")
      await appearance.click()
      await page.emulateMedia({ colorScheme: "light" })
      await appearance.focus()
      await page.keyboard.press("Enter")
      await visible(".night .skyline .stars")
      assert.ok(await appearance.evaluate((el) => document.activeElement === el))
      await page.reload()
      await visible(".night .source-box")
      assert.equal(await appearance.getAttribute("aria-pressed"), "true")
      await click("theme")
      await visible(".skyline .birds")
      assert.equal(await appearance.getAttribute("aria-pressed"), "false")
      assert.equal(await page.locator("body.night").count(), 0)
      const mark = page.locator(".smith-mark img")
      await mark.evaluate((el) => el.decode())
      assert.equal(await mark.getAttribute("src"), await page.locator("link[rel=icon]").getAttribute("href"))
      const intro = page.locator(".fold-intro")
      await intro.focus()
      await page.keyboard.press("Enter")
      assert.equal(await intro.getAttribute("aria-expanded"), "false")
      assert.equal(await page.locator(".myth-intro p").isVisible(), false)
      await page.reload()
      await visible(".myth-intro.folded")
      await intro.click()
      assert.ok(await page.locator(".myth-intro p").isVisible())
      assert.equal(await page.locator(".stage-strip button").count(), 5)
      await page.locator(".stage-strip button").nth(3).click()
      assert.equal(await page.locator(".dh h2").textContent(), "Verify")
      await close()
      await click("browse:apps")
      await visible('[data-do="browse:apps%2Fmvp"]')
      await page.goBack()
      await visible(".myth-intro")
      await page.keyboard.press("t")
      await page.fill("#filename", "apps/mvp/scripts/factory/web/ui.js")
      await page.click('#findrows button:has-text("factory/web/ui.js")')
      await visible("#source-body")
      assert.match(await page.innerText("#source-body"), /function shell/)
      await click("goto:Stack")
      await click("mode:Git")
      assert.ok(await page.locator(".gitrow").count())
      await click("mode:Mythical")
      await click("change:migration")
      await click("edit")
      await page.selectOption("#spec", "collect direct")
      await page.click("#editing button.primary")
      await visible("#modal .tabs")
      await page.click("#modal [data-do=runall]")
      await visible(".buildstate.Failed")
      await page.click(".runlink")
      await visible("dialog[open] .runstats")
      assert.match(await page.innerText("#modal"), /Input mismatch/)
      await close()
      await click("change:migration")
      await page.click("#modal summary")
      await click("restore:1")
      await visible("#modal .dh:has-text('Revision 3')")
      await page.click("#modal [data-do=runall]")
      await visible(".buildstate.Passing")
      assert.equal(app.state().runs[1].state, "Failed")
      const verified = app.state().runs[0]
      assert.equal(verified.proof.actual, git("-C", checkout, "rev-parse", "HEAD^{tree}"))
      assert.equal(verified.ci.count, 8)
      assert.deepEqual(verified.proof.files[0].changes, ["quickstart", "onboarding"])
      await click("goto:Code")
      await visible(".myth-intro")
      await click("example-run")
      await visible("#modal .compare-grid")
      assert.match(await page.innerText("#modal"), /12 inputs missing/)
      await close()
      await click("goto:Files")
      await page.click(".proof summary")
      assert.ok((await page.innerText(".proof pre")).includes(verified.proof.actual))
      await click("file:registry")
      assert.match(await page.innerText("#modal"), /Smithers.file.*sync-api-docs/)
      await close()
      await click("goto:Factory")
      assert.throws(() => tree(app), /accept/)
      const { id, seal } = app.snapshot().artifacts[0]
      const noReviewSession = await fetch(url + "/api/action", {
        method: "POST",
        headers: { Origin: url, "Content-Type": "application/json" },
        body: JSON.stringify({ tag: "approve", fields: { id, seal } })
      })
      assert.equal(noReviewSession.status, 403)
      assert.equal(app.snapshot().reviews.length, 0)
      assert.equal(page.url(), url + "/?view=Factory")
      await click("mcp")
      await page.selectOption("#tool", "factory__repository")
      await click("call")
      await visible("#result:has-text('edition')")
      await close()
      for (const c of app.state().changes) {
        await click("change:" + c.id)
        await click("tab:Output")
        assert.ok((await page.innerText("#modal pre")).length > 1)
        await click("tab:Checks")
        assert.match(await page.innerText("#modal"), /Smithers CI/)
        await page.click('#modal [data-do^="approve:"]')
        await page.waitForSelector("dialog[open]", { state: "hidden" })
      }
      const first = tree(app)
      assert.equal(tree(app).tree, first.tree)
      assert.equal(git("-C", checkout, "rev-parse", "HEAD"), first.base)
      assert.equal(git("-C", checkout, "status", "--porcelain"), "")
      const out = join(temp, "result")
      const files = exportStack(app, out)
      assert.throws(() => exportStack(app, out), /EEXIST/)
      const module = await import(new URL("file://" + out + "/files/impact.mjs"))
      assert.equal(Object.values(module.byPath).flat().length, 24)
      const body = git("-C", checkout, "show", first.tree + ":factory-output/impact.mjs")
      assert.equal(body, app.snapshot().artifacts.at(-1).body.trim())
      assert.equal(files.outputs.length, 5)
      assert.equal(files.proof.files.length, 3)
      for (const { path } of files.proof.files) {
        const expected = execFileSync("git", ["-C", checkout, "show", "HEAD:" + path])
        assert.deepEqual(readFileSync(join(out, "reconstructed", path)), expected)
      }
      assert.ok(!JSON.stringify(feed(app)).includes("collect transitive"))
      await click("new")
      await click("example")
      await page.click("#editing button.primary")
      await visible("#modal .tabs")
      assert.throws(() => tree(app), /accept/)
      await close()
      await page.reload()
      await visible('[data-do="change:guide"]')
      await page.setViewportSize({ width: 390, height: 844 })
      await click("goto:Code")
      await visible(".source-box")
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
      await page.emulateMedia({ reducedMotion: "reduce" })
      await click("theme")
      await visible(".night .skyline .stars")
      assert.equal(await page.locator(".userdot svg").evaluate((el) => getComputedStyle(el).transitionDuration), "0s")
      assert.ok(
        await page.locator(".myth-intro").evaluate((el) => {
          const art = el.querySelector(".skyline").getBoundingClientRect()
          return art.top >= el.querySelector(".intro-links").getBoundingClientRect().bottom - 1
        })
      )
      await page.click(".top [data-do=fold]")
      await page.click('#modal [data-do="goto:Files"]')
      await click("file:impact")
      await visible("#modal pre")
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
      assert.deepEqual(errors, [])
    } finally {
      await browser.close()
      await new Promise((resolve) => server.close(resolve))
      await app.wait()
      app.close()
    }
  }
)
