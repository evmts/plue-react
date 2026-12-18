/**
 * Conflict-aware scheduling analysis for generated CI target graphs.
 *
 * Replaces whole-run serialization (`--jobs 1`) whenever every conflict between
 * unordered targets can be enforced by marking conflicting unconfined writers
 * `exclusive: "execution"` while allowing independent confined checks to run in
 * parallel. Falls back conservatively to whole-run serialization when no safe
 * concurrency can be unlocked.
 *
 * @since 0.1.0
 */

import type { Host } from "../contract/Inventory.vibe"
import { variantKey } from "./Expressions.vibe"
import type { StepPlan, StepTarget } from "./Steps.vibe"

/**
 * Why two unordered targets on compatible hosts cannot run concurrently.
 *
 * - `"shared-tree"`: at least one unconfined target runs in the shared working
 *   tree (`machine === undefined`), so both can mutate or read overlapping
 *   workspace files, temporary paths, or host resources.
 * - `"shared-host-resources"`: both unconfined targets run on separate
 *   `machine` checkouts with isolated homes and Linux `/tmp`, but still share
 *   the host network namespace (loopback ports), external services, and
 *   unbounded host CPU/RAM.
 * - `"writer-reader"`: an unconfined target can mutate files or contend for
 *   open loopback ports/resources while a confined read-only target runs.
 *
 * @category models
 * @since 0.1.0
 */
export type ConflictReason = "shared-tree" | "shared-host-resources" | "writer-reader"

/**
 * An undirected conflict edge between two unordered targets.
 *
 * @category models
 * @since 0.1.0
 */
export interface ConflictEdge {
  readonly left: string
  readonly right: string
  readonly reason: ConflictReason
}

/**
 * Verified isolation boundaries for a single generated target before enabling
 * concurrency.
 *
 * @category models
 * @since 0.1.0
 */
export interface TargetIsolation {
  readonly label: string
  /** Held to declared inputs by the fail-closed read sandbox (`sandbox: { network: true }`). */
  readonly confined: boolean
  /** Runs in a read-only sandbox view or a dedicated private `machine` checkout. */
  readonly isolatedCheckout: boolean
  /** Runs with a private sandbox scratch directory or a dedicated `machine` `/tmp`. */
  readonly isolatedTmp: boolean
  /** Loopback ports and host services are not namespace-isolated by the current engine. */
  readonly isolatedNetwork: boolean
  /** Per-target resource limits (CPU/RAM/port pools) are not enforced by the current engine. */
  readonly boundedResources: boolean
  /** Cohort key shared by steps split from one concurrent command (`Step.atOnce`). */
  readonly atOnceCohort: string | undefined
  /** Operating-system host restriction, when declared. */
  readonly host: Host | undefined
}

/**
 * An ordered pair of unconfined writers inside one conflict group whose
 * dependency order is preserved by the target DAG.
 *
 * @category models
 * @since 0.1.0
 */
export interface OrderedWriterPair {
  readonly earlier: string
  readonly later: string
}

/**
 * One connected component of targets linked by conflict edges.
 *
 * @category models
 * @since 0.1.0
 */
export interface ConflictGroup {
  readonly id: string
  /** Target labels in this component, in deterministic plan order. */
  readonly members: ReadonlyArray<string>
  /** Conflicting unconfined writer labels in this component. */
  readonly writers: ReadonlyArray<string>
  /** Confined read-only check labels in this component that can run in parallel with each other. */
  readonly readers: ReadonlyArray<string>
  /** Ordered writer pairs whose DAG dependency order must stay intact. */
  readonly orderedWriters: ReadonlyArray<OrderedWriterPair>
}

