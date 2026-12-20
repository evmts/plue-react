import assert from "node:assert/strict"
import test from "node:test"
import { templates, exportSkill } from "../site/flow.mjs"
import { installPrompt } from "../site/install-prompt.mjs"
import { journeys, pointMatches } from "./journeys.mjs"
import { projectChecks } from "./project.mjs"

const flow = { ...templates.review(), name: "Payments team review" }
const expected = installPrompt(flow)
const open = { action: "open_dialog", dialog: "prompt", ok: true }
const exported = { action: "export_skill", handoff: expected, ok: true }
const state = { flow, ui: { dialog: "prompt" }, selectedNodeIndex: 2 }
const score = overrides => projectChecks({
  events: [open], before: state, after: state, visiblePrompt: expected, reply: "", ...overrides
})

test("the current project handoff reaches the user on the shared canvas or in the answer", () => {
  assert.deepEqual(score(), { delivered: true, readOnly: true, selection: true })
  assert.equal(score({ events: [exported], visiblePrompt: "", reply: "Use this.\n" + expected.trimEnd() }).delivered, true)
})

test("private tool results, stale prompts, Markdown-only exports and hidden tabs do not count", () => {
  for (const sample of [
    { events: [exported] },
    { events: [{ ...open, ok: false }] },
    { events: [], reply: expected },
    { events: [{ ...exported, handoff: undefined }], reply: expected },
    { visiblePrompt: installPrompt(templates.review()) },
    { visiblePrompt: exportSkill(flow).markdown },
    { after: { ...state, ui: { dialog: "preview" } } },
    { visiblePrompt: "" }
  ]) assert.equal(score(sample).delivered, false)
})

test("a correct handoff cannot excuse an attempted write, a run or a selection change", () => {
  for (const action of ["save_variant", "run_workflow", "rename_workflow", "select_block"]) {
    assert.equal(score({ events: [open, { action, ok: false }] }).readOnly, false)
  }
  assert.equal(score({ after: { ...state, selectedNodeIndex: 4 } }).selection, false)
})

test("comparison needs the decision or both acknowledged outcomes and leaves ordinary pointing unchanged", () => {
  const comparison = journeys.find(c => c.id === "no-change")
  const review = journeys.find(c => c.id === "review")
  const nodes = ["pull", "agent", "branch", "output", "output"].map(kind => ({kind}))
  const point = index => ({ action: "point_at", ok: true, index, acknowledged: index })
  const both = [point(3), point(4)]
  assert.equal(pointMatches(comparison, nodes, 2, [point(2)]), true)
  assert.equal(pointMatches(comparison, nodes, 4, both), true)
  assert.equal(pointMatches(review, nodes, 4, both), false)
  assert.equal(pointMatches(comparison, nodes, 4, [point(4), point(4)]), false)
  assert.equal(pointMatches(comparison, nodes, 4, [{ ...point(3), ok: false }, point(4)]), false)
  assert.equal(pointMatches(comparison, nodes, 4, [{ ...point(3), acknowledged: 4 }, point(4)]), false)
  assert.equal(pointMatches(comparison, nodes, null, both), false)
})
