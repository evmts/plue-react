/** Scores recorded trials against the gates fixed in README.md. */
export const percentile = (values, fraction) => {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)]
}
const sum = (rows, field) => rows.reduce((total, row) => total + row[field], 0)
const round = (value, digits = 3) => Number(value.toFixed(digits))

export const score = (rows) => {
  const arms = {}
  for (const arm of ["shared", "current", "solo"]) {
    const own = rows.filter((row) => row.arm === arm)
    const times = own.flatMap((row) => row.completionsMs)
    arms[arm] = {
      trials: own.length,
      ...Object.fromEntries(["executions", "duplicates", "wrongKey", "stranded", "wrongOutcome", "failOpens", "leaked", "faultsMissed"]
        .map((field) => [field, sum(own, field)])),
      completions: times.length,
      p50Ms: percentile(times, 0.5),
      p95Ms: percentile(times, 0.95)
    }
  }
  const undisturbedSolo = rows.filter((row) => row.arm === "solo" && row.variant !== "builder").flatMap((row) => row.completionsMs)
  const noBuilderCrash = rows.filter((row) => row.arm === "shared" && row.variant !== "builder").flatMap((row) => row.completionsMs)
  const reduction = 1 - arms.shared.duplicates / arms.current.duplicates
  const sameFaults = arms.shared.p95Ms / arms.solo.p95Ms
  const cleanP95 = percentile(undisturbedSolo, 0.95)
  const withoutCrashes = percentile(noBuilderCrash, 0.95) / cleanP95
  const gates = {
    zeroWrongKey: arms.shared.wrongKey === 0,
    zeroStranded: arms.shared.stranded === 0 && arms.shared.wrongOutcome === 0,
    duplicateReduction80: reduction >= 0.8,
    p95Within110SameFaults: sameFaults <= 1.1,
    p95Within110WithoutBuilderCrashes: withoutCrashes <= 1.1
  }
  return {
    arms,
    duplicateReduction: round(reduction),
    p95RatioSameFaults: round(sameFaults),
    p95RatioAllTrialsToCleanSolo: round(arms.shared.p95Ms / cleanP95),
    p95RatioWithoutBuilderCrashes: round(withoutCrashes),
    literalP95Within110: arms.shared.p95Ms / cleanP95 <= 1.1,
    gates,
    go: Object.values(gates).every(Boolean)
  }
}
