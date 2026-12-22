/**
 * Read-only diagnosis comparing two runs of the same flow.
 *
 * Reports the earliest observed changed input or cache decision that
 * correlates with a rebuild, traces reachable downstream nodes through the
 * dependency graph, and identifies first failures and waiting causes.
 *
 * Every answer carries concrete evidence: run IDs, node IDs, event
 * sequences, and dependency paths. Free text never appears in output — only
 * closed action names and validated node identifiers. Step key digests are
 * compared internally and never exposed. Unknowns are labelled explicitly;
 * correlation is reported, causation is never claimed.
 *
 * Pure functions of `ControlEvent` streams and `RunSummary` fields.
 *
 * @since 1.0.0
 */

import type { ControlSchema } from "@smthrs/control"

const engineEventKind = "control.engine.event"
const projectionGapKind = "control.engine.projection-gap"

const asRecord = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : {}

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined

const nodeIdPattern = /^[A-Za-z0-9_/@.:-]{1,256}$/
const validNodeId = (value: unknown): string | undefined => {
  const s = asString(value)
  return s !== undefined && nodeIdPattern.test(s) ? s : undefined
}

const settledOutcomes = new Set(["built", "clean", "failed", "skipped", "deferred"])
const closedWaitReasons = new Set(["approval", "released", "quota", "timer", "event"])

/**
 * One step's observed evidence with digests stripped for public consumption.
 *
 * @category models
 * @since 1.0.0
 */
export interface StepEvidence {
  readonly nodeId: string
  readonly outcome: string
  readonly cacheTag: CacheTag | undefined
  readonly cacheSequence: number | undefined
  readonly invalidated: boolean
  readonly sequence: number
  readonly dependsOn: ReadonlyArray<string>
}

/**
 * The latest observed cache decision for a step's key digest.
 *
 * @category models
 * @since 1.0.0
 */
export type CacheTag = "hit" | "expired" | "stale_read_set" | "replay_failed" | "unknown"

/**
 * A single step-level difference between base and target runs.
 *
 * @category models
 * @since 1.0.0
 */
export interface StepDiff {
  readonly nodeId: string
  readonly kind: DiffKind
  readonly baseSequence: number | undefined
  readonly targetSequence: number | undefined
  readonly baseOutcome: string | undefined
  readonly targetOutcome: string | undefined
  readonly baseCacheTag: CacheTag | undefined
  readonly targetCacheTag: CacheTag | undefined
}

/**
 * Discriminant for a step-level difference between two runs.
 *
 * @category models
 * @since 1.0.0
 */
export type DiffKind =
  | "invalidated"
  | "step_key_changed"
  | "cache_decision_changed"
  | "only_in_target"
  | "only_in_base"
  | "outcome_changed"
  | "execution_digest_changed"

/**
 * The diagnostic question asked of a run or pair of runs.
 *
 * @category models
 * @since 1.0.0
 */
export type Question = "why-rebuild" | "what-changed" | "first-failure" | "why-waiting"

/**
 * A node reachable downstream from the earliest changed step via BFS.
 *
 * @category models
 * @since 1.0.0
 */
export interface DownstreamNode {
  readonly nodeId: string
  readonly observedOutcome: string | undefined
  readonly sequence: number | undefined
  readonly dependencyPath: ReadonlyArray<string>
}

/**
 * Whether the recorded plan digest is identical across two runs.
 *
 * @category models
 * @since 1.0.0
 */
export type PlanIdentity = "unchanged" | "changed" | "unknown"

/**
 * Full comparison diagnosis between a base and target run of the same flow.
 *
 * @category models
 * @since 1.0.0
 */
export interface Diagnosis {
  readonly question: Question
  readonly baseRunId: string
  readonly targetRunId: string
  readonly flowId: string
  readonly summary: string
  readonly planIdentity: PlanIdentity
  readonly earliest: StepDiff | undefined
  readonly diffs: ReadonlyArray<StepDiff>
  readonly downstream: ReadonlyArray<DownstreamNode>
  readonly baseSteps: ReadonlyArray<StepEvidence>
  readonly targetSteps: ReadonlyArray<StepEvidence>
  readonly gaps: ReadonlyArray<string>
  readonly hasProjectionGap: boolean
}

