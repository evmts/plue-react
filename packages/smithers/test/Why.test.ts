import { NodeCrypto, NodeServices } from "@effect/platform-node"
import * as Audience from "@smthrs/build-cli/Audience"
import type { ControlSchema } from "@smthrs/control"
import { NodeRuntime } from "@smthrs/platform-node"
import { Effect } from "effect"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { makeCli } from "../src/Cli.ts"
import type * as Bridge from "../src/cli/ControlBridge.ts"
import * as Why from "../src/diagnosis/Why.ts"
import * as WhyRender from "../src/diagnosis/WhyRender.ts"
import * as NodeControl from "../src/NodeControl.ts"

type CE = ControlSchema.ControlEvent
type JsonObject = { readonly [key: string]: Json }
type Json = string | number | boolean | null | ReadonlyArray<Json> | JsonObject

const directories: Array<string> = []
const temporary = async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "smthrs-why-")))
  directories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

const initStore = async (directory: string) => {
  await Effect.runPromise(Effect.void.pipe(
    Effect.provide(NodeRuntime.storage(join(directory, ".flows", "engine.db"), directory)),
    Effect.provide(NodeServices.layer),
    Effect.provide(NodeCrypto.layer)
  ))
  await Effect.runPromise(Effect.void.pipe(Effect.provide(NodeControl.engineDurable(directory).runtime)))
  return new DatabaseSync(join(directory, ".flows", "control.db"))
}

const insertRun = (
  db: DatabaseSync,
  runId: string,
  flowId: string,
  status = "completed",
  extra: Record<string, string | undefined> = {}
) => {
  db.prepare(
    "INSERT INTO control_plans(plan_id,card_json,decoded_input_json,decision) VALUES(?,?,'{}','approved')"
  ).run(`plan-${runId}`, "{}")
  const sqlStatus = status === "parked" ? "suspended" : status
  const waitingReason = extra.waitingReason
  db.prepare(
    "INSERT INTO flows_runs(run_id,status,created_at_ms,waiting_reason,state_json) VALUES(?,?,0,?,?)"
  ).run(
    runId,
    sqlStatus,
    waitingReason ?? null,
    JSON.stringify({
      runId,
      flowId,
      planId: `plan-${runId}`,
      status,
      createdAt: 0,
      updatedAt: 10_000,
      ...Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== undefined))
    })
  )
}

const insertEvents = (
  db: DatabaseSync,
  runId: string,
  events: ReadonlyArray<{ seq: number; kind: string; at: number; payload: Json }>
) => {
  const insert = db.prepare(
    "INSERT INTO flows_journal_events(run_id,seq,event_id,source_id,source_seq,emitted_at_ms,event_type,payload_json,meta_json) VALUES(?,?,?,'fixture',?,?,?,?,'{}')"
  )
  for (const e of events) {
    insert.run(runId, e.seq, `event-${runId}-${e.seq}`, e.seq, e.at, e.kind, JSON.stringify(e.payload))
  }
}

const enginePayload = (
  eventType: string,
  payload: JsonObject,
  executionId = "exec-1"
): JsonObject => ({ eventType, executionId, payload })

const graphPayload = (
  nodes: ReadonlyArray<{ id: string; dependsOn: ReadonlyArray<string> }>,
  digest?: string
): JsonObject =>
  enginePayload("flows.engine.plan-recorded", {
    graph: { nodes: nodes as unknown as Json },
    ...(digest !== undefined ? { digest } : {})
  })

const settledPayload = (
  nodeId: string,
  outcome: string,
  stepKeyDigests: ReadonlyArray<string> = [],
  executionId = "exec-1"
): JsonObject =>
  enginePayload(
    "flows.engine.node-settled",
    { nodeId, outcome, stepKeyDigests: stepKeyDigests as unknown as Json },
    executionId
  )

const invalidatedPayload = (nodeId: string): JsonObject => enginePayload("flows.engine.node-invalidated", { nodeId })

const cacheHitPayload = (keyDigest: string, recordedRunId: string, recordedEventSeq: number): JsonObject =>
  enginePayload("flows.engine.cache-provenance", { keyDigest, recordedRunId, recordedEventSeq })

const cacheMissPayload = (keyDigest: string, action: string): JsonObject =>
  enginePayload("flows.engine.cache-provenance", { keyDigest, action })

const ce = (seq: number, kind: string, at: number, payload: Json): CE => ({
  sequence: seq,
  kind,
  occurredAt: at,
  payload
})

const ek = "control.engine.event"

const runInfo = (id: string, flowId = "test/build"): { runId: string; flowId: string } => ({ runId: id, flowId })

// ---------------------------------------------------------------------------
// Pure API tests
// ---------------------------------------------------------------------------

