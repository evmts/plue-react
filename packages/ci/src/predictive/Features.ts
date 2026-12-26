/**
 * Incremental, strictly causal history index for fast O(changedFiles) feature
 * extraction and compact model-embedded history summaries.
 *
 * @throws {never}
 * @since 1.0.0
 */

import type { CandidateTarget, PendingChange, PredictiveObservation } from "./Contract.ts"
import {
  commonDirPrefixRatio,
  CONFIG_FILE_PATTERN,
  DAY_MS,
  diceSimilarity,
  directoriesOfPath,
  extensionOfPath,
  FEATURE_COUNT,
  FI,
  isDocsFile,
  isDocsTarget,
  projectOfLabel,
  stemOfPath,
  surfaceAffinityOf,
  targetKindPrior,
  TEST_PATH_PATTERN,
  tokenizePath
} from "./Signals.ts"

/**
 * Compact counter record stored inside `SerializedHistorySummary`.
 *
 * @category models
 * @since 1.0.0
 */
export interface PairCounter {
  readonly runs: number
  readonly fails: number
  readonly lastFailAt: number
}

/**
 * Compact per-target summary stored for fast O(1) inference and snapshots.
 *
 * @category models
 * @since 1.0.0
 */
export interface TargetSummary {
  readonly runs: number
  readonly fails: number
  readonly flakes: number
  readonly streak: number
  readonly lastAt: number
  readonly lastFailAt: number
  readonly decayedRuns: number
  readonly decayedFails: number
  readonly durationEmaMs: number
  readonly durationMadMs?: number | undefined
  readonly transRuns?: number | undefined
  readonly transFails?: number | undefined
  readonly prevStatus?: 0 | 1 | 2 | undefined
  readonly recent: ReadonlyArray<readonly [number, 0 | 1 | 2]>
}

/**
 * Serializable compact history summary embedded inside a trained model artifact.
 *
 * @category models
 * @since 1.0.0
 */
export interface SerializedHistorySummary {
  readonly totalRuns: number
  readonly totalFails: number
  readonly totalFlakes: number
  readonly lastObservedAt: number
  readonly targets: Readonly<Record<string, TargetSummary>>
  readonly fileTargets: Readonly<Record<string, PairCounter>>
  readonly dirTargets: Readonly<Record<string, PairCounter>>
  readonly extTargets: Readonly<Record<string, PairCounter>>
  readonly projectPairs: Readonly<Record<string, PairCounter>>
  readonly fileCommits: Readonly<Record<string, ReadonlyArray<number>>>
  readonly coFailPairs?: Readonly<Record<string, number>> | undefined
}

interface MutablePair {
  runs: number
  fails: number
  lastFailAt: number
}

interface MutableTarget {
  runs: number
  fails: number
  flakes: number
  streak: number
  lastAt: number
  lastFailAt: number
  decayedRuns: number
  decayedFails: number
  durationEmaMs: number
  durationMadMs: number
  transRuns: number
  transFails: number
  prevStatus: 0 | 1 | 2
  recent: Array<readonly [number, 0 | 1 | 2]>
}

const MAX_RECENT_PER_TARGET = 512
const MAX_COMMITS_PER_FILE = 128
const MAX_PAIR_ENTRIES = 120_000
const MAX_COFAIL_RUNS = 512
const MAX_COFAIL_PAIRS = 5_000
const DECAY_HALF_LIFE_MS = 7 * DAY_MS
const COFAIL_HALF_LIFE_MS = 14 * DAY_MS

const pairKey = (left: string, right: string): string => `${left}\u0000${right}`

const smoothedRate = (fails: number, runs: number, priorRate: number, priorStrength: number): number =>
  (fails + priorStrength * priorRate) / (runs + priorStrength)

const updatePair = (
  map: Map<string, MutablePair>,
  key: string,
  failed: boolean,
  at: number,
  maxPairEntries: number,
  weight = 1
): void => {
  const existing = map.get(key)
  if (existing !== undefined) {
    existing.runs += weight
    if (failed) {
      existing.fails += weight
      if (at > existing.lastFailAt) existing.lastFailAt = at
    }
    return
  }
  if (map.size >= maxPairEntries) return
  map.set(key, { runs: weight, fails: failed ? weight : 0, lastFailAt: failed ? at : 0 })
}