/**
 * Scheduling mode chosen for a generated CI target plan.
 *
 * - `"parallel"`: zero conflict edges; Smithers build runs freely up to host jobs.
 * - `"exclusive-writers"`: conflicting unconfined writers are marked `exclusive: "execution"`
 *   so each runs alone while independent confined checks run in parallel; no
 *   fake `data` dependencies are added, preserving failure semantics and cache keys.
 * - `"serial"`: conservative fallback (`--jobs 1` and `maxJobs: 1`) when
 *   conflicts exist and no safe parallel pairs can be unlocked.
 *
 * @category models
 * @since 0.1.0
 */
export type ScheduleMode = "parallel" | "exclusive-writers" | "serial"

/**
 * Complete conflict, isolation, and critical-path scheduling analysis for a
 * {@link StepPlan}.
 *
 * @category models
 * @since 0.1.0
 */
export interface SchedulePlan {
  readonly mode: ScheduleMode
  /** Targets marked `exclusive: "execution"` in `WORKSPACE.smithers` (populated only in `"exclusive-writers"` mode). */
  readonly exclusiveLabels: ReadonlySet<string>
  /** Non-exclusive targets eligible to run concurrently (empty in `"serial"` mode). */
  readonly parallelLabels: ReadonlyArray<string>
  /** Count of unordered, compatible-host, same-leg pairs in the non-exclusive set that can execute concurrently. */
  readonly parallelPairs: number
  /** All pairwise conflict edges in deterministic plan order. */
  readonly conflicts: ReadonlyArray<ConflictEdge>
  /** Connected conflict components in deterministic plan order. */
  readonly groups: ReadonlyArray<ConflictGroup>
  /** Verified isolation profile per target label. */
  readonly isolation: ReadonlyMap<string, TargetIsolation>
  /** Longest remaining dependency chain weight per target (Ninja critical-path model). */
  readonly criticalPath: ReadonlyMap<string, number>
  /** Target labels ranked by descending critical-path weight, transitive fan-out, then plan order. */
  readonly rankedLabels: ReadonlyArray<string>
  /** True when the generated workflow must pass `--jobs 1`. */
  readonly workflowSerial: boolean
  /** `TargetMap.maxJobs` cap: `1` only in `"serial"` mode, otherwise `undefined`. */
  readonly maxJobs: number | undefined
}

/**
 * True when a target is held to its declared inputs by the fail-closed read
 * sandbox (`sandbox: { network: true }`) and therefore cannot mutate the
 * working tree.
 *
 * @category guards
 * @throws {never}
 * @since 0.1.0
 */
export const isConfined = (target: StepTarget, narrowed: boolean): boolean =>
  narrowed && target.rule === "check" && target.inputs !== undefined && !target.keeps

/**
 * Analyzes a dependency-ordered {@link StepPlan} for writer/reader and resource
 * conflicts, isolation boundaries, safe per-target exclusion, and Ninja-style
 * longest-remaining-chain critical-path ranking.
 *
 * Soundness invariant: every conflict edge has at least one unconfined endpoint
 * (`!isConfined`). Marking every conflicting unconfined target `exclusive: "execution"`
 * forms a vertex cover of the conflict graph, so no two conflicting targets can
 * ever execute concurrently while all remaining targets form an independent set.
 * When that independent set contains at least one runnable concurrent pair on
 * the same host and workflow leg (not serialized by `machineTurns`), whole-run
 * `--jobs 1` is replaced by `"exclusive-writers"`. Otherwise the schedule falls
 * back conservatively to `"serial"`.
 *
 * @category scheduling
 * @throws {never}
 * @since 0.1.0
 */
