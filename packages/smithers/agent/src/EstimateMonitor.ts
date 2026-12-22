/**
 * Compare observed usage with forecasts and check scheduled starts against their
 * deadlines.
 *
 * @since 1.0.0-rc.29
 */

import type * as Estimate from "./Estimate.ts"

/**
 * The launch state, elapsed milliseconds and per-strategy risk. Missing measurements have
 * unknown risk.
 *
 * @category models
 * @since 1.0.0-rc.29
 */
export interface ProgressReport {
  readonly key: Estimate.EstimateKey
  readonly estimateStatus: "available" | "timeout" | "unavailable" | "pending" | "malformed"
  readonly status: "running" | "completed" | "failed" | "stopped" | "unknown"
  readonly elapsed: number | null
  readonly estimates: ReadonlyArray<{
    readonly strategy: string
    readonly unit: Estimate.Unit
    readonly low: number
    readonly high: number
    readonly expected: number
    readonly actual: number | null
    readonly remaining: number | null
    readonly overBy: number | null
    readonly risk: "ok" | "warning" | "overrun" | "unknown"
  }>
}

type ClaimInput = {
  readonly key: Estimate.EstimateKey
  readonly startedAt: number
  readonly timeoutMs?: number | undefined
}

/**
 * Build progress reports at the supplied time in milliseconds. Outcomes take precedence
 * over earlier progress. Running launches over budget appear first.
 *
 * @category projections
 * @since 1.0.0-rc.29
 */
export const project = (
  entries: ReadonlyArray<{
    readonly claim: ClaimInput
    readonly estimate?: Estimate.EstimateRecord | undefined
    readonly progress?: Estimate.ProgressRecord | undefined
    readonly outcome?: Estimate.OutcomeRecord | undefined
  }>,
  now: number
): ReadonlyArray<ProgressReport> => {
  const reports: Array<ProgressReport> = []

  for (const e of entries) {
    const key = e.claim.key
    const startedAt = e.claim.startedAt
    const end = e.outcome !== undefined ? e.outcome.at : undefined
    const elapsedMs = (end ?? now) - startedAt
    const status: ProgressReport["status"] = e.outcome !== undefined
      ? e.outcome.status
      : "running"

    let estimateStatus: ProgressReport["estimateStatus"]
    if (e.estimate !== undefined) {
      estimateStatus = e.estimate.status
    } else {
      const timeoutMs = e.claim.timeoutMs
      if (timeoutMs !== undefined && now - startedAt > timeoutMs) {
        estimateStatus = "unavailable"
      } else if (timeoutMs !== undefined) {
        estimateStatus = "pending"
      } else {
        // no timeout, no estimate, past a reasonable deadline
        estimateStatus = "unavailable"
      }
    }

    const actuals: Record<string, number> = {}
    // Ignore stale progress if outcome exists
    const progressSource = e.outcome !== undefined ? e.outcome : e.progress
    if (progressSource !== undefined && "actuals" in progressSource && progressSource.actuals !== undefined) {
      for (const [k, v] of Object.entries(progressSource.actuals as Record<string, number>)) {
        actuals[k] = v
      }
    }

    const wallSeconds = elapsedMs / 1000
    const ests: Array<ProgressReport["estimates"][number]> = []
    if (e.estimate !== undefined && estimateStatus === "available" && Array.isArray(e.estimate.values)) {
      for (const v of e.estimate.values) {
        const actual = v.unit === "wall_seconds"
          ? wallSeconds
          : (actuals[v.unit] ?? null)
        const overBy = actual !== null && actual > v.expected ? actual - v.expected : null
        const remaining = actual !== null && actual <= v.expected ? v.expected - actual : null
        const risk: "ok" | "warning" | "overrun" | "unknown" = actual === null ?
          "unknown"
          : overBy !== null ?
          "overrun"
          : actual > v.high * 0.8 ?
          "warning"
          : "ok"
        ests.push({
          strategy: v.strategy,
          unit: v.unit,
          low: v.low,
          high: v.high,
          expected: v.expected,
          actual,
          remaining,
          overBy,
          risk
        })
      }
    }

    reports.push({ key, estimateStatus, status, elapsed: elapsedMs, estimates: ests })
  }

  return reports.sort((a, b) => {
    const aScore = a.status === "running" && a.estimates.some((e) => e.risk === "overrun") ? 0 : 1
    const bScore = b.status === "running" && b.estimates.some((e) => e.risk === "overrun") ? 0 : 1
    return aScore - bScore
  })
}

/**
 * One scheduled start with its grace period, optional claim and start times, and any
 * evidence of recovery. Times are in milliseconds.
 *
 * @category models
 * @since 1.0.0-rc.29
 */
export interface ScheduleObservation {
  readonly id: string
  readonly expectedAt: number
  readonly graceMs: number
  readonly claimedAt?: number | undefined
  readonly startedAt?: number | undefined
  readonly lastVerifiedAt?: number | undefined
  readonly recoveryEvidence?: string | undefined
}

/**
 * How the observed claim and start compare with the expected time and grace period.
 *
 * @category models
 * @since 1.0.0-rc.29
 */
export type StartStatus = "missed_unclaimed" | "claimed_no_start" | "late_start" | "on_time" | "due" | "upcoming"

/**
 * The initial start classification alongside the status after considering recovery
 * evidence.
 *
 * @category models
 * @since 1.0.0-rc.29
 */
export interface ScheduleResult {
  readonly id: string
  readonly expectedAt: number
  readonly claimedAt?: number | undefined
  readonly startedAt?: number | undefined
  readonly lastVerifiedAt?: number | undefined
  readonly graceMs: number
  readonly recoveryEvidence?: string | undefined
  readonly startStatus: StartStatus
  readonly status: StartStatus | "recovered"
}

/**
 * Classify each scheduled start at the supplied time in milliseconds. Recovery evidence
 * changes the current status while preserving the original start classification.
 *
 * @category projections
 * @since 1.0.0-rc.29
 */
export const schedule = (rows: ReadonlyArray<ScheduleObservation>, now: number): ReadonlyArray<ScheduleResult> =>
  rows.map((r): ScheduleResult => {
    const deadline = r.expectedAt + r.graceMs

    let startStatus: StartStatus
    if (r.startedAt !== undefined) {
      if (r.startedAt > deadline) startStatus = "late_start"
      else startStatus = "on_time"
    } else if (r.claimedAt !== undefined && now > deadline) {
      startStatus = "claimed_no_start"
    } else if (now > deadline) {
      startStatus = "missed_unclaimed"
    } else if (now >= r.expectedAt) {
      startStatus = "due"
    } else {
      startStatus = "upcoming"
    }

    const status: StartStatus | "recovered" = r.recoveryEvidence !== undefined ? "recovered" : startStatus

    return {
      id: r.id,
      expectedAt: r.expectedAt,
      ...(r.claimedAt !== undefined ? { claimedAt: r.claimedAt } : {}),
      ...(r.startedAt !== undefined ? { startedAt: r.startedAt } : {}),
      ...(r.lastVerifiedAt !== undefined ? { lastVerifiedAt: r.lastVerifiedAt } : {}),
      graceMs: r.graceMs,
      ...(r.recoveryEvidence !== undefined ? { recoveryEvidence: r.recoveryEvidence } : {}),
      startStatus,
      status
    }
  })