const projectPrefixesOfPath = (file: string): ReadonlyArray<string> => {
  const slash = file.lastIndexOf("/")
  if (slash === -1) return ["."]
  const dir = file.slice(0, slash)
  const parts = dir.split("/").filter((part) => part !== "")
  if (parts.length === 0) return ["."]
  const stopIdx = parts.findIndex((seg) => seg === "src" || seg === "test" || seg === "tests" || seg === "__tests__")
  const depth = stopIdx > 0 ? stopIdx : Math.min(parts.length, 4)
  const out = new Set<string>()
  out.add(parts.slice(0, depth).join("/"))
  if (depth > 2) out.add(parts.slice(0, 2).join("/"))
  return [...out]
}

/**
 * Capacity options for bounded `HistoryIndex` memory usage.
 *
 * @category models
 * @since 1.0.0
 */
export interface HistoryIndexOptions {
  readonly maxRecentPerTarget?: number
  readonly maxCommitsPerFile?: number
  readonly maxPairEntries?: number
}

function groupPaths(files: ReadonlyArray<string>) {
  const changeDirs = new Set<string>()
  const changeExts = new Set<string>()
  const changeProjects = new Set<string>()
  for (const file of files) {
    for (const dir of directoriesOfPath(file)) changeDirs.add(dir)
    changeExts.add(extensionOfPath(file))
    for (const proj of projectPrefixesOfPath(file)) changeProjects.add(proj)
  }
  return { files, changeDirs, changeExts, changeProjects }
}

// A plan often has hundreds of targets but only one diff. Share the path
// parsing, keeping history, target-specific matches and timings out of the cache.
function describePaths(input: ReadonlyArray<string>) {
  const files = [...input]
  const changeTokens = new Set<string>()
  const stems: Array<string> = []
  for (const file of files) {
    const stem = stemOfPath(file)
    if (stem.length >= 3) stems.push(stem)
    for (const token of tokenizePath(file)) changeTokens.add(token)
  }
  const projects = new Map<string, { sameProject: boolean; maxDirPrefix: number; hasTest: boolean }>()
  const forProject = (project: string) => {
    const prior = projects.get(project)
    if (prior !== undefined) return prior
    const result = { sameProject: false, maxDirPrefix: 0, hasTest: false }
    for (const file of files) {
      if (project === "." ? !file.includes("/") : file.startsWith(`${project}/`)) {
        result.sameProject = true
        if (TEST_PATH_PATTERN.test(file)) result.hasTest = true
      }
      result.maxDirPrefix = Math.max(result.maxDirPrefix, commonDirPrefixRatio(file, project))
    }
    projects.set(project, result)
    return result
  }
  return {
    ...groupPaths(files),
    changeTokens,
    stems,
    forProject,
    allDocs: files.length > 0 && files.every(isDocsFile),
    hasConfig: files.some((file) => CONFIG_FILE_PATTERN.test(file))
  }
}

/**
 * Incremental, strictly causal history index for fast feature extraction across
 * both chronological evaluation and millisecond live inference.
 *
 * @category features
 * @since 1.0.0
 */
export class HistoryIndex {
  // The bounded observation prefix and the full change have independent lifetimes.
  private paths: {
    observed?: ReturnType<typeof groupPaths>
    described?: ReturnType<typeof describePaths>
  } = {}
  private totalRuns = 0
  private totalFails = 0
  private totalFlakes = 0
  private lastObservedAt = 0
  private readonly maxRecentPerTarget: number
  private readonly maxCommitsPerFile: number
  private readonly maxPairEntries: number
  private readonly targets = new Map<string, MutableTarget>()
  private readonly fileTargets = new Map<string, MutablePair>()
  private readonly dirTargets = new Map<string, MutablePair>()
  private readonly extTargets = new Map<string, MutablePair>()
  private readonly projectPairs = new Map<string, MutablePair>()
  private readonly fileCommits = new Map<string, Array<number>>()
  private readonly seenCommits = new Set<string>()
  private readonly runFails = new Map<string, Set<string>>()
  private readonly coFailPairs = new Map<string, number>()

  constructor(options: HistoryIndexOptions = {}) {
    this.maxRecentPerTarget = options.maxRecentPerTarget ?? MAX_RECENT_PER_TARGET
    this.maxCommitsPerFile = options.maxCommitsPerFile ?? MAX_COMMITS_PER_FILE
    this.maxPairEntries = options.maxPairEntries ?? MAX_PAIR_ENTRIES
  }

