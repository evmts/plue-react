/**
 * Deterministic normalization of archived GitHub Actions runs into strictly
 * chronological `PredictiveObservation` records with zero hidden exclusions,
 * deterministic fast/full corpus subset selection and chronology auditing.
 *
 * Pure and portable across Node, Bun, browsers and Cloudflare Workers.
 *
 * @throws {never}
 * @since 1.0.0
 */

import type { ChronologyAudit } from "./BenchmarkReportSchema.ts"
import {
  type ArchivedGhJob,
  type ArchivedGhRun,
  assertAllowedRepoText,
  type BenchmarkScope,
  type ExcludedRunRecord,
  type ExclusionAccounting,
  type ExclusionReason,
  type PinnedCorpus,
  type PinnedRepoEntry
} from "./BenchmarkSchema.ts"
import { type CommitBucket, groupChronologically } from "./Chronology.ts"
import type { MandatoryPolicy, PredictiveObservation } from "./Contract.ts"
import { canonicalDigest, compareText, defaultMandatoryPolicy, isMandatoryTarget, matchesPattern } from "./Rules.ts"

const COMMIT_HEX_40 = /^[0-9a-f]{40}$/i

const ALL_EXCLUSION_REASONS: ReadonlyArray<ExclusionReason> = [
  "cancelled",
  "incomplete",
  "timed_out",
  "startup_failure",
  "outage",
  "skipped",
  "neutral",
  "action_required",
  "missing_commit",
  "missing_jobs",
  "duplicate_attempt",
  "pairing_mismatch",
  "stale_checkout",
  "other"
]

/**
 * Create a zero-initialized count map across all canonical exclusion reasons.
 *
 * @category accounting
 * @since 1.0.0
 * @throws {never}
 */
export const emptyExclusionCounts = (): Record<ExclusionReason, number> => ({
  cancelled: 0,
  incomplete: 0,
  timed_out: 0,
  startup_failure: 0,
  outage: 0,
  skipped: 0,
  neutral: 0,
  action_required: 0,
  missing_commit: 0,
  missing_jobs: 0,
  duplicate_attempt: 0,
  pairing_mismatch: 0,
  stale_checkout: 0,
  other: 0
})

/**
 * Create an empty, valid `ExclusionAccounting` record.
 *
 * @category accounting
 * @since 1.0.0
 * @throws {never}
 */
export const emptyExclusionAccounting = (includedRuns = 0): ExclusionAccounting => ({
  totalRawRuns: includedRuns,
  includedRuns,
  excludedRuns: [],
  excludedByReason: emptyExclusionCounts(),
  excludedJobsByReason: emptyExclusionCounts(),
  accountingValid: true
})

/**
 * Merge multiple per-repository `ExclusionAccounting` ledgers while verifying
 * that total raw runs equal included runs plus excluded runs.
 *
 * @category accounting
 * @since 1.0.0
 * @throws {never}
 */
export const mergeExclusionAccounting = (ledgers: ReadonlyArray<ExclusionAccounting>): ExclusionAccounting => {
  const excludedByReason = emptyExclusionCounts()
  const excludedJobsByReason = emptyExclusionCounts()
  const excludedRuns: Array<ExcludedRunRecord> = []
  let totalRawRuns = 0
  let includedRuns = 0
  for (const ledger of ledgers) {
    totalRawRuns += ledger.totalRawRuns
    includedRuns += ledger.includedRuns
    for (const rec of ledger.excludedRuns) excludedRuns.push(rec)
    for (const reason of ALL_EXCLUSION_REASONS) {
      excludedByReason[reason] += ledger.excludedByReason[reason]
      excludedJobsByReason[reason] += ledger.excludedJobsByReason[reason]
    }
  }
  const sumReasons = ALL_EXCLUSION_REASONS.reduce((acc, reason) => acc + excludedByReason[reason], 0)
  return {
    totalRawRuns,
    includedRuns,
    excludedRuns,
    excludedByReason,
    excludedJobsByReason,
    accountingValid: ledgers.every((item) => item.accountingValid) &&
      totalRawRuns === includedRuns + excludedRuns.length && sumReasons === excludedRuns.length
  }
}