describe("Why pure API", () => {
  it("reports unchanged runs with identical step key digests and cache hits", () => {
    const graph = graphPayload([
      { id: "A", dependsOn: [] },
      { id: "B", dependsOn: ["A"] }
    ], "plan-1")
    const baseEvents: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, cacheHitPayload("d1", "old", 1)),
      ce(3, ek, 2, settledPayload("A", "clean", ["d1"])),
      ce(4, ek, 3, cacheHitPayload("d2", "old", 2)),
      ce(5, ek, 4, settledPayload("B", "clean", ["d2"]))
    ]
    const targetEvents: ReadonlyArray<CE> = [
      ce(1, ek, 0, graphPayload([{ id: "A", dependsOn: [] }, { id: "B", dependsOn: ["A"] }], "plan-1")),
      ce(2, ek, 1, cacheHitPayload("d1", "old", 1)),
      ce(3, ek, 2, settledPayload("A", "clean", ["d1"])),
      ce(4, ek, 3, cacheHitPayload("d2", "old", 2)),
      ce(5, ek, 4, settledPayload("B", "clean", ["d2"]))
    ]
    const d = Why.diagnoseRebuild(baseEvents, targetEvents, runInfo("base"), runInfo("target"))
    expect(d.diffs).toEqual([])
    expect(d.summary).toBe("no step-level differences found")
    expect(d.downstream).toEqual([])
    expect(d.planIdentity).toBe("unchanged")
    expect(d.gaps).toEqual([])
    expect(d.targetSteps[0]!.cacheSequence).toBe(2)
  })

  it("detects changed step key digests", () => {
    const graph = graphPayload([{ id: "A", dependsOn: [] }])
    const base: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("A", "built", ["d1"]))
    ]
    const target: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("A", "built", ["d2"]))
    ]
    const d = Why.diagnoseRebuild(base, target, runInfo("base"), runInfo("target"))
    expect(d.diffs).toHaveLength(1)
    expect(d.diffs[0]!.kind).toBe("step_key_changed")
    expect(d.earliest!.nodeId).toBe("A")
  })

  it("detects cache hit vs expired", () => {
    const graph = graphPayload([{ id: "A", dependsOn: [] }])
    const base: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, cacheHitPayload("d1", "old-run", 5)),
      ce(3, ek, 2, settledPayload("A", "clean", ["d1"]))
    ]
    const target: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, cacheMissPayload("d1", "expired")),
      ce(3, ek, 2, settledPayload("A", "built", ["d1"]))
    ]
    const d = Why.diagnoseRebuild(base, target, runInfo("base"), runInfo("target"))
    expect(d.diffs).toHaveLength(1)
    expect(d.diffs[0]).toMatchObject({
      kind: "cache_decision_changed",
      baseCacheTag: "hit",
      targetCacheTag: "expired"
    })
  })

  it("reports missing telemetry with cause unknown", () => {
    const d = Why.diagnoseRebuild([], [], runInfo("base"), runInfo("target"))
    expect(d.summary).toContain("cause unknown")
    expect(d.summary).toContain("missing engine telemetry")
    expect(d.gaps.some((g) => g.includes("cannot determine cause"))).toBe(true)
  })

  it("uses latest cache observation when same digest has hit then expiry", () => {
    const graph = graphPayload([{ id: "A", dependsOn: [] }])
    const events: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, cacheHitPayload("d1", "old", 1)),
      ce(3, ek, 2, cacheMissPayload("d1", "expired")),
      ce(4, ek, 3, settledPayload("A", "built", ["d1"]))
    ]
    const steps = Why.extractSteps(events)
    expect(steps[0]!.cacheTag).toBe("expired")
    expect(steps[0]!.cacheSequence).toBe(3)
  })

  it("handles partial key digests gracefully", () => {
    const graph = graphPayload([{ id: "A", dependsOn: [] }])
    const base: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("A", "built", []))
    ]
    const target: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("A", "built", ["d1"]))
    ]
    const d = Why.diagnoseRebuild(base, target, runInfo("base"), runInfo("target"))
    expect(d.diffs).toEqual([])
  })

  it("never exposes raw digests in public step evidence", () => {
    const graph = graphPayload([{ id: "A", dependsOn: [] }])
    const events: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("A", "built", ["secret-digest"]))
    ]
    const steps = Why.extractSteps(events)
    expect(steps).toHaveLength(1)
    const json = JSON.stringify(steps)
    expect(json).not.toContain("secret-digest")
    expect(steps[0]).not.toHaveProperty("stepKeyDigests")
  })

  it("computes multi-hop downstream with dependency paths and deduplicates diamond edges", () => {
    const graph = graphPayload([
      { id: "A", dependsOn: [] },
      { id: "B", dependsOn: ["A"] },
      { id: "C", dependsOn: ["A"] },
      { id: "D", dependsOn: ["B", "C"] }
    ])
    const base: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("A", "built", ["d1"])),
      ce(3, ek, 2, settledPayload("B", "built", ["d2"])),
      ce(4, ek, 3, settledPayload("C", "built", ["d3"])),
      ce(5, ek, 4, settledPayload("D", "built", ["d4"]))
    ]
    const target: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("A", "built", ["d1-changed"])),
      ce(3, ek, 2, settledPayload("B", "built", ["d2"])),
      ce(4, ek, 3, settledPayload("C", "built", ["d3"])),
      ce(5, ek, 4, settledPayload("D", "built", ["d4"]))
    ]
    const d = Why.diagnoseRebuild(base, target, runInfo("base"), runInfo("target"))
    expect(d.earliest!.nodeId).toBe("A")
    expect(d.downstream.map((n) => n.nodeId).sort()).toEqual(["B", "C", "D"])
    expect(d.downstream.filter((n) => n.nodeId === "D")).toHaveLength(1)
    const dNode = d.downstream.find((n) => n.nodeId === "D")!
    expect(dNode.dependencyPath.length).toBeGreaterThan(2)
    expect(dNode.dependencyPath[0]).toBe("A")
    expect(dNode.dependencyPath[dNode.dependencyPath.length - 1]).toBe("D")
  })

  it("refuses to compare runs with multiple execution IDs and returns empty steps", () => {
    const graph = graphPayload([{ id: "A", dependsOn: [] }])
    const events: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("A", "built", ["d1"], "exec-1")),
      ce(3, ek, 2, settledPayload("A", "built", ["d2"], "exec-2"))
    ]
    const d = Why.diagnoseRebuild(events, events, runInfo("base"), runInfo("target"))
    expect(d.gaps.some((g) => g.includes("multiple execution IDs"))).toBe(true)
    expect(d.gaps.some((g) => g.includes("step comparison refused"))).toBe(true)
    expect(d.baseSteps).toEqual([])
    expect(d.targetSteps).toEqual([])
    expect(d.summary).toContain("step comparison unavailable")
  })

  it("diagnoses first failure and traces reachable downstream", () => {
    const graph = graphPayload([
      { id: "A", dependsOn: [] },
      { id: "B", dependsOn: ["A"] },
      { id: "C", dependsOn: ["B"] }
    ])
    const events: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("A", "failed")),
      ce(3, ek, 2, settledPayload("B", "skipped"))
    ]
    const d = Why.diagnoseFirstFailure(events, { runId: "run-1", flowId: "f" })
    expect(d.summary).toBe("first failure: A")
    expect(d.evidence).toContainEqual({ key: "first_failed_step", value: "A" })
    expect(d.evidence).toContainEqual({ key: "event_sequence", value: "2" })
    const downstreamEvidence = d.evidence.filter((e) => e.key === "downstream")
    expect(downstreamEvidence).toHaveLength(2)
    expect(d.evidence.some((e) => e.key === "downstream_reachable")).toBe(true)
  })

  it("refuses first-failure with multiple execution IDs", () => {
    const graph = graphPayload([{ id: "A", dependsOn: [] }])
    const events: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("A", "failed", [], "exec-1")),
      ce(3, ek, 2, settledPayload("A", "failed", [], "exec-2"))
    ]
    const d = Why.diagnoseFirstFailure(events, { runId: "run-1", flowId: "f" })
    expect(d.summary).toContain("step analysis unavailable")
    expect(d.gaps.some((g) => g.includes("multiple execution IDs"))).toBe(true)
    expect(d.evidence).toEqual([])
  })

  it("ignores unrelated outer lifecycle executionIds; single inner graph works", () => {
    const lifecyclePayload = (eventType: string, executionId: string): JsonObject => ({
      eventType,
      executionId,
      payload: {}
    })
    const graph = graphPayload([
      { id: "A", dependsOn: [] },
      { id: "B", dependsOn: ["A"] }
    ])
    const base: ReadonlyArray<CE> = [
      ce(1, ek, 0, lifecyclePayload("control.status.observed", "parent-run")),
      ce(2, ek, 1, lifecyclePayload("time-travel.effect-boundary", "parent-run")),
      ce(3, ek, 2, graph),
      ce(4, ek, 3, settledPayload("A", "built", ["d1"])),
      ce(5, ek, 4, settledPayload("B", "built", ["d2"]))
    ]
    const target: ReadonlyArray<CE> = [
      ce(1, ek, 0, lifecyclePayload("control.status.observed", "parent-run")),
      ce(2, ek, 1, graph),
      ce(3, ek, 2, settledPayload("A", "built", ["d1-new"])),
      ce(4, ek, 3, settledPayload("B", "built", ["d2"]))
    ]
    const d = Why.diagnoseRebuild(base, target, runInfo("base"), runInfo("target"))
    expect(d.baseSteps).toHaveLength(2)
    expect(d.targetSteps).toHaveLength(2)
    expect(d.earliest!.nodeId).toBe("A")
    expect(d.earliest!.kind).toBe("step_key_changed")
    expect(d.gaps.every((g) => !g.includes("multiple execution IDs"))).toBe(true)
  })

  it("refuses two separate node graphs from distinct graph executions", () => {
    const graph1 = enginePayload("flows.engine.plan-recorded", {
      graph: { nodes: [{ id: "A", dependsOn: [] }] as unknown as Json }
    }, "exec-1")
    const graph2 = enginePayload("flows.engine.plan-recorded", {
      graph: { nodes: [{ id: "B", dependsOn: [] }] as unknown as Json }
    }, "exec-2")
    const events: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph1),
      ce(2, ek, 1, settledPayload("A", "built", [], "exec-1")),
      ce(3, ek, 2, graph2),
      ce(4, ek, 3, settledPayload("B", "built", [], "exec-2"))
    ]
    const d = Why.diagnoseRebuild(events, events, runInfo("base"), runInfo("target"))
    expect(d.baseSteps).toEqual([])
    expect(d.gaps.some((g) => g.includes("multiple execution IDs"))).toBe(true)
  })

  it("handles wrapper nodes with no step key digests without diff noise", () => {
    const graph = graphPayload([
      { id: "wrapper", dependsOn: [] },
      { id: "inner", dependsOn: ["wrapper"] }
    ])
    const base: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("wrapper", "built", [])),
      ce(3, ek, 2, settledPayload("inner", "built", ["d1"]))
    ]
    const target: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("wrapper", "built", [])),
      ce(3, ek, 2, settledPayload("inner", "built", ["d1"]))
    ]
    const d = Why.diagnoseRebuild(base, target, runInfo("base"), runInfo("target"))
    expect(d.diffs).toEqual([])
    expect(d.gaps.some((g) => g.includes("no linked cache decision"))).toBe(true)
    const steps = Why.extractSteps(base)
    expect(steps.find((s) => s.nodeId === "wrapper")!.cacheTag).toBeUndefined()
  })

  it("reports no failure when all steps pass", () => {
    const graph = graphPayload([{ id: "A", dependsOn: [] }])
    const events: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("A", "built"))
    ]
    const d = Why.diagnoseFirstFailure(events, { runId: "run-1", flowId: "f" })
    expect(d.summary).toBe("no step-level failure found")
    expect(d.gaps).toContain("no node-settled failure event found")
  })

  it("diagnoses why-waiting for a parked run", () => {
    const d = Why.diagnoseWhyWaiting({
      runId: "run-1",
      flowId: "f",
      status: "parked",
      waitingReason: "approval"
    })
    expect(d.summary).toBe("parked: approval")
    expect(d.evidence).toContainEqual({ key: "status", value: "parked" })
    expect(d.evidence).toContainEqual({ key: "waitingReason", value: "approval" })
  })

  it("diagnoses why-waiting for a non-waiting run", () => {
    const d = Why.diagnoseWhyWaiting({ runId: "run-1", flowId: "f", status: "completed" })
    expect(d.summary).toContain("not in a waiting state")
    expect(d.gaps).toContain("status is completed")
  })

  it("what-changed returns question what-changed", () => {
    const d = Why.diagnoseWhatChanged([], [], runInfo("base"), runInfo("target"))
    expect(d.question).toBe("what-changed")
  })

  it("detects invalidated nodes", () => {
    const graph = graphPayload([{ id: "A", dependsOn: [] }])
    const base: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("A", "built", ["d1"]))
    ]
    const target: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, invalidatedPayload("A")),
      ce(3, ek, 2, settledPayload("A", "built", ["d1"]))
    ]
    const d = Why.diagnoseRebuild(base, target, runInfo("base"), runInfo("target"))
    expect(d.diffs).toHaveLength(1)
    expect(d.diffs[0]!.kind).toBe("invalidated")
  })

  it("detects execution digest changed", () => {
    const d = Why.diagnoseRebuild(
      [],
      [],
      { runId: "base", flowId: "f", executionDigest: "aaa" },
      { runId: "target", flowId: "f", executionDigest: "bbb" }
    )
    expect(d.diffs.some((diff) => diff.kind === "execution_digest_changed")).toBe(true)
  })

  it("handles projection gaps", () => {
    const events: ReadonlyArray<CE> = [
      ce(1, "control.engine.projection-gap", 0, null)
    ]
    const d = Why.diagnoseRebuild(events, [], runInfo("base"), runInfo("target"))
    expect(d.hasProjectionGap).toBe(true)
    expect(d.gaps).toContain("projection gap; evidence may be incomplete")
  })

  it("leaves cacheTag undefined when no provenance matched key digests", () => {
    const graph = graphPayload([{ id: "A", dependsOn: [] }])
    const events: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("A", "built", ["d-no-provenance"]))
    ]
    const steps = Why.extractSteps(events)
    expect(steps).toHaveLength(1)
    expect(steps[0]!.cacheTag).toBeUndefined()
  })

  it("one side has steps, other side empty: cause unknown", () => {
    const graph = graphPayload([{ id: "A", dependsOn: [] }])
    const target: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("A", "built", ["d1"]))
    ]
    const d = Why.diagnoseRebuild([], target, runInfo("base"), runInfo("target"))
    expect(d.summary).toContain("cause unknown")
    expect(d.gaps.some((g) => g.includes("cannot determine cause"))).toBe(true)
    expect(d.planIdentity).toBe("unknown")
  })

  it("target-only expiry vs unknown baseline reports cause unknown, not no-diff", () => {
    const graph = graphPayload([{ id: "A", dependsOn: [] }])
    const target: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, cacheMissPayload("d1", "expired")),
      ce(3, ek, 2, settledPayload("A", "built", ["d1"]))
    ]
    const d = Why.diagnoseRebuild([], target, runInfo("base"), runInfo("target"))
    expect(d.summary).toContain("cause unknown")
    expect(d.targetSteps[0]!.cacheTag).toBe("expired")
    expect(d.targetSteps[0]!.cacheSequence).toBe(2)
    expect(d.planIdentity).toBe("unknown")
    expect(d.earliest).toBeUndefined()
  })

  it("reports plan identity unchanged when digests match", () => {
    const graph = graphPayload([{ id: "A", dependsOn: [] }], "plan-digest-1")
    const base: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("A", "built", ["d1"]))
    ]
    const target: ReadonlyArray<CE> = [
      ce(1, ek, 0, graphPayload([{ id: "A", dependsOn: [] }], "plan-digest-1")),
      ce(2, ek, 1, settledPayload("A", "built", ["d2"]))
    ]
    const d = Why.diagnoseRebuild(base, target, runInfo("base"), runInfo("target"))
    expect(d.planIdentity).toBe("unchanged")
    expect(d.gaps.some((g) => g.includes("step keys can be run-specific"))).toBe(true)
  })

  it("reports plan identity changed when digests differ", () => {
    const base: ReadonlyArray<CE> = [
      ce(1, ek, 0, graphPayload([{ id: "A", dependsOn: [] }], "digest-v1")),
      ce(2, ek, 1, settledPayload("A", "built", ["d1"]))
    ]
    const target: ReadonlyArray<CE> = [
      ce(1, ek, 0, graphPayload([{ id: "A", dependsOn: [] }], "digest-v2")),
      ce(2, ek, 1, settledPayload("A", "built", ["d2"]))
    ]
    const d = Why.diagnoseRebuild(base, target, runInfo("base"), runInfo("target"))
    expect(d.planIdentity).toBe("changed")
  })

  it("reports plan identity unknown when no digests available", () => {
    const graph = graphPayload([{ id: "A", dependsOn: [] }])
    const events: ReadonlyArray<CE> = [
      ce(1, ek, 0, graph),
      ce(2, ek, 1, settledPayload("A", "built", ["d1"]))
    ]
    const d = Why.diagnoseRebuild(events, events, runInfo("base"), runInfo("target"))
    expect(d.planIdentity).toBe("unknown")
  })

  it("step_key_changed with no cache decisions and unchanged plan carries caveat", () => {
    const base: ReadonlyArray<CE> = [
      ce(1, ek, 0, graphPayload([{ id: "A", dependsOn: [] }], "same")),
      ce(2, ek, 1, settledPayload("A", "built", ["key-a"]))
    ]
    const target: ReadonlyArray<CE> = [
      ce(1, ek, 0, graphPayload([{ id: "A", dependsOn: [] }], "same")),
      ce(2, ek, 1, settledPayload("A", "built", ["key-b"]))
    ]
    const d = Why.diagnoseRebuild(base, target, runInfo("base"), runInfo("target"))
    expect(d.diffs[0]!.kind).toBe("step_key_changed")
    expect(d.planIdentity).toBe("unchanged")
    expect(d.gaps.some((g) => g.includes("step keys can be run-specific"))).toBe(true)
  })

  it("never exposes plan digests in output", () => {
    const base: ReadonlyArray<CE> = [
      ce(1, ek, 0, graphPayload([{ id: "A", dependsOn: [] }], "secret-plan-digest")),
      ce(2, ek, 1, settledPayload("A", "built", []))
    ]
    const d = Why.diagnoseRebuild(base, base, runInfo("base"), runInfo("target"))
    const json = JSON.stringify(d)
    expect(json).not.toContain("secret-plan-digest")
  })
})

