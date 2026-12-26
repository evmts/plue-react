/**
 * Decides whether releasing a worker during an approval wait is worth building.
 *
 * Input is one JSON object per line, one line per run, times in milliseconds:
 *   { runId, provenance: "observed" | "scripted",
 *     acquiredAt, parkedAt, approvedAt, releasedAt,
 *     checkpointMs, restoreMs, filesLost, sideEffects }
 *
 * `provenance` describes the wait. "observed" means a person took that long to
 * answer a real approval. Scripted waits exercise the harness and measure
 * costs, but whoever scripts them chooses the ratio, so they never pass the gate.
 */
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export const GO = 0.3
export const KILL = 0.15
export const MIN_RUNS = 30

const TIMES = ["acquiredAt", "parkedAt", "approvedAt", "releasedAt"]
const COUNTS = ["checkpointMs", "restoreMs", "filesLost", "sideEffects"]

/** Occupied, idle and reclaimable time of one run. Restore cost is charged in full. */
export const measure = (run) => {
  for (const key of [...TIMES, ...COUNTS]) {
    if (!Number.isFinite(run[key]) || run[key] < 0) throw new Error(`${run.runId}: ${key} must be a non-negative number`)
  }
  if (run.provenance !== "observed" && run.provenance !== "scripted") {
    throw new Error(`${run.runId}: provenance must be "observed" or "scripted"`)
  }
  for (let i = 1; i < TIMES.length; i++) {
    if (run[TIMES[i]] < run[TIMES[i - 1]]) throw new Error(`${run.runId}: ${TIMES[i]} precedes ${TIMES[i - 1]}`)
  }
  const occupiedMs = run.releasedAt - run.acquiredAt
  const idleMs = run.approvedAt - run.parkedAt
  const costMs = run.checkpointMs + run.restoreMs
  return { occupiedMs, idleMs, costMs, activeMs: occupiedMs - idleMs, reclaimableMs: Math.max(0, idleMs - costMs) }
}

/** The shortest wait that reclaims `fraction` of a run with this active time and restore cost. */
export const breakEvenWait = (fraction, activeMs, costMs) => (fraction * activeMs + costMs) / (1 - fraction)

const band = (fraction) => fraction >= GO ? "go" : fraction < KILL ? "kill" : "report-only"

export const evaluate = (runs) => {
  const ids = new Set(runs.map((run) => run.runId))
  if (ids.size !== runs.length || ids.has(undefined)) throw new Error("every run needs its own runId")
  const rows = runs.map(measure)
  const total = (key) => rows.reduce((sum, row) => sum + row[key], 0)
  const occupiedMs = total("occupiedMs")
  const fraction = occupiedMs === 0 ? 0 : total("reclaimableMs") / occupiedMs
  const filesLost = runs.reduce((sum, run) => sum + run.filesLost, 0)
  const duplicateSideEffects = runs.reduce((sum, run) => sum + Math.max(0, run.sideEffects - 1), 0)
  const missingSideEffects = runs.filter((run) => run.sideEffects === 0).length
  const observed = runs.filter((run) => run.provenance === "observed").length

  // Safety failures count whatever the waits were; the time gate needs real ones.
  const verdict = filesLost > 0 || duplicateSideEffects > 0
    ? "kill"
    : observed < runs.length || runs.length < MIN_RUNS
    ? "not-certified"
    : band(fraction)
  return {
    verdict,
    runs: runs.length,
    observed,
    arithmeticBand: band(fraction),
    reclaimableFraction: fraction,
    occupiedMs,
    idleMs: total("idleMs"),
    reclaimableMs: total("reclaimableMs"),
    meanActiveMs: runs.length === 0 ? 0 : total("activeMs") / runs.length,
    maxCostMs: Math.max(0, ...rows.map((row) => row.costMs)),
    filesLost,
    duplicateSideEffects,
    missingSideEffects
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runs = readFileSync(process.argv[2], "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
  const result = evaluate(runs)
  console.log(JSON.stringify(result, null, 2))
  const cells = Map.groupBy(runs, (run) => `wait ${run.scriptedWaitMs ?? "observed"} ms, ${run.files ?? "?"} files`)
  for (const [name, cell] of cells) {
    const { reclaimableFraction, maxCostMs } = evaluate(cell)
    console.log(`${name}: ${(100 * reclaimableFraction).toFixed(1)}% reclaimable, max cost ${maxCostMs.toFixed(0)} ms`)
  }
  console.log("\nShortest wait that reclaims 15% / 30%, in seconds:")
  for (const activeMin of [2, 10, 30, 60]) {
    for (const costMs of [result.maxCostMs, 3_000, 52_000]) {
      const [low, high] = [KILL, GO].map((f) => (breakEvenWait(f, activeMin * 60_000, costMs) / 1000).toFixed(0))
      console.log(`active ${activeMin} min, cost ${(costMs / 1000).toFixed(2)} s: ${low} / ${high}`)
    }
  }
}
