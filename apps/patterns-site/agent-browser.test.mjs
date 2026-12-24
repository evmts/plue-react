// A real agent session over MCP and a real person in Chromium, sharing one canvas.
import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { callTool, mcpCall, startStudioWithMcp } from "./tour/studio-host.mjs"

let host, browser
before(async () => {
  host = await startStudioWithMcp()
  browser = await chromium.launch()
})
after(async () => {
  await browser?.close()
  await host?.close()
})

async function pair(t, { template = "review", ...options } = {}) {
  const context = await browser.newContext({ viewport: { width: 1420, height: 1000 }, ...options })
  const page = await context.newPage()
  const errors = []
  page.setDefaultTimeout(6000)
  page.on("pageerror", e => errors.push(e.message))
  t.after(async () => {
    await context.close()
    assert.deepEqual(errors, [])
  })
  const { studioUrl, mcpToken: token } = (await callTool(host.url, "create_studio_session", { template })).payload
  await page.goto(studioUrl)
  await page.locator('[data-action="connect"].connected').waitFor()
  const agent = async (name, args = {}) => callTool(host.url, name, args, { token })
  const ok = async (name, args) => {
    const { isError, payload } = await agent(name, args)
    assert.equal(isError, false, JSON.stringify(payload).slice(0, 400))
    return payload
  }
  return { page, context, agent, ok, control: args => ok("ui_control", args), read: () => ok("get_studio_state"), token }
}
const camera = page => page.locator("#world").evaluate(el => el.style.transform)
const card = page => page.locator("#agent-card")

test("the agent points at one block, several blocks or a route without taking the camera or selection", async t => {
  const { page, control, agent, read } = await pair(t)
  await page.locator('[data-node="1"]').click()
  const start = await read(), view = await camera(page)
  const pointed = await control({ action: "point_at", nodeIndex: 2, message: "This decides the path" })
  assert.equal(pointed.ui.agent.pointingAt, 2)
  assert.equal(pointed.selectedNodeIndex, 1)
  assert.deepEqual(pointed.flow, start.flow)
  assert.equal(await camera(page), view)
  assert.match(await page.locator("#agent-activity [role=status]").textContent(), /Issues found\? · This decides the path/)
  assert.equal(await page.locator(".agent-pointer").count(), 1)
  // The arrow's tip touches its block at any zoom, and nothing in the layer takes a click.
  for (const scale of [.4, 1.3]) {
    await control({ action: "zoom", mode: "set", scale })
    await page.waitForTimeout(300)
    const gap = await page.evaluate(() => {
      const tip = document.querySelector(".agent-pointer").getBoundingClientRect()
      const block = document.querySelector('[data-node="2"]').getBoundingClientRect()
      return [tip.left - block.left, tip.top - block.top]
    })
    assert.ok(gap[0] >= 0 && gap[0] < 30 && Math.abs(gap[1]) < 4, String(gap))
  }
  assert.equal(await page.locator("#agent-layer").evaluate(el => getComputedStyle(el).pointerEvents), "none")

  const ids = start.nodes.map(n => n.blockId)
  const several = await control({ action: "point_at", blockIds: [ids[3], ids[4]] })
  assert.equal(several.ui.agent.pointingAt, 3)
  assert.equal(await page.locator(".agent-ring").count(), 2)
  await control({ action: "point_at", sourceNodeIndex: 1, nodeIndex: 3 })
  assert.equal(await page.locator(".agent-route").count(), 1)
  assert.match((await agent("ui_control", { action: "point_at", blockIds: ["b999"] })).payload.message, /no longer in this flow/)
  await control({ action: "point_at", nodeIndex: null })
  assert.equal(await page.locator("#agent-layer > *").count(), 0)
})

