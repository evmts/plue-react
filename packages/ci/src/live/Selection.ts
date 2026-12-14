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
  status: Schema.Literals(["hit", "ran", "failed", "skipped"]),
  durationMs: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))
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

type Evidence = { runs: number; failures: number; speed: number }

/** Historical receipts lack durations. Give them neutral weight. A fast
 * check can gain up to 50% and a slow check can lose up to 50%, so even
 * the shortest check cannot outrank a check with three times the risk.
 */
function score(evidence: Evidence): number {
  const risk = evidence.failures / (evidence.runs + 2)
  return risk * (0.5 + evidence.speed / evidence.runs)
}

/** Order likely failures for early feedback. Halve evidence every five
 * runs. Give new checks the ordinary queue alongside checks below 10%
 * estimated risk, after allowing for two clean runs of prior evidence.
 * This list only changes dispatch order among ready, nonexclusive tasks.
 * @since 1.0.0
 * @category scheduling
 */
export function priority(history: Observations): Array<string> {
  const stats = new Map<string, Evidence>()
  const recent = history.slice(-20)
  for (const [index, run] of recent.entries()) {
    const weight = 0.5 ** ((recent.length - 1 - index) / 5)
    for (const { label, status, durationMs = 1000 } of run) {
      if (status !== "ran" && status !== "failed") continue
      const stat = stats.get(label) ?? { failures: 0, runs: 0, speed: 0 }
      stat.runs += weight
      if (status === "failed") stat.failures += weight
      // A one-second task is neutral. Bound each sample before averaging
      // so a single full rebuild cannot dominate subsequent small edits.
      stat.speed += weight / (1 + durationMs / 1000)
      stats.set(label, stat)
    }
  }
  return [...stats].filter(([, stat]) => stat.failures >= (stat.runs + 2) / 10)
    .sort(([left, a], [right, b]) => score(b) - score(a) || (left < right ? -1 : 1))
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
