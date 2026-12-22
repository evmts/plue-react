import assert from "node:assert/strict"
import { before, describe as suite, test } from "node:test"
import {
  createDecision,
  findReferences,
  approaches,
  checkDraft,
  staleGuard,
  creatorGraphNodes,
  createWizard,
  Stage,
  renderSidebar,
  renderFooter,
  renderCanvasCaption,
  renderCreatorGraph,
  renderRefs,
  renderTour,
  generateDraft
} from "./site/create-flow.mjs"
import { rehearse, dryRunFailure } from "./site/create-flow-mount.mjs"
import { block, readDraft, templates, walk } from "./site/flow.mjs"

// ── Decision tool ───────────────────────────────────────────
suite("decision tool", () => {
  test("present and choose manually", async () => {
    const d = createDecision({ countdown: 5, autoNext: false })
    const p = d.present(["A", "B", "C"], 1)
    assert.equal(d.paused, true)
    assert.equal(d.choices.length, 3)
    d.choose(0)
    assert.equal(await p, 0)
    assert.equal(d.resolved, true)
  })

  test("auto-advance picks recommended after countdown", async () => {
    const d = createDecision({ countdown: 1, autoNext: true })
    const p = d.present(["X", "Y"], 1)
    assert.equal(d.paused, false)
    const result = await p
    assert.equal(result, 1)
  })

  test("pause stops countdown", async () => {
    const d = createDecision({ countdown: 2, autoNext: true })
    d.present(["A", "B"], 0)
    d.pause()
    assert.equal(d.paused, true)
    await new Promise(r => setTimeout(r, 50))
    assert.equal(d.resolved, false)
    d.choose(1)
  })

  test("resume restarts countdown", async () => {
    const d = createDecision({ countdown: 1, autoNext: true })
    const p = d.present(["A", "B"], 0)
    d.pause()
    d.resume()
    assert.equal(d.paused, false)
    const result = await p
    assert.equal(result, 0)
  })

  test("clamp index to bounds", async () => {
    const d = createDecision({ countdown: 5, autoNext: false })
    const p = d.present(["A"], 5)
    d.choose(99)
    assert.equal(await p, 0)
  })

  test("destroy prevents further resolution", () => {
    const d = createDecision({ countdown: 5, autoNext: true })
    d.present(["A", "B"], 0)
    d.destroy()
    assert.equal(d.resolved, true)
    assert.equal(d.choices.length, 0)
  })

  test("auto-advance never fires for non-recommended choices", async () => {
    const d = createDecision({ countdown: 1, autoNext: true })
    const p = d.present(["safe", "dangerous"], 0)
    const result = await p
    assert.equal(result, 0, "auto-advance must only pick the recommended (safe) option")
  })
})

// ── Reference matching ──────────────────────────────────────
suite("reference matching", () => {
  const cards = [
    { name: "Fleet activity", description: "Finds sessions across your machines." },
    { name: "PR review", description: "Reviews pull requests." }
  ]

  test("scores by term overlap", () => {
    const refs = findReferences("find my sessions across machines", cards)
    assert.ok(refs.length > 0)
    assert.equal(refs[0].name, "Fleet activity")
    assert.equal(refs[0].type, "catalog")
  })

  test("empty request returns no matches", () => {
    assert.deepEqual(findReferences("", cards), [])
    assert.deepEqual(findReferences("  ", cards), [])
    assert.deepEqual(findReferences(null, cards), [])
  })

  test("combines skills, saved and project sources", () => {
    const saved = [{ name: "Daily briefing", description: "Morning summary" }]
    const project = [{ name: "Morning check", description: "Check machines every morning" }]
    const refs = findReferences("morning check machines", cards, saved, project)
    const types = new Set(refs.map(r => r.type))
    assert.ok(types.size >= 1)
  })

  test("caps at 3 results", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ name: `Flow ${i} morning check`, description: "Morning check task" }))
    const refs = findReferences("morning check", [], many, [])
    assert.ok(refs.length <= 3)
  })

  test("refs include source objects for reuse/extend", () => {
    const refs = findReferences("find sessions machines", cards)
    assert.ok(refs.length > 0)
    assert.equal(refs[0].source, cards[0])
  })
})

