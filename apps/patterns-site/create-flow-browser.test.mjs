// Browser + MCP end-to-end test for Create a Workflow.
// Run with: node --test apps/patterns-site/create-flow-browser.test.mjs
import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { block } from "./site/flow.mjs"
import { startStudioWithMcp, callTool } from "./tour/studio-host.mjs"

let host, browser
before(async () => {
  await (await import("./build.mjs")).bundle()
  host = await startStudioWithMcp()
  browser = await chromium.launch()
})
after(async () => {
  await browser?.close()
  await host?.close()
})

async function openPage(t, { width = 1400, height = 880, welcome = false } = {}) {
  const page = await browser.newPage({ viewport: { width, height } })
  const errors = []
  page.setDefaultTimeout(12000)
  page.on("pageerror", e => errors.push(e.message))
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()) })
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  if (!welcome) await page.addInitScript(() => localStorage.setItem("smithers.flows.welcome.v1", "seen"))
  await page.goto(host.url)
  await page.waitForSelector("#world .node")
  return page
}

// Dismiss the welcome dialog, type the field's own example and build it by hand on a phone.
async function reviewExample(page) {
  await page.locator("#popup[open]").waitFor()
  await page.keyboard.press("Escape")
  await page.locator("#popup[open]").waitFor({ state: "detached" })
  await page.locator('[data-action="create-flow"]').click()
  const request = page.locator(".cfw-request")
  const example = await request.getAttribute("placeholder")
  assert.equal(example, "Every Friday at 9am UTC, review open issues, then ask for approval, then write a team digest.")
  await request.fill(example)
  await page.locator('[data-cfw-action="describe"]').click()
  await page.locator('#create-flow[data-stage="1"] [data-cfw-action="advance"]').click()
  await page.locator(".cfw-choice", { hasText: "Build from scratch" }).click()
  await page.locator('#create-flow[data-stage="3"]').waitFor()
  await finishTour(page)
}

async function finishTour(page) {
  const steps = await page.locator("#create-flow [data-cfw-node-id]").count()
  for (let i = 0; i <= steps && await page.locator("#create-flow").getAttribute("data-stage") === "3"; i++) {
    await page.locator('[data-cfw-action="tour-next"]').click()
  }
}

async function connectAgent(page, opener = '[data-action="connect"]') {
  await page.locator(opener).click()
  await page.locator("[data-action=pair-claude]").click()
  await page.locator("#popup.connect .mcp-status.live").waitFor()
  const snippet = await page.locator("#popup.connect pre").textContent()
  const tokenMatch = snippet.match(/Bearer (pms_[a-f0-9]{24}\.[A-Za-z0-9_-]+)/)
  assert.ok(tokenMatch, "Bearer token in prompt")
  await page.locator('#popup.connect [data-action="close"]').click()
  return tokenMatch[1]
}

function state(payload) { return payload.ui }

test("guide_workflow: agent starts creator with project reference, wizard opens at search", async t => {
  const page = await openPage(t)
  const token = await connectAgent(page)

  const before = await callTool(host.url, "get_studio_state", {}, { token })
  assert.ok(before.payload.nodes.length > 0)

  const projectRef = { ...before.payload.flow, name: "Review open issues" }
  const result = await callTool(host.url, "guide_workflow", {
    request: "Every Friday at 9am UTC, review open issues then summarize commits",
    references: [{ kind: "project", flow: projectRef, summary: "Weekly issue triage" }]
  }, { token })
  assert.equal(result.isError, false)

  const ui = state(result.payload)
  assert.ok(ui.creator, "creator state returned")
  assert.equal(ui.creator.stage, "search")
  assert.ok(ui.creator.request.includes("review open issues"))

  await page.waitForSelector("#create-flow:not([hidden])")
  assert.ok(await page.locator("#studio").isHidden())
  assert.equal(await page.locator("#create-flow h1").first().textContent(), "Create a workflow")
})

