/**
 * Expands a spec into journal entries by cloning entries the real engine
 * recorded (`fixtures/recorded-session.json`) and changing only names, ids,
 * paths, times and status. Entry order and payload shape stay the engine's.
 */
import { createHash } from "node:crypto"
import type { Agent, Spec } from "../fixtures/specs.ts"
import type { Entry } from "./receipts.ts"

type Any = any
const sha = (value: string) => createHash("sha256").update(value).digest("hex")
const session = "session-1"
const epoch = 1_800_000_000_000

export const expand = (spec: Spec, recorded: ReadonlyArray<Entry>): ReadonlyArray<Entry> => {
  const find = (type: string, match: (entry: Any) => boolean = () => true): Any => {
    const entry = recorded.find((entry) => entry.eventType.endsWith(type) && match(entry))
    if (entry === undefined) throw new Error(`the recording has no ${type}`)
    return structuredClone(entry)
  }
  const child = (entry: Any) => entry.runId !== session
  const decided = (decision: string, inChild: boolean, status?: string) =>
    find("run-decision", (entry) =>
      entry.payload.decision === decision && child(entry) === inChild &&
      (status === undefined || entry.payload.status === status))

  const entries: Array<Any> = []
  const sequence = new Map<string, number>()
  const idOf = (name: string) => name === "lead" ? session : sha(`${spec.id}/${name}`)
  const put = (name: string, at: number, entry: Any) => {
    const runId = idOf(name)
    const seq = sequence.get(runId) ?? 0
    sequence.set(runId, seq + 1)
    const lineageId = `smithers-journal-lineage/v1:${JSON.stringify([runId])}`
    const sourceId = `fixture:${spec.id}:${name}:${seq}`
    entries.push({
      ...entry, runId, seq, sourceId, sourceSeq: 0, eventId: `fixture:${spec.id}:${name}:${seq}`, emittedAtMs: at,
      meta: entry.meta === undefined || entry.meta === null ? entry.meta : { lineageId }
    })
  }
  const decision = (name: string, parent: string | undefined, created: number, at: number, entry: Any, asks?: string) => {
    const runId = idOf(name)
    const parentId = parent === undefined ? undefined : idOf(parent)
    const fact = entry.payload.executionFact.observation
    Object.assign(fact, {
      executionId: runId, lineageId: runId, flowName: name, createdAtMs: created, parentRunId: parentId ?? null,
      startedAtMs: fact.startedAtMs === null ? null : created + 2000,
      finishedAtMs: ["completed", "failed"].includes(fact.status) ? at : null
    })
    if (fact.waiting !== null && asks !== undefined) {
      fact.waiting.tokenDigest = sha(`${runId}/token`)
      fact.waiting.request.prompt = asks
    }
    const state = entry.payload.state
    if (state !== undefined) {
      state.flowName = name
      if (state.origin !== undefined) state.origin.admittedAtMs = created
      if (state.parked !== undefined) state.parked.atMs = at
      if (parentId !== undefined) state.parentExecutionId = parentId
    }
    if (entry.payload.parentExecutionId !== undefined) entry.payload.parentExecutionId = parentId
    put(name, at, entry)
  }

  const opened = (name: string, parent: string | undefined, start: number) => {
    const inChild = parent !== undefined
    decision(name, parent, start, start, decided("created", inChild))
    if (inChild) decision(name, parent, start, start + 1000, decided("parent-recorded", true))
    decision(name, parent, start, start + 2000, decided("claimed-and-activated", inChild))
    decision(name, parent, start, start + 3000, decided("resumed", inChild))
  }

  const work = (agent: Agent, parent: string, start: number, childrenDone: number): number => {
    const runId = idOf(agent.name)
    opened(agent.name, parent, start)
    let at = start + 3000
    const tick = () => at += 1000
    const step = (type: string, change: (payload: Any) => void) => {
      const entry = find(type, child)
      change(entry.payload)
      put(agent.name, tick(), entry)
    }
    step("node-scheduled", (payload) => payload.action = agent.name)
    let digest = ""
    let action = ""
    agent.work.forEach((bundle, index) => {
      const before = agent.work[index - 1]
      // Unconfirmed work redone on the same file is one step, run again by the next owner after a crash.
      const redo = before !== undefined && !before.saved && before.files.some((file) => bundle.files.includes(file))
      if (redo) {
        decision(agent.name, parent, start, tick(), decided("claimed-and-activated", true))
        decision(agent.name, parent, start, tick(), decided("resumed", true))
      } else {
        digest = sha(`${runId}/${index}`)
        action = `write-${index + 1}`
        step("node-scheduled", (payload) => payload.action = action)
      }
      const attempt = { attempt: 1, runId, stepKeyDigest: digest }
      const bundleIdentity = `key1_${sha(`${runId}/${index}/bundle`)}`
      step("attempt-started", (payload) => Object.assign(payload, attempt))
      step("snapshot-identified", (payload) => Object.assign(payload, attempt))
      step("diff-bundle-captured", (payload) =>
        Object.assign(payload, attempt, {
          bundleIdentity, changedPaths: bundle.files.map((file) => `${agent.folder}/${file}`)
        }))
      if (!bundle.saved) return
      step("copy-back-settled", (payload) => Object.assign(payload, attempt, { bundleIdentity }))
      step("attempt-finished", (payload) => Object.assign(payload, attempt))
      const settled = find("node-settled", child)
      Object.assign(settled.payload, { action, stepKeyDigests: [digest] })
      settled.payload.result = { bytes: 4, preview: "null", truncated: false }
      put(agent.name, tick(), settled)
    })
    if (agent.ends === "running") return at
    // A run that handed control on finishes after the runs it is waiting for.
    at = Math.max(at, childrenDone)
    const ended = decided("transitioned", true, agent.ends === "suspended" ? "suspended" : "completed")
    if (agent.ends === "failed") {
      ended.payload.status = "failed"
      ended.payload.executionFact.observation.status = "failed"
      ended.payload.state.result = {
        _tag: "Complete", exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: "the step failed" }] }
      }
    }
    decision(agent.name, parent, start, tick(), ended, agent.asks)
    return at
  }

  opened("lead", undefined, epoch)
  const ends = new Map<string, number>()
  // Last first, so a parent knows when its children ended. Sequences are assigned by time below.
  for (const [index, agent] of [...spec.agents.entries()].reverse()) {
    const parent = agent.from ?? "lead"
    const start = epoch + 5000 + index * spec.gap * 1000
    const children = spec.agents.filter((other) => other.from === agent.name)
    const end = work(agent, parent, start, Math.max(0, ...children.map((other) => ends.get(other.name)! + 1000)))
    ends.set(agent.name, end)
    const spawned = find("effect-boundary")
    Object.assign(spawned.payload.effect, {
      id: `${idOf(parent)}:spawn:${idOf(agent.name)}`,
      runId: idOf(parent),
      output: { attached: false, childRunId: idOf(agent.name), flowName: agent.name },
      lineageId: `smithers-journal-lineage/v1:${JSON.stringify([idOf(parent)])}`,
      residue: `Child run ${idOf(agent.name)} exists and keeps its own journal; rewinding past its spawn orphans it.`
    })
    put(parent, start + 500, spawned)
    if (agent.ends === "completed" || agent.ends === "failed") {
      put(parent, end + 500, find("run-decision", (entry) => entry.payload.decision === "wake-scheduled"))
    }
  }
  // Sequences follow time within a run, as the engine writes them.
  const ordered = entries.sort((a, b) => a.emittedAtMs - b.emittedAtMs || a.seq - b.seq)
  const next = new Map<string, number>()
  return ordered.map((entry) => {
    const seq = next.get(entry.runId) ?? 0
    next.set(entry.runId, seq + 1)
    return { ...entry, seq }
  })
}
