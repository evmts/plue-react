/**
 * Pure deterministic scheduling, bounded non-coverage batching, and fail-closed
 * native Vitest JSON report verification for test units.
 *
 * Units are never skipped based on coverage. When coverage verification is
 * enabled on a target, each selected unit runs in its own Vitest process to
 * preserve per-unit coverage blobs for native `--merge-reports` threshold
 * verification, ordered deterministically by longest estimated runtime first.
 * When coverage is disabled on a target (and `--bail` is unset), selected units
 * are partitioned into bounded, balanced batches verified strictly against
 * Vitest's native JSON report so missing, duplicate, or failed suites always
 * fail closed.
 *
 * @since 1.0.0
 * @private
 */

import * as NodePath from "node:path"
import { byCodeUnit, posix } from "./Text.ts"

/**
 * Minimal unit metadata required by the pure execution scheduler.
 *
 * @since 1.0.0
 * @private
 */
export interface SchedulableUnit {
  readonly label: string
  readonly file: string
  readonly key: string
  readonly reached: ReadonlyArray<{ readonly path: string }>
}

/**
 * Default maximum number of units combined into one non-coverage Vitest batch.
 *
 * @since 1.0.0
 * @private
 */
export const defaultMaxBatchSize = 16

/**
 * Normalizes a positive integer bound; non-finite or `< 1` values clamp to `1`.
 *
 * @since 1.0.0
 * @private
 */
export const normalizePositiveInt = (value: number | undefined, fallback: number): number => {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value < 1) return 1
  return Math.floor(value)
}

/**
 * Deterministic weight for LPT scheduling: caller-supplied past duration when
 * known and positive, otherwise closure file count as a proxy for module load.
 *
 * @since 1.0.0
 * @private
 */
export const unitWeight = (unit: SchedulableUnit, durations?: ReadonlyMap<string, number>): number => {
  const recorded = durations?.get(unit.label)
  if (recorded !== undefined && Number.isFinite(recorded) && recorded > 0) return recorded
  return Math.max(1, unit.reached.length)
}

/**
 * Partitions selected units into deterministic bounded batches balanced by LPT
 * weight.
 *
 * - Each batch contains at most `maxBatchSize` units.
 * - At least `min(jobs, selected.length)` batches are created so parallel
 *   workers stay saturated.
 * - Within each batch, units are kept in canonical `targetOrder` (or code-unit
 *   label order when absent) so the Vitest argv is deterministic.
 * - Batches are returned in descending total-weight order so the heaviest batch
 *   starts first.
 *
 * @since 1.0.0
 * @private
 */
export const planExecutionBatches = <U extends SchedulableUnit>(
  selected: ReadonlyArray<U>,
  options: {
    readonly jobs: number
    readonly maxBatchSize: number
    readonly durations?: ReadonlyMap<string, number> | undefined
    readonly targetOrder?: ReadonlyMap<string, number> | undefined
  }
): ReadonlyArray<ReadonlyArray<U>> => {
  if (selected.length === 0) return []
  const jobs = normalizePositiveInt(options.jobs, 1)
  const maxBatchSize = normalizePositiveInt(options.maxBatchSize, 1)
  // Read the shared comparator once, outside the sort callbacks.
  const compareLabels = byCodeUnit
  const weighted = selected.map((unit) => ({
    unit,
    weight: unitWeight(unit, options.durations)
  }))
  weighted.sort((left, right) => right.weight - left.weight || compareLabels(left.unit.label, right.unit.label))

  if (maxBatchSize === 1 || selected.length === 1) {
    return weighted.map((entry) => [entry.unit])
  }

  const batchCount = Math.max(Math.min(jobs, selected.length), Math.ceil(selected.length / maxBatchSize))
  const bins: Array<{ readonly items: Array<U>; weight: number }> = Array.from(
    { length: batchCount },
    () => ({ items: [], weight: 0 })
  )

  // A min-heap of non-full bin indices replaces a scan of every bin per
  // file. Equal weights still favor the earliest bin. Only the root changes
  // and its weight can only increase, so one downward pass restores order.
  const open = bins.map((_, index) => index)
  const lighter = (a: number, b: number): boolean =>
    bins[a]!.weight < bins[b]!.weight || (bins[a]!.weight === bins[b]!.weight && a < b)
  for (const entry of weighted) {
    const chosen = bins[open[0]!]!
    chosen.items.push(entry.unit)
    chosen.weight += entry.weight
    if (chosen.items.length === maxBatchSize) {
      const last = open.pop()!
      if (open.length === 0) break
      open[0] = last
    }
    const root = open[0]!
    let parent = 0
    while (2 * parent + 1 < open.length) {
      let child = 2 * parent + 1
      if (child + 1 < open.length && lighter(open[child + 1]!, open[child]!)) child += 1
      if (!lighter(open[child]!, root)) break
      open[parent] = open[child]!
      parent = child
    }
    open[parent] = root
  }

  const compareWithinBatch = (left: U, right: U): number => {
    const leftPos = options.targetOrder?.get(left.label)
    const rightPos = options.targetOrder?.get(right.label)
    if (leftPos !== undefined && rightPos !== undefined && leftPos !== rightPos) return leftPos - rightPos
    return compareLabels(left.label, right.label)
  }

  for (const bin of bins) bin.items.sort(compareWithinBatch)
  bins.sort((left, right) => right.weight - left.weight || compareLabels(left.items[0]!.label, right.items[0]!.label))
  return bins.map((bin) => bin.items)
}