test("actual matching: search shows project reference cards", async t => {
  const page = await openPage(t)
  const token = await connectAgent(page)

  const before = await callTool(host.url, "get_studio_state", {}, { token })
  const projectRef = { ...before.payload.flow, name: "Review open issues" }
  await callTool(host.url, "guide_workflow", {
    request: "Every Friday at 9am UTC, review open issues then summarize commits",
    references: [{ kind: "project", flow: projectRef, summary: "Weekly issue triage" }]
  }, { token })

  await page.waitForSelector("#create-flow:not([hidden])")

  // Search stage shows references
  const ui = state((await callTool(host.url, "get_studio_state", {}, { token })).payload)
  assert.equal(ui.creator.stage, "search")

  const refCount = await page.locator("#create-flow .cfw-refbox").count()
  assert.ok(refCount >= 1, "at least one reference card shown")
})

test("5s countdown default and manual choice via [data-cfw-choose=\"2\"]", async t => {
  const page = await openPage(t)
  const token = await connectAgent(page)

  const before = await callTool(host.url, "get_studio_state", {}, { token })
  const projectRef = { ...before.payload.flow, name: "Review open issues" }
  await callTool(host.url, "guide_workflow", {
    request: "Every Friday at 9am UTC, review open issues then summarize commits",
    references: [{ kind: "project", flow: projectRef, summary: "Weekly issue triage" }]
  }, { token })

  // Wait for choose stage with decision card
  await page.waitForFunction(() => {
    const el = document.querySelector('#create-flow [data-cfw-choose="0"]')
    return el && el.closest("#create-flow")
  }, null, { timeout: 25000 })

  const ui = state((await callTool(host.url, "get_studio_state", {}, { token })).payload)
  assert.equal(ui.creator.stage, "choose")
  assert.ok(ui.decision, "decision present")
  assert.ok(ui.decision.remaining <= 5, "countdown <= 5s")

  // Manually choose "Build from scratch" ([data-cfw-choose="2"])
  await page.locator('#create-flow [data-cfw-choose="2"]').click()

  // Should advance to build stage with checks
  await page.waitForFunction(() => !!document.querySelector("#create-flow .cfw-checks"), null, { timeout: 12000 })

  const after = state((await callTool(host.url, "get_studio_state", {}, { token })).payload)
  assert.equal(after.creator.stage, "build")
  assert.ok(after.creator.revision >= 1, "has draft revision")
})

test("review_draft with exact runId and revision, stale rejected", async t => {
  const page = await openPage(t)
  const token = await connectAgent(page)

  const before = await callTool(host.url, "get_studio_state", {}, { token })
  const projectRef = { ...before.payload.flow, name: "Review open issues" }
  await callTool(host.url, "guide_workflow", {
    request: "Every Friday at 9am UTC, review open issues then summarize commits",
    references: [{ kind: "project", flow: projectRef, summary: "Weekly issue triage" }]
  }, { token })

  await page.locator('#create-flow [data-cfw-action=advance]').click()
  await page.waitForFunction(() => !!document.querySelector('#create-flow [data-cfw-choose="2"]'), null, { timeout: 25000 })
  await page.locator('#create-flow [data-cfw-choose="2"]').click()
  await page.waitForFunction(() => !!document.querySelector("#create-flow .cfw-checks"), null, { timeout: 12000 })

  const built = state((await callTool(host.url, "get_studio_state", {}, { token })).payload)
  const { runId, revision } = built.creator
  assert.ok(runId, "has runId")
  assert.ok(revision >= 1, "has revision")

  // Submit agent review for exact run/revision
  const review = await callTool(host.url, "review_draft", {
    runId, revision, passed: true, notes: "Looks good, all steps well-formed."
  }, { token })
  assert.equal(review.isError, false)
  const reviewed = state(review.payload)
  assert.equal(reviewed.creator.review.passed, true)
  assert.equal(reviewed.creator.review.notes, "Looks good, all steps well-formed.")

  // Stale review: wrong revision rejected
  const stale = await callTool(host.url, "review_draft", {
    runId, revision: revision + 100, passed: true, notes: "Stale attempt"
  }, { token })
  assert.equal(stale.isError, true)
})