  /**
   * Reconstruct an index from a persisted `SerializedHistorySummary`.
   *
   * @throws {never}
   */
  static fromSummary(summary: SerializedHistorySummary): HistoryIndex {
    const index = new HistoryIndex()
    index.totalRuns = summary.totalRuns
    index.totalFails = summary.totalFails
    index.totalFlakes = summary.totalFlakes
    index.lastObservedAt = summary.lastObservedAt
    for (const [target, stats] of Object.entries(summary.targets)) {
      const lastRecent = stats.recent.length > 0 ? stats.recent[stats.recent.length - 1]![1] : 0
      index.targets.set(target, {
        ...stats,
        durationMadMs: stats.durationMadMs ?? 0,
        transRuns: stats.transRuns ?? 0,
        transFails: stats.transFails ?? 0,
        prevStatus: stats.prevStatus ?? lastRecent,
        recent: [...stats.recent]
      })
    }
    for (const [key, stats] of Object.entries(summary.fileTargets)) index.fileTargets.set(key, { ...stats })
    for (const [key, stats] of Object.entries(summary.dirTargets)) index.dirTargets.set(key, { ...stats })
    for (const [key, stats] of Object.entries(summary.extTargets)) index.extTargets.set(key, { ...stats })
    for (const [key, stats] of Object.entries(summary.projectPairs)) index.projectPairs.set(key, { ...stats })
    for (const [file, times] of Object.entries(summary.fileCommits)) index.fileCommits.set(file, [...times])
    if (summary.coFailPairs !== undefined) {
      for (const [key, count] of Object.entries(summary.coFailPairs)) index.coFailPairs.set(key, count)
    }
    return index
  }

  /**
   * Global genuine failure base rate with Laplace smoothing.
   *
   * @throws {never}
   */
  globalFailureRate(): number {
    return (this.totalFails + 1) / (this.totalRuns + 100)
  }

  /**
   * Expected target duration in milliseconds from EMA history, or fallback.
   *
   * @throws {never}
   */
  expectedDurationMs(target: string, fallbackMs = 1000): number {
    const known = this.targets.get(target)
    return known !== undefined && known.durationEmaMs > 0 ? known.durationEmaMs : fallbackMs
  }

  /**
   * Expected target duration mean absolute deviation in milliseconds from EMA history.
   *
   * @throws {never}
   */
  expectedDurationMadMs(target: string): number {
    const known = this.targets.get(target)
    return known !== undefined && known.durationMadMs > 0 ? known.durationMadMs : 0
  }

  /**
   * Causal submodular redundancy discount `alpha in [0, 0.5]` for `candidate`
   * given that `picked` has already been selected for early dispatch.
   *
   * @throws {never}
   */
  coFailureDiscount(picked: string, candidate: string): number {
    if (picked === candidate || this.coFailPairs.size === 0) return 0
    const key = picked < candidate ? pairKey(picked, candidate) : pairKey(candidate, picked)
    const co = this.coFailPairs.get(key) ?? 0
    if (co <= 0) return 0
    const candFails = this.targets.get(candidate)?.fails ?? 0
    return Math.min(0.5, (0.5 * co) / (candFails + 2))
  }

  /**
   * Smooth scheduling risk with time-decayed recent outcomes. Uses decayed
   * historical failure rates so stale failures fade after passing runs and
   * never over-boosts chronically failing targets ahead of newly failing ones.
   * This score never replaces the probability used for calibration.
   *
   * @throws {never}
   */
  schedulingRisk(target: string, at: number, probability: number): number {
    const stats = this.targets.get(target)
    if (stats === undefined) return probability
    const confidence = stats.lastAt < at
      ? Math.pow(0.5, (at - stats.lastAt) / DECAY_HALF_LIFE_MS) * stats.runs / (stats.runs + 10)
      : 0
    const decayedRate = stats.decayedRuns > 0 ? stats.decayedFails / stats.decayedRuns : 0
    let mass = 1 + 3 * confidence
    let failures = probability + 3 * confidence * decayedRate
    let seen = 0
    for (let i = stats.recent.length - 1; i >= 0 && seen < 10; i--) {
      const [completed, status] = stats.recent[i]!
      if (completed >= at) continue
      const weight = Math.pow(0.5, (at - completed) / DECAY_HALF_LIFE_MS)
      mass += weight
      if (status === 1) failures += weight
      seen++
    }
    return failures / mass
  }