test("agent edits animate, number each change and keep block IDs through undo", async t => {
  const { page, ok, control, read } = await pair(t)
  const ids = (await read()).nodes.map(n => n.blockId)
  // Record the motion as it starts. It lasts under 280 ms.
  await page.evaluate(() => {
    window.motion = []
    const animate = Element.prototype.animate
    Element.prototype.animate = function (frames, options) {
      window.motion.push({ css: String(this.className), id: this.id, duration: options.duration, frames: JSON.stringify(frames) })
      return animate.call(this, frames, options)
    }
  })
  const added = await ok("add_block", { kind: "agent", name: "Security review", afterNodeIndex: 1 })
  assert.equal(added.ui.agent.lastChange.summary, "Added Security review")
  assert.deepEqual(added.nodes.map(n => n.blockId).filter(id => ids.includes(id)), ids)
  assert.match(await page.locator(".agent-badge").innerText(), /1\s*\+\s*Added/)
  assert.match(await page.locator("#agent-activity [role=status]").textContent(), /Added Security review/)
  assert.equal(await page.locator(".agent-pointer").count(), 1)
  const motion = await page.evaluate(() => window.motion)
  assert.ok(motion.some(m => m.css.includes("node") && /translate/.test(m.frames)), "surviving blocks glide")
  assert.ok(motion.some(m => m.css.includes("node") && /opacity/.test(m.frames)), "the new block fades in")
  assert.ok(motion.every(m => m.duration <= 280))

  await ok("update_block", { nodeIndex: 2, text: "Check secrets" })
  assert.match(await page.locator(".agent-badge").innerText(), /Updated/)
  const moved = await ok("move_block", { nodeIndex: 2, afterNodeIndex: 0 })
  assert.equal(moved.ui.agent.lastChange.summary, "Moved Security review")
  await ok("delete_block", { nodeIndex: 1 })
  assert.match(await page.locator(".agent-badge.removed.gap").innerText(), /Removed/)
  await page.locator(".agent-leaving").waitFor({ state: "detached" })
  assert.equal((await control({ action: "undo" })).ui.agent.lastChange.summary, "Added Security review")
  assert.deepEqual((await control({ action: "undo" })).nodes.map(n => n.blockId).filter(id => ids.includes(id)), ids)

  // The person's own edit retires the agent's marks.
  assert.ok(await page.locator(".agent-badge").count() > 0)
  await page.locator('[data-node="1"]').click()
  await page.locator("#inspector [data-field=name]").fill("Mine")
  assert.equal(await page.locator(".agent-badge").count(), 0)
})

test("the person points with the crosshair and Shift+click, and the agent reads exact IDs, revision and note", async t => {
  const { page, context, read, ok, agent } = await pair(t)
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const start = await read()
  const flow = JSON.stringify(start.flow)
  await page.locator('[data-node="2"]').click()
  await page.locator("#agent-point").click()
  await page.locator('[data-node="1"]').click()
  await page.locator('[data-node="3"]').click({ modifiers: ["Shift"] })
  assert.equal((await read()).selectedNodeIndex, 2, "pointing keeps the selection")
  assert.equal(await page.locator(".agent-asked").count(), 2)
  // Choosing blocks shares nothing.
  assert.equal((await read()).ui.agent.request, undefined)
  await page.locator("[data-ask-note]").fill("Can these share a rubric?")
  await page.locator('[data-slot="1"]').click()
  assert.equal(await page.locator("[data-ask-note]").inputValue(), "Can these share a rubric?")
  await page.getByRole("button", { name: "Ask about 3 places" }).waitFor()
  await page.locator('[data-ask="drop"]').last().click()
  await page.getByRole("button", { name: "Ask about 2 blocks" }).click()
  await card(page).getByText("Ready for your agent to read").waitFor()
  await page.locator('[data-ask="copy"]').click()
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  assert.ok(copied.includes(start.nodes[1].blockId) && copied.includes("share a rubric"))

  // An export reads the flow without showing the agent this request.
  await ok("export_skill", {})
  await card(page).getByText("Ready for your agent to read").waitFor()
  const { request } = (await read()).ui.agent
  assert.equal(request.note, "Can these share a rubric?")
  assert.equal(request.revision, start.revision)
  assert.equal(request.current, true)
  assert.deepEqual(request.targets.map(x => [x.blockId, x.nodeIndex, x.name]), [1, 3].map(i => [start.nodes[i].blockId, i, start.nodes[i].name]))
  await card(page).getByText("Your agent read this").waitFor()
  assert.equal(JSON.stringify((await read()).flow), flow)

  // IDs follow their blocks after an edit. A deleted block is reported, not rebound by name.
  await ok("add_block", { kind: "agent", name: "Triage", afterNodeIndex: 0 })
  const shifted = (await read()).ui.agent.request
  assert.equal(shifted.current, false)
  assert.deepEqual(shifted.targets.map(x => x.nodeIndex), [2, 4])
  await ok("delete_block", { nodeIndex: 2 })
  await ok("add_block", { kind: "agent", name: "Review changes", afterNodeIndex: 1 })
  assert.equal((await read()).ui.agent.request.targets[0].removed, true)
  assert.equal((await agent("ui_control", { action: "point_at", blockIds: [start.nodes[1].blockId] })).isError, true)
})