test("disconnected case: wizard opens without agent, shows manual state", async t => {
  const page = await openPage(t)

  await page.locator('[data-action="create-flow"]').click()
  await page.waitForSelector("#create-flow:not([hidden])")

  assert.ok(await page.locator("#create-flow").evaluate(el => el.classList.contains("cfw-waiting")))
  const agentText = await page.locator("#create-flow .cfw-agent").textContent()
  assert.ok(agentText.includes("Not connected") || agentText.includes("Connect"), "shows disconnected")

  const footer = await page.locator("#create-flow .cfw-footer").textContent()
  assert.ok(footer.includes("Connect MCP"), "offers MCP connection")

  // The wizard also works without an agent.
  const next = page.locator('[data-cfw-action="describe"]')
  await next.click()
  assert.match(await page.locator(".cfw-request-error").textContent(), /Describe the workflow/)
  await page.locator(".cfw-request").fill("Every Friday at 9am UTC, review open issues then ask for approval then write a digest")
  await next.click()
  await page.locator('#create-flow[data-stage="1"]').waitFor()
  for (let stage = 1; stage < 4; stage++) {
    while (await page.locator("#create-flow").getAttribute("data-stage") === String(stage)) {
      await page.locator('[data-cfw-action="advance"], [data-cfw-action="tour-next"]').last().click()
    }
  }
  assert.match(await page.locator(".cfw-footer").textContent(), /Export draft/)

  await page.locator('[data-cfw-action="close"]').click()
})

test("the example request stops at its approval in the dry run and exports without an agent", async t => {
  const page = await openPage(t, { width: 390, height: 844, welcome: true })
  await reviewExample(page)
  const row = name => page.locator(".cfw-checks .cfw-log", { hasText: name })
  await row("Dry run").getByText("Needs manual input at “Human approval”").waitFor()
  assert.doesNotMatch(await row("Dry run").getAttribute("class"), /cfw-log-err/)
  assert.match(await page.locator(".cfw-body").textContent(), /Later steps were not run\. Export when ready/)
  assert.match(await row("Agent review").textContent(), /Connect for review/)
  assert.doesNotMatch(await row("Agent review").getAttribute("class"), /cfw-log-err/)
  assert.equal(await row("Agent review").locator("svg, .cfw-spin").count(), 0)
  await page.getByRole("button", { name: "Export draft" }).click()
  await page.locator("#popup.preview").waitFor()
})

// Describe a workflow by hand and stop at the choice of approach.
async function chooseWithoutAgent(page) {
  const root = page.locator("#create-flow")
  await page.locator('[data-action="create-flow"]').click()
  await root.locator(".cfw-request").fill("Every Friday at 9am UTC, review open issues then summarize commits")
  assert.equal(await root.locator(".cfw-canvas-caption p").textContent(), "Select Next to find existing workflows.")
  await root.locator('[data-cfw-action="describe"]').click()
  await root.locator('[data-cfw-action="advance"]').click()
  await root.locator(".cfw-choice-sel").waitFor()
  return root
}

test("a choice without an agent never counts down, and connecting starts the countdown", async t => {
  const page = await openPage(t)
  const root = await chooseWithoutAgent(page)
  assert.equal(await root.locator('[data-cfw-action="toggle-auto"], .cfw-countdown').count(), 0)
  assert.doesNotMatch(await root.locator(".cfw-body").textContent(), /countdown|Auto-next|Select Next/)
  // Longer than the five-second countdown.
  await page.waitForTimeout(6000)
  assert.equal(await root.getAttribute("data-stage"), "2")

  // Pairing alone is not a connection. The agent's first call is.
  const token = await connectAgent(page)
  assert.equal(await root.locator(".cfw-toggle").count(), 0)
  await callTool(host.url, "get_studio_state", {}, { token })
  await root.getByText("Pause countdown", { exact: true }).waitFor()
  assert.equal(await root.locator(".cfw-toggle").getAttribute("aria-checked"), "true")
  await root.locator(".cfw-tour").waitFor()
})

