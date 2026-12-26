/**
 * Portable build plan and receipt contracts. Only the status projection crosses
 * the artifact boundary. Raw child output remains local to the originating host.
 * @since 1.0.0
 */

import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { Shard } from "./Scheduler.ts"

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const elapsed = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * How one target settled. `hit` came from the cache, `ran` executed and
 * passed, `failed` executed and failed, `skipped` never ran. A cancelled target was interrupted or never started.
 *
 * @category models
 * @since 0.1.0
 */
export const TargetStatus = Schema.Literals(["hit", "ran", "failed", "skipped", "cancelled"])

/**
 * A decoded `TargetStatus`.
 *
 * @category models
 * @since 0.1.0
 */
export type TargetStatus = typeof TargetStatus.Type

/**
 * What a run spent its time on, part by part: wall time in milliseconds by
 * the part's name (`ms`), and CPU time the same way (`cpuMs`) where the
 * machine's processes can be read. Smithers build times the parts of a
 * target's run (`machine`, `putBack`, `check`, `step`, `reads`, `keep`,
 * `store`) and of the run itself (`start`, `plan`, `answer`,
 * `machinesRemoved`); a replay adds its own (`checkout`, `around`).
 *
 * @category models
 * @since 0.1.0
 */
export const Parts = Schema.Struct({
  ms: Schema.Record(Schema.String, Schema.Finite),
  cpuMs: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite))
})

/**
 * A decoded `Parts`.
 *
 * @category models
 * @since 0.1.0
 */
export type Parts = typeof Parts.Type

/**
 * Result counts by status.
 *
 * @category models
 * @since 0.1.0
 */
export const StatusCounts = Schema.Struct({
  hit: count,
  ran: count,
  failed: count,
  skipped: count,
  cancelled: Schema.optionalKey(count)
})

/**
 * A decoded `StatusCounts`.
 *
 * @category models
 * @since 0.1.0
 */
export type StatusCounts = typeof StatusCounts.Type

/**
 * What recorded the files a run's observed steps read: `smthrs-observe`,
 * `strace`, or `none` when nothing on the machine can record. `why` says why
 * when it is not `smthrs-observe` on a machine `smthrs-observe` is built for
 * (Linux on x86_64 and aarch64), and with `none` why nothing records.
 *
 * @category models
 * @since 0.1.0
 */
export const Recorder = Schema.Struct({
  name: Schema.Literals(["smthrs-observe", "strace", "none"]),
  why: Schema.optionalKey(Schema.NonEmptyString)
})

/**
 * A decoded `Recorder`.
 *
 * @category models
 * @since 0.1.0
 */
export type Recorder = typeof Recorder.Type

/**
 * One planned target.
 *
 * @category models
 * @since 0.1.0
 */
export const PlannedTarget = Schema.Struct({
  label: Schema.NonEmptyString,
  rule: Schema.NonEmptyString,
  key: Schema.String,
  cacheable: Schema.Boolean,
  dependencies: Schema.Array(Schema.String),
  mode: Schema.optionalKey(Schema.String)
})

/**
 * A decoded `PlannedTarget`.
 *
 * @category models
 * @since 0.1.0
 */
export type PlannedTarget = typeof PlannedTarget.Type

/**
 * The plan for one verb and pattern.
 *
 * @category models
 * @since 0.1.0
 */
export const Plan = Schema.Struct({
  verb: Schema.String,
  pattern: Schema.String,
  roots: Schema.Array(Schema.String),
  targets: Schema.Array(PlannedTarget)
})

/**
 * A decoded `Plan`.
 *
 * @category models
 * @since 0.1.0
 */
export type Plan = typeof Plan.Type

/**
 * What `smthrs ci --plan --format json` prints, as far as the replay reads it.
 *
 * @category models
 * @since 0.1.0
 */
export const PrintedPlan = Schema.Struct({
  verb: Schema.String,
  pattern: Schema.String,
  roots: Schema.Array(Schema.String),
  targets: Schema.Array(Schema.Struct({
    label: Schema.NonEmptyString,
    target: Schema.NonEmptyString,
    keyPreview: Schema.optionalKey(Schema.String),
    cacheable: Schema.Boolean,
    dependencies: Schema.Array(Schema.String)
  }))
})

/**
 * The plan (contract 2) in a printed plan. A target with no key yet has the
 * empty key.
 *
 * @category baseline
 * @since 0.1.0
 * @throws {never}
 */