export const analyzeSchedule = (
  plan: StepPlan,
  narrowed: boolean,
  durations?: ReadonlyMap<string, number> | undefined
): SchedulePlan => {
  const indexByLabel = new Map<string, number>(plan.targets.map((target, index) => [target.label, index]))
  const before = new Map<string, ReadonlySet<string>>()
  const dependents = new Map<string, Array<string>>(plan.targets.map((target) => [target.label, []]))
  for (const target of plan.targets) {
    const earlier = new Set<string>(target.dependencies)
    for (const label of target.dependencies) {
      const children = dependents.get(label) as Array<string>
      children.push(target.label)
      for (const other of before.get(label) as ReadonlySet<string>) earlier.add(other)
    }
    before.set(target.label, earlier)
  }

  const isolation = new Map<string, TargetIsolation>()
  for (const target of plan.targets) {
    const confined = isConfined(target, narrowed)
    const isolated = confined || target.machine !== undefined
    isolation.set(target.label, {
      label: target.label,
      confined,
      isolatedCheckout: isolated,
      isolatedTmp: isolated,
      isolatedNetwork: false,
      boundedResources: false,
      atOnceCohort: target.atOnce
        ? JSON.stringify([target.job, target.step, variantKey(target.variant)])
        : undefined,
      host: target.host
    })
  }

  const ordered = (earlier: StepTarget, later: StepTarget): boolean =>
    (before.get(later.label) as ReadonlySet<string>).has(earlier.label)

  const apart = (one: StepTarget, other: StepTarget): boolean =>
    one.host !== undefined && other.host !== undefined && one.host !== other.host

  const together = (one: StepTarget, other: StepTarget): boolean => {
    const left = (isolation.get(one.label) as TargetIsolation).atOnceCohort
    return left !== undefined && left === (isolation.get(other.label) as TargetIsolation).atOnceCohort
  }

  const conflictReason = (one: StepTarget, other: StepTarget): ConflictReason | undefined => {
    if (ordered(one, other) || apart(one, other) || together(one, other)) return undefined
    const oneIso = isolation.get(one.label) as TargetIsolation
    const otherIso = isolation.get(other.label) as TargetIsolation
    if (oneIso.confined && otherIso.confined) return undefined
    // Two targets on distinct isolated checkouts (separate private `machine` checkouts, or a confined read-only
    // sandbox beside a private `machine` checkout) cannot mutate each other's checkout, home, or `/tmp`, so they
    // do not conflict and do not force `--jobs 1`.
    if (oneIso.isolatedCheckout && otherIso.isolatedCheckout) {
      return one.machine !== undefined && one.machine === other.machine ? "shared-tree" : undefined
    }
    if (oneIso.confined !== otherIso.confined) return "writer-reader"
    return "shared-tree"
  }

  const conflicts: Array<ConflictEdge> = []
  const adjacency = new Map<string, Array<string>>(plan.targets.map((target) => [target.label, []]))
  for (let leftIndex = 0; leftIndex < plan.targets.length; leftIndex += 1) {
    const left = plan.targets[leftIndex] as StepTarget
    for (let rightIndex = leftIndex + 1; rightIndex < plan.targets.length; rightIndex += 1) {
      const right = plan.targets[rightIndex] as StepTarget
      const reason = conflictReason(left, right)
      if (reason === undefined) continue
      conflicts.push({ left: left.label, right: right.label, reason })
      const leftEdges = adjacency.get(left.label) as Array<string>
      const rightEdges = adjacency.get(right.label) as Array<string>
      leftEdges.push(right.label)
      rightEdges.push(left.label)
    }
  }

  // Group connected conflict components in deterministic plan order.
  const visited = new Set<string>()
  const groups: Array<ConflictGroup> = []
  for (const target of plan.targets) {
    if (visited.has(target.label) || (adjacency.get(target.label) as Array<string>).length === 0) continue
    const queue = [target.label]
    const component: Array<string> = []
    visited.add(target.label)
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const current = queue[cursor] as string
      component.push(current)
      for (const neighbor of adjacency.get(current) as ReadonlyArray<string>) {
        if (visited.has(neighbor)) continue
        visited.add(neighbor)
        queue.push(neighbor)
      }
    }
    const members = component.sort((a, b) => (indexByLabel.get(a) as number) - (indexByLabel.get(b) as number))
    const writers = members.filter((label) => !(isolation.get(label) as TargetIsolation).confined)
    const readers = members.filter((label) => (isolation.get(label) as TargetIsolation).confined)
    const orderedWriters: Array<OrderedWriterPair> = []
    for (const later of writers) {
      const earlier = before.get(later) as ReadonlySet<string>
      for (const candidate of writers) {
        if (earlier.has(candidate)) orderedWriters.push({ earlier: candidate, later })
      }
    }
    groups.push({ id: `group-${groups.length + 1}`, members, writers, readers, orderedWriters })
  }

  // Vertex cover over unconfined writers that participate in at least one conflict edge.
  const candidateExclusive = new Set<string>()
  for (const target of plan.targets) {
    if (
      !(isolation.get(target.label) as TargetIsolation).confined &&
      (adjacency.get(target.label) as Array<string>).length > 0
    ) {
      candidateExclusive.add(target.label)
    }
  }
  const ordinary = plan.targets.filter((target) => !candidateExclusive.has(target.label))

  const legSets = plan.legs.map((leg) => new Set(leg.labels))
  const sameLeg = (one: StepTarget, other: StepTarget): boolean =>
    legSets.length === 0 || legSets.some((labels) => labels.has(one.label) && labels.has(other.label))

  let parallelPairs = 0
  for (let leftIndex = 0; leftIndex < ordinary.length; leftIndex += 1) {
    const left = ordinary[leftIndex] as StepTarget
    if (left.host === "win32") continue
    for (let rightIndex = leftIndex + 1; rightIndex < ordinary.length; rightIndex += 1) {
      const right = ordinary[rightIndex] as StepTarget
      if (right.host === "win32") continue
      const sameMachine = left.machine !== undefined && left.machine === right.machine
      if (ordered(left, right) || apart(left, right) || sameMachine || !sameLeg(left, right)) continue
      parallelPairs += 1
    }
  }

  let mode: ScheduleMode = "serial"
  if (conflicts.length === 0) mode = "parallel"
  else if (parallelPairs > 0) mode = "exclusive-writers"

  const exclusiveLabels: ReadonlySet<string> = mode === "exclusive-writers" ? candidateExclusive : new Set()
  const parallelLabels = mode === "serial" ? [] : ordinary.map((target) => target.label)

  // Ninja-style longest remaining dependency chain weight per target.
  const weightOf = (label: string): number => {
    const value = durations?.get(label)
    return value !== undefined && Number.isFinite(value) && value > 0 ? value : 1
  }
  const criticalPath = new Map<string, number>()
  for (let index = plan.targets.length - 1; index >= 0; index -= 1) {
    const target = plan.targets[index] as StepTarget
    let longestChild = 0
    for (const child of dependents.get(target.label) as ReadonlyArray<string>) {
      const childWeight = criticalPath.get(child) as number
      if (childWeight > longestChild) longestChild = childWeight
    }
    criticalPath.set(target.label, weightOf(target.label) + longestChild)
  }

  const transitiveDependents = new Map<string, number>(plan.targets.map((target) => [target.label, 0]))
  for (const earlier of before.values()) {
    for (const prerequisite of earlier) {
      transitiveDependents.set(prerequisite, (transitiveDependents.get(prerequisite) as number) + 1)
    }
  }

  const rankedLabels = plan.targets.map((target) => target.label).sort((left, right) => {
    const pathDelta = (criticalPath.get(right) as number) - (criticalPath.get(left) as number)
    if (pathDelta !== 0) return pathDelta
    const fanOutDelta = (transitiveDependents.get(right) as number) - (transitiveDependents.get(left) as number)
    if (fanOutDelta !== 0) return fanOutDelta
    return (indexByLabel.get(left) as number) - (indexByLabel.get(right) as number)
  })

  return {
    mode,
    exclusiveLabels,
    parallelLabels,
    parallelPairs,
    conflicts,
    groups,
    isolation,
    criticalPath,
    rankedLabels,
    workflowSerial: mode === "serial",
    maxJobs: mode === "serial" ? 1 : undefined
  }
}