/**
 * Diagnosis of a single run: first failure or waiting cause.
 *
 * @category models
 * @since 1.0.0
 */
export interface SingleRunDiagnosis {
  readonly question: Question
  readonly runId: string
  readonly flowId: string
  readonly summary: string
  readonly evidence: ReadonlyArray<{ readonly key: string; readonly value: string }>
  readonly gaps: ReadonlyArray<string>
}

interface GraphNode {
  readonly id: string
  readonly dependsOn: ReadonlyArray<string>
}

interface InternalStep {
  readonly nodeId: string
  readonly outcome: string
  readonly stepKeyDigests: ReadonlyArray<string>
  readonly cacheTag: CacheTag | undefined
  readonly cacheSequence: number | undefined
  readonly invalidated: boolean
  readonly sequence: number
  readonly dependsOn: ReadonlyArray<string>
}

const extractPlanDigests = (events: ReadonlyArray<ControlSchema.ControlEvent>): ReadonlyArray<string> => {
  const digests: Array<string> = []
  for (const event of events) {
    if (event.kind !== engineEventKind) continue
    const envelope = asRecord(event.payload)
    const eventType = asString(envelope.eventType)
    if (eventType !== "flows.engine.plan-recorded") continue
    const payload = asRecord(envelope.payload)
    const digest = asString(payload.digest)
    if (digest !== undefined) digests.push(digest)
  }
  return digests
}

const comparePlanIdentity = (
  baseEvents: ReadonlyArray<ControlSchema.ControlEvent>,
  targetEvents: ReadonlyArray<ControlSchema.ControlEvent>
): PlanIdentity => {
  const baseDigests = extractPlanDigests(baseEvents)
  const targetDigests = extractPlanDigests(targetEvents)
  if (baseDigests.length === 0 || targetDigests.length === 0) return "unknown"
  if (baseDigests.length !== targetDigests.length) return "changed"
  for (let i = 0; i < baseDigests.length; i++) {
    if (baseDigests[i] !== targetDigests[i]) return "changed"
  }
  return "unchanged"
}

const extractGraph = (events: ReadonlyArray<ControlSchema.ControlEvent>): ReadonlyArray<GraphNode> => {
  const nodes = new Map<string, ReadonlyArray<string>>()
  for (const event of events) {
    if (event.kind !== engineEventKind) continue
    const envelope = asRecord(event.payload)
    const eventType = asString(envelope.eventType)
    if (eventType !== "flows.engine.plan-recorded" && eventType !== "flows.engine.subgraph-appended") continue
    const payload = asRecord(envelope.payload)
    const graph = asRecord(payload.graph)
    const graphNodes = Array.isArray(graph.nodes) ? graph.nodes : []
    for (const raw of graphNodes) {
      const r = asRecord(raw)
      const id = validNodeId(r.id)
      const deps = Array.isArray(r.dependsOn)
        ? (r.dependsOn as Array<unknown>).map(validNodeId).filter((d): d is string => d !== undefined)
        : []
      if (id !== undefined) nodes.set(id, deps)
    }
  }
  return [...nodes.entries()].map(([id, dependsOn]) => ({ id, dependsOn }))
}

const hasGap = (events: ReadonlyArray<ControlSchema.ControlEvent>): boolean =>
  events.some((e) => e.kind === projectionGapKind)

const graphEventTypes = new Set([
  "flows.engine.plan-recorded",
  "flows.engine.subgraph-appended",
  "flows.engine.node-settled",
  "flows.engine.node-invalidated",
  "flows.engine.cache-provenance"
])

const countGraphExecutions = (events: ReadonlyArray<ControlSchema.ControlEvent>): number => {
  const ids = new Set<string>()
  for (const event of events) {
    if (event.kind !== engineEventKind) continue
    const envelope = asRecord(event.payload)
    const eventType = asString(envelope.eventType)
    if (eventType === undefined || !graphEventTypes.has(eventType)) continue
    const eid = asString(envelope.executionId)
    const gen = typeof envelope.generation === "number" ? envelope.generation : 0
    if (eid !== undefined) ids.add(`${eid}:${gen}`)
  }
  return ids.size
}

interface CacheDecision {
  readonly tag: CacheTag
  readonly sequence: number
}