// ---------------------------------------------------------------------------
// WhyRender tests
// ---------------------------------------------------------------------------

describe("WhyRender", () => {
  it("shows both outcome and cache tag in diffDetail", () => {
    const d: Why.Diagnosis = {
      question: "why-rebuild",
      baseRunId: "base",
      targetRunId: "target",
      flowId: "f",
      summary: "cache_decision_changed at A",
      planIdentity: "changed",
      earliest: {
        nodeId: "A",
        kind: "cache_decision_changed",
        baseSequence: 2,
        targetSequence: 5,
        baseOutcome: "clean",
        targetOutcome: "built",
        baseCacheTag: "hit",
        targetCacheTag: "expired"
      },
      diffs: [{
        nodeId: "A",
        kind: "cache_decision_changed",
        baseSequence: 2,
        targetSequence: 5,
        baseOutcome: "clean",
        targetOutcome: "built",
        baseCacheTag: "hit",
        targetCacheTag: "expired"
      }],
      downstream: [],
      baseSteps: [],
      targetSteps: [],
      gaps: [],
      hasProjectionGap: false
    }
    const output = WhyRender.render(d)
    expect(output).toContain("clean -> built")
    expect(output).toContain("cache: hit -> expired")
    expect(output).toContain("seq: 2 -> 5")
  })

  it("renders plan identity in human output", () => {
    const d: Why.Diagnosis = {
      question: "why-rebuild",
      baseRunId: "b",
      targetRunId: "t",
      flowId: "f",
      summary: "no step-level differences found",
      planIdentity: "unknown",
      earliest: undefined,
      diffs: [],
      downstream: [],
      baseSteps: [],
      targetSteps: [],
      gaps: [],
      hasProjectionGap: false
    }
    const output = WhyRender.render(d)
    expect(output).toContain("Plan")
    expect(output).toContain("unknown (no plan digest available)")
  })

  it("renders downstream with multi-hop dependency paths", () => {
    const d: Why.Diagnosis = {
      question: "why-rebuild",
      baseRunId: "base",
      targetRunId: "target",
      flowId: "f",
      summary: "step_key_changed at A (2 downstream)",
      planIdentity: "changed",
      earliest: {
        nodeId: "A",
        kind: "step_key_changed",
        baseSequence: 1,
        targetSequence: 1,
        baseOutcome: undefined,
        targetOutcome: undefined,
        baseCacheTag: undefined,
        targetCacheTag: undefined
      },
      diffs: [],
      downstream: [
        { nodeId: "B", observedOutcome: "built", sequence: 2, dependencyPath: ["A", "B"] },
        { nodeId: "C", observedOutcome: "failed", sequence: 3, dependencyPath: ["A", "B", "C"] }
      ],
      baseSteps: [],
      targetSteps: [],
      gaps: [],
      hasProjectionGap: false
    }
    const output = WhyRender.render(d)
    expect(output).toContain("B(built)")
    expect(output).toContain("C(failed) via B")
  })

  it("renders single-run diagnosis", () => {
    const d: Why.SingleRunDiagnosis = {
      question: "first-failure",
      runId: "run-1",
      flowId: "f",
      summary: "first failure: A",
      evidence: [
        { key: "first_failed_step", value: "A" },
        { key: "event_sequence", value: "5" }
      ],
      gaps: []
    }
    const output = WhyRender.renderSingle(d)
    expect(output).toContain("first-failure")
    expect(output).toContain("run-1")
    expect(output).toContain("first failure: A")
    expect(output).toContain("first_failed_step")
  })
})