  /**
   * Preserve the safety window even after compacting individual outcomes.
   * @throws {never}
   */
  failedRecently(target: string, at: number): boolean {
    const stats = this.targets.get(target)
    return stats !== undefined && stats.fails > 0 && stats.lastFailAt < at && at - stats.lastFailAt <= 56 * DAY_MS
  }

  /**
   * Current consecutive genuine-failure streak of `target` strictly before the
   * next run (`0` when unseen or when the previous completed run passed).
   *
   * @throws {never}
   */
  priorFailStreak(target: string): number {
    return this.targets.get(target)?.streak ?? 0
  }

  /**
   * Ingest one completed normal-mode observation chronologically.
   *
   * @throws {never}
   */
  observe(observation: PredictiveObservation): void {
    const { at, commit, durationMs, failed, files, flaky, project, target } = observation
    this.totalRuns += 1
    if (failed) this.totalFails += 1
    if (flaky) this.totalFlakes += 1
    if (at > this.lastObservedAt) this.lastObservedAt = at

    const status: 0 | 1 | 2 = failed ? 1 : flaky ? 2 : 0
    const existing = this.targets.get(target)
    if (existing === undefined) {
      this.targets.set(target, {
        runs: 1,
        fails: failed ? 1 : 0,
        flakes: flaky ? 1 : 0,
        streak: failed ? 1 : 0,
        lastAt: at,
        lastFailAt: failed ? at : 0,
        decayedRuns: 1,
        decayedFails: failed ? 1 : 0,
        durationEmaMs: durationMs > 0 ? durationMs : 1000,
        durationMadMs: 0,
        transRuns: 0,
        transFails: 0,
        prevStatus: status,
        recent: [[at, status]]
      })
    } else {
      const delta = Math.max(0, at - existing.lastAt)
      const decay = Math.pow(0.5, delta / DECAY_HALF_LIFE_MS)
      existing.decayedRuns = existing.decayedRuns * decay + 1
      existing.decayedFails = existing.decayedFails * decay + (failed ? 1 : 0)
      if (existing.prevStatus === 0) {
        existing.transRuns += 1
        if (failed) existing.transFails += 1
      }
      existing.prevStatus = status
      existing.runs += 1
      if (failed) {
        existing.fails += 1
        existing.streak += 1
        if (at > existing.lastFailAt) existing.lastFailAt = at
      } else {
        existing.streak = 0
      }
      if (flaky) existing.flakes += 1
      if (at > existing.lastAt) existing.lastAt = at
      if (durationMs > 0) {
        const absErr = Math.abs(durationMs - existing.durationEmaMs)
        existing.durationMadMs = existing.durationMadMs * 0.75 + absErr * 0.25
        existing.durationEmaMs = existing.durationEmaMs * 0.75 + durationMs * 0.25
      }
      existing.recent.push([at, status])
      if (existing.recent.length > this.maxRecentPerTarget) existing.recent.shift()
    }

    if (failed) {
      const obsRunKey = observation.runId !== undefined ? `${commit}\u0000${observation.runId}` : commit
      let priorFails = this.runFails.get(obsRunKey)
      if (priorFails === undefined) {
        priorFails = new Set([target])
        this.runFails.set(obsRunKey, priorFails)
        if (this.runFails.size > MAX_COFAIL_RUNS) {
          this.runFails.delete(this.runFails.keys().next().value!)
        }
      } else if (!priorFails.has(target)) {
        for (const other of priorFails) {
          const key = other < target ? pairKey(other, target) : pairKey(target, other)
          const prevCount = this.coFailPairs.get(key)
          if (prevCount !== undefined) {
            this.coFailPairs.set(key, prevCount + 1)
          } else if (this.coFailPairs.size < this.maxPairEntries) {
            this.coFailPairs.set(key, 1)
          }
        }
        priorFails.add(target)
      }
    }

    // Jobs from one run often share a diff. Snapshot just the history
    // prefix, independent of the unbounded diff used for feature extraction.
    // Compare by value in order so in-place edits and duplicates are safe.
    const prior = this.paths.observed
    const paths = prior !== undefined &&
        prior.files.length === Math.min(files.length, 64) &&
        prior.files.every((file, i) => file === files[i])
      ? prior
      : groupPaths(files.slice(0, 64))
    this.paths.observed = paths
    const { files: boundedFiles, changeDirs: dirs, changeExts: exts, changeProjects: projects } = paths
    const fileCredit = 1 / Math.sqrt(Math.max(1, boundedFiles.length))
    for (const file of boundedFiles) {
      updatePair(this.fileTargets, pairKey(file, target), failed, at, this.maxPairEntries, fileCredit)
    }
    for (const dir of dirs) {
      updatePair(this.dirTargets, pairKey(dir, target), failed, at, this.maxPairEntries, fileCredit)
    }
    for (const ext of exts) updatePair(this.extTargets, pairKey(ext, target), failed, at, this.maxPairEntries)
    for (const changedProject of projects) {
      updatePair(this.projectPairs, pairKey(changedProject, project), failed, at, this.maxPairEntries)
    }

    if (!this.seenCommits.has(commit)) {
      this.seenCommits.add(commit)
      for (const file of boundedFiles) {
        let history = this.fileCommits.get(file)
        if (history === undefined) {
          history = [at]
          this.fileCommits.set(file, history)
        } else {
          history.push(at)
          if (history.length > this.maxCommitsPerFile) history.shift()
        }
      }
    }
  }