test("pointing works from the keyboard, and Escape restores the canvas and focus", async t => {
  const { page, read } = await pair(t)
  await page.locator("#agent-point").focus()
  await page.keyboard.press("Enter")
  await page.locator('[data-node="2"]').focus()
  await page.keyboard.press("Enter")
  await page.getByRole("button", { name: "Ask about 1 block", exact: true }).waitFor()
  await page.keyboard.press("Escape")
  assert.equal(await card(page).isVisible(), false)
  assert.equal(await page.evaluate(() => document.activeElement.id), "agent-point")
  assert.equal((await read()).ui.agent.request, undefined)
  await page.locator('[data-node="2"]').focus()
  await page.keyboard.press("Enter")
  await page.locator('#inspector [data-action="ask-agent"]').click()
  await page.locator("[data-ask-note]").fill("Why two paths?")
  await page.keyboard.press("Enter")
  await card(page).getByText("Ready for your agent to read").waitFor()
  assert.equal((await read()).ui.agent.request.targets[0].nodeIndex, 2)
})

test("a Shift+click selection becomes a request, and an agent's component never stores block IDs", async t => {
  const { page, ok, read } = await pair(t)
  await ok("add_block", { kind: "agent", name: "Security review", afterNodeIndex: 1 })
  const ids = (await read()).nodes.map(n => n.blockId)
  await page.locator('[data-node="1"]').click()
  await page.locator('[data-node="2"]').click({ modifiers: ["Shift"] })
  await page.locator("#component-selection").getByRole("button", { name: "Ask about 2 blocks" }).click()
  await page.locator("[data-ask-note]").fill("Merge these?")
  await page.locator('[data-ask="send"]').click()
  await card(page).getByText("Ready for your agent to read").waitFor()
  assert.deepEqual((await read()).ui.agent.request.targets.map(x => x.blockId), ids.slice(1, 3))

  const made = await ok("create_component", { name: "Double review", firstNodeIndex: 1, lastNodeIndex: 2 })
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify({ ...localStorage })), /agentBlockId/)
  assert.doesNotMatch(JSON.stringify(made.flow), /agentBlockId/)
  assert.deepEqual(made.nodes.slice(2).map(n => n.blockId), ids.slice(3))
  assert.ok(made.ui.agent.request.targets.every(x => x.removed))
})

test("the smallest screens keep pointing in the More menu", async t => {
  const { page } = await pair(t, { viewport: { width: 320, height: 568 } })
  assert.equal(await page.locator("#agent-point").isVisible(), false)
  await page.locator("#more").click()
  await page.getByRole("button", { name: "Point at blocks" }).click()
  await card(page).getByText("Esc cancels").waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.keyboard.press("Escape")
  assert.equal(await page.evaluate(() => document.activeElement.id), "more")
})

test("a proposal changes nothing until the person accepts, and one undo restores the flow", async t => {
  const { page, ok, agent, read } = await pair(t)
  const start = await read()
  const changes = [
    { tool: "add_block", arguments: { kind: "eval", name: "Security score", afterNodeIndex: 1 } },
    { tool: "update_block", arguments: { nodeIndex: 1, name: "Review diff" } },
    { tool: "delete_block", arguments: { nodeIndex: 5 } }
  ]
  const asked = await ok("propose_changes", { summary: "Score security first", changes })
  assert.deepEqual(asked.flow, start.flow)
  assert.equal(asked.ui.agent.proposal.status, "pending")
  assert.deepEqual(asked.ui.agent.proposal.changes.map(c => c.type), ["updated", "added", "removed"])
  assert.match(await page.locator(".agent-ghost").innerText(), /2\s*Security score/)
  assert.equal(await page.locator(".agent-change.pending").count(), 2)
  assert.match(await card(page).innerText(), /Review changes\s+Review diff/)
  assert.equal(await page.locator("#world .node").count(), 5)

  // Only the person decides.
  assert.ok(!(await mcpCall(host.url, "tools/list", {}, { token: undefined })).json.result.tools.some(x => /accept/.test(x.name)))
  await page.getByRole("button", { name: "Accept" }).click()
  await page.locator('[data-node="2"]', { hasText: "Security score" }).waitFor()
  const accepted = await read()
  assert.equal(accepted.ui.agent.proposal.status, "accepted")
  assert.equal(accepted.nodes[2].blockId, asked.ui.agent.proposal.changes[1].blockId)
  assert.equal(accepted.ui.playback.open, false)
  await page.locator('[data-action="undo"]').click()
  assert.deepEqual((await read()).flow, start.flow)

  // Reject leaves the flow alone. A person's edit makes an open proposal unacceptable.
  await ok("propose_changes", { summary: "Again", changes })
  await page.getByRole("button", { name: "Reject" }).click()
  assert.equal((await read()).ui.agent.proposal.status, "rejected")
  await ok("propose_changes", { summary: "Once more", changes })
  await page.locator("#name").fill("My review")
  await page.locator("#name").blur()
  await card(page).getByRole("alert").waitFor()
  assert.ok(await page.getByRole("button", { name: "Accept" }).isDisabled())
  assert.equal((await agent("propose_changes", { summary: "Stale", changes })).payload.code, "stale_flow")
  assert.equal((await read()).ui.agent.proposal.status, "outdated")

  // Revise keeps the draft and sends a scoped note back.
  await page.getByRole("button", { name: "Revise" }).click()
  await page.locator("[data-ask-note]").fill("Keep the summary")
  await page.locator('[data-ask="send"]').click()
  await card(page).getByText("Ready for your agent to read").waitFor()
  const { proposal, request } = (await read()).ui.agent
  assert.equal(proposal.status, "revision_requested")
  assert.equal(request.revisesProposal, proposal.id)
  assert.equal((await agent("propose_changes", { summary: "Bad", changes: [{ tool: "ui_control", arguments: { action: "run_workflow" } }] })).isError, true)
})

