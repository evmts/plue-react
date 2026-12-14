/**
 * Live CI policy. A predicted failure is a hint for the ready queue only.
 *
 * @since 1.0.0
 */

import * as Schema from "effect/Schema"

const Targets = Schema.Struct({
  targets: Schema.Array(Schema.Struct({ label: Schema.NonEmptyString }))
})
const History = Schema.Array(Schema.Array(Schema.Struct({
  label: Schema.NonEmptyString,
  status: Schema.Literals(["hit", "ran", "failed", "skipped"])
})))

/**
 * The last runs, oldest first, without command bodies or logs.
 * @since 1.0.0
 * @category models
 */
export type Observations = typeof History.Type

/**
 * Validate local scheduler observations before use.
 * @since 1.0.0
 * @category decoding
 */
export const readHistory = Schema.decodeUnknownSync(History)

/** Decode only exact targets. Never interpret a malformed plan as an empty change.
 * @since 1.0.0
 * @category decoding
 */
export function selected(plan: unknown): Array<string> {
  const labels = Schema.decodeUnknownSync(Targets)(plan).targets.map(({ label }) => label)
  if (
    labels.some((label) => label.includes("...") || /\p{Cc}/u.test(label) || !/^\/\/[^\s:*]*:[^\s:*]+$/.test(label))
  ) {
    throw new Error("Expected exact affected labels")
  }
  return [...new Set(labels)]
}

/** A smoothed empirical failure probability. A cache hit is not another observation.
 * @since 1.0.0
 * @category scheduling
 */
export function priority(history: Observations): Array<string> {
  const stats = new Map<string, { failures: number; runs: number }>()
  for (const run of history.slice(-20)) {
    for (const { label, status } of run) {
      if (status !== "ran" && status !== "failed") continue
      const stat = stats.get(label) ?? { failures: 0, runs: 0 }
      stat.runs++
      if (status === "failed") stat.failures++
      stats.set(label, stat)
    }
  }
  return [...stats].filter(([, value]) => value.failures > 0)
    .sort(([, a], [, b]) => (b.failures + 1) / (b.runs + 2) - (a.failures + 1) / (a.runs + 2))
    .slice(0, 100).map(([label]) => label)
}

/** A green result requires agreement between process, summary and each required target.
 * @since 1.0.0
 * @category verification
 */
export function verified(
  code: number,
  summary: {
    readonly ok: boolean
    readonly results: ReadonlyArray<{ readonly label: string; readonly status: string }>
  },
  required: ReadonlyArray<string> | undefined
): boolean {
  const labels = new Set(summary.results.map((row) => row.label))
  return code === 0 && summary.ok && labels.size === summary.results.length &&
    summary.results.every((row) => row.status === "hit" || row.status === "ran") &&
    (required ? required.every((label) => labels.has(label)) : labels.size > 0)
}
