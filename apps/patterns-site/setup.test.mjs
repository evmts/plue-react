import assert from "node:assert/strict"
import test from "node:test"
import { block, templates } from "./site/flow.mjs"
import { assignments, selection } from "./site/setup.mjs"
import { bind, outline } from "./site/providers.mjs"

test("assignment fuzz across moves, clones, deletes, and account switches", () => {
  let seed = 412
  const random = n => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) % n
  const flow = templates.review()
  const state = assignments(flow, "team")
  const original = [...flow.steps]
  original.forEach((step, i) => state.steps.set(step, { agent: String(i) }))
  for (let i = 0; i < 500; i++) {
    const [step] = flow.steps.splice(random(flow.steps.length), 1)
    if (step && random(3)) flow.steps.splice(random(flow.steps.length + 1), 0, step)
    if (flow.steps.length < 10) flow.steps.push(structuredClone(original[random(2)]))
    const picks = selection(flow, state).agents.steps
    for (const { at, step } of outline(flow)) {
      const id = original.indexOf(step)
      assert.equal(picks[at]?.agent, id < 0 ? undefined : String(id))
    }
  }
  assert.deepEqual(selection(flow, assignments(flow, "other")).agents.steps, {})
})

test("tools receive only the approved GitHub identifiers", () => {
  const flow = templates.review()
  flow.steps = [block("tool", "Read", { role: "github.read" })]
  const github = { installation: "app", revision: 1, repository: "repo" }
  const pick = { account: "team", github: { ...github, extra: "ignore" } }
  const registry = { account: "team", github: { installations: [{
    id: "app", account: "team", revision: 1, available: true, repositories: [{ id: "repo", available: true }]
  }] } }
  const host = { tools: new Map([["github.read", request => request.github]]) }
  const bound = bind(flow, pick, registry, host)
  pick.github.repository = "another"
  assert.deepEqual(bound.host.tools.get("github.read")({}), github)
})
