/**
 * Schema, redaction, and rendering for saved local CI run reports.
 *
 * Local CI runs (`smithers-bun`, `smthrs ci`, `smithers-ci check`) write a
 * bounded, redacted report under the same private per-checkout state store
 * (`$XDG_STATE_HOME/smithers-ci/runs/<checkout-hash>/<id>/`) that the read-only
 * MCP server reads.
 *
 * @since 1.0.0
 */

import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { isSecretName, scrub } from "../inventory/Secrets.vibe"

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const elapsed = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const commitPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const idPattern = /^[a-f0-9]{32}$/

// eslint-disable-next-line no-control-regex -- Strip terminal escape sequences before persisting or rendering text.
const ansiPattern = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\^_])/g
const authPattern = /\b(Bearer|Basic)\s+[A-Za-z0-9+/.=_~-]+/gi
const querySecretPattern =
  /([?&](?:access_token|api_key|apikey|auth|client_secret|key|pass|passwd|password|secret|sig|signature|token)=)[^\s&#"']+/gi

/**
 * Known local CI runners that persist saved run reports.
 *
 * @category models
 * @since 1.0.0
 */
export const LocalRunner = Schema.Literals(["smithers-bun", "build-cli", "smithers-ci"])

/**
 * A decoded {@link LocalRunner}.
 *
 * @category models
 * @since 1.0.0
 */
export type LocalRunner = typeof LocalRunner.Type

/**
 * Target execution statuses captured in a saved local CI run report.
 *
 * @category models
 * @since 1.0.0
 */
export const LocalRunTargetStatus = Schema.Literals(["hit", "ran", "failed", "skipped", "cancelled"])

/**
 * A decoded {@link LocalRunTargetStatus}.
 *
 * @category models
 * @since 1.0.0
 */
export type LocalRunTargetStatus = typeof LocalRunTargetStatus.Type

/**
 * Plan metadata stored in `plan.json` for a saved local CI run.
 *
 * @category models
 * @since 1.0.0
 */
export const LocalRunPlan = Schema.Struct({
  kind: Schema.Literal("ci"),
  schema: Schema.Literal(1),
  head: Schema.NullOr(Schema.String),
  branch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  dirty: Schema.optionalKey(Schema.Boolean),
  workspace: Schema.String,
  runner: LocalRunner,
  command: Schema.NonEmptyString,
  startedAt: elapsed
})

/**
 * A decoded {@link LocalRunPlan}.
 *
 * @category models
 * @since 1.0.0
 */
export type LocalRunPlan = typeof LocalRunPlan.Type

/**
 * One target's status, timing, cache outcome, and optional redacted diagnostic.
 *
 * @category models
 * @since 1.0.0
 */
export const LocalRunTarget = Schema.Struct({
  label: Schema.NonEmptyString,
  status: LocalRunTargetStatus,
  durationMs: elapsed,
  restored: Schema.optionalKey(Schema.Boolean),
  key: Schema.optionalKey(Schema.String),
  blockedBy: Schema.optionalKey(Schema.String),
  notReused: Schema.optionalKey(Schema.String),
  notStored: Schema.optionalKey(Schema.String),
  exitCode: Schema.optionalKey(Schema.Int),
  error: Schema.optionalKey(Schema.String),
  fix: Schema.optionalKey(Schema.String)
})

/**
 * A decoded {@link LocalRunTarget}.
 *
 * @category models
 * @since 1.0.0
 */
export type LocalRunTarget = typeof LocalRunTarget.Type

/**
 * Redacted failure diagnostic for one failed target.
 *
 * @category models
 * @since 1.0.0
 */
export const LocalRunFailure = Schema.Struct({
  label: Schema.NonEmptyString,
  durationMs: elapsed,
  exitCode: Schema.optionalKey(Schema.Int),
  error: Schema.NonEmptyString,
  fix: Schema.optionalKey(Schema.String)
})

/**
 * A decoded {@link LocalRunFailure}.
 *
 * @category models
 * @since 1.0.0
 */
export type LocalRunFailure = typeof LocalRunFailure.Type

/**
 * Aggregate counts across targets in a local CI run.
 *
 * @category models
 * @since 1.0.0
 */
export const LocalRunCounts = Schema.Struct({
  total: count,
  hit: count,
  ran: count,
  failed: count,
  skipped: count,
  cancelled: Schema.optionalKey(count),
  restored: Schema.optionalKey(count)
})

/**
 * A decoded {@link LocalRunCounts}.
 *
 * @category models
 * @since 1.0.0
 */
export type LocalRunCounts = typeof LocalRunCounts.Type

/**
 * Checkout context captured for a local CI run.
 *
 * @category models
 * @since 1.0.0
 */
export const LocalRunWorkspace = Schema.Struct({
  name: Schema.String,
  commit: Schema.NullOr(Schema.String),
  branch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  dirty: Schema.optionalKey(Schema.Boolean)
})

/**
 * A decoded {@link LocalRunWorkspace}.
 *
 * @category models
 * @since 1.0.0
 */
export type LocalRunWorkspace = typeof LocalRunWorkspace.Type

/**
 * Saved report document for a local CI run (`1/report.json`).
 *
 * @category models
 * @since 1.0.0
 */
export const LocalRunReport = Schema.Struct({
  schema: Schema.Literal(1),
  kind: Schema.Literal("ci"),
  id: Schema.String.check(Schema.isPattern(idPattern)),
  runner: LocalRunner,
  command: Schema.NonEmptyString,
  ok: Schema.Boolean,
  startedAt: elapsed,
  finishedAt: elapsed,
  durationMs: elapsed,
  workspace: LocalRunWorkspace,
  counts: LocalRunCounts,
  targets: Schema.Array(LocalRunTarget),
  failures: Schema.Array(LocalRunFailure)
})

/**
 * A decoded {@link LocalRunReport}.
 *
 * @category models
 * @since 1.0.0
 */
export type LocalRunReport = typeof LocalRunReport.Type

const stripControls = (text: string): string => text.replace(ansiPattern, "").replace(/[^\P{Cc}\n\t]/gu, "\uFFFD")

const secretValuesPattern = (
  env?: Readonly<Record<string, string | undefined>>
): RegExp | undefined => {
  if (env === undefined) return undefined
  const values = [
    ...new Set(
      Object.entries(env)
        .filter(([name, value]) => value !== undefined && value.length >= 4 && isSecretName(name))
        .flatMap(([, value]) => [value!, ...value!.split(/\r?\n/).filter((part) => part.length >= 4)])
    )
  ].sort((a, b) => b.length - a.length)
  if (values.length === 0) return undefined
  return new RegExp(values.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g")
}

/**
 * Strip terminal control sequences and redact credentials and secret-named
 * environment values from diagnostic text.
 *
 * @throws {never}
 * @category redaction
 * @since 1.0.0
 */
export const redactLocalText = (
  text: string,
  env?: Readonly<Record<string, string | undefined>>
): string => {
  let clean = stripControls(text)
  const known = secretValuesPattern(env)
  if (known !== undefined) clean = clean.replace(known, "[withheld]")
  clean = scrub(clean)
  clean = clean.replace(querySecretPattern, "$1[withheld]")
  return clean.replace(authPattern, "$1 [withheld]")
}

/**
 * Redact and bound failure diagnostic text so secrets are withheld before
 * truncation and oversized output stays compact for MCP cells.
 *
 * @throws {never}
 * @category redaction
 * @since 1.0.0
 */
export const boundDiagnostic = (
  text: string,
  env?: Readonly<Record<string, string | undefined>>,
  limit = 4096
): string => {
  const clean = redactLocalText(text, env).trim()
  if (clean.length <= limit) return clean
  const tail = clean.slice(-limit)
  const lineBreak = tail.indexOf("\n")
  return lineBreak === -1 ? tail : tail.slice(lineBreak + 1).trimStart()
}

/**
 * Sanitize a decoded {@link LocalRunReport} on read as defense in depth.
 *
 * @throws {never}
 * @category redaction
 * @since 1.0.0
 */
export const sanitizeLocalReport = (report: LocalRunReport): LocalRunReport => ({
  ...report,
  command: redactLocalText(report.command),
  workspace: {
    name: redactLocalText(report.workspace.name),
    commit: report.workspace.commit,
    ...(report.workspace.branch === undefined
      ? {}
      : { branch: report.workspace.branch === null ? null : redactLocalText(report.workspace.branch) }),
    ...(report.workspace.dirty === undefined ? {} : { dirty: report.workspace.dirty })
  },
  targets: report.targets.map((target) => ({
    label: redactLocalText(target.label),
    status: target.status,
    durationMs: target.durationMs,
    ...(target.restored === undefined ? {} : { restored: target.restored }),
    ...(target.key === undefined ? {} : { key: redactLocalText(target.key) }),
    ...(target.blockedBy === undefined ? {} : { blockedBy: redactLocalText(target.blockedBy) }),
    ...(target.notReused === undefined ? {} : { notReused: boundDiagnostic(target.notReused, undefined, 1024) }),
    ...(target.notStored === undefined ? {} : { notStored: boundDiagnostic(target.notStored, undefined, 1024) }),
    ...(target.exitCode === undefined ? {} : { exitCode: target.exitCode }),
    ...(target.error === undefined ? {} : { error: boundDiagnostic(target.error) }),
    ...(target.fix === undefined ? {} : { fix: boundDiagnostic(target.fix, undefined, 1024) })
  })),
  failures: report.failures.map((failure) => ({
    label: redactLocalText(failure.label),
    durationMs: failure.durationMs,
    ...(failure.exitCode === undefined ? {} : { exitCode: failure.exitCode }),
    error: boundDiagnostic(failure.error) || "Target failed.",
    ...(failure.fix === undefined ? {} : { fix: boundDiagnostic(failure.fix, undefined, 1024) })
  }))
})

const validCommit = (head: string | null): boolean => head === null || commitPattern.test(head)

/**
 * Decode and validate a local CI run `plan.json` document.
 *
 * @throws {never}
 * @category decoding
 * @since 1.0.0
 */
export const decodeLocalPlan = (bytes: string): LocalRunPlan | undefined => {
  const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(LocalRunPlan))(bytes))
  if (decoded === undefined || !validCommit(decoded.head)) return undefined
  return decoded
}