/**
 * Expected unit entry inside a batched Vitest run, carrying canonical path
 * aliases (resolved absolute path and optional realpath) to match Vitest's JSON
 * `testResults[].name` reliably across symlinked temp directories.
 *
 * @since 1.0.0
 * @private
 */
export interface ExpectedBatchUnit<U extends SchedulableUnit = SchedulableUnit> {
  readonly unit: U
  readonly aliases: ReadonlyArray<string>
}

/**
 * Per-unit verdict decoded from one native Vitest JSON report.
 *
 * @since 1.0.0
 * @private
 */
export type BatchUnitVerdict =
  | { readonly status: "passed"; readonly durationMs: number }
  | { readonly status: "failed"; readonly durationMs: number; readonly error: string }
  | { readonly status: "unaccounted"; readonly reason: string }

/**
 * Whole-batch verification outcome from a native Vitest JSON report.
 *
 * @since 1.0.0
 * @private
 */
export interface BatchReportVerification<U extends SchedulableUnit = SchedulableUnit> {
  readonly reportValid: boolean
  readonly globalFailure: boolean
  readonly failureReason?: string
  readonly verdicts: ReadonlyMap<U, BatchUnitVerdict>
}

interface RawAssertionResult {
  readonly status?: unknown
  readonly fullName?: unknown
  readonly failureMessages?: unknown
}

interface RawSuiteResult {
  readonly name?: unknown
  readonly status?: unknown
  readonly startTime?: unknown
  readonly endTime?: unknown
  readonly message?: unknown
  readonly assertionResults?: unknown
}

const canonicalPathKey = (cwd: string, filePath: string): string => posix(NodePath.resolve(cwd, filePath))

const suiteDurationMs = (suite: RawSuiteResult): number => {
  if (typeof suite.startTime === "number" && typeof suite.endTime === "number") {
    const delta = suite.endTime - suite.startTime
    if (Number.isFinite(delta) && delta >= 0) return Math.round(delta)
  }
  return 0
}

const assertionStatuses = new Set(["passed", "failed", "skipped", "pending", "todo", "disabled"])

const validAssertion = (value: unknown): boolean =>
  typeof value === "object" && value !== null && "status" in value &&
  typeof value.status === "string" && assertionStatuses.has(value.status)

const suiteFailureText = (suite: RawSuiteResult, fallback: string): string => {
  const messages: Array<string> = []
  if (typeof suite.message === "string" && suite.message.trim() !== "") messages.push(suite.message.trim())
  if (Array.isArray(suite.assertionResults)) {
    for (const raw of suite.assertionResults as ReadonlyArray<RawAssertionResult>) {
      if (raw.status !== "failed") continue
      const before = messages.length
      if (Array.isArray(raw.failureMessages)) {
        for (const msg of raw.failureMessages) {
          if (typeof msg === "string" && msg.trim() !== "") messages.push(msg.trim())
        }
      }
      if (messages.length === before && typeof raw.fullName === "string" && raw.fullName.trim() !== "") {
        messages.push(`failed test: ${raw.fullName.trim()}`)
      }
    }
  }
  return messages.length > 0 ? messages.join("\n\n") : fallback
}

const hasFailedAssertion = (suite: RawSuiteResult): boolean =>
  Array.isArray(suite.assertionResults) &&
  (suite.assertionResults as ReadonlyArray<RawAssertionResult>).some((assertion) => assertion.status === "failed")

/**
 * Verifies a native Vitest `--reporter=json` file against the exact expected
 * unit set in a batch.
 *
 * Fail-closed guarantees:
 * - Missing, unreadable, or malformed JSON marks every unit unaccounted.
 * - Duplicate suite entries for the same unit fail closed rather than picking
 *   the last or first status.
 * - Any suite with `status !== "passed"` or any failed assertion is reported
 *   as `"failed"` and never promoted to `"passed"`.
 * - A non-zero process exit with zero failed suites recorded flags
 *   `globalFailure: true` so the caller does not trust passed-looking units
 *   from a crashed or unhandled-error run.
 * - A zero exit with `success !== true` or `numFailedTestSuites > 0` or
 *   `numFailedTests > 0` flags `globalFailure: true`.
 *
 * @since 1.0.0
 * @private
 */