// ── Approaches ──────────────────────────────────────────────
suite("approaches", () => {
  test("with matches returns reuse, extend, new", () => {
    const app = approaches([{ name: "X" }])
    assert.equal(app.length, 3)
    assert.equal(app[0].key, "reuse")
    assert.equal(app[1].key, "extend")
    assert.equal(app[2].key, "new")
  })

  test("without matches returns only new", () => {
    const app = approaches([])
    assert.equal(app.length, 1)
    assert.equal(app[0].key, "new")
  })
})

// ── Draft checks (real validation) ──────────────────────────
suite("draft checks", () => {
  test("valid flow passes all checks", () => {
    const flow = templates.review()
    const result = checkDraft(flow, 1)
    assert.equal(result.tests.passed, true)
    assert.equal(result.roundTrip, true)
    assert.equal(result.revision, 1)
  })

  test("empty steps fail", () => {
    const flow = readDraft(JSON.stringify({ name: "Test", trigger: block("manual", "Start"), steps: [] }))
    const result = checkDraft(flow, 1)
    assert.equal(result.tests.passed, false)
    assert.ok(result.tests.errors.length > 0)
  })

  test("nameless step fails", () => {
    const flow = readDraft(JSON.stringify({
      name: "Test", trigger: block("manual", "Start"),
      steps: [block("agent", "", { text: "do something" })]
    }))
    const result = checkDraft(flow, 1)
    assert.equal(result.tests.passed, false)
  })

  test("review pending when agent connected", () => {
    const flow = templates.review()
    const result = checkDraft(flow, 1, true)
    assert.equal(result.review.pending, true)
    assert.match(result.review.notes, /agent/)
  })

  test("review not pending without agent", () => {
    const flow = templates.review()
    const result = checkDraft(flow, 1, false)
    assert.equal(result.review.pending, false)
    assert.equal(result.review.unavailable, true)
  })
})

// ── Stale guard ─────────────────────────────────────────────
suite("stale guard", () => {
  test("revision tracking", () => {
    const g = staleGuard()
    assert.equal(g.revision, 0)
    const r1 = g.bump()
    assert.equal(r1, 1)
    assert.equal(g.isStale(1), false)
    g.bump()
    assert.equal(g.isStale(1), true)
    assert.equal(g.isStale(2), false)
  })
})

// ── Creator graph ───────────────────────────────────────────
test("creator graph has 9 nodes with names", () => {
  const nodes = creatorGraphNodes()
  assert.equal(nodes.length, 9)
  for (const n of nodes) {
    assert.ok(n.name, "each node has a name")
    assert.ok(n.color, "each node has a color")
  }
})

// ── generateDraft ───────────────────────────────────────────
suite("generateDraft", () => {
  test("new approach produces a valid flow from arbitrary request", () => {
    const flow = generateDraft("new", "Every Friday at 9am, review open issues and post to Slack", [], [])
    assert.ok(flow.trigger)
    assert.ok(flow.steps.length > 0)
    assert.ok(flow.name)
  })

  test("new approach works for a non-fleet request", () => {
    const flow = generateDraft("new", "On pull request to main, review changes then approve", [], [])
    assert.ok(flow.trigger)
    assert.ok(flow.steps.length > 0)
    assert.notEqual(flow.name, "Morning agent briefing")
  })

  test("extend clones and renames", () => {
    const saved = [{ type: "saved", name: "Base flow", source: templates.review(), score: 5, summary: "test" }]
    const flow = generateDraft("extend", "extend this", saved, [])
    assert.match(flow.name, /extended/)
  })
})