  /**
   * Extract the 48-feature dense vector for one `(change, candidate)` pair
   * using strictly earlier historical statistics (`< change.at`) and causal
   * pre-dispatch graph/AST/import/test-file impact evidence.
   *
   * @throws {never}
   */
  extract(change: PendingChange, candidate: CandidateTarget): Float64Array {
    const out = new Float64Array(FEATURE_COUNT)
    const files = change.files
    const project = candidate.project || projectOfLabel(candidate.target)
    const baseRate = this.globalFailureRate()

    const prior = this.paths.described
    const paths =
      prior !== undefined && prior.files.length === files.length && files.every((file, i) => file === prior.files[i])
        ? prior
        : describePaths(files)
    this.paths.described = paths
    const { changeTokens, changeDirs, changeExts, changeProjects, allDocs, hasConfig, stems } = paths
    const { sameProject, maxDirPrefix, hasTest } = paths.forProject(project)
    const label = candidate.target.toLowerCase()
    const directTestMatch = hasTest || stems.some((stem) => label.includes(stem))

    const targetTokens = tokenizePath(`${project} ${candidate.target}`)
    const distance = candidate.graphDistance
    const durationMs = candidate.expectedDurationMs ?? this.expectedDurationMs(candidate.target, 1000)

    out[FI.graphDistanceNorm] = distance < 0 ? 1 : distance / (1 + distance)
    out[FI.graphReachable] = distance >= 0 ? 1 : 0
    out[FI.sameProject] = sameProject ? 1 : 0
    out[FI.maxDirPrefixRatio] = maxDirPrefix
    out[FI.tokenOverlapDice] = diceSimilarity(changeTokens, targetTokens)
    out[FI.directTestFileMatch] = directTestMatch ? 1 : 0
    out[FI.targetKindPrior] = targetKindPrior(candidate.target, candidate.rule)
    out[FI.docsOnlyChange] = allDocs ? 1 : 0
    out[FI.docsTargetMatch] = allDocs && isDocsTarget(candidate.target, candidate.rule) ? 1 : 0
    out[FI.configBuildChange] = hasConfig ? 1 : 0
    out[FI.testCountLog] = Math.log1p(candidate.testCount ?? 0)
    out[FI.changedFilesLog] = Math.log1p(files.length)
    out[FI.changedProjectsLog] = Math.log1p(changeProjects.size)
    out[FI.changedLinesLog] = Math.log1p(change.changedLines ?? 0)
    out[FI.targetDurationLog] = Math.log1p(durationMs / 1000)
    out[FI.dependencyCountLog] = Math.log1p(candidate.dependencyCount ?? 0)
    out[FI.dependentCountLog] = Math.log1p(candidate.dependentCount ?? 0)

    const impact = candidate.impact
    if (impact !== undefined) {
      out[FI.directInputMatch] = impact.directInputMatch ? 1 : 0
      out[FI.affectedInputRatio] = impact.affectedInputRatio
      out[FI.conservativeSelection] = impact.conservativeSelection ? 1 : 0
      out[FI.importReachable] = impact.importReachable ? 1 : 0
      out[FI.importDistanceNorm] = impact.importDistance < 0 ? 1 : impact.importDistance / (1 + impact.importDistance)
      out[FI.symbolOverlapRatio] = impact.symbolOverlapRatio
      out[FI.affectedTestFilesLog] = Math.log1p(impact.affectedTestFiles)
      out[FI.affectedTestFileRatio] = impact.affectedTestFileRatio
      out[FI.exportedSignatureChange] = impact.exportedSignatureChange ? 1 : 0
      out[FI.runtimeBodyChange] = impact.runtimeBodyChange ? 1 : 0
      out[FI.typeOnlyChange] = impact.typeOnlyChange ? 1 : 0
      out[FI.commentOnlyChange] = impact.commentOnlyChange ? 1 : 0
      out[FI.hasOpenImport] = impact.hasOpenImport ? 1 : 0
      out[FI.directSourceToTestHit] =
        impact.importDistance === 0 || impact.importDistance === 1 || (directTestMatch && sameProject) ? 1 : 0
    } else {
      out[FI.importDistanceNorm] = 1
      out[FI.directSourceToTestHit] = directTestMatch && sameProject ? 1 : 0
    }

    let maxFileRate = 0
    let noisyOrMiss = 1
    let everFailed = 0
    let maxRecency = 0
    let maxChurn14 = 0
    let maxChurn56 = 0
    for (let i = 0; i < Math.min(files.length, 64); i++) {
      const file = files[i]!
      const pair = this.fileTargets.get(pairKey(file, candidate.target))
      if (pair !== undefined && pair.runs > 0) {
        const rate = smoothedRate(pair.fails, pair.runs, baseRate, 2)
        if (rate > maxFileRate) maxFileRate = rate
        noisyOrMiss *= 1 - Math.min(0.999, rate)
        if (pair.fails > 0) {
          everFailed = 1
          const recency = Math.exp(-Math.max(0, change.at - pair.lastFailAt) / COFAIL_HALF_LIFE_MS)
          if (recency > maxRecency) maxRecency = recency
        }
      }
      const commits = this.fileCommits.get(file)
      if (commits !== undefined) {
        let c14 = 0
        let c56 = 0
        for (let i = commits.length - 1; i >= 0; i--) {
          const ts = commits[i]!
          if (ts >= change.at) continue
          const age = change.at - ts
          if (age > 56 * DAY_MS) continue
          c56 += 1
          if (age <= 14 * DAY_MS) c14 += 1
        }
        if (c14 > maxChurn14) maxChurn14 = c14
        if (c56 > maxChurn56) maxChurn56 = c56
      }
    }

    let maxDirRate = 0
    for (const dir of changeDirs) {
      const pair = this.dirTargets.get(pairKey(dir, candidate.target))
      if (pair !== undefined && pair.runs > 0) {
        const rate = smoothedRate(pair.fails, pair.runs, baseRate, 3)
        if (rate > maxDirRate) maxDirRate = rate
      }
    }
    let maxExtRate = 0
    for (const ext of changeExts) {
      const pair = this.extTargets.get(pairKey(ext, candidate.target))
      if (pair !== undefined && pair.runs > 0) {
        const rate = smoothedRate(pair.fails, pair.runs, baseRate, 5)
        if (rate > maxExtRate) maxExtRate = rate
      }
    }
    let maxProjectRate = 0
    for (const changedProject of changeProjects) {
      const pair = this.projectPairs.get(pairKey(changedProject, project))
      if (pair !== undefined && pair.runs > 0) {
        const rate = smoothedRate(pair.fails, pair.runs, baseRate, 4)
        if (rate > maxProjectRate) maxProjectRate = rate
      }
    }

    out[FI.fileTargetMaxRate] = maxFileRate
    out[FI.fileTargetNoisyOr] = Math.max(0, Math.min(1, 1 - noisyOrMiss))
    out[FI.fileTargetEverFailed] = everFailed
    out[FI.fileTargetRecency] = maxRecency
    out[FI.dirTargetMaxRate] = maxDirRate
    out[FI.extTargetMaxRate] = maxExtRate
    out[FI.projectPairRate] = maxProjectRate
    out[FI.fileChurn14dLog] = Math.log1p(maxChurn14)
    out[FI.fileChurn56dLog] = Math.log1p(maxChurn56)
    out[FI.surfaceAffinity] = surfaceAffinityOf(files, candidate.target)

    const stats = this.targets.get(candidate.target)
    if (stats === undefined) {
      out[FI.targetNovelty] = 1
      out[FI.priorTargetFailed] = 0
      out[FI.targetTransitionRate] = baseRate
      return out
    }

    let c7 = 0, f7 = 0
    let c14 = 0, f14 = 0
    let c28 = 0, f28 = 0, fl28 = 0
    let c56 = 0, f56 = 0
    for (let i = stats.recent.length - 1; i >= 0; i--) {
      const [ts, status] = stats.recent[i]!
      if (ts >= change.at) continue
      const age = change.at - ts
      if (age > 56 * DAY_MS) continue
      const isFail = status === 1 ? 1 : 0
      const isFlake = status === 2 ? 1 : 0
      c56 += 1
      f56 += isFail
      if (age <= 28 * DAY_MS) {
        c28 += 1
        f28 += isFail
        fl28 += isFlake
        if (age <= 14 * DAY_MS) {
          c14 += 1
          f14 += isFail
          if (age <= 7 * DAY_MS) {
            c7 += 1
            f7 += isFail
          }
        }
      }
    }
    const decay = Math.pow(0.5, Math.max(0, change.at - stats.lastAt) / DECAY_HALF_LIFE_MS)
    out[FI.targetFailRate7d] = c7 === 0 ? 0 : f7 / c7
    out[FI.targetFailRate14d] = c14 === 0 ? 0 : f14 / c14
    out[FI.targetFailRate28d] = c28 === 0 ? 0 : f28 / c28
    out[FI.targetFailRate56d] = c56 === 0 ? 0 : f56 / c56
    out[FI.targetFailRateDecayed] = smoothedRate(stats.decayedFails * decay, stats.decayedRuns * decay, baseRate, 2)
    out[FI.targetFailStreakLog] = Math.log1p(stats.streak)
    out[FI.targetFlakeRate28d] = c28 === 0 ? 0 : fl28 / c28
    out[FI.targetNovelty] = 1 / (1 + stats.runs)
    out[FI.priorTargetFailed] = stats.streak > 0 ? 1 : 0
    out[FI.targetTransitionRate] = stats.transRuns === 0
      ? baseRate
      : smoothedRate(stats.transFails, stats.transRuns, baseRate, 5)
    return out
  }

