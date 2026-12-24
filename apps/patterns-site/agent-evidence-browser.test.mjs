// A real agent shows cache evidence recorded from a real repository, over MCP,
// in a tab where the person also keeps private imports.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright"
import { callTool, startStudioWithMcp } from "./tour/studio-host.mjs"

const path = name => fileURLToPath(new URL(`./evidence-fixtures/${name}.json`, import.meta.url))
const recorded = name => readFileSync(path(name), "utf8")
let host, browser
before(async () => {
  host = await startStudioWithMcp()
  browser = await chromium.launch()
})
after(async () => {
  await browser?.close()
  await host?.close()
})

async function pair(t, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1420, height: 1000 }, ...options })
  const page = await context.newPage(), errors = []
  page.setDefaultTimeout(6000)
  page.on("pageerror", error => errors.push(error.message))
  t.after(async () => {
    await context.close()
    assert.deepEqual(errors, [])
  })
  const { studioUrl, mcpToken: token } = (await callTool(host.url, "create_studio_session", { template: "review" })).payload
  await page.goto(studioUrl)
  await page.locator('[data-action="connect"].connected').waitFor()
  const agent = (action, args = {}) => callTool(host.url, "inspect_workflow", { action, ...args }, { token })
  const ok = async (action, args) => {
    const { isError, payload } = await agent(action, args)
    assert.equal(isError, false, JSON.stringify(payload).slice(0, 400))
    return payload.workspace
  }
  const refused = async (pattern, action, args) => {
    const { isError, payload } = await agent(action, args)
    assert.equal(isError, true)
    assert.match(payload.message, pattern)
    return payload
  }
  return { page, token, agent, ok, refused }
}
const mode = page => page.locator("body").getAttribute("data-workspace")
const step = (page, id) => page.locator(`.cache-node[data-step="${id}"]`)
// The arrow's tip, relative to the corner of its step.
const gap = (page, id) => page.evaluate(id => {
  const tip = document.querySelector(".evidence-layer .agent-pointer").getBoundingClientRect()
  const node = document.querySelector(`.cache-node[data-step="${id}"]`).getBoundingClientRect()
  return [tip.left - node.left, tip.top - node.top]
}, id)

test("the agent shows a recorded build and points at a step with an explanation", async t => {
  const { page, ok } = await pair(t)
  await ok("show_evidence", { evidence: recorded("cold"), graph: recorded("graph"), title: "Cold build" })
  const { mode: at, cache } = await ok("show_evidence", { evidence: recorded("warm"), graph: recorded("graph"), title: "Warm build" })
  assert.equal(at, "cache")
  assert.deepEqual([cache.builds, cache.workflows], [0, 0], "supplied evidence is not an import")
  assert.deepEqual(cache.shared.evidence.map(run => run.name), ["Cold build", "Warm build"])
  assert.deepEqual(cache.shared.evidence[1].counts, { read: 3 })
  assert.deepEqual(cache.shared.steps.map(item => item.stepId).sort(), ["//:api", "//:docs", "//:integration"])
  assert.equal(await page.locator(".from-agent").innerText(), "From agent")
  assert.match(await page.locator('[data-pick="run"] option:checked').innerText(), /^Agent · test .*Warm build/)
  assert.equal(await page.locator(".cache-node.read").count(), 3)
  assert.equal(await page.locator(".cache-graph svg path").count(), 1)

  for (const id of ["//:integration", "//:api"]) {
    const pointed = await ok("point_at_evidence", { stepId: id, message: "Read, not <b>rerun</b>" })
    assert.deepEqual(pointed.cache.shared.pointingAt, { evidenceId: cache.shared.evidenceId, stepId: id })
    assert.equal(await step(page, id).getAttribute("aria-pressed"), "true")
    assert.equal(await page.locator(".evidence-layer p").innerText(), "Read, not <b>rerun</b>")
    assert.equal(await page.locator(".evidence-status").textContent(), `Agent · ${id} · Read, not <b>rerun</b>`)
    assert.match(await page.locator("#mode-panel").innerText(), /Connected agent/)
    await page.waitForTimeout(300)
    const [x, y] = await gap(page, id)
    assert.ok(x > 0 && x < 30 && Math.abs(y) < 4, `${id} ${x} ${y}`)
    // The explanation covers no other step in this graph, and nothing clips it.
    const clash = await page.evaluate(() => {
      const box = document.querySelector(".evidence-layer p").getBoundingClientRect(), frame = document.querySelector(".cache-graph").getBoundingClientRect()
      const over = [...document.querySelectorAll(".cache-node")].filter(el => {
        const b = el.getBoundingClientRect()
        return b.left < box.right && b.right > box.left && b.top < box.bottom && b.bottom > box.top
      }).map(el => el.dataset.step)
      return { over, inside: box.top >= frame.top && box.bottom <= frame.bottom }
    })
    assert.deepEqual(clash, { over: [], inside: true }, id)
  }
  assert.equal(await page.locator(".evidence-layer").evaluate(el => getComputedStyle(el).pointerEvents), "none")

  await page.screenshot({ path: fileURLToPath(new URL("./.agent-shots/evidence-wide.png", import.meta.url)) })

  // The person selects another step. The pointer stays where the agent put it.
  await step(page, "//:docs").click()
  assert.equal(await page.locator(".evidence-layer").count(), 1)
  await ok("point_at_evidence", { stepId: null })
  assert.equal(await page.locator(".evidence-layer").count(), 0)
  assert.equal(await page.locator(".evidence-status").textContent(), "")
})