// ── Wizard controller ───────────────────────────────────────
suite("wizard controller", () => {
  test("starts at describe stage", () => {
    const w = createWizard({ cards: [] })
    assert.equal(w.stage, Stage.describe)
    assert.equal(w.state.request, "")
    w.destroy()
  })

  test("setRequest updates state", () => {
    const w = createWizard({ cards: [] })
    w.setRequest("test request")
    assert.equal(w.state.request, "test request")
    w.destroy()
  })

  test("advance requires non-empty request on describe", () => {
    const w = createWizard({ cards: [] })
    w.advance()
    assert.equal(w.stage, Stage.describe)
    w.destroy()
  })

  test("advance with request moves to search", () => {
    const w = createWizard({ cards: [] })
    w.setRequest("check machines every morning")
    w.advance()
    assert.equal(w.stage, Stage.search)
    w.destroy()
  })

  test("back goes to previous stage", () => {
    const w = createWizard({ cards: [] })
    w.setRequest("test")
    w.advance()
    assert.equal(w.stage, Stage.search)
    w.back()
    assert.equal(w.stage, Stage.describe)
    w.destroy()
  })

  test("goTo only allows backward navigation", () => {
    const w = createWizard({ cards: [] })
    w.setRequest("test")
    w.advance()
    w.goTo(5)
    assert.equal(w.stage, Stage.search)
    w.goTo(0)
    assert.equal(w.stage, Stage.describe)
    w.destroy()
  })

  test("setDraft triggers checks", () => {
    const w = createWizard({ cards: [] })
    const flow = templates.review()
    w.setDraft(flow)
    assert.ok(w.state.checks)
    assert.equal(w.state.checks.tests.passed, true)
    w.destroy()
  })

  test("setDraft with invalid flow shows errors", () => {
    const w = createWizard({ cards: [] })
    const flow = readDraft(JSON.stringify({ name: "Test", trigger: block("manual", "Start"), steps: [] }))
    w.setDraft(flow)
    assert.equal(w.state.checks.tests.passed, false)
    w.destroy()
  })

  test("recheck bumps revision", () => {
    const w = createWizard({ cards: [] })
    w.setDraft(templates.review())
    const r1 = w.state.checks.revision
    w.recheck()
    assert.ok(w.state.checks.revision > r1)
    w.destroy()
  })

  test("toggleAuto flips auto-next", () => {
    const w = createWizard({ cards: [] })
    assert.equal(w.state.autoNext, true)
    w.toggleAuto()
    assert.equal(w.state.autoNext, false)
    w.toggleAuto()
    assert.equal(w.state.autoNext, true)
    w.destroy()
  })

  test("setAgent updates agent status", () => {
    const w = createWizard({ cards: [] })
    w.setAgent("Codex", "MacBook Pro", true)
    assert.equal(w.agentStatus.name, "Codex")
    assert.equal(w.agentStatus.connected, true)
    w.destroy()
  })

  test("setExpanded toggles", () => {
    const w = createWizard({ cards: [] })
    w.setExpanded(1)
    assert.equal(w.state.expanded, 1)
    w.setExpanded(1)
    assert.equal(w.state.expanded, -1)
    w.destroy()
  })

  test("tour navigation works with real steps", () => {
    const w = createWizard({ cards: [] })
    w.setDraft(templates.review())
    w.tourNext()
    assert.equal(w.state.walkStep, 1)
    w.tourPrev()
    assert.equal(w.state.walkStep, 0)
    w.destroy()
  })

  test("setAgentReview updates review status", () => {
    const w = createWizard({ cards: [] })
    w.setDraft(templates.review())
    w.setAgentReview({ runId: w.state.runId, revision: w.state.checks.revision, passed: true, notes: "Looks good" })
    assert.equal(w.state.checks.review.passed, true)
    assert.equal(w.state.checks.review.pending, false)
    assert.match(w.state.checks.review.notes, /good/)
    w.destroy()
  })

  test("an outstanding review follows the connection and a submitted one survives it", () => {
    const w = createWizard({ cards: [] })
    const row = () => renderSidebar(w.state).match(/<div class="cfw-log[^>]*>(?:(?!<div).)*Agent review.*?<\/div>/)[0]
    w.restore(templates.review(), "Review changes")
    assert.match(row(), /^<div class="cfw-log">Agent review<small>Connect for review/)
    w.setAgent("Codex", "MCP", true)
    assert.match(row(), /cfw-spin.*Awaiting agent review/)
    w.setAgent("Agent", "Optional", false)
    assert.match(row(), /^<div class="cfw-log">Agent review<small>Connect for review/)
    w.setAgent("Codex", "MCP", true)
    const submit = (passed, notes) => w.setAgentReview({ runId: w.state.runId, revision: w.state.checks.revision, passed, notes })
    submit(false, "Missing approval")
    for (const connected of [false, true]) {
      w.setAgent("Codex", "MCP", connected)
      assert.match(row(), /cfw-log-err.*<svg.*Missing approval/)
    }
    submit(true, "Looks good")
    w.setAgent("Agent", "Optional", false)
    assert.match(row(), /^<div class="cfw-log"><svg.*Looks good/)
    w.destroy()
  })

  test("stale checks after draft edit", () => {
    const w = createWizard({ cards: [] })
    w.setDraft(templates.review())
    const r1 = w.guard.revision
    w.setDraft(templates.review())
    assert.ok(w.guard.revision > r1)
    assert.ok(w.guard.isStale(r1))
    w.destroy()
  })

  test("advance to search finds references", () => {
    const cards = [{ name: "Fleet activity", description: "Sessions across machines" }]
    const w = createWizard({ cards })
    w.setRequest("find sessions across machines")
    w.advance()
    assert.equal(w.stage, Stage.search)
    assert.ok(w.state.refs.length > 0)
    w.destroy()
  })
})

// ── Render functions ────────────────────────────────────────
suite("render functions", () => {
  test("renderSidebar has stage names and close button", () => {
    const html = renderSidebar({
      stage: 0, request: "", decision: null, autoNext: true,
      agentStatus: { name: "Agent", detail: "Not connected", connected: false },
      refs: [], checks: null, walkStep: 0
    })
    assert.ok(html.includes("Describe the workflow"))
    assert.ok(html.includes('data-cfw-action="close"'))
    assert.ok(html.includes("Create a workflow"))
  })

  test("renderFooter disables Next when no request", () => {
    const html = renderFooter({ stage: 0, request: "" })
    assert.ok(html.includes("Next"))
    assert.ok(html.includes("disabled"))
  })

  test("renderFooter enables Next with request", () => {
    const html = renderFooter({ stage: 0, request: "test" })
    assert.ok(!html.includes("disabled"))
  })

  test("renderFooter at review shows Export draft", () => {
    const html = renderFooter({ stage: Stage.review, request: "test" })
    assert.ok(html.includes("Export draft"))
  })

  test("renderCanvasCaption varies by stage", () => {
    const h0 = renderCanvasCaption({ stage: 0, refs: [] })
    const h1 = renderCanvasCaption({ stage: 1, refs: [{ name: "x" }] })
    assert.ok(h0.includes("Describe"))
    assert.ok(h1.includes("1 match"))
  })

  test("renderCreatorGraph includes all 9 nodes", () => {
    const html = renderCreatorGraph({ stage: 0 })
    assert.equal((html.match(/cfw-graph-node/g) || []).length, 9)
    assert.ok(html.includes("Waiting for input"))
  })

  test("renderCreatorGraph shows Active for non-describe stages", () => {
    const html = renderCreatorGraph({ stage: Stage.search })
    assert.ok(html.includes("Active"))
  })

  test("renderRefs renders reference cards with correct badges", () => {
    const refs = [
      { type: "skill", name: "Fleet", summary: "Description", score: 3 },
      { type: "saved", name: "Daily", summary: "Saved desc", score: 2 }
    ]
    const html = renderRefs(refs)
    assert.ok(html.includes("Global skill"))
    assert.ok(html.includes("Saved flow"))
    assert.ok(html.includes("Fleet"))
  })

  test("renderRefs with expanded shows detail", () => {
    const refs = [{ type: "skill", name: "Test", summary: "Desc", score: 2 }]
    const html = renderRefs(refs, 0)
    assert.ok(html.includes("cfw-ref-detail"))
    assert.ok(html.includes("Close details"))
  })

  test("renderTour shows real step name and text", () => {
    const flow = templates.review()
    const nodes = [flow.trigger, ...walk(flow.steps)].map(s => ({ step: s }))
    const html = renderTour(0, nodes)
    assert.ok(html.includes(flow.trigger.name))
    assert.ok(html.includes("WALKTHROUGH"))
  })

  test("renderTour shows step instructions", () => {
    const flow = templates.review()
    const steps = [...walk(flow.steps)]
    const nodes = [flow.trigger, ...steps].map(s => ({ step: s }))
    const html = renderTour(1, nodes)
    assert.ok(html.includes(steps[0].name))
  })

  test("describe step waits for a connected chat, offers a text box without one, and recommends dictation", () => {
    for (const connected of [true, false]) {
      const html = renderSidebar({
        stage: 0, request: "my request", decision: null, autoNext: true,
        agentStatus: { name: "Agent", detail: "", connected },
        refs: [], checks: null, walkStep: 0
      })
      assert.equal(html.includes("<textarea"), !connected)
      assert.match(html, /recommend using dictation/)
    }
  })

  test("renderSidebar shows checks with errors", () => {
    const flow = readDraft(JSON.stringify({ name: "Test", trigger: block("manual", "Start"), steps: [] }))
    const checks = checkDraft(flow, 1)
    const html = renderSidebar({
      stage: Stage.build, request: "test", decision: null, autoNext: true,
      agentStatus: { name: "Agent", detail: "", connected: false },
      refs: [], checks, walkStep: 0
    })
    assert.ok(html.includes("issue"))
  })

  test("renderSidebar choose stage shows decision countdown", () => {
    const decision = createDecision({ countdown: 5, autoNext: true })
    decision.present(["A", "B"], 0)
    const html = renderSidebar({
      stage: Stage.choose, request: "test", decision, autoNext: true,
      agentStatus: { name: "Agent", detail: "", connected: true },
      refs: [{ name: "X", type: "skill" }], checks: null, walkStep: 0
    })
    assert.ok(html.includes("cfw-decision"))
    assert.ok(html.includes("cfw-countdown"))
    decision.destroy()
  })

  test("connected agent shows name in listening indicator", () => {
    const html = renderSidebar({
      stage: 0, request: "", decision: null, autoNext: true,
      agentStatus: { name: "Codex", detail: "MacBook Pro", connected: true },
      refs: [], checks: null, walkStep: 0
    })
    assert.ok(html.includes("Waiting for Codex"))
  })
})

// ── Integration: stale race guard ───────────────────────────
test("stale checks tied to old revision cannot pass", () => {
  const g = staleGuard()
  const flow = templates.review()
  const r1 = g.bump()
  const c1 = checkDraft(flow, r1)
  g.bump()
  assert.ok(g.isStale(c1.revision))
})

// ── Decision auto-advance safety ────────────────────────────
test("decision auto-advance only selects recommended default", async () => {
  const d = createDecision({ countdown: 1, autoNext: true })
  const p = d.present(["safe default", "risky external action"], 0)
  const result = await p
  assert.equal(result, 0, "auto-advance must pick recommended=0, never 1")
})

// ── Approaches branch correctly ─────────────────────────────
test("approaches branch correctly based on references", () => {
  const withRefs = approaches([{ name: "X" }])
  assert.equal(withRefs.length, 3)
  assert.equal(withRefs[0].key, "reuse")

  const withoutRefs = approaches([])
  assert.equal(withoutRefs.length, 1)
  assert.equal(withoutRefs[0].key, "new")
})

test("late review and dry run results cannot replace a newer draft", async () => {
  const jobs = []
  const w = createWizard({ verify: () => new Promise(resolve => jobs.push(resolve)) })
  w.setAgent("Codex", "MCP", true)
  w.start("Every Friday at 9am UTC, review open issues then summarize commits")
  w.advance()
  assert.equal(w.stage, Stage.build)
  await Promise.resolve()
  const first = { runId: w.state.runId, revision: w.state.checks.revision, passed: true, notes: "OK" }
  w.setAgentReview(first)
  const changed = structuredClone(w.draftFlow)
  changed.steps[0].name = "Summarize changelog"
  w.setDraft(changed)
  await Promise.resolve()
  assert.throws(() => w.setAgentReview(first), /latest revision/)
  assert.throws(() => w.setAgentReview({ ...first, revision: w.state.checks.revision, runId: "previous" }), /latest revision/)
  assert.equal(w.state.checks.review.pending, true)
  assert.match(w.state.checks.analysis.notes, /No step named/)
  jobs[1]({ passed: false, notes: "Needs work" })
  jobs[0]({ passed: true, notes: "OK" })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(w.state.checks.execution.notes, "Needs work")
  w.destroy()
})

test("local references are never automatically shared with the connected session", async () => {
  const saved = templates.review()
  const w = createWizard({ savedFlows: [saved] })
  w.start("Weekly pull request review")
  w.advance()
  assert.equal(w.state.decision.recommended, 2)
  w.advance()
  await Promise.resolve()
  assert.equal(w.stage, Stage.build)
  assert.notDeepEqual(w.draftFlow.steps, saved.steps)
  w.destroy()
})

test("agent decisions require valid defaults and distinct alternatives, and pause with the run", async () => {
  const w = createWizard()
  assert.throws(() => w.presentChoice(["One"]), /two to five/)
  assert.throws(() => w.presentChoice(["A", " a "]), /distinct/)
  assert.throws(() => w.presentChoice(["A", "B"], 5), /default/)
  const result = w.presentChoice(["One", "Two"], 1, "Which approach?")
  w.suspend(true)
  assert.equal(w.state.decision.paused, true)
  assert.throws(() => w.presentChoice(["A", "B"]), /current decision/)
  w.suspend(false)
  assert.equal(w.state.decision.paused, false)
  w.choose(0)
  assert.equal(await result, 0)
  assert.equal(w.state.choiceResult.label, "One")
  w.destroy()
})

suite("dry run", () => {
  before(async () => { await (await import("./build.mjs")).bundle() })

  const draft = (...steps) => readDraft(JSON.stringify({ name: "Test", trigger: block("manual", "Start"), steps }))
  const agent = (name = "Summarize") => block("agent", name, { text: "Summarize the input" })
  const check = flow => rehearse(flow, new AbortController().signal)

  test("the real engine reports a passed path", async () => {
    assert.deepEqual(await check(draft(agent())), { passed: true, notes: "Sample path passed" })
  })

  test("the real engine stops at an approval or a tool without passing", async () => {
    for (const step of [
      block("approve", "Sign off", { text: "Approve?" }),
      block("tool", "Post digest", { text: "Post it", role: "Slack" })
    ]) {
      assert.deepEqual(await check(draft(agent(), step, agent("Later"))),
        { partial: true, notes: "Needs manual input at “" + step.name + "”" })
    }
  })

  test("concurrent approvals are still a manual stop", async () => {
    const lists = ["Editor", "Publisher"].map(name => [block("approve", name, { text: "Approve?" })])
    const result = await check(draft(block("parallel", "Reviews", { lists, text: "Compare" })))
    assert.equal(result.partial, true)
    assert.match(result.notes, /^Needs manual input at “(Editor|Publisher)”$/)
  })

  test("cancellation cannot be mistaken for a manual stop", async () => {
    const abort = new AbortController()
    abort.abort()
    await assert.rejects(rehearse(draft(agent()), abort.signal), { name: "AbortError" })
  })

  test("the real engine's action limit is a failure", async () => {
    let step = agent()
    for (let i = 0; i < 3; i++) step = block("repeat", "Loop " + i, { text: "Done?", limit: "20", lists: [[step]] })
    const result = await check(draft(step))
    assert.equal(result.passed, false)
    assert.match(result.notes, /more than 512 actions/)
  })

  test("a stop message alone cannot certify a checkpoint or mask a concurrent failure", () => {
    const waiting = { name: "Approval" }
    const failed = { passed: false, notes: "The dry run could not finish" }
    for (const error of ["Manual checkpoint", new TypeError("private"), undefined, "This run expands to more than 512 actions. private"]) {
      assert.deepEqual(dryRunFailure(error), failed)
    }
    assert.deepEqual(dryRunFailure("private", waiting), failed)
    assert.deepEqual(dryRunFailure("Manual checkpoint", waiting, { name: "Join" }),
      { passed: false, notes: "Failed at “Join”" })
  })

  test("export waits for the dry run, stays blocked on failure and allows a manual checkpoint", async () => {
    let settle, exported = 0
    const w = createWizard({
      verify: () => new Promise((resolve, reject) => { settle = { resolve, reject } }),
      onExport() { exported++ }
    })
    const settled = () => new Promise(resolve => setImmediate(resolve))
    const blocked = () => renderFooter(w.state).includes("disabled")
    w.setDraft(templates.review())
    while (w.stage !== Stage.review) w.tourNext()
    await settled()
    assert.ok(blocked())
    assert.match(renderSidebar(w.state), /when the dry run finishes/)
    w.advance()
    settle.reject("token=secret")
    await settled()
    assert.ok(blocked())
    const failed = renderSidebar(w.state)
    assert.doesNotMatch(failed, /secret|Export when ready/)
    assert.match(failed, /Fix the failed check/)
    assert.match(failed, /data-cfw-action="recheck"/)
    w.advance()
    assert.equal(exported, 0)
    w.recheck()
    await settled()
    settle.resolve({ partial: true, notes: "Needs manual input at “Sign off”" })
    await settled()
    assert.ok(!blocked())
    assert.match(renderSidebar(w.state), /Later steps were not run\. Export when ready/)
    assert.equal(w.state.checks.review.passed, false)
    w.advance()
    assert.equal(exported, 1)
    w.destroy()
  })
})

test("an unrelated word does not produce a spurious choice", () => {
  const w = createWizard({ cards: [{ name: "Release notes", description: "Summarize commits" }] })
  w.start("Summarize invoices for accounting")
  w.advance()
  assert.equal(w.stage, Stage.build)
  assert.equal(w.state.decision, null)
  w.destroy()
})