test("a review without an agent is not a failure, and connecting accepts a real result", async t => {
  const page = await openPage(t)
  const root = await chooseWithoutAgent(page)
  await root.locator(".cfw-choice", { hasText: "Build from scratch" }).click()
  await root.locator(".cfw-tour").waitFor()
  assert.doesNotMatch(await root.locator(".cfw-body").textContent(), /Select Next/)
  await finishTour(page)
  const review = root.locator(".cfw-checks .cfw-log", { hasText: "Agent review" })
  assert.match(await review.textContent(), /Connect for review/)
  assert.doesNotMatch(await review.getAttribute("class"), /cfw-log-err/)
  assert.equal(await root.locator(".cfw-toggle").count(), 0)
  assert.doesNotMatch(await root.locator(".cfw-body").textContent(), /Select Next/)

  const token = await connectAgent(page)
  assert.match(await review.textContent(), /Connect for review/)
  const { runId, revision } = state((await callTool(host.url, "get_studio_state", {}, { token })).payload).creator
  await review.getByText("Awaiting agent review").waitFor()
  assert.equal(await review.locator(".cfw-spin").count(), 1)
  const result = await callTool(host.url, "review_draft", {
    runId, revision, passed: false, notes: "Name the digest owner."
  }, { token })
  assert.equal(result.isError, false)
  await review.getByText("Name the digest owner.").waitFor()
  assert.match(await review.getAttribute("class"), /cfw-log-err/)
  assert.doesNotMatch(await root.locator(".cfw-body").textContent(), /Export when ready/)
  assert.ok(await root.getByRole("button", { name: "Export draft" }).isEnabled())
})

test("an oversized dry run blocks export even after rechecking", async t => {
  const page = await openPage(t)
  const token = await connectAgent(page)
  await callTool(host.url, "get_studio_state", {}, { token })
  let step = block("agent", "Summarize", { text: "Summarize the input" })
  for (let i = 0; i < 3; i++) step = block("repeat", "Loop " + i, { text: "Done?", limit: "20", lists: [[step]] })
  const flow = { name: "Nested loops", trigger: block("manual", "Start"), steps: [step] }
  const result = await callTool(host.url, "guide_workflow", { request: "Nested loops", flow }, { token })
  assert.equal(result.isError, false)
  await page.locator('[data-cfw-action="toggle-auto"]').first().click()
  await page.locator('[data-cfw-action="advance"]').click()
  if (await page.locator('[data-cfw-choose="2"]').isVisible()) await page.locator('[data-cfw-choose="2"]').click()
  await page.locator('#create-flow[data-stage="3"]').waitFor()
  await finishTour(page)
  const failure = page.locator(".cfw-checks .cfw-log-err", { hasText: "more than 512 actions" })
  const exportButton = page.getByRole("button", { name: "Export draft" })
  await failure.waitFor()
  const text = await page.locator(".cfw-body").textContent()
  assert.match(text, /Fix the failed check before you export/)
  assert.doesNotMatch(text, /Export when ready/)
  assert.ok(await exportButton.isDisabled())
  const version = await page.locator(".cfw-checks b").textContent()
  await page.getByRole("button", { name: "Retry checks" }).click()
  await page.waitForFunction(old => document.querySelector(".cfw-checks b").textContent !== old, version)
  await failure.waitFor()
  assert.ok(await exportButton.isDisabled())
})