test("an agent proposes component edits, and only Accept changes the flow", async t => {
  const { page, ok, agent, read, token } = await pair(t, { template: "blank" })
  const { components } = await ok("list_components")
  const review = components.find(item => item.name === "Code Review")
  await read()
  await ok("set_trigger", { kind: "pull", name: "On PR", text: "main", event: "opened" })
  await ok("add_block", { kind: "agent", name: "Report", role: "Writer", text: "Report the outcome of" })
  const { selectedNodeIndex: _, ...start } = await ok("ui_control", { action: "select_block", nodeIndex: 1 })
  const stored = () => page.evaluate(() => Object.keys(localStorage).filter(key => key.includes(".child.")))
  const undo = page.locator('[data-action="undo"]').first()
  const saved = await stored(), report = start.nodes.at(-1).blockId
  const changes = [
    { tool: "insert_component", arguments: { componentId: review.id, index: 0, settings: { threshold: "91" } } },
    { tool: "configure_component", arguments: { nodeIndex: 1, settings: { approval: "always" } } },
    { tool: "connect_component", arguments: { sourceNodeIndex: 1, output: "verdict", targetNodeIndex: 2 } }
  ]

  const asked = await ok("propose_changes", { summary: "Review before reporting", changes })
  assert.deepEqual(asked.flow, start.flow)
  assert.equal(asked.selectedNodeIndex, 1, "a preview keeps the selection")
  assert.deepEqual(asked.ui.agent.proposal.changes.map(c => [c.type, c.name]), [["added", "Code Review"], ["updated", "Report"]])
  assert.match(await page.locator(".agent-ghost").innerText(), /1\s*Code Review/)
  assert.equal(await page.locator(".node.component").count(), 0)

  // Reject leaves everything as it was.
  await page.getByRole("button", { name: "Reject" }).click()
  assert.deepEqual((await read()).flow, start.flow)

  const again = await ok("propose_changes", { summary: "Review before reporting", changes })
  await page.getByRole("button", { name: "Accept" }).click()
  await page.locator(".node.component").waitFor()
  const accepted = await read()
  assert.match(accepted.flow.steps[0].text, /@threshold="91"\n@approval="always"/)
  assert.match(accepted.flow.steps[1].text, /\{\{code-review-verdict\}\}/)
  assert.deepEqual(accepted.nodes.slice(1).map(n => n.blockId), [again.ui.agent.proposal.changes[0].blockId, report])
  await undo.click()
  assert.deepEqual((await read()).flow, start.flow, "one undo restores the flow")

  // Direct edits keep both blocks' identity too, even when connecting rewrites both.
  const inserted = await ok("insert_component", { componentId: review.id, index: 0 })
  const ids = inserted.nodes.map(n => n.blockId)
  const wired = await ok("connect_component", { sourceNodeIndex: 1, output: "verdict", targetNodeIndex: 2 })
  assert.deepEqual(wired.nodes.map(n => n.blockId), ids)

  // A setting reads as its name and value, with the default as the starting point.
  const tuned = await ok("propose_changes", { summary: "Raise the bar", changes: [
    { tool: "configure_component", arguments: { nodeIndex: 1, settings: { threshold: "95", approval: "never" } } }
  ] })
  const [{ blockId, fields }] = tuned.ui.agent.proposal.changes
  assert.equal(blockId, ids[1])
  assert.deepEqual(fields.map(f => [f.label, f.before, f.after]), [["Passing score", "80", "95"], ["Human approval", "When checks fail", "Never"]])
  assert.match(await card(page).innerText(), /Passing score\s+80\s+95/)
  await page.getByRole("button", { name: "Accept" }).click()
  assert.deepEqual((await read()).nodes.map(n => n.blockId), ids)
  await undo.click()
  assert.deepEqual((await read()).flow, wired.flow)

  // The library is the person's. A proposal can't write it, even after a valid change.
  for (const [tool, args] of [["fork_component", { nodeIndex: 1 }], ["create_component", { name: "Mine", firstNodeIndex: 1, lastNodeIndex: 1 }]]) {
    const refused = await agent("propose_changes", { summary: "Save it", changes: [
      { tool: "configure_component", arguments: { nodeIndex: 1, settings: { threshold: "95" } } }, { tool, arguments: args }
    ] })
    assert.equal(refused.isError, true)
    assert.match(JSON.stringify(refused.payload), /Change 2: Choose a tool from/)
  }
  const invalid = await agent("propose_changes", { summary: "Too high", changes: [
    { tool: "configure_component", arguments: { nodeIndex: 1, settings: { threshold: "900" } } }
  ] })
  assert.match(JSON.stringify(invalid.payload), /from 0 to 100/)
  assert.deepEqual((await read()).flow, wired.flow)
  assert.deepEqual(await stored(), saved)

  const { tools } = (await mcpCall(host.url, "tools/list", {}, { token })).json.result
  const allowed = tools.find(x => x.name === "propose_changes")?.inputSchema.properties.changes.items.properties.tool.enum
  assert.deepEqual(allowed?.filter(x => /component/.test(x)), ["insert_component", "configure_component", "connect_component"])
})

