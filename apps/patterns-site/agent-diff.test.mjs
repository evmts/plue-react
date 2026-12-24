// Exact block identity and change lists behind the agent's canvas marks.
import assert from "node:assert/strict"
import { test } from "node:test"
import { blockIds, diffFlows, landing, planChanges, summarizeDiff, trace } from "./site/agent-diff.mjs"
import { block, readDraft, templates } from "./site/flow.mjs"
import {
  applyAddBlock, applyConnectOutput, applyDeleteBlock, applyDuplicateBlock, applyManageLanes,
  applyMoveBlock, applyRenameWorkflow, applySetTrigger, applyUpdateBlock, indexNodes
} from "./site/workflow-ops.mjs"

const mutate = {
  add_block: applyAddBlock, connect_output: applyConnectOutput, delete_block: applyDeleteBlock,
  duplicate_block: applyDuplicateBlock, manage_lanes: applyManageLanes, move_block: applyMoveBlock,
  rename_workflow: applyRenameWorkflow, set_trigger: applySetTrigger, update_block: applyUpdateBlock
}
function world(flow = templates.review()) {
  const ids = blockIds()
  ids.sync(flow)
  return { ids, base: { flow, ids: ids.list(flow) } }
}
const change = ({ ids, base }, tool, args) => {
  const next = trace(base.flow, base.ids, draft => mutate[tool](draft, args), ids.nextId)
  return { next, diff: diffFlows(base, next) }
}
const brief = diff => diff.changes.map(c => [c.number, c.type, c.name])

test("tracing leaves the flow byte-for-byte what the mutation alone produces", () => {
  for (const [tool, args] of [
    ["add_block", { kind: "agent", afterNodeIndex: 1 }], ["delete_block", { nodeIndex: 2 }],
    ["move_block", { nodeIndex: 1, parentNodeIndex: 2, laneIndex: 1 }], ["duplicate_block", { nodeIndex: 2 }],
    ["connect_output", { sourceNodeIndex: 1, targetNodeIndex: 3 }], ["set_trigger", { kind: "push" }]
  ]) {
    const w = world(), before = JSON.stringify(w.base.flow)
    const { next } = change(w, tool, args)
    assert.equal(JSON.stringify(next.flow), JSON.stringify(mutate[tool](JSON.parse(before), args).flow), tool)
    assert.equal(JSON.stringify(w.base.flow), before, "the live flow is untouched")
    assert.equal(new Set(next.ids).size, next.ids.length)
    assert.equal(next.ids[0], "trigger")
  }
})

test("each kind of edit names only the blocks it changed", () => {
  const w = world()
  const [, review, branch, fix, summary] = w.base.ids
  let { next, diff } = change(w, "add_block", { kind: "agent", name: "Security", afterNodeIndex: 1 })
  assert.deepEqual(brief(diff), [[1, "added", "Security"]])
  assert.deepEqual(next.ids.filter(id => w.base.ids.includes(id)), w.base.ids)
  assert.equal(summarizeDiff(diff), "Added Security")

  ;({ diff } = change(w, "update_block", { nodeIndex: 1, text: "Look twice", role: "Critic" }))
  assert.deepEqual(diff.changes[0].fields.map(f => [f.label, f.after]), [["instructions", "Look twice"], ["role", "Critic"]])

  ;({ next, diff } = change(w, "move_block", { nodeIndex: 1, parentNodeIndex: 2, laneIndex: 0, index: 0 }))
  assert.deepEqual(brief(diff), [[1, "moved", "Review changes"]])
  assert.deepEqual(next.ids, ["trigger", branch, review, fix, summary])

  ;({ diff } = change(w, "delete_block", { nodeIndex: 2 }))
  assert.equal(diff.changes.length, 1)
  assert.equal(diff.changes[0].inside, 2)
  assert.equal(diff.changes[0].afterId, review)
  assert.deepEqual(diff.changes[0].gap, { parentId: null, laneIndex: 0, index: 1 })
  ;({ diff } = change(w, "delete_block", { nodeIndex: 4 }))
  assert.deepEqual(diff.changes[0].gap, { parentId: branch, laneIndex: 1, index: 0 })

  // The connection adds a hidden key to its source. Only the reader changed.
  ;({ diff } = change(w, "connect_output", { sourceNodeIndex: 1, targetNodeIndex: 3 }))
  assert.deepEqual(diff.changes.map(c => c.id), [fix])
  ;({ diff } = change(w, "rename_workflow", { name: "Gate" }))
  assert.equal(summarizeDiff(diff), "Renamed flow to Gate")
})