test("editable node click via .cfw-board [data-cfw-node-id=\"1\"]", async t => {
  const page = await openPage(t)
  const token = await connectAgent(page)

  const before = await callTool(host.url, "get_studio_state", {}, { token })
  await callTool(host.url, "guide_workflow", {
    request: "Every Friday at 9am UTC, review open issues then summarize commits",
    references: [{ kind: "project", flow: { ...before.payload.flow, name: "Review open issues" }, summary: "Triage" }]
  }, { token })

  await page.locator('#create-flow [data-cfw-action=advance]').click()
  await page.waitForFunction(() => !!document.querySelector('#create-flow [data-cfw-choose="2"]'), null, { timeout: 25000 })
  await page.locator('#create-flow [data-cfw-choose="2"]').click()
  await page.waitForFunction(() => !!document.querySelector("#create-flow .cfw-checks"), null, { timeout: 12000 })

  // Click node 1 to open edit form
  await page.waitForSelector('.cfw-board [data-cfw-node-id="1"]')
  await page.locator('.cfw-board [data-cfw-node-id="1"]').click()

  await page.waitForSelector("#create-flow .cfw-edit")
  const form = page.locator("#create-flow .cfw-edit")
  assert.ok(await form.isVisible(), "edit form visible")

  const nameInput = form.locator('input[name="title"]')
  const originalName = await nameInput.inputValue()
  assert.ok(originalName.length > 0, "step has a name")

  // Cancel
  await form.locator('[data-cfw-action="cancel"]').click()
  await page.waitForFunction(() => !document.querySelector("#create-flow .cfw-edit"))
})

test("stale results after edit: revision bumps", async t => {
  const page = await openPage(t)
  const token = await connectAgent(page)

  const before = await callTool(host.url, "get_studio_state", {}, { token })
  await callTool(host.url, "guide_workflow", {
    request: "Every Friday at 9am UTC, review open issues then summarize commits",
    references: [{ kind: "project", flow: { ...before.payload.flow, name: "Review open issues" }, summary: "Triage" }]
  }, { token })

  await page.locator('#create-flow [data-cfw-action=advance]').click()
  await page.waitForFunction(() => !!document.querySelector('#create-flow [data-cfw-choose="2"]'), null, { timeout: 25000 })
  await page.locator('#create-flow [data-cfw-choose="2"]').click()
  await page.waitForFunction(() => !!document.querySelector("#create-flow .cfw-checks"), null, { timeout: 12000 })

  const built = state((await callTool(host.url, "get_studio_state", {}, { token })).payload)
  const rev1 = built.creator.revision

  // Edit node 1
  await page.locator('.cfw-board [data-cfw-node-id="1"]').click()
  await page.waitForSelector("#create-flow .cfw-edit")
  await page.locator('#create-flow .cfw-edit input[name="title"]').fill("Updated step name")
  await page.locator('#create-flow .cfw-edit button[type="submit"]').click()
  await page.waitForFunction(() => !document.querySelector("#create-flow .cfw-edit"))

  const edited = state((await callTool(host.url, "get_studio_state", {}, { token })).payload)
  const rev2 = edited.creator.revision
  assert.ok(rev2 > rev1, `revision bumped: ${rev2} > ${rev1}`)

  // Old review for rev1 should be rejected
  const stale = await callTool(host.url, "review_draft", {
    runId: edited.creator.runId, revision: rev1, passed: true, notes: "Stale"
  }, { token })
  assert.equal(stale.isError, true, "stale revision rejected")
})

test("undo returns to editor: close wizard, studio canvas has draft, undo available", async t => {
  const page = await openPage(t)
  const token = await connectAgent(page)

  const initialState = await callTool(host.url, "get_studio_state", {}, { token })
  const initialName = initialState.payload.name

  await callTool(host.url, "guide_workflow", {
    request: "Every Friday at 9am UTC, review open issues then summarize commits"
  }, { token })

  await page.waitForSelector("#create-flow:not([hidden])")

  await page.locator('#create-flow [data-cfw-action=advance]').click()
  await page.locator('#create-flow [data-cfw-choose="2"]').click()
  await page.waitForFunction(() => !!document.querySelector("#create-flow .cfw-checks"), null, { timeout: 30000 })

  // Close the wizard
  await page.locator('[data-cfw-action="close"]').click()
  await page.waitForSelector("#studio:not([hidden])")
  assert.ok(await page.locator("#create-flow").isHidden(), "wizard hidden")

  const afterClose = await callTool(host.url, "get_studio_state", {}, { token })
  assert.ok(!afterClose.payload.ui.creator, "creator state cleared after close")

  // The draft is now on the canvas (name changed from original)
  assert.notEqual(afterClose.payload.name, initialName, "draft replaced original on canvas")

  // Undo is available and reverses the load
  assert.ok(afterClose.payload.ui.canUndo, "undo available after wizard close")
  const denied = await callTool(host.url, "ui_control", { action: "undo" }, { token })
  assert.equal(denied.isError, true, "only the person can switch families through history")
  await page.locator('[data-action="undo"]').click()
  const undone = await callTool(host.url, "get_studio_state", {}, { token })
  assert.equal(undone.payload.name, initialName)
})