const parseTimestampMs = (value: string | number | null | undefined): number | undefined => {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

const classifyNonTerminalOrInvalid = (
  status: string,
  conclusion: string | null,
  isOutage: boolean | undefined
): ExclusionReason | undefined => {
  if (isOutage === true) return "outage"
  const normStatus = status.trim().toLowerCase()
  if (normStatus !== "completed") return "incomplete"
  if (conclusion === null) return "incomplete"
  const normConc = conclusion.trim().toLowerCase()
  if (normConc === "success" || normConc === "failure") return undefined
  if (normConc === "cancelled" || normConc === "canceled") return "cancelled"
  if (normConc === "timed_out") return "timed_out"
  if (normConc === "startup_failure") return "startup_failure"
  if (normConc === "skipped") return "skipped"
  if (normConc === "neutral") return "neutral"
  if (normConc === "action_required") return "action_required"
  return "other"
}

const sanitizeTargetSegment = (name: string): string => {
  const cleaned = name.trim().toLowerCase().replace(/[^a-z0-9._/-]+/g, "-").replace(/^-+|-+$/g, "")
  return cleaned === "" ? "job" : cleaned
}

const targetLabelOfJob = (job: ArchivedGhJob): { readonly target: string; readonly project: string } => {
  if (job.target !== undefined) {
    const project = job.project ?? (job.target.replace(/^\/\//, "").replace(/:[^:]*$/, "") || ".")
    return { target: job.target, project }
  }
  const project = job.project !== undefined && job.project !== "" ? job.project : "."
  const target = project === "."
    ? `//:${sanitizeTargetSegment(job.name)}`
    : `//${project}:${sanitizeTargetSegment(job.name)}`
  return { target, project }
}

const jobDurationMs = (job: ArchivedGhJob, started: number | undefined, completed: number | undefined): number => {
  if (job.durationMs !== undefined && Number.isFinite(job.durationMs)) return Math.max(0, job.durationMs)
  if (started !== undefined && completed !== undefined && completed >= started) {
    return completed - started
  }
  return 0
}

/**
 * Options for normalizing archived GitHub Actions workflow runs.
 *
 * @category models
 * @since 1.0.0
 */
export interface NormalizeGhRunsOptions {
  readonly ecosystem?: string | undefined
  readonly criticalTargets?: ReadonlyArray<string> | undefined
  readonly mandatoryPolicy?: MandatoryPolicy | undefined
  readonly ciJobs?: ReadonlyArray<string> | undefined
  readonly requireCompleteRoster?: boolean | undefined
  readonly pinnedRunIds?: ReadonlyArray<number> | undefined
}

/**
 * Normalized historical dataset and complete exclusion ledger produced by
 * `normalizeArchivedGhRuns`.
 *
 * @category models
 * @since 1.0.0
 */
export interface NormalizedGhDataset {
  readonly observations: ReadonlyArray<PredictiveObservation>
  readonly accounting: ExclusionAccounting
  readonly missingPinnedRunIds: ReadonlyArray<number>
}

/**
 * Normalize raw archived GitHub Actions workflow runs into strictly
 * chronological `PredictiveObservation` entries with complete exclusion
 * accounting and multi-attempt flake detection.
 *
 * Never counts cancelled, incomplete, timed-out, startup-failure, outage,
 * skipped or neutral runs/jobs as caught failures or compute savings.
 *
 * @category normalization
 * @since 1.0.0
 * @throws {Error} When a forbidden repository reference is encountered.
 */
export const normalizeArchivedGhRuns = (
  runs: ReadonlyArray<ArchivedGhRun>,
  options: NormalizeGhRunsOptions = {}
): NormalizedGhDataset => {
  const ecosystem = options.ecosystem ?? "typescript"
  const policy = options.mandatoryPolicy ?? defaultMandatoryPolicy
  const criticalPatterns = options.criticalTargets ?? []
  // The policy is fixed for this invocation, but job names and explicit flags can vary by run.
  const mandatory = new Map<string, boolean>()
  const mandatoryLabel = (target: string): boolean => {
    const known = mandatory.get(target)
    if (known !== undefined) return known
    const required = isMandatoryTarget({ target }, policy)
    mandatory.set(target, required)
    return required
  }

  // Group attempts by runId; track duplicate runAttempt numbers explicitly.
  const byRunId = new Map<number, Array<ArchivedGhRun>>()
  const excludedRuns: Array<ExcludedRunRecord> = []
  const excludedByReason = emptyExclusionCounts()
  const excludedJobsByReason = emptyExclusionCounts()

  const recordRunExclusion = (runId: number, commit: string, reason: ExclusionReason, detail: string): void => {
    excludedRuns.push({ runId, commit, reason, detail })
    excludedByReason[reason] += 1
  }

  for (const run of runs) {
    assertAllowedRepoText(run.repo, "archived run")
    const list = byRunId.get(run.runId)
    if (list === undefined) byRunId.set(run.runId, [run])
    else list.push(run)
  }

  const sortedRunIds = [...byRunId.keys()].sort((a, b) => a - b)
  const observations: Array<PredictiveObservation & { readonly runId: string }> = []
  let includedRuns = 0

  for (const runId of sortedRunIds) {
    const rawAttempts = byRunId.get(runId)!
    rawAttempts.sort((a, b) => (a.runAttempt ?? 1) - (b.runAttempt ?? 1))

    // Deduplicate repeated identical runAttempt numbers and account for them.
    const seenAttempts = new Set<number>()
    const attempts: Array<ArchivedGhRun> = []
    for (const attempt of rawAttempts) {
      const num = attempt.runAttempt ?? 1
      if (seenAttempts.has(num)) {
        recordRunExclusion(runId, attempt.commit, "duplicate_attempt", `Duplicate runAttempt=${num}`)
        continue
      }
      seenAttempts.add(num)
      if (options.ciJobs) {
        const jobs = attempt.jobs.filter((job) => options.ciJobs!.includes(job.name))
        excludedJobsByReason.skipped += attempt.jobs.length - jobs.length
        attempts.push({ ...attempt, jobs })
      } else {
        attempts.push(attempt)
      }
    }

    const first = attempts[0]!
    const commit = first.commit.trim().toLowerCase()
    if (!COMMIT_HEX_40.test(commit)) {
      recordRunExclusion(runId, first.commit, "missing_commit", "Commit is not a valid 40-char hex SHA")
      continue
    }

    const submittedAt = parseTimestampMs(first.createdAt)
    if (submittedAt === undefined) {
      recordRunExclusion(runId, commit, "incomplete", "Invalid or missing createdAt timestamp")
      continue
    }

    // Fail-fast cancellations remove members of the pre-execution matrix.
    // Exclude the entire run rather than give either arm the surviving roster.
    if (options.requireCompleteRoster) {
      const jobs = attempts.flatMap((attempt) => attempt.jobs)
      const reasons = jobs.map((job) => classifyNonTerminalOrInvalid(job.status, job.conclusion, job.isOutage))
      const partial = reasons.find((reason) =>
        reason !== undefined && (options.ciJobs !== undefined || (reason !== "skipped" && reason !== "neutral"))
      )
      if (partial !== undefined) {
        for (const reason of reasons) excludedJobsByReason[reason ?? "incomplete"] += 1
        recordRunExclusion(runId, commit, partial, "Incomplete workflow job roster")
        continue
      }
    }

    // Aggregate per-target outcomes across completed valid attempts for this runId.
    const targetBuckets = new Map<
      string,
      {
        readonly project: string
        readonly attempts: Array<boolean>
        lastAttempt: number
        durationMs: number
        jobStartedAt: number | undefined
        completedAt: number
        critical: boolean
      }
    >()

    let lastRunReason: ExclusionReason | undefined
    let validAttemptCount = 0
    let ambiguous = false
    const retainedNames = new Set<string>()

    for (const attempt of attempts) {
      const runReason = classifyNonTerminalOrInvalid(attempt.status, attempt.conclusion, attempt.isOutage)
      if (runReason !== undefined) {
        lastRunReason = runReason
        for (const job of attempt.jobs) {
          const jobReason = classifyNonTerminalOrInvalid(job.status, job.conclusion, job.isOutage) ?? runReason
          excludedJobsByReason[jobReason] += 1
        }
        continue
      }
      validAttemptCount += 1
      const attemptUpdated = parseTimestampMs(attempt.updatedAt) ?? submittedAt
      for (const job of attempt.jobs) {
        const jobReason = classifyNonTerminalOrInvalid(job.status, job.conclusion, job.isOutage)
        if (jobReason !== undefined) {
          excludedJobsByReason[jobReason] += 1
          continue
        }
        retainedNames.add(job.name)
        const passed = job.conclusion!.trim().toLowerCase() === "success"
        const { target, project } = targetLabelOfJob(job)
        const started = parseTimestampMs(job.startedAt)
        const completed = parseTimestampMs(job.completedAt)
        const dur = jobDurationMs(job, started, completed)
        const jobDone = completed ?? Math.max(attemptUpdated, submittedAt + dur)
        const matchesCritical = job.critical === true ||
          criticalPatterns.some((pat) => matchesPattern(pat, target) || matchesPattern(pat, job.name)) ||
          mandatoryLabel(target)

        const existing = targetBuckets.get(target)
        if (existing === undefined) {
          targetBuckets.set(target, {
            project,
            attempts: [passed],
            lastAttempt: validAttemptCount,
            durationMs: dur,
            jobStartedAt: started,
            completedAt: Math.max(submittedAt, jobDone),
            critical: matchesCritical
          })
        } else {
          if (existing.lastAttempt === validAttemptCount) ambiguous = true
          existing.lastAttempt = validAttemptCount
          existing.attempts.push(passed)
          existing.durationMs = Math.max(existing.durationMs, dur)
          existing.completedAt = Math.max(existing.completedAt, jobDone)
          existing.critical = existing.critical || matchesCritical
        }
      }
    }

    if (validAttemptCount === 0) {
      recordRunExclusion(runId, commit, lastRunReason!, "No valid completed attempt for run")
      continue
    }

    // Two jobs in one attempt are not retries. Neither their outcomes nor their
    // durations can be paired by this label. Keep both arms on the same complete roster.
    if (ambiguous) {
      for (const bucket of targetBuckets.values()) excludedJobsByReason.pairing_mismatch += bucket.attempts.length
      recordRunExclusion(runId, commit, "pairing_mismatch", "Multiple jobs map to one target in the same attempt")
      continue
    }

    // A job from a discarded retry cannot complete the retained roster.
    if (options.requireCompleteRoster && options.ciJobs?.some((name) => !retainedNames.has(name))) {
      for (const bucket of targetBuckets.values()) excludedJobsByReason.incomplete += bucket.attempts.length
      recordRunExclusion(runId, commit, "missing_jobs", "Missing a usable job in the fixed roster")
      continue
    }

    if (targetBuckets.size === 0) {
      recordRunExclusion(runId, commit, "missing_jobs", "Completed run contained zero valid pass/fail jobs")
      continue
    }

    const baseCommit = first.baseCommit !== undefined && COMMIT_HEX_40.test(first.baseCommit.trim())
      ? first.baseCommit.trim().toLowerCase()
      : undefined
    const files = [...new Set(first.changedFiles ?? [])].sort(compareText)
    const runCompletedAt = [...targetBuckets.values()].reduce(
      (max, item) => Math.max(max, item.completedAt),
      submittedAt
    )

    for (const [target, info] of [...targetBuckets.entries()].sort(([a], [b]) => compareText(a, b))) {
      const hasPass = info.attempts.includes(true)
      const hasFail = info.attempts.includes(false)
      observations.push({
        commit,
        at: submittedAt,
        completedAt: runCompletedAt,
        ...(info.jobStartedAt === undefined ? {} : { jobStartedAt: info.jobStartedAt }),
        ...(first.changedFiles === undefined ? { diffUnknown: true } : {}),
        runId: String(runId),
        ...(baseCommit === undefined ? {} : { baseCommit }),
        target,
        project: info.project,
        files,
        attempts: info.attempts,
        failed: !hasPass,
        flaky: hasPass && hasFail,
        durationMs: info.durationMs,
        graphDistance: -1,
        ...(first.changedLines === undefined ? {} : { changedLines: first.changedLines }),
        ...(info.critical ? { mandatory: true, tags: ["critical"] } : {}),
        repository: first.repo,
        ecosystem
      })
    }
    includedRuns += 1
  }

  observations.sort((a, b) =>
    a.at - b.at || compareText(a.runId, b.runId) || compareText(a.commit, b.commit) ||
    compareText(a.target, b.target)
  )

  const seenRunIds = new Set(byRunId.keys())
  const missingPinnedRunIds = (options.pinnedRunIds ?? []).filter((id) => !seenRunIds.has(id))
  const totalRawRuns = includedRuns + excludedRuns.length
  const sumReasons = ALL_EXCLUSION_REASONS.reduce((acc, reason) => acc + excludedByReason[reason], 0)

  return {
    observations,
    accounting: {
      totalRawRuns,
      includedRuns,
      excludedRuns,
      excludedByReason,
      excludedJobsByReason,
      accountingValid: missingPinnedRunIds.length === 0 &&
        totalRawRuns === (options.pinnedRunIds?.length ?? totalRawRuns) && sumReasons === excludedRuns.length
    },
    missingPinnedRunIds
  }
}

/**
 * Options for deterministic `fast` vs `full` corpus subset selection.
 *
 * @category models
 * @since 1.0.0
 */
export interface SubsetSelectionOptions {
  readonly scope: BenchmarkScope
  readonly onlyRepos?: ReadonlyArray<string> | undefined
  readonly maxFastRepos?: number | undefined
  readonly maxFastRunsPerRepo?: number | undefined
}

/**
 * Deterministic resolved corpus subset and its canonical SHA-256 digest.
 *
 * @category models
 * @since 1.0.0
 */
export interface ResolvedCorpusSubset {
  readonly scope: BenchmarkScope
  readonly entries: ReadonlyArray<PinnedRepoEntry>
  readonly corpusDigest: string
}

/**
 * Deterministically select the `fast` subset or `full` corpus from a validated
 * `PinnedCorpus`. Fast mode selects entries explicitly tagged `fastSubset: true`
 * (or the first `maxFastRepos` sorted by `repo` if none are tagged) and bounds
 * each entry's `runIds` to the earliest chronological window of `maxFastRunsPerRepo`.
 *
 * @category corpus
 * @since 1.0.0
 * @throws {Error} When explicit `--repos` filters select zero repositories.
 */
export const selectCorpusSubset = (
  corpus: PinnedCorpus,
  options: SubsetSelectionOptions
): ResolvedCorpusSubset => {
  const maxFastRepos = Math.max(1, options.maxFastRepos ?? 6)
  const maxFastRunsPerRepo = Math.max(2, options.maxFastRunsPerRepo ?? 48)

  let filtered: ReadonlyArray<PinnedRepoEntry> = [...corpus].sort((a, b) => compareText(a.repo, b.repo))
  if (options.onlyRepos !== undefined && options.onlyRepos.length > 0) {
    const allowed = new Set(options.onlyRepos)
    filtered = filtered.filter((entry) => allowed.has(entry.repo) || (entry.id !== undefined && allowed.has(entry.id)))
    if (filtered.length === 0) {
      throw new Error(`No repositories in corpus matched filter: ${options.onlyRepos.join(", ")}`)
    }
  }

  let selected: ReadonlyArray<PinnedRepoEntry>
  if (options.scope === "full") {
    selected = filtered
  } else {
    const tagged = filtered.filter((entry) => entry.fastSubset === true)
    const chosen = (tagged.length > 0 && !options.onlyRepos?.length ? tagged : filtered).slice(0, maxFastRepos)
    selected = chosen.map((entry) => ({
      ...entry,
      runIds: entry.runIds.slice(0, Math.min(maxFastRunsPerRepo, entry.developmentRunCount ?? entry.runIds.length))
    }))
  }

  const corpusDigest = canonicalDigest({
    scope: options.scope,
    entries: selected.map((entry) => ({
      repo: entry.repo,
      commit: entry.commit,
      workflowId: entry.workflowId,
      ciJobs: entry.ciJobs ?? null,
      archiveSha256: entry.archiveSha256 ?? null,
      runIds: entry.runIds
    }))
  })

  return { scope: options.scope, entries: selected, corpusDigest }
}

/**
 * Audit chronological ordering and in-flight overlap barriers across a sequence
 * of `PredictiveObservation` records.
 *
 * @category auditing
 * @since 1.0.0
 * @throws {never}
 */
export const auditChronology = (
  observations: ReadonlyArray<PredictiveObservation>,
  preHoldoutCutoffFrozen = true,
  noFinalTestTuning = true
): ChronologyAudit => groupAndAuditChronology(observations, preHoldoutCutoffFrozen, noFinalTestTuning).chronology

/**
 * Check inversions in the input order and return the same chronological runs
 * used to count overlaps so historical evaluation only groups the data once.
 *
 * @category auditing
 * @since 1.0.0
 * @throws {never}
 */
export const groupAndAuditChronology = (
  observations: ReadonlyArray<PredictiveObservation>,
  preHoldoutCutoffFrozen: boolean,
  noFinalTestTuning: boolean
): { readonly buckets: ReadonlyArray<CommitBucket>; readonly chronology: ChronologyAudit } => {
  let inversionsDetected = 0
  let prevAt = -Infinity
  for (const obs of observations) {
    if (obs.at < prevAt) inversionsDetected += 1
    else prevAt = obs.at
  }

  const buckets = groupChronologically(observations)
  let overlappingRunsBuffered = 0
  let maxCompletedSoFar = -Infinity
  for (const bucket of buckets) {
    if (bucket.startedAt < maxCompletedSoFar) overlappingRunsBuffered += 1
    if (bucket.completedAt > maxCompletedSoFar) maxCompletedSoFar = bucket.completedAt
  }

  const chronology = {
    strictlyMonotonic: inversionsDetected === 0,
    overlappingRunsBuffered,
    inversionsDetected,
    preHoldoutCutoffFrozen,
    noFinalTestTuning
  }
  return { buckets, chronology }
}
