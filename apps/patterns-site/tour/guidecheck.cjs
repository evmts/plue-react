const { chromium } = require("playwright"),
  assert = require("assert")
;(async () => {
  const b = await chromium.launch({ executablePath: process.env.TOUR_CHROMIUM })
  try {
    const p = await b.newPage({ viewport: { width: 1430, height: 950 } })
    p.setDefaultTimeout(5000)
    let issues = []
    p.on("pageerror", (e) => issues.push(e.message))
    await p.goto(require("node:url").pathToFileURL(require("path").resolve("../index.html")).href)
    await p.waitForTimeout(500)
    console.log(
      await p.evaluate(() => [
        document.querySelector("video").duration,
        document.querySelector("video").error?.message,
        document.querySelector("#count").textContent
      ])
    )
    await p.screenshot({ path: "guide.png" })
    await p.click("#mistake")
    await p.waitForTimeout(1100)
    console.log(
      "seek",
      await p.evaluate(() => [
        document.querySelector("video").currentTime,
        document.querySelector("h2").textContent
      ])
    )
    const expected = JSON.parse(require("node:fs").readFileSync("timeline.json"))
    const catalog = JSON.parse(require("node:fs").readFileSync("catalog.json"))
    assert(
      Math.abs(
        (await p.evaluate(() => document.querySelector("video").currentTime)) -
          expected.find((s) => s.key === "manual-path").start
      ) < 4
    )
    await p.click("[data-tab=features]")
    assert.equal(
      await p.locator("#rows button").count(),
      require("node:fs").readFileSync("inventory.txt", "utf8").trim().split("\n").length +
        catalog.filter((c) => c.installed).length
    )
    await p.fill("#q", "approval")
    await p.locator("#rows button").first().click()
    await p.waitForFunction(() => document.querySelector("#clip").naturalWidth > 0)
    await p.click("[data-tab=patterns]")
    assert.equal(await p.locator("#rows button").count(), catalog.length)
    await p.selectOption("#filter", "installed")
    assert.equal(await p.locator("#rows button").count(), catalog.filter((c) => c.installed).length)
    await p.fill("#q", "quorum")
    await p.locator("#rows button").first().click()
    await p.waitForFunction(() => document.querySelector("#clip").naturalWidth > 0)
    await p.locator("#tools button").click()
    await p.waitForTimeout(550)
    console.log(await p.innerText("h2"), await p.evaluate(() => document.querySelector("video").currentTime))
    await p.setViewportSize({ width: 390, height: 820 })
    await p.click("[data-tab=tour]")
    await p.evaluate(() => window.scrollTo(0, 0))
    await p.screenshot({ path: "guide-mobile.png" })
    assert(await p.evaluate(() => document.documentElement.scrollWidth <= 390))
    assert.deepEqual(issues, [])
    console.log("Guide OK")
  } finally {
    await b.close()
  }
})()