test("export UI: review stage shows export button", async t => {
  const page = await openPage(t)
  const token = await connectAgent(page)

  const before = await callTool(host.url, "get_studio_state", {}, { token })
  await callTool(host.url, "guide_workflow", {
    request: "Every Friday at 9am UTC, review open issues then summarize commits",
    references: [{ kind: "project", flow: { ...before.payload.flow, name: "Review open issues" }, summary: "Triage" }]
  }, { token })

  await page.locator('#create-flow [data-cfw-action=advance]').click()
  await page.waitForFunction(() => !!document.querySelector('#create-flow [data-cfw-choose="2"]'), null, { timeout: 25000 })
  await page.locator('#create-flow [data-cfw-choose="2"]').click()
  await page.waitForFunction(() => !!document.querySelector("#create-flow .cfw-checks"), null, { timeout: 12000 })

  // Advance through walkthrough tour to reach review
  for (let i = 0; i < 20; i++) {
    const s = state((await callTool(host.url, "get_studio_state", {}, { token })).payload)
    if (s.creator?.stage === "review") break
    const btn = page.locator('#create-flow [data-cfw-action="tour-next"]')
    if (await btn.isVisible().catch(() => false)) await btn.click()
    else break
  }

  const reviewState = state((await callTool(host.url, "get_studio_state", {}, { token })).payload)
  assert.equal(reviewState.creator.stage, "review")

  const exportBtn = page.locator('#create-flow [data-cfw-action="advance"]')
  const label = await exportBtn.textContent()
  assert.ok(label.includes("Export"), `button says Export: "${label}"`)
  await exportBtn.click()
  await page.locator("#popup.preview").waitFor()
})

test("mobile responsive: vertical layout at 600px", async t => {
  const page = await browser.newPage({ viewport: { width: 600, height: 900 } })
  const errors = []
  page.setDefaultTimeout(12000)
  page.on("pageerror", e => errors.push(e.message))
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  await page.addInitScript(() => localStorage.setItem("smithers.flows.welcome.v1", "seen"))
  await page.goto(host.url)
  await page.waitForSelector("#world .node")

  await page.locator('[data-action="create-flow"]').click()
  await page.waitForSelector("#create-flow:not([hidden])")

  const display = await page.locator("#create-flow").evaluate(el => getComputedStyle(el).display)
  assert.equal(display, "flex")

  assert.ok(await page.locator("#create-flow .cfw-sidebar").isVisible())
  assert.ok(await page.locator("#create-flow .cfw-canvas").isVisible())

  const noOverflow = await page.locator("#create-flow").evaluate(el => el.scrollWidth <= el.clientWidth + 2)
  assert.ok(noOverflow, "no horizontal overflow at mobile width")

  await page.locator('[data-cfw-action="close"]').click()
})

