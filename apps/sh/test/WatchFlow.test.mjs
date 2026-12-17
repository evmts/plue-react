import { expect, it } from "vitest"
import { flowView } from "../scripts/watch-flow.mjs"

const chunk = (sequence, kind, payload = {}, runId = "r1") => JSON.stringify({
  type: "chunk", data: { sequence, kind, payload, occurredAt: sequence * 100, runId },
})
const engine = (sequence, eventType, payload) => chunk(sequence, "control.engine.event", {
  version: 1, executionId: "run", generation: 0, sequence, eventId: "e" + sequence,
  sourceId: "engine", sourceSequence: sequence, emittedAtMs: sequence * 100, eventType: "flows.engine." + eventType, payload, meta: {},
})
const plan = (id, ...dependsOn) => ({ id, tier: "sealed", kind: "action", action: "fixture/Test", dependsOn })

it("uses the recorded graph as it grows, omitting raw inputs, outputs and log messages", () => {
  const { append, read } = flowView()
  expect(read()).toBeUndefined()
  append(chunk(0, "control.run.accepted", { run: { flowId: "fixture" } }))
  append(engine(1, "plan-recorded", { graph: { nodes: [plan("a")] } }))
  append(engine(2, "node-scheduled", { nodeId: "a", kind: "action", attempt: 1, input: "private" }))
  expect(read()).toMatchObject({ id: "r1", title: "fixture", status: "running", results: [{ label: "fixture/Test", status: "running" }] })
  append(engine(3, "subgraph-appended", { graph: { nodes: [plan("b", "a")] } }))
  expect(read().results[1]).toEqual({ label: "fixture/Test · 2", needs: ["fixture/Test"], status: "waiting" })
  append(engine(4, "node-settled", { nodeId: "a", outcome: "failed", attempts: 1, output: "private" }))
  append(chunk(5, "control.run.failed", { message: "private" }))
  append(JSON.stringify({ type: "done", ok: true }))
  expect(read()).toMatchObject({
    status: "failed", results: [{ status: "failed", durationMs: 200 }, { status: "skipped", needs: ["fixture/Test"] }],
  })
  expect(JSON.stringify(read())).not.toContain("private")
  expect(read()).toBe(read())
})

it("keeps expanded records and rejects a mixed or malformed stream", () => {
  const { append, read } = flowView()
  append(chunk(2, "control.run.running"))
  append(chunk(2, "control.run.completed"))
  expect(read()).toMatchObject({ status: "passed", revision: 2, results: [] })
  expect(() => append(chunk(1, "control.run.running"))).toThrow()
  expect(() => append(chunk(3, "control.run.running", {}, "r2"))).toThrow()
  expect(() => append('{"type":"error"}')).toThrow()
})