// ---------------------------------------------------------------------------
// CLI integration tests (in-process via makeCli.serve)
// ---------------------------------------------------------------------------

const recorded = async (opts: {
  runs: ReadonlyArray<{
    id: string
    flowId: string
    status?: string
    waitingReason?: string
    executionDigest?: string
    events: ReadonlyArray<{ seq: number; kind: string; at: number; payload: Json }>
  }>
}) => {
  const directory = await temporary()
  const db = await initStore(directory)
  try {
    for (const r of opts.runs) {
      insertRun(db, r.id, r.flowId, r.status ?? "completed", {
        ...(r.waitingReason !== undefined ? { waitingReason: r.waitingReason } : {}),
        ...(r.executionDigest !== undefined ? { executionDigest: r.executionDigest } : {})
      })
      insertEvents(db, r.id, r.events)
    }
  } finally {
    db.close()
  }
  return directory
}

const invoke = async (root: string, args: Array<string>, tty = false) => {
  const result = { stdout: "", stderr: "", codes: [] as Array<number> }
  const terminal = (key: "stdout" | "stderr") => ({
    isTTY: tty,
    columns: 120,
    write: (text: string) => {
      result[key] += text
    }
  })
  const runtime: Bridge.Runtime = {
    environment: { SMITHERS_BACKEND: "sqlite" },
    stdout: terminal("stdout"),
    stderr: terminal("stderr")
  }
  const presentation = Audience.fromArguments(args, { env: runtime.environment, stdout: tty, stderr: tty })
  await makeCli({ ...runtime, presentation }).serve(
    Audience.incurArguments([...args, "--root", root], presentation),
    {
      env: runtime.environment,
      stdout: (text) => {
        result.stdout += text
      },
      exit: (code) => {
        result.codes.push(code)
      }
    }
  )
  return result
}