test("auto-next toggle and wizard open/close cycle", async t => {
  const page = await openPage(t)

  await page.locator('[data-action="create-flow"]').click()
  await page.waitForSelector("#create-flow:not([hidden])")

  assert.equal(await page.locator("#create-flow h1").first().textContent(), "Create a workflow")
  assert.ok(await page.locator('#create-flow [data-cfw-action="close"]').isVisible())
  assert.ok(await page.locator("#create-flow").evaluate(el => el.classList.contains("cfw-waiting")))

  assert.equal(await page.locator("#create-flow .cfw-graph-node").count(), 9)
  const status = await page.locator("#create-flow .cfw-graph-current .cfw-graph-status").textContent()
  assert.ok(status.includes("Waiting"))

  // Auto-next needs a connected agent.
  const toggle = page.locator("#create-flow .cfw-toggle")
  assert.equal(await toggle.count(), 0)
  const token = await connectAgent(page, '#create-flow [data-cfw-action="connect"]')
  await callTool(host.url, "get_studio_state", {}, { token })
  assert.equal(await toggle.getAttribute("aria-checked"), "true")
  await toggle.click()
  assert.equal(await toggle.getAttribute("aria-checked"), "false")
  await toggle.click()
  assert.equal(await toggle.getAttribute("aria-checked"), "true")

  await page.locator('[data-cfw-action="close"]').click()
  assert.ok(await page.locator("#studio").isVisible())
  assert.ok(await page.locator("#create-flow").isHidden())
})

test("present_decision outside wizard shows floating card", async t => {
  const page = await openPage(t)
  const token = await connectAgent(page)

  const result = await callTool(host.url, "present_decision", {
    question: "Which format?", options: ["JSON", "YAML"], recommended: 0
  }, { token })
  assert.equal(result.isError, false)

  const ui = state(result.payload)
  assert.ok(ui.decision, "decision in state")
  assert.equal(ui.decision.question, "Which format?")

  await page.waitForSelector(".cfw-floating")
  const text = await page.locator(".cfw-floating").textContent()
  assert.ok(text.includes("Which format?"))
  assert.ok(text.includes("JSON"))

  await page.locator('.cfw-floating [data-answer="1"]').click()
  await page.waitForFunction(() => !document.querySelector(".cfw-floating"))

  const after = state((await callTool(host.url, "get_studio_state", {}, { token })).payload)
  assert.deepEqual(after.decision, { index: 1, label: "YAML" })
})

test("creator link opens directly, auto-selects the default and restores a checked draft on reload", async t => {
  const page = await openPage(t)
  await page.goto(host.url + "/?create")
  const root = page.locator("#create-flow")
  await root.locator(".cfw-close").waitFor()
  const token = await connectAgent(page)
  const invoke = async (name = "get_studio_state", args = {}) => {
    const result = await callTool(host.url, name, args, { token })
    assert.equal(result.isError, false, name)
    return result.payload
  }
  const before = await invoke()
  const request = "Every Friday at 9am UTC, review open issues then summarize commits"
  await invoke("guide_workflow", {
    request,
    references: [{ kind: "project", flow: { ...before.flow, name: "Review open issues" } }]
  })
  await root.locator('[data-cfw-ref="0"]').click()
  await root.locator('[data-cfw-action="advance"]').click()
  await root.getByText("Pause countdown", { exact: true }).waitFor({ timeout: 1400 })
  const choice = (await invoke()).ui.decision
  assert.equal(choice.recommended, 1)
  await root.locator(".cfw-tour").waitFor({ timeout: 12000 })
  await root.locator(".cfw-toggle").click()
  const draft = await invoke()
  assert.equal(draft.ui.creator.stage, "build")
  assert.equal(draft.ui.decision.index, choice.recommended)
  assert.match(draft.name, /extended/)
  await invoke("rename_workflow", { name: "Friday issue summary" })
  const changed = await invoke()
  assert.ok(changed.ui.creator.revision > draft.ui.creator.revision)
  await page.reload()
  await root.locator(".cfw-tour").waitFor()
  await root.locator(".cfw-connected").waitFor()
  const restored = await invoke()
  assert.equal(restored.flow.name, changed.flow.name)
  assert.notEqual(restored.ui.creator.runId, draft.ui.creator.runId)
  assert.ok(restored.ui.creator.tests)
  assert.equal((await callTool(host.url, "review_draft", {
    runId: draft.ui.creator.runId, revision: restored.ui.creator.revision, passed: true, notes: "Earlier tab"
  }, { token })).isError, true)
})