interface ExtractionResult {
  readonly steps: ReadonlyArray<InternalStep>
  readonly ambiguous: boolean
}

const extractStepsInternal = (
  events: ReadonlyArray<ControlSchema.ControlEvent>
): ExtractionResult => {
  if (countGraphExecutions(events) > 1) return { steps: [], ambiguous: true }

  const graphDeps = new Map<string, ReadonlyArray<string>>()
  for (const g of extractGraph(events)) graphDeps.set(g.id, g.dependsOn)

  const invalidatedNodes = new Set<string>()
  const cacheDecisions = new Map<string, CacheDecision>()
  const results: Array<InternalStep> = []

  for (const event of events) {
    if (event.kind !== engineEventKind) continue
    const envelope = asRecord(event.payload)
    const eventType = asString(envelope.eventType)
    const payload = asRecord(envelope.payload)

    if (eventType === "flows.engine.node-invalidated") {
      const nodeId = validNodeId(payload.nodeId)
      if (nodeId !== undefined) invalidatedNodes.add(nodeId)
    }

    if (eventType === "flows.engine.cache-provenance") {
      const keyDigest = asString(payload.keyDigest)
      if (keyDigest !== undefined) {
        const action = asString(payload.action)
        const isHit = typeof payload.recordedRunId === "string" &&
          typeof payload.recordedEventSeq === "number" && action === undefined
        let tag: CacheTag | undefined
        if (isHit) tag = "hit"
        else if (action === "expired") tag = "expired"
        else if (action === "stale_read_set") tag = "stale_read_set"
        else if (action === "replay_failed") tag = "replay_failed"
        if (tag !== undefined) {
          const prev = cacheDecisions.get(keyDigest)
          if (prev === undefined || event.sequence > prev.sequence) {
            cacheDecisions.set(keyDigest, { tag, sequence: event.sequence })
          }
        }
      }
    }

    if (eventType === "flows.engine.node-settled") {
      const nodeId = validNodeId(payload.nodeId)
      const outcome = asString(payload.outcome)
      if (nodeId === undefined || outcome === undefined || !settledOutcomes.has(outcome)) continue

      const rawDigests = Array.isArray(payload.stepKeyDigests)
        ? (payload.stepKeyDigests as Array<unknown>).filter((d): d is string => typeof d === "string")
        : []

      let cacheTag: CacheTag | undefined
      let cacheSequence: number | undefined
      for (const digest of rawDigests) {
        const decision = cacheDecisions.get(digest)
        if (decision !== undefined) {
          if (cacheSequence === undefined || decision.sequence > cacheSequence) {
            cacheTag = decision.tag
            cacheSequence = decision.sequence
          }
        }
      }

      results.push({
        nodeId,
        outcome,
        stepKeyDigests: rawDigests,
        cacheTag,
        cacheSequence,
        invalidated: invalidatedNodes.has(nodeId),
        sequence: event.sequence,
        dependsOn: graphDeps.get(nodeId) ?? []
      })
    }
  }
  return { steps: results, ambiguous: false }
}

const toPublic = (s: InternalStep): StepEvidence => ({
  nodeId: s.nodeId,
  outcome: s.outcome,
  cacheTag: s.cacheTag,
  cacheSequence: s.cacheSequence,
  invalidated: s.invalidated,
  sequence: s.sequence,
  dependsOn: s.dependsOn
})

/**
 * Extract per-step evidence from a run's control events, with digests stripped.
 *
 * @category utils
 * @since 1.0.0
 */
export const extractSteps = (
  events: ReadonlyArray<ControlSchema.ControlEvent>
): ReadonlyArray<StepEvidence> => extractStepsInternal(events).steps.map(toPublic)

const setsEqual = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean => {
  if (a.length !== b.length) return false
  const setA = new Set(a)
  for (const item of b) if (!setA.has(item)) return false
  return true
}