describe("runs why CLI", { timeout: 120_000 }, () => {
  it("returns JSON diagnosis for why-rebuild", async () => {
    const graph = graphPayload([
      { id: "A", dependsOn: [] },
      { id: "B", dependsOn: ["A"] }
    ])
    const root = await recorded({
      runs: [
        {
          id: "base-1",
          flowId: "test/build",
          events: [
            { seq: 1, kind: ek, at: 0, payload: graph },
            { seq: 2, kind: ek, at: 1, payload: settledPayload("A", "built", ["d1"]) },
            { seq: 3, kind: ek, at: 2, payload: settledPayload("B", "built", ["d2"]) }
          ]
        },
        {
          id: "target-1",
          flowId: "test/build",
          events: [
            { seq: 1, kind: ek, at: 0, payload: graph },
            { seq: 2, kind: ek, at: 1, payload: settledPayload("A", "built", ["d1-changed"]) },
            { seq: 3, kind: ek, at: 2, payload: settledPayload("B", "built", ["d2"]) }
          ]
        }
      ]
    })
    const result = await invoke(root, ["runs", "why", "target-1", "--base", "base-1", "--json"])
    expect(result.codes).toEqual([])
    const d = JSON.parse(result.stdout) as Why.Diagnosis
    expect(d.question).toBe("why-rebuild")
    expect(d.baseRunId).toBe("base-1")
    expect(d.targetRunId).toBe("target-1")
    expect(d.earliest!.nodeId).toBe("A")
    expect(d.earliest!.kind).toBe("step_key_changed")
    expect(d.downstream).toHaveLength(1)
    expect(d.downstream[0]!.nodeId).toBe("B")
    expect(JSON.stringify(d)).not.toContain("d1-changed")
    expect(JSON.stringify(d)).not.toContain("\"d1\"")
  })

  it("returns human-readable output for why-rebuild", async () => {
    const graph = graphPayload([{ id: "A", dependsOn: [] }])
    const root = await recorded({
      runs: [
        {
          id: "base-1",
          flowId: "test/build",
          events: [
            { seq: 1, kind: ek, at: 0, payload: graph },
            { seq: 2, kind: ek, at: 1, payload: settledPayload("A", "built", ["d1"]) }
          ]
        },
        {
          id: "target-1",
          flowId: "test/build",
          events: [
            { seq: 1, kind: ek, at: 0, payload: graph },
            { seq: 2, kind: ek, at: 1, payload: settledPayload("A", "built", ["d2"]) }
          ]
        }
      ]
    })
    const result = await invoke(root, ["runs", "why", "target-1", "--base", "base-1", "--audience", "human"], true)
    expect(result.codes).toEqual([])
    expect(result.stdout).toContain("why-rebuild")
    expect(result.stdout).toContain("step key changed")
  })

  it("returns JSON for first-failure", async () => {
    const graph = graphPayload([
      { id: "A", dependsOn: [] },
      { id: "B", dependsOn: ["A"] }
    ])
    const root = await recorded({
      runs: [{
        id: "run-fail",
        flowId: "test/build",
        status: "failed",
        events: [
          { seq: 1, kind: ek, at: 0, payload: graph },
          { seq: 2, kind: ek, at: 1, payload: settledPayload("A", "failed") },
          { seq: 3, kind: ek, at: 2, payload: settledPayload("B", "skipped") }
        ]
      }]
    })
    const result = await invoke(root, [
      "runs",
      "why",
      "run-fail",
      "--question",
      "first-failure",
      "--json"
    ])
    expect(result.codes).toEqual([])
    const d = JSON.parse(result.stdout) as Why.SingleRunDiagnosis
    expect(d.question).toBe("first-failure")
    expect(d.summary).toBe("first failure: A")
    expect(d.evidence.some((e) => e.key === "downstream")).toBe(true)
  })

  it("returns JSON for why-waiting", async () => {
    const root = await recorded({
      runs: [{
        id: "run-wait",
        flowId: "test/build",
        status: "parked",
        waitingReason: "approval",
        events: []
      }]
    })
    const result = await invoke(root, [
      "runs",
      "why",
      "run-wait",
      "--question",
      "why-waiting",
      "--json"
    ])
    expect(result.codes).toEqual([])
    const d = JSON.parse(result.stdout) as Why.SingleRunDiagnosis
    expect(d.question).toBe("why-waiting")
    expect(d.summary).toBe("parked: approval")
  })

  it("refuses when --base is missing for why-rebuild", async () => {
    const root = await recorded({
      runs: [{ id: "run-1", flowId: "test/build", events: [] }]
    })
    const result = await invoke(root, ["runs", "why", "run-1", "--json"])
    expect(result.codes).toEqual([1])
    expect(JSON.parse(result.stdout)).toMatchObject({ code: "missing_base" })
  })

  it("refuses when base and target are the same run", async () => {
    const root = await recorded({
      runs: [{ id: "run-1", flowId: "test/build", events: [] }]
    })
    const result = await invoke(root, [
      "runs",
      "why",
      "run-1",
      "--base",
      "run-1",
      "--json"
    ])
    expect(result.codes).toEqual([1])
    expect(JSON.parse(result.stdout)).toMatchObject({ code: "same_run" })
  })

  it("refuses unknown run", async () => {
    const root = await recorded({ runs: [] })
    const result = await invoke(root, [
      "runs",
      "why",
      "no-such-run",
      "--question",
      "first-failure",
      "--json"
    ])
    expect(result.codes).toEqual([1])
    expect(JSON.parse(result.stdout)).toMatchObject({ code: "run_not_found" })
  })

  it("refuses flow mismatch between base and target", async () => {
    const root = await recorded({
      runs: [
        { id: "base-1", flowId: "flow-a", events: [] },
        { id: "target-1", flowId: "flow-b", events: [] }
      ]
    })
    const result = await invoke(root, [
      "runs",
      "why",
      "target-1",
      "--base",
      "base-1",
      "--json"
    ])
    expect(result.codes).toEqual([1])
    expect(JSON.parse(result.stdout)).toMatchObject({ code: "flow_mismatch" })
  })

  it("is read-only: does not modify the store", async () => {
    const graph = graphPayload([{ id: "A", dependsOn: [] }])
    const root = await recorded({
      runs: [
        {
          id: "base-1",
          flowId: "test/build",
          events: [
            { seq: 1, kind: ek, at: 0, payload: graph },
            { seq: 2, kind: ek, at: 1, payload: settledPayload("A", "built", ["d1"]) }
          ]
        },
        {
          id: "target-1",
          flowId: "test/build",
          events: [
            { seq: 1, kind: ek, at: 0, payload: graph },
            { seq: 2, kind: ek, at: 1, payload: settledPayload("A", "built", ["d2"]) }
          ]
        }
      ]
    })
    const snap = () => {
      const db = new DatabaseSync(join(root, ".flows", "control.db"), { readOnly: true })
      try {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<
          { name: string }
        >
        return tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()])
      } finally {
        db.close()
      }
    }
    const before = snap()
    await invoke(root, ["runs", "why", "target-1", "--base", "base-1", "--json"])
    expect(snap()).toEqual(before)
  })

  it("reports missing telemetry through the CLI with cause unknown", async () => {
    const root = await recorded({
      runs: [
        { id: "base-1", flowId: "test/build", events: [] },
        { id: "target-1", flowId: "test/build", events: [] }
      ]
    })
    const result = await invoke(root, ["runs", "why", "target-1", "--base", "base-1", "--json"])
    expect(result.codes).toEqual([])
    const d = JSON.parse(result.stdout) as Why.Diagnosis
    expect(d.summary).toContain("cause unknown")
    expect(d.gaps.some((g) => g.includes("cannot determine cause"))).toBe(true)
  })

  it("handles mixed execution IDs through the CLI", async () => {
    const graph = graphPayload([{ id: "A", dependsOn: [] }])
    const root = await recorded({
      runs: [
        {
          id: "base-1",
          flowId: "test/build",
          events: [
            { seq: 1, kind: ek, at: 0, payload: graph },
            { seq: 2, kind: ek, at: 1, payload: settledPayload("A", "built", ["d1"]) }
          ]
        },
        {
          id: "target-1",
          flowId: "test/build",
          events: [
            { seq: 1, kind: ek, at: 0, payload: graph },
            { seq: 2, kind: ek, at: 1, payload: settledPayload("A", "built", ["d1"], "exec-1") },
            { seq: 3, kind: ek, at: 2, payload: settledPayload("A", "built", ["d2"], "exec-2") }
          ]
        }
      ]
    })
    const result = await invoke(root, ["runs", "why", "target-1", "--base", "base-1", "--json"])
    expect(result.codes).toEqual([])
    const d = JSON.parse(result.stdout) as Why.Diagnosis
    expect(d.summary).toContain("step comparison unavailable")
    expect(d.targetSteps).toEqual([])
    expect(d.gaps.some((g) => g.includes("multiple execution IDs"))).toBe(true)
  })
})