test("takeover and decisions are advisory and do not execute the draft", async t => {
  const page = await openPage(t)
  const token = await connectAgent(page)
  const call = (name = "get_studio_state", args = {}) => callTool(host.url, name, args, { token })
  const before = (await call()).payload
  const args = { question: "Which format?", options: ["Table", "List"], recommended: 1 }
  assert.equal((await call("guide_workflow", { request: "Summarize invoices for accounting" })).isError, false)
  const root = page.locator("#create-flow")
  await root.locator('[data-cfw-action="advance"]').click()
  await root.locator(".cfw-tour").waitFor()
  await root.locator('[data-cfw-action="takeover"]').click()
  assert.equal((await call("present_decision", args)).isError, true)
  await root.locator('[data-cfw-action="takeover"]').click()
  assert.equal((await call("present_decision", args)).isError, false)
  await root.locator('[data-cfw-choose="0"]').click()
  const answer = (await call()).payload
  assert.equal(answer.ui.decision.label, "Table")
  assert.equal(answer.ui.playback.open, false)
  await root.locator('[data-cfw-action="undo"]').click()
  assert.deepEqual((await call()).payload.flow, before.flow)
})

test("the restored creator keeps keyboard focus on its current stage", async t => {
  const page = await openPage(t)
  await chooseWithoutAgent(page)
  await page.locator('[data-cfw-choose="2"]').click()
  await page.locator(".cfw-tour").waitFor()
  await page.reload()
  await page.locator(".cfw-tour").waitFor()
  assert.equal(await page.evaluate(() => document.activeElement.dataset.cfwGo ?? document.activeElement.tagName), "3")
})

test("an agent update keeps the open editor, selection and unsaved text", async t => {
  const page = await openPage(t)
  const token = await connectAgent(page)
  await chooseWithoutAgent(page)
  await page.locator('[data-cfw-choose="2"]').click()
  const step = page.locator('[data-cfw-node-id="1"]')
  await step.click()
  const field = page.locator(".cfw-edit input")
  await field.fill("Review tomorrow")
  await field.press("Shift+ArrowLeft")
  const selection = () => field.evaluate(el => [el.value, el.selectionStart, el.selectionEnd, document.activeElement === el])
  const before = await selection()
  await callTool(host.url, "get_studio_state", {}, { token })
  await page.locator(".cfw-connected").waitFor()
  assert.deepEqual(await selection(), before)
  assert.ok(await page.locator(".cfw-edit").evaluate(el => el.matches(":modal")))
  await field.press("Enter")
  await page.locator(".cfw-edit").waitFor({ state: "detached" })
  assert.equal(await step.getAttribute("title"), "Review tomorrow")
})

test("a review arriving while reading a wide landscape draft preserves both scroll positions", async t => {
  const page = await openPage(t, { width: 812, height: 375 })
  const token = await connectAgent(page)
  const { flow } = (await callTool(host.url, "get_studio_state", {}, { token })).payload
  await callTool(host.url, "guide_workflow", { request: "Review open issues", flow }, { token })
  const root = page.locator("#create-flow")
  await root.locator(".cfw-toggle").click()
  await root.locator('[data-cfw-action="advance"]').click()
  if (await root.locator('[data-cfw-choose="2"]').isVisible()) await root.locator('[data-cfw-choose="2"]').click()
  await root.locator('[data-cfw-action="tour-next"]').click()
  const { runId, revision } = state((await callTool(host.url, "get_studio_state", {}, { token })).payload).creator
  const position = () => root.evaluate(el => [el.scrollTop, el.querySelector(".cfw-board").scrollLeft])
  await root.evaluate(el => {
    el.scrollTop = el.scrollHeight
    const board = el.querySelector(".cfw-board")
    board.scrollLeft = board.scrollWidth
  })
  const before = await position()
  assert.ok(before.every(value => value > 0), "the draft scrolls in both directions")
  const answer = await callTool(host.url, "review_draft", { runId, revision, passed: true, notes: "All good." }, { token })
  assert.equal(answer.isError, false)
  await root.getByText("All good.").waitFor()
  assert.deepEqual(await position(), before)
})