export const planOfPrinted = (printed: typeof PrintedPlan.Type): Plan => ({
  verb: printed.verb,
  pattern: printed.pattern,
  roots: printed.roots,
  targets: printed.targets.map((target) => ({
    label: target.label,
    rule: target.target,
    key: target.keyPreview ?? "",
    cacheable: target.cacheable,
    dependencies: target.dependencies
  }))
})

const EmbeddedPlan = Schema.Struct({
  plan: Schema.optionalKey(PrintedPlan)
})

const decodeEmbeddedPlan = Schema.decodeUnknownOption(EmbeddedPlan)

/**
 * A validated plan carried beside a `smthrs ci` run record, or `undefined` when
 * the record omits a plan, fails validation, has duplicate targets, or does not
 * cover every requested `labels` root. Callers fall back to `smthrs ci --plan`
 * whenever this returns `undefined`.
 *
 * @category baseline
 * @since 1.0.0
 * @throws {never}
 */
export const validatedRunPlan = (
  record: unknown,
  labels: ReadonlyArray<string>
): Plan | undefined => {
  const decoded = Option.getOrUndefined(decodeEmbeddedPlan(record))
  const printed = decoded?.plan
  if (printed === undefined || printed.verb !== "ci") return undefined
  const roots = new Set(printed.roots)
  if (!labels.every((label) => roots.has(label))) return undefined
  const seen = new Set<string>()
  for (const target of printed.targets) {
    if (seen.has(target.label)) return undefined
    seen.add(target.label)
  }
  if (!labels.every((label) => seen.has(label))) return undefined
  return planOfPrinted(printed)
}

/**
 * Activity and transfers between cache peers.
 *
 * @category schemas
 * @since 1.0.0
 */
export const PeerCache = Schema.Struct({
  unavailable: Schema.Boolean,
  retries: count,
  localHits: count,
  remoteHits: count,
  published: count,
  misses: count,
  uploaded: count,
  downloaded: count,
  remoteMs: count
})

/**
 * Portable target outcome without raw process output.
 *
 * @category schemas
 * @since 1.0.0
 */
export const Result = Schema.Struct({
  label: Schema.NonEmptyString,
  status: TargetStatus,
  key: Schema.String,
  durationMs: elapsed,
  blocking: Schema.optionalKey(Schema.Boolean),
  failureDigest: Schema.optionalKey(Schema.String),
  parts: Schema.optionalKey(Parts),
  notReused: Schema.optionalKey(Schema.String),
  notStored: Schema.optionalKey(Schema.String),
  failedTestKey: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
  discardedTestKey: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
  discardedCase: Schema.optionalKey(
    Schema.Struct({
      backend: Schema.Literals(["sqlite", "postgres"]),
      index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      total: Schema.Int.check(Schema.isLessThanOrEqualTo(999_999))
    }).check(Schema.makeFilter((item) => item.index <= item.total, { expected: "a case within the reported file" }))
  ),
  slowestTest: Schema.optionalKey(Schema.Struct({
    key: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
    ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1000), Schema.isLessThanOrEqualTo(999_999_999))
  })),
  rights: Schema.optionalKey(Schema.Array(Schema.String))
})

/**
 * A build result shared by the runner and its clients.
 *
 * @category schemas
 * @since 1.0.0
 */
export const Receipt = Schema.Struct({
  ok: Schema.Boolean,
  counts: StatusCounts,
  results: Schema.Array(Result),
  version: Schema.optionalKey(Schema.Int),
  parts: Schema.optionalKey(Parts),
  shard: Schema.optionalKey(Shard),
  recorder: Schema.optionalKey(Recorder),
  selected: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  peerCache: Schema.optionalKey(PeerCache)
})

/**
 * The decoded portable build result.
 *
 * @category models
 * @since 1.0.0
 */
export type Receipt = typeof Receipt.Type

/** Count every terminal state. Older receipts omit zero cancellations.
 * @category accessors
 * @since 1.0.0
 * @throws {never}
 */
export const countsOf = (results: ReadonlyArray<{ readonly status: TargetStatus }>): StatusCounts => {
  const totals = { hit: 0, ran: 0, failed: 0, skipped: 0, cancelled: 0 }
  for (const { status } of results) totals[status]++
  const { cancelled, ...rest } = totals
  return cancelled === 0 ? rest : totals
}