test("Follow is opt-in, the person's gesture pauses it, and Jump leaves it paused", async t => {
  const { page, control, read } = await pair(t)
  await control({ action: "zoom", mode: "set", scale: 2 })
  await control({ action: "pan", tx: 0, ty: 0 })
  const still = await camera(page)
  await control({ action: "point_at", nodeIndex: 4 })
  assert.equal(await camera(page), still, "pointing never moves the view by itself")
  const jump = page.locator("#agent-jump")
  await jump.click()
  assert.notEqual(await camera(page), still)
  await jump.waitFor({ state: "hidden" })
  assert.equal((await read()).ui.agent.following, false)

  const follow = page.locator("[data-follow]")
  await follow.click()
  const there = await camera(page)
  await control({ action: "point_at", nodeIndex: 0 })
  assert.notEqual(await camera(page), there, "following brings the target into view")
  await page.mouse.move(700, 520)
  await page.mouse.wheel(0, 40)
  await follow.getByText("Follow paused").waitFor()
  const mine = await camera(page)
  await control({ action: "point_at", nodeIndex: 4 })
  assert.equal(await camera(page), mine)
  await jump.click()
  assert.equal(await follow.textContent(), "Follow paused")
  await follow.click()
  assert.equal((await read()).ui.agent.following, true)
  await page.locator("#name").fill("Typing pauses follow")
  assert.equal((await read()).ui.agent.following, false)
})

test("a phone with reduced motion gets the same marks, status and card without animation or overflow", async t => {
  const { page, ok, read } = await pair(t, { viewport: { width: 390, height: 844 }, colorScheme: "dark", reducedMotion: "reduce" })
  await page.evaluate(() => {
    window.motion = 0
    const animate = Element.prototype.animate
    Element.prototype.animate = function (...args) { window.motion++; return animate.apply(this, args) }
  })
  await read()
  await ok("rename_workflow", { name: "Phone review" })
  await ok("propose_changes", { summary: "Add a check", changes: [
    { tool: "add_block", arguments: { kind: "eval", name: "A deliberately long block name for a narrow screen", afterNodeIndex: 1 } }
  ] })
  const fits = () => page.evaluate(() => {
    const canvas = document.querySelector("#canvas").getBoundingClientRect()
    return document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll("#agent-card, #agent-activity, #agent-card button")]
      .filter(el => el.getClientRects().length)
      .every(el => { const b = el.getBoundingClientRect(); return b.left >= canvas.left - 1 && b.right <= canvas.right + 1 })
  })
  assert.ok(await fits())
  const accept = page.getByRole("button", { name: "Accept" })
  assert.ok((await accept.boundingBox()).height >= 44)
  await accept.click()
  assert.match(await page.locator("#agent-activity [role=status]").textContent(), /Added A deliberately long/)
  assert.equal(await page.evaluate(() => window.motion), 0)
  await page.locator("#agent-point").click()
  await page.locator('[data-node="1"]').click()
  assert.ok(await fits())
})