export const verifyVitestBatchReport = <U extends SchedulableUnit>(
  reportText: string | undefined,
  expected: ReadonlyArray<ExpectedBatchUnit<U>>,
  options: {
    readonly cwd: string
    readonly exitPassed: boolean
    readonly fallbackError: string
  }
): BatchReportVerification<U> => {
  const allUnaccounted = (reason: string, globalFailure: boolean): BatchReportVerification<U> => ({
    reportValid: false,
    globalFailure,
    failureReason: reason,
    verdicts: new Map(expected.map((entry) => [entry.unit, { status: "unaccounted", reason }]))
  })

  if (reportText === undefined) return allUnaccounted("the run wrote no batch report", !options.exitPassed)

  let parsed: unknown
  try {
    parsed = JSON.parse(reportText)
  } catch {
    return allUnaccounted("the batch report was not valid JSON", !options.exitPassed)
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return allUnaccounted("the batch report was not a JSON object", !options.exitPassed)
  }
  const report = parsed as Record<string, unknown>
  if (typeof report["success"] !== "boolean" || !Array.isArray(report["testResults"])) {
    return allUnaccounted("the batch report lacked success or testResults", !options.exitPassed)
  }

  const unitByPath = new Map<string, U>()
  for (const entry of expected) {
    for (const alias of entry.aliases) {
      unitByPath.set(canonicalPathKey(options.cwd, alias), entry.unit)
    }
  }

  const matched = new Map<U, Array<RawSuiteResult>>()
  let unexpectedFailedSuites = 0
  for (const raw of report["testResults"] as ReadonlyArray<unknown>) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return allUnaccounted("the batch report contained an invalid suite record", true)
    }
    const suite = raw as RawSuiteResult
    if (typeof suite.name !== "string" || suite.name === "") {
      return allUnaccounted("the batch report contained a suite with no path", true)
    }
    if (
      suite.assertionResults !== undefined &&
      (!Array.isArray(suite.assertionResults) || !suite.assertionResults.every(validAssertion))
    ) {
      return allUnaccounted("the batch report contained invalid assertion results", true)
    }
    const unit = unitByPath.get(canonicalPathKey(options.cwd, suite.name))
    if (unit === undefined) {
      if (suite.status !== "passed" || hasFailedAssertion(suite)) unexpectedFailedSuites += 1
      continue
    }
    const existing = matched.get(unit)
    if (existing === undefined) matched.set(unit, [suite])
    else existing.push(suite)
  }

  const verdicts = new Map<U, BatchUnitVerdict>()
  let recordedFailures = 0
  let unaccountedCount = 0

  for (const entry of expected) {
    const suites = matched.get(entry.unit)
    if (suites === undefined) {
      unaccountedCount += 1
      verdicts.set(entry.unit, {
        status: "unaccounted",
        reason: `the batch report did not account for ${entry.unit.file}`
      })
      continue
    }
    if (suites.length > 1) {
      recordedFailures += 1
      verdicts.set(entry.unit, {
        status: "failed",
        durationMs: suites.reduce((sum, suite) => sum + suiteDurationMs(suite), 0),
        error: `the batch report recorded ${suites.length} duplicate entries for ${entry.unit.file}`
      })
      continue
    }
    const suite = suites[0]!
    const durationMs = suiteDurationMs(suite)
    if (suite.status === "passed" && !hasFailedAssertion(suite)) {
      verdicts.set(entry.unit, { status: "passed", durationMs })
    } else {
      recordedFailures += 1
      verdicts.set(entry.unit, {
        status: "failed",
        durationMs,
        error: suiteFailureText(suite, options.fallbackError)
      })
    }
  }

  const reportedFailedSuites = typeof report["numFailedTestSuites"] === "number" ? report["numFailedTestSuites"] : 0
  const reportedFailedTests = typeof report["numFailedTests"] === "number" ? report["numFailedTests"] : 0
  const reportSuccess = report["success"]

  const unexplainedExitFailure = !options.exitPassed && recordedFailures === 0
  const inconsistentSuccess = options.exitPassed &&
    (!reportSuccess || reportedFailedSuites > 0 || reportedFailedTests > 0 || unexpectedFailedSuites > 0)
  const extraFailure = unexpectedFailedSuites > 0 ||
    (reportedFailedSuites > recordedFailures) ||
    (reportedFailedTests > 0 && recordedFailures === 0)
  const globalFailure = unexplainedExitFailure || inconsistentSuccess || extraFailure

  const failureReason = unexplainedExitFailure
    ? "the batch exited non-zero without naming a failed unit"
    : inconsistentSuccess
    ? "the batch exited zero while reporting test failures"
    : extraFailure
    ? "the batch reported failures outside the accounted units"
    : unaccountedCount > 0
    ? `${unaccountedCount} unit(s) were missing from the batch report`
    : undefined

  return {
    reportValid: true,
    globalFailure,
    ...(failureReason === undefined ? {} : { failureReason }),
    verdicts
  }
}
