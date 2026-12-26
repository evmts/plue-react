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
 * Without IDs, keep staggered targets together until a gap of more than 15
 * minutes or the next dispatch of a target already seen in this run. Treat
 * all observations for the same commit and timestamp as one dispatch.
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

  type Run = {
    runKey: string
    commit: string
    startedAt: number
    completedAt: number
    items: Array<PredictiveObservation>
  }
  const byRunId = new Map<string, Run>()
  const latestByCommit = new Map<string, Run>()
  const buckets: Array<Run> = []
  const indexed = new Map<Run, Set<string>>()

  // Check the entire dispatch before adding any of it. A new target can sort
  // ahead of the repeated target that identifies the dispatch as a rerun.
  const repeats = (run: Run, start: number, end: number): boolean => {
    // Most runs fit in a short list. Index wider runs only if they are staggered.
    if (run.items.length <= 16) {
      for (let i = start; i < end; i++) {
        const target = ordered[i]!.target
        for (let j = 0; j < run.items.length; j++) if (run.items[j]!.target === target) return true
      }
      return false
    }
    let targets = indexed.get(run)
    if (targets === undefined) {
      targets = new Set(run.items.map((item) => item.target))
      indexed.set(run, targets)
    }
    for (let i = start; i < end; i++) if (targets.has(ordered[i]!.target)) return true
    return false
  }

  // The sort makes each dispatch contiguous. Look up its run once for all targets.
  for (let start = 0; start < ordered.length;) {
    const first = ordered[start]!
    const { at, commit, runId } = first
    let end = start + 1
    let completedAt = Math.max(at, first.completedAt ?? at)
    while (end < ordered.length) {
      const item = ordered[end]!
      if (item.at !== at || item.commit !== commit || item.runId !== runId) break
      completedAt = Math.max(completedAt, item.completedAt ?? at)
      end++
    }
    const key = runId === undefined ? undefined : `${commit}\u0000${runId}`
    let run = key === undefined ? latestByCommit.get(commit) : byRunId.get(key)
    if (
      key === undefined && run !== undefined &&
      (at - run.completedAt > RUN_SPLIT_GAP_MS || repeats(run, start, end))
    ) {
      indexed.delete(run)
      run = undefined
    }
    if (run === undefined) {
      const runKey = key ?? `${commit}\u0000${at}\u0000${buckets.length}`
      run = { runKey, commit, startedAt: at, completedAt, items: ordered.slice(start, end) }
      if (key === undefined) latestByCommit.set(commit, run)
      else byRunId.set(key, run)
      buckets.push(run)
    } else {
      run.completedAt = Math.max(run.completedAt, completedAt)
      const targets = run.items.length > 16 ? indexed.get(run) : undefined
      for (let i = start; i < end; i++) {
        run.items.push(ordered[i]!)
        targets?.add(ordered[i]!.target)
      }
    }
    start = end
  }

  return buckets.sort((a, b) =>
    a.startedAt - b.startedAt || a.completedAt - b.completedAt || compareText(a.runKey, b.runKey)
  )
}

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
  let writeIdx = 0
  for (let i = 0; i < pending.length; i++) {
    const bucket = pending[i]!
    if (bucket.completedAt < startedAt) {
      for (const obs of bucket.items) index.observe(obs)
    } else {
      pending[writeIdx] = bucket
      writeIdx += 1
    }
  }
  pending.length = writeIdx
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