const computeDownstream = (
  nodeId: string,
  graph: ReadonlyArray<GraphNode>,
  targetSteps: ReadonlyArray<InternalStep>
): ReadonlyArray<DownstreamNode> => {
  const dependents = new Map<string, Set<string>>()
  for (const node of graph) {
    for (const dep of node.dependsOn) {
      let set = dependents.get(dep)
      if (set === undefined) {
        set = new Set()
        dependents.set(dep, set)
      }
      set.add(node.id)
    }
  }
  const targetByNode = new Map(targetSteps.map((s) => [s.nodeId, s]))
  const visited = new Map<string, ReadonlyArray<string>>()
  const result: Array<DownstreamNode> = []
  const queue: Array<{ id: string; path: ReadonlyArray<string> }> = [{ id: nodeId, path: [nodeId] }]
  while (queue.length > 0) {
    const { id: current, path } = queue.shift()!
    for (const child of dependents.get(current) ?? []) {
      if (visited.has(child)) continue
      const childPath = [...path, child]
      visited.set(child, childPath)
      queue.push({ id: child, path: childPath })
      const step = targetByNode.get(child)
      result.push({
        nodeId: child,
        observedOutcome: step?.outcome,
        sequence: step?.sequence,
        dependencyPath: childPath
      })
    }
  }
  return result
}

/**
 * Compare two runs of the same flow and diagnose why the target rebuilt.
 *
 * @category utils
 * @since 1.0.0
 */
export const diagnoseRebuild = (
  baseEvents: ReadonlyArray<ControlSchema.ControlEvent>,
  targetEvents: ReadonlyArray<ControlSchema.ControlEvent>,
  baseRun: { readonly runId: string; readonly flowId: string; readonly executionDigest?: string | undefined },
  targetRun: { readonly runId: string; readonly flowId: string; readonly executionDigest?: string | undefined }
): Diagnosis => {
  const baseResult = extractStepsInternal(baseEvents)
  const targetResult = extractStepsInternal(targetEvents)
  const baseInternal = baseResult.steps
  const targetInternal = targetResult.steps
  const graph = extractGraph(targetEvents)
  const diffs: Array<StepDiff> = []
  const gaps: Array<string> = []
  const gapPresent = hasGap(baseEvents) || hasGap(targetEvents)

  if (gapPresent) gaps.push("projection gap; evidence may be incomplete")

  if (baseResult.ambiguous) gaps.push("base run has multiple execution IDs; step comparison refused")
  if (targetResult.ambiguous) gaps.push("target run has multiple execution IDs; step comparison refused")
  const ambiguous = baseResult.ambiguous || targetResult.ambiguous

  if (
    baseRun.executionDigest !== undefined && targetRun.executionDigest !== undefined &&
    baseRun.executionDigest !== targetRun.executionDigest
  ) {
    diffs.push(makeDiff("(execution)", "execution_digest_changed", undefined, undefined))
  }

  if (!ambiguous) {
    const baseByNode = new Map(baseInternal.map((s) => [s.nodeId, s]))
    const targetByNode = new Map(targetInternal.map((s) => [s.nodeId, s]))

    for (const target of targetInternal) {
      const base = baseByNode.get(target.nodeId)
      if (base === undefined) {
        diffs.push(makeDiffFull(target.nodeId, "only_in_target", undefined, target))
        if (!gapPresent) gaps.push(`${target.nodeId} only in target; may be new or base evidence missing`)
        continue
      }
      diffStep(base, target, diffs)
    }

    for (const base of baseInternal) {
      if (!targetByNode.has(base.nodeId)) {
        diffs.push(makeDiffFull(base.nodeId, "only_in_base", base, undefined))
        if (!gapPresent) gaps.push(`${base.nodeId} only in base; may be removed or target evidence missing`)
      }
    }
  } else {
    gaps.push("step comparison skipped due to ambiguous execution IDs")
  }

  if (baseInternal.length === 0) {
    gaps.push(
      baseResult.ambiguous
        ? "base run steps unavailable (multiple execution IDs)"
        : "no engine node events in base run; cannot determine cause"
    )
  }
  if (targetInternal.length === 0) {
    gaps.push(
      targetResult.ambiguous
        ? "target run steps unavailable (multiple execution IDs)"
        : "no engine node events in target run; cannot determine cause"
    )
  }

  const noTelemetry = baseInternal.length === 0 || targetInternal.length === 0
  const resolvedPlanIdentity = ambiguous || gapPresent
    ? "unknown" as PlanIdentity
    : comparePlanIdentity(baseEvents, targetEvents)

  const targetHasCacheDecisions = targetInternal.some((s) => s.cacheTag !== undefined)
  const hasStepKeyDiff = diffs.some((d) => d.kind === "step_key_changed")

  if (hasStepKeyDiff && !targetHasCacheDecisions && resolvedPlanIdentity === "unchanged") {
    gaps.push("step keys differ but plan is unchanged and no cache decisions observed; step keys can be run-specific")
  }
  if (!ambiguous && !noTelemetry && targetInternal.length > 0 && !targetHasCacheDecisions) {
    gaps.push("no linked cache decision; cause unknown")
  }
  if (!ambiguous && !noTelemetry && diffs.length === 0 && resolvedPlanIdentity === "unknown") {
    gaps.push("no plan digest available; cannot determine whether inputs changed")
  }

  const rawEarliest = pickEarliest(diffs)
  const earliest = rawEarliest !== undefined && noTelemetry && rawEarliest.kind !== "execution_digest_changed"
    ? undefined
    : rawEarliest
  const downstream = earliest !== undefined && earliest.nodeId !== "(execution)"
    ? computeDownstream(earliest.nodeId, graph, targetInternal)
    : []

  const summary = earliest !== undefined
    ? `${earliest.kind} at ${earliest.nodeId}${downstream.length > 0 ? ` (${downstream.length} downstream)` : ""}`
    : diffs.length > 0
    ? noTelemetry
      ? `${diffs.length} difference(s); cause unknown (one side missing telemetry)`
      : `${diffs.length} difference(s)`
    : ambiguous ?
    "step comparison unavailable; multiple execution IDs in one or both runs"
    : noTelemetry ?
    "no step-level differences found; cause unknown (missing engine telemetry)"
    : "no step-level differences found"

  return {
    question: "why-rebuild",
    baseRunId: baseRun.runId,
    targetRunId: targetRun.runId,
    flowId: targetRun.flowId,
    summary,
    planIdentity: resolvedPlanIdentity,
    earliest,
    diffs,
    downstream,
    baseSteps: baseInternal.map(toPublic),
    targetSteps: targetInternal.map(toPublic),
    gaps,
    hasProjectionGap: gapPresent
  }
}