/**
 * Decode and validate a local CI run `report.json` document.
 *
 * @throws {never}
 * @category decoding
 * @since 1.0.0
 */
export const decodeLocalReport = (bytes: string): LocalRunReport | undefined => {
  const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(LocalRunReport))(bytes))
  if (decoded === undefined || !validCommit(decoded.workspace.commit)) return undefined
  return sanitizeLocalReport(decoded)
}

/**
 * Concise single-line failure summary for status listings.
 *
 * @throws {never}
 * @category formatting
 * @since 1.0.0
 */
export const localRunReason = (report: LocalRunReport): string | null => {
  const first = report.failures[0]
  if (first === undefined) return report.ok ? null : "Local CI run failed."
  const line = first.error.split("\n").map((part) => part.trim()).find((part) => part.length > 0) ?? "failed"
  const summary = `${first.label}: ${line}`
  return summary.length > 240 ? `${summary.slice(0, 237)}...` : summary
}

/**
 * A missing revision alone cannot distinguish a new branch from a failed
 * Git read. Keep reports from older writers with missing context unknown.
 *
 * @throws {never}
 *
 * @category formatting
 * @since 1.0.0
 */
export const localRevision = (
  commit: string | null,
  branch: string | null | undefined,
  dirty: boolean | null | undefined,
  length: number
): string => {
  if (commit !== null) return commit.slice(0, length)
  return branch && dirty != null ? "unborn" : "unknown"
}