test("reordering reports the block that moved, and a removed path does not move its neighbors", () => {
  const steps = ["A", "B", "C", "D"].map(name => block("agent", name))
  const w = world({ name: "Order", trigger: block("manual"), steps })
  assert.deepEqual(brief(change(w, "move_block", { nodeIndex: 1, afterNodeIndex: 4 }).diff), [[1, "moved", "A"]])
  assert.deepEqual(brief(change(w, "move_block", { nodeIndex: 4, afterNodeIndex: 0 }).diff), [[1, "moved", "D"]])

  const lanes = world()
  const wide = change(lanes, "manage_lanes", { nodeIndex: 2, action: "add", label: "Maybe" })
  assert.deepEqual(wide.diff.changes.map(c => [c.type, c.fields[0].label]), [["updated", "paths"]])
  const { diff } = change(lanes, "manage_lanes", { nodeIndex: 2, action: "add" })
  assert.equal(diff.changes.length, 1)
  const three = world(wide.next.flow)
  const cut = change(three, "manage_lanes", { nodeIndex: 2, action: "remove", laneIndex: 0, force: true })
  assert.deepEqual(brief(cut.diff).map(c => c[1]), ["updated", "removed"])
})

test("undo keeps identity, and a new block with a deleted block's name is a new block", () => {
  const { ids, base } = world()
  const saved = JSON.stringify(base.flow)
  const next = trace(base.flow, base.ids, draft => applyUpdateBlock(draft, { nodeIndex: 1, name: "Changed" }), ids.nextId)
  ids.adopt(next.flow, next.ids)
  ids.sync(next.flow)
  const undone = readDraft(saved)
  ids.sync(undone)
  assert.deepEqual(ids.list(undone), base.ids)

  const gone = base.ids[1]
  undone.steps.shift()
  ids.sync(undone)
  undone.steps.unshift(block("agent", "Review changes", { role: "Code reviewer" }))
  ids.sync(undone)
  assert.notEqual(ids.list(undone)[1], gone)
  assert.equal(new Set(ids.list(undone)).size, indexNodes(undone).length)

  ids.sync(templates.research())
  assert.ok(!ids.list(templates.research()).includes(gone))
})

test("a plan applies later edits to earlier results, lands in real gaps and fails as a whole", () => {
  const { ids, base } = world()
  const run = (flow, { tool, arguments: args }) => mutate[tool](flow, args)
  const plan = planChanges(base, [
    { tool: "add_block", arguments: { kind: "agent", name: "Security", afterNodeIndex: 1 } },
    { tool: "update_block", arguments: { nodeIndex: 2, text: "Check secrets" } },
    { tool: "move_block", arguments: { nodeIndex: 4, parentNodeIndex: 3, laneIndex: 1 } }
  ], run, ids.nextId)
  assert.deepEqual(brief(plan.diff), [[1, "added", "Security"], [2, "moved", "Draft requested changes"]])
  assert.equal(plan.flow.steps[1].text, "Check secrets")
  assert.deepEqual(landing(base, plan, plan.diff.changes[0].id), { list: base.flow.steps, index: 1 })
  assert.deepEqual(landing(base, plan, plan.diff.changes[1].id), { list: base.flow.steps[1].lists[1], index: 1 })

  const before = JSON.stringify(base.flow)
  assert.throws(() => planChanges(base, [
    { tool: "rename_workflow", arguments: { name: "Half" } }, { tool: "delete_block", arguments: { nodeIndex: 40 } }
  ], run, ids.nextId), /Change 2: Invalid nodeIndex/)
  assert.throws(() => planChanges(base, [], run, ids.nextId), /1 to 20/)
  assert.throws(() => planChanges(base, [{ tool: "rename_workflow", arguments: { name: base.flow.name } }], run, ids.nextId), /leave the flow/)
  assert.equal(JSON.stringify(base.flow), before)
})