const makeDiff = (
  nodeId: string,
  kind: DiffKind,
  baseSeq: number | undefined,
  targetSeq: number | undefined
): StepDiff => ({
  nodeId,
  kind,
  baseSequence: baseSeq,
  targetSequence: targetSeq,
  baseOutcome: undefined,
  targetOutcome: undefined,
  baseCacheTag: undefined,
  targetCacheTag: undefined
})

const makeDiffFull = (
  nodeId: string,
  kind: DiffKind,
  base: InternalStep | undefined,
  target: InternalStep | undefined
): StepDiff => ({
  nodeId,
  kind,
  baseSequence: base?.sequence,
  targetSequence: target?.sequence,
  baseOutcome: base?.outcome,
  targetOutcome: target?.outcome,
  baseCacheTag: base?.cacheTag,
  targetCacheTag: target?.cacheTag
})

const diffStep = (base: InternalStep, target: InternalStep, diffs: Array<StepDiff>): void => {
  if (target.invalidated) {
    diffs.push(makeDiffFull(target.nodeId, "invalidated", base, target))
    return
  }

  if (
    base.stepKeyDigests.length > 0 && target.stepKeyDigests.length > 0 &&
    !setsEqual(base.stepKeyDigests, target.stepKeyDigests)
  ) {
    diffs.push(makeDiffFull(target.nodeId, "step_key_changed", base, target))
    return
  }

  if (
    base.cacheTag !== undefined && target.cacheTag !== undefined &&
    base.cacheTag !== target.cacheTag &&
    base.cacheTag !== "unknown" && target.cacheTag !== "unknown"
  ) {
    diffs.push(makeDiffFull(target.nodeId, "cache_decision_changed", base, target))
    return
  }

  if (base.outcome !== target.outcome && settledOutcomes.has(base.outcome) && settledOutcomes.has(target.outcome)) {
    diffs.push(makeDiffFull(target.nodeId, "outcome_changed", base, target))
  }
}

const pickEarliest = (diffs: ReadonlyArray<StepDiff>): StepDiff | undefined => {
  if (diffs.length === 0) return undefined
  return diffs.reduce((a, b) => {
    const aSeq = a.targetSequence ?? Infinity
    const bSeq = b.targetSequence ?? Infinity
    if (aSeq !== bSeq) return aSeq < bSeq ? a : b
    return a
  })
}