/**
 * Render a local CI run report as readable plain text.
 *
 * @throws {never}
 * @category rendering
 * @since 1.0.0
 */
export const renderLocalReport = (report: LocalRunReport): string => {
  const { workspace } = report
  const commit = localRevision(workspace.commit, workspace.branch, workspace.dirty, 12)
  const details = [workspace.branch, workspace.dirty ? "dirty" : null].filter(Boolean).join(", ")
  const branch = details ? ` (${details})` : ""
  const summary = [
    `${report.runner} ${report.command} · ${report.ok ? "passed" : "failed"} · ${Math.round(report.durationMs)}ms`,
    `workspace: ${report.workspace.name} · commit: ${commit}${branch}`,
    `targets: ${report.counts.total} total, ${report.counts.hit} hit, ${report.counts.ran} ran, ${report.counts.failed} failed, ${report.counts.skipped} skipped` +
    (report.counts.cancelled ? `, ${report.counts.cancelled} cancelled` : "") +
    (report.counts.restored ? `, ${report.counts.restored} restored` : "")
  ]
  for (const target of report.targets) {
    summary.push(`  ${target.status.padEnd(9)} ${target.label} (${Math.round(target.durationMs)}ms)`)
  }
  if (report.failures.length > 0) {
    summary.push("", "Failures:")
    for (const failure of report.failures) {
      summary.push(`- ${failure.label}: ${failure.error}`)
      if (failure.fix) summary.push(`  fix: ${failure.fix}`)
    }
  }
  return summary.join("\n")
}
