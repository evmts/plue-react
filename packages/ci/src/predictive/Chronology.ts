/**
 * Strictly causal chronological run grouping, completion-time ingestion
 * barriers and leakage-free `PendingChange` construction.
 *
 * Prevents repeated runs of the same commit from pulling future outcomes back
 * to an earlier timestamp and prevents realized run durations from leaking
 * into pre-execution features or risk-density ranking.
 *
 * @throws {never}
 * @since 1.0.0
 */

import type { PendingChange, PredictiveObservation } from "./Contract.ts"
import type { HistoryIndex } from "./Features.ts"
import { compareText } from "./Rules.ts"

const RUN_SPLIT_GAP_MS = 15 * 60_000

/**
 * One chronological CI run bucket grouped without collapsing later reruns of
 * the same commit into earlier timestamps.
 *
 * @category models
 * @since 1.0.0
 */
export interface CommitBucket {
  readonly runKey: string
  readonly commit: string
  readonly startedAt: number
  readonly completedAt: number
  readonly items: ReadonlyArray<PredictiveObservation>
}

/**
 * Group observations into chronological run buckets.
 *
 * Observations with an explicit `runId` stay grouped by `(commit, runId)`.
 * Otherwise, observations for the same commit separated by more than 15
 * minutes form distinct later run buckets so reruns never pull future outcomes
 * into earlier history.
 *
 * @category evaluation
 * @since 1.0.0
 * @throws {never}
 */
export const groupChronologically = (
  observations: ReadonlyArray<PredictiveObservation>
): ReadonlyArray<CommitBucket> => {
  const ordered = [...observations].sort((a, b) =>
    a.at - b.at ||
    compareText(a.commit, b.commit) ||
    compareText(a.runId ?? "", b.runId ?? "") ||
    compareText(a.target, b.target)
  )

  const byRunId = new Map<
    string,
    { runKey: string; commit: string; startedAt: number; completedAt: number; items: Array<PredictiveObservation> }
  >()
  const latestByCommit = new Map<
    string,
    { runKey: string; commit: string; startedAt: number; completedAt: number; items: Array<PredictiveObservation> }
  >()
  const buckets: Array<
    { runKey: string; commit: string; startedAt: number; completedAt: number; items: Array<PredictiveObservation> }
  > = []

  for (const obs of ordered) {
    const completion = Math.max(obs.at, obs.completedAt ?? obs.at)
    if (obs.runId !== undefined) {
      const key = `${obs.commit}\u0000${obs.runId}`
      const existing = byRunId.get(key)
      if (existing === undefined) {
        const next = { runKey: key, commit: obs.commit, startedAt: obs.at, completedAt: completion, items: [obs] }
        byRunId.set(key, next)
        buckets.push(next)
      } else {
        existing.completedAt = Math.max(existing.completedAt, completion)
        existing.items.push(obs)
      }
      continue
    }
    const existing = latestByCommit.get(obs.commit)
    if (existing !== undefined && obs.at - existing.completedAt <= RUN_SPLIT_GAP_MS) {
      existing.completedAt = Math.max(existing.completedAt, completion)
      existing.items.push(obs)
    } else {
      const runKey = `${obs.commit}\u0000${obs.at}\u0000${buckets.length}`
      const next = { runKey, commit: obs.commit, startedAt: obs.at, completedAt: completion, items: [obs] }
      latestByCommit.set(obs.commit, next)
      buckets.push(next)
    }
  }

  return buckets.sort((a, b) =>
    a.startedAt - b.startedAt || a.completedAt - b.completedAt || compareText(a.runKey, b.runKey)
  )
}

/** Shared order for stateful history and regression attribution. */
export const completionOrder = (a: CommitBucket, b: CommitBucket): number =>
  a.completedAt - b.completedAt || a.startedAt - b.startedAt || compareText(a.runKey, b.runKey)

/**
 * Ingest into `index` only those earlier run buckets whose `completedAt` is
 * strictly before `startedAt`, leaving overlapping in-flight runs buffered.
 *
 * @category evaluation
 * @since 1.0.0
 * @throws {never}
 */
export const ingestCompletedBefore = (
  index: HistoryIndex,
  pending: Array<CommitBucket>,
  startedAt: number
): void => {
  const ready: Array<CommitBucket> = []
  let writeIdx = 0
  for (let i = 0; i < pending.length; i++) {
    const bucket = pending[i]!
    if (bucket.completedAt < startedAt) {
      ready.push(bucket)
    } else {
      pending[writeIdx] = bucket
      writeIdx += 1
    }
  }
  pending.length = writeIdx
  for (const bucket of ready.sort(completionOrder)) {
    for (const obs of bucket.items) index.observe({ ...obs, at: bucket.completedAt })
  }
}

/**
 * Convert one chronological run bucket into a leakage-free `PendingChange`.
 *
 * Deliberately omits realized `obs.durationMs` so features and risk-density
 * ranking can only rely on strictly earlier historical duration EMAs.
 *
 * @category evaluation
 * @since 1.0.0
 * @throws {never}
 */
export const toPendingChange = (bucket: CommitBucket): PendingChange => {
  const first = bucket.items[0]!
  const files = [...new Set(bucket.items.flatMap((obs) => obs.files))]
  return {
    commit: bucket.commit,
    at: bucket.startedAt,
    files,
    ...(first.diffUnknown ? { diffUnknown: true } : {}),
    ...(first.changedLines === undefined ? {} : { changedLines: first.changedLines }),
    ...(first.authorHash === undefined ? {} : { authorHash: first.authorHash }),
    candidates: bucket.items.map((obs) => ({
      target: obs.target,
      project: obs.project,
      graphDistance: obs.graphDistance,
      ...(obs.testCount === undefined ? {} : { testCount: obs.testCount }),
      ...(obs.rule === undefined ? {} : { rule: obs.rule }),
      ...(obs.tags === undefined ? {} : { tags: obs.tags }),
      ...(obs.mandatory === undefined ? {} : { mandatory: obs.mandatory }),
      ...(obs.dependencyCount === undefined ? {} : { dependencyCount: obs.dependencyCount }),
      ...(obs.dependentCount === undefined ? {} : { dependentCount: obs.dependentCount }),
      ...(obs.dependencies === undefined ? {} : { dependencies: obs.dependencies }),
      ...(obs.impact === undefined ? {} : { impact: obs.impact })
    }))
  }
}