  /**
   * Export a bounded, deterministic `SerializedHistorySummary` for model snapshots.
   *
   * @throws {never}
   */
  toSummary(maxPairs = 25_000): SerializedHistorySummary {
    const prune = (map: Map<string, MutablePair>, limit: number): Readonly<Record<string, PairCounter>> => {
      const ordered = [...map.entries()]
        .filter(([, value]) => value.fails > 0 || value.runs >= 1)
        .sort(([aKey, a], [bKey, b]) => b.fails - a.fails || b.runs - a.runs || (aKey < bKey ? -1 : 1))
        .slice(0, limit)
      return Object.fromEntries(ordered.map(([key, value]) => [key, { ...value }]))
    }
    return {
      totalRuns: this.totalRuns,
      totalFails: this.totalFails,
      totalFlakes: this.totalFlakes,
      lastObservedAt: this.lastObservedAt,
      targets: Object.fromEntries(
        [...this.targets.entries()]
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, value]) => [key, { ...value, recent: value.recent.slice(-256) }])
      ),
      fileTargets: prune(this.fileTargets, maxPairs),
      dirTargets: prune(this.dirTargets, Math.floor(maxPairs / 2)),
      extTargets: prune(this.extTargets, Math.floor(maxPairs / 4)),
      projectPairs: prune(this.projectPairs, Math.floor(maxPairs / 4)),
      fileCommits: Object.fromEntries(
        [...this.fileCommits.entries()]
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .slice(0, 10_000)
          .map(([file, times]) => [file, times.slice(-64)])
      ),
      coFailPairs: Object.fromEntries(
        [...this.coFailPairs.entries()]
          .filter(([, count]) => count > 0)
          .sort(([aKey, a], [bKey, b]) => b - a || (aKey < bKey ? -1 : 1))
          .slice(0, MAX_COFAIL_PAIRS)
      )
    }
  }
}