/**
 * List all step-level differences between a base and target run.
 *
 * @category utils
 * @since 1.0.0
 */
export const diagnoseWhatChanged = (
  baseEvents: ReadonlyArray<ControlSchema.ControlEvent>,
  targetEvents: ReadonlyArray<ControlSchema.ControlEvent>,
  baseRun: { readonly runId: string; readonly flowId: string; readonly executionDigest?: string | undefined },
  targetRun: { readonly runId: string; readonly flowId: string; readonly executionDigest?: string | undefined }
): Diagnosis => ({ ...diagnoseRebuild(baseEvents, targetEvents, baseRun, targetRun), question: "what-changed" })

/**
 * Diagnose why a run is parked or waiting for approval.
 *
 * @category utils
 * @since 1.0.0
 */
export const diagnoseWhyWaiting = (
  run: {
    readonly runId: string
    readonly flowId: string
    readonly status: string
    readonly waitingReason?: string | undefined
  }
): SingleRunDiagnosis => {
  const evidence: Array<{ key: string; value: string }> = []
  const gaps: Array<string> = []
  evidence.push({ key: "status", value: run.status })
  const reason = run.waitingReason
  if (reason !== undefined) {
    evidence.push({ key: "waitingReason", value: closedWaitReasons.has(reason) ? reason : "other" })
  }
  let summary: string
  if (run.status === "waiting-approval") summary = "blocked on pending approval"
  else if (run.status === "parked") {
    const closed = reason !== undefined && closedWaitReasons.has(reason) ? reason : undefined
    summary = `parked${closed !== undefined ? `: ${closed}` : ""}`
  } else {
    summary = `not in a waiting state (${run.status})`
    gaps.push(`status is ${run.status}`)
  }
  return { question: "why-waiting", runId: run.runId, flowId: run.flowId, summary, evidence, gaps }
}

/**
 * Find the first failed node in a run and trace reachable downstream nodes.
 *
 * @category utils
 * @since 1.0.0
 */
export const diagnoseFirstFailure = (
  events: ReadonlyArray<ControlSchema.ControlEvent>,
  run: { readonly runId: string; readonly flowId: string }
): SingleRunDiagnosis => {
  const evidence: Array<{ key: string; value: string }> = []
  const gaps: Array<string> = []
  const result = extractStepsInternal(events)
  const graph = extractGraph(events)

  if (result.ambiguous) {
    gaps.push("multiple execution IDs; step analysis refused")
    if (hasGap(events)) gaps.push("projection gap; evidence may be incomplete")
    return {
      question: "first-failure",
      runId: run.runId,
      flowId: run.flowId,
      summary: "step analysis unavailable; multiple execution IDs",
      evidence,
      gaps
    }
  }

  const steps = result.steps
  let firstNode: string | undefined
  let firstSeq = Infinity
  for (const step of steps) {
    if (step.outcome === "failed" && step.sequence < firstSeq) {
      firstNode = step.nodeId
      firstSeq = step.sequence
    }
  }

  if (firstNode !== undefined) {
    evidence.push({ key: "first_failed_step", value: firstNode })
    evidence.push({ key: "event_sequence", value: String(firstSeq) })
    const downstream = computeDownstream(firstNode, graph, steps)
    if (downstream.length > 0) {
      evidence.push({ key: "downstream_reachable", value: String(downstream.length) })
      for (const node of downstream.slice(0, 10)) {
        const path = node.dependencyPath.length > 2 ? ` via ${node.dependencyPath.slice(1, -1).join(" -> ")}` : ""
        evidence.push({
          key: "downstream",
          value: `${node.nodeId}${node.observedOutcome !== undefined ? ` (${node.observedOutcome})` : ""}${path}`
        })
      }
    }
  } else {
    gaps.push("no node-settled failure event found")
  }

  if (hasGap(events)) gaps.push("projection gap; evidence may be incomplete")

  const summary = firstNode !== undefined ? `first failure: ${firstNode}` : "no step-level failure found"
  return { question: "first-failure", runId: run.runId, flowId: run.flowId, summary, evidence, gaps }
}