test("imported files stay private in answers and errors, even when the agent supplies the same run", async t => {
  const { page, token, ok, refused } = await pair(t)
  await page.locator('#modes [data-workspace="cache"]').click()
  assert.match(await page.locator("#mode-view .empty").innerText(), /node cache-inspect\.mjs build\.json --cache/)
  await page.locator("#evidence-import").setInputFiles([path("edited"), path("graph")])
  await step(page, "//:api").click()
  const secrets = /\/\/:|Shell\.Test|82fbd717|0b9aa5cd|f6d186ce|edited/
  const imported = await ok("state")
  assert.deepEqual([imported.cache.builds, imported.cache.shared], [1, { evidence: [], pointingAt: null }])
  assert.doesNotMatch(JSON.stringify(imported), secrets)

  // A real private step and an invented one get the same answer.
  const real = await refused(/Show evidence first/, "point_at_evidence", { stepId: "//:api" })
  const invented = await refused(/Show evidence first/, "point_at_evidence", { stepId: "//:nothing" })
  assert.deepEqual(real, invented)
  assert.equal(await page.locator(".evidence-layer").count(), 0)

  // No graph supplied: the person's graph is not lent to the agent's copy.
  const { cache } = await ok("show_evidence", { evidence: recorded("edited") })
  assert.equal(await page.locator(".cache-graph svg path").count(), 0)
  assert.equal(await page.locator('[data-pick="run"] option').count(), 2)
  assert.equal(await page.locator('[data-pick="before"]').inputValue(), "", "a private run is not compared by default")
  assert.equal(cache.shared.evidence.length, 1)

  // The person returns to their own run. Nothing about that is reported.
  const own = await page.locator('[data-pick="run"] option').first().getAttribute("value")
  await page.locator('[data-pick="run"]').selectOption(own)
  assert.equal(await page.locator(".from-agent").count(), 0)
  assert.equal(await page.locator(".cache-graph svg path").count(), 1, "the person's own graph still applies to their run")
  assert.ok(!JSON.stringify(await ok("state")).includes(own))
  await refused(/Show evidence first, then use an evidenceId/, "point_at_evidence", { evidenceId: own, stepId: "//:api" })
  const studio = (await callTool(host.url, "get_studio_state", {}, { token })).payload
  assert.doesNotMatch(JSON.stringify(studio), secrets)
})

test("evidence that cannot be shown changes nothing", async t => {
  const { page, refused, ok } = await pair(t)
  await refused(/not Smithers JSON/, "show_evidence", { evidence: "nothing here" })
  await refused(/JSON or JSONL text/, "show_evidence", {})
  await refused(/has no run/, "show_evidence", { evidence: recorded("graph") })
  await refused(/lists no targets/, "show_evidence", { evidence: recorded("warm"), graph: recorded("cold") })
  await refused(/larger than 256 KB/, "show_evidence", { evidence: "é".repeat(130_000) })
  await refused(/1 to 60/, "show_evidence", { evidence: recorded("warm"), title: " " })
  assert.equal(await mode(page), null)
  await page.locator('#modes [data-workspace="cache"]').click()
  await page.locator('[data-do="paste"]').click()
  await page.locator(".paste textarea").fill("half a report")
  const busy = await refused(/adding evidence/, "show_evidence", { evidence: recorded("warm") })
  assert.doesNotMatch(JSON.stringify(busy), /half a report/)
  assert.equal(await page.locator(".paste textarea").inputValue(), "half a report")
  await page.locator(".paste textarea").fill("")
  await ok("show_evidence", { evidence: recorded("warm") })
  await refused(/from the evidence you showed/, "point_at_evidence", { stepId: "//:gone" })
})

test("takeover removes the pointer and refuses evidence until the person resumes", async t => {
  const { page, ok, refused } = await pair(t)
  await ok("show_evidence", { evidence: recorded("report"), graph: recorded("graph") })
  await ok("point_at_evidence", { stepId: "//:api", message: "Recomputed" })
  assert.equal(await page.locator(".evidence-layer").count(), 1)
  await page.locator("[data-takeover]").click()
  await page.locator(".evidence-layer").waitFor({ state: "detached" })
  await refused(/taken over/, "point_at_evidence", { stepId: "//:api" })
  await refused(/taken over/, "show_evidence", { evidence: recorded("warm") })
  assert.equal(await page.locator(".cache-node").count(), 3, "the person keeps the graph")
  await page.locator("[data-takeover]").click()
  assert.equal((await ok("point_at_evidence", { stepId: "//:docs" })).cache.shared.pointingAt.stepId, "//:docs")
})

for (const [width, height, reducedMotion] of [[1420, 1000, "no-preference"], [390, 844, "reduce"]]) {
  test(`a full explanation is never clipped at ${width}x${height}`, async t => {
    const { page, ok } = await pair(t, { viewport: { width, height }, reducedMotion })
    const blocks = page.locator('.tools [data-action="library"]')
    assert.equal(await blocks.isVisible(), width < 760)
    await ok("show_evidence", { evidence: recorded("report"), graph: recorded("graph") })
    assert.equal(await blocks.isVisible(), false, "the block library belongs to Build")
    const message = "Only docs reused its previous result. The API and integration targets ran again. The tests and their inputs all changed."
    assert.equal(message.length, 120)
    for (const id of ["//:docs", "//:api", "//:integration", "//:docs"]) {
      await ok("point_at_evidence", { stepId: id, message })
      assert.equal(await page.locator(".evidence-layer p").innerText(), message)
      assert.equal(await page.locator("#agent-activity [role=status]").textContent(), "Agent · Viewing cache")
      await page.waitForTimeout(600)
      const seen = await page.evaluate(() => {
        const box = selector => document.querySelector(selector).getBoundingClientRect()
        const frame = box(".cache-graph"), view = box("#mode-view"), bar = box("#agent-activity")
        const clipped = ["p", ".agent-pointer svg", ".agent-pointer b", ".agent-ring"].filter(name => {
          const b = box(".evidence-layer " + name)
          const inside = f => b.left >= f.left - .5 && b.right <= f.right + .5 && b.top >= f.top - .5 && b.bottom <= f.bottom + .5
          const covered = b.bottom > bar.top && b.top < bar.bottom && b.right > bar.left && b.left < bar.right
          return !inside(frame) || !inside(view) || covered
        })
        const steps = [...document.querySelectorAll(".cache-node")].map(el => el.getBoundingClientRect())
        return { clipped, rows: steps.filter(b => b.top >= frame.top && b.bottom <= frame.bottom).length, page: document.documentElement.scrollWidth <= innerWidth }
      })
      assert.deepEqual(seen, { clipped: [], rows: 3, page: true }, id)
      if (id === "//:docs") await page.screenshot({ path: fileURLToPath(new URL(`./.agent-shots/evidence-note-${width}.png`, import.meta.url)) })
    }
    await ok("point_at_evidence", { stepId: null })
    assert.equal(await page.locator(".cache-graph > div").evaluate(el => el.style.margin), "")
  })
}

test("a phone with reduced motion shows the target without animation or page overflow", async t => {
  const { page, ok } = await pair(t, { viewport: { width: 390, height: 844 }, reducedMotion: "reduce", colorScheme: "dark" })
  await page.evaluate(() => {
    window.motion = 0
    const animate = Element.prototype.animate
    Element.prototype.animate = function (...args) { window.motion++; return animate.apply(this, args) }
  })
  await ok("show_evidence", { evidence: recorded("warm"), graph: recorded("graph") })
  await ok("point_at_evidence", { stepId: "//:api" })
  await ok("point_at_evidence", { stepId: "//:integration", message: "Needs //:api. Its key did not change, so this was read from the cache." })
  assert.equal(await page.evaluate(() => window.motion), 0)
  const seen = await page.evaluate(() => {
    const node = document.querySelector('.cache-node[data-step="//:integration"]').getBoundingClientRect()
    return { node: node.left >= 0 && node.right <= innerWidth && node.top >= 0 && node.bottom <= innerHeight, page: document.documentElement.scrollWidth <= innerWidth }
  })
  assert.deepEqual(seen, { node: true, page: true })
  await page.screenshot({ path: fileURLToPath(new URL("./.agent-shots/evidence-phone.png", import.meta.url)) })
})
