/**
 * The rig's ledger, read one attempt at a time.
 *
 * `lib/fullbench-manifest.mjs` keeps the last state of an instance, which is
 * right for a lane that runs each one once. An experiment runs an instance
 * several times, so this keeps every finished attempt in order. The rows are the
 * ones `lib/fullbench-instance.sh` writes, and the parser, the accounting and
 * the exclusion list are the rig's own.
 */
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const VERDICTS = new Set(["resolved", "unresolved", "empty patch"])

/** The rig modules an experiment reads through. */
export const openRig = async (rig) => {
  const load = (name) => import(pathToFileURL(join(rig, "lib", name)).href)
  const [{ attemptUsd, costAttempts, readRows }, { isExcluded }] = await Promise.all([
    load("fullbench-manifest.mjs"),
    load("excluded.mjs")
  ])
  return { attemptUsd, costAttempts, isExcluded, readRows }
}

/**
 * Every finished attempt per instance, in order. An attempt the pipeline or the
 * grader lost is `void`, as is one whose model was never called: an outage is not
 * a verdict about a harness. The rig now writes `failed` for the latter; r98's
 * ledger, written before that, says "empty patch" for 34 of them.
 */
export const attempts = (rows, attemptUsd) => {
  const finished = new Map()
  const open = new Map()
  const finish = (id, attempt) => {
    finished.set(id, [...finished.get(id) ?? [], attempt])
    open.delete(id)
  }
  for (const row of rows) {
    if (row.kind !== "instance" || typeof row.id !== "string") continue
    if (row.state === "pulled") {
      // Opens a fresh attempt. One a crash cut off leaves no observation.
      open.set(row.id, {})
      continue
    }
    if (row.state === "failed") {
      // Also written by an attempt that never got as far as its `pulled` row.
      finish(row.id, { void: `the pipeline failed: ${row.reason ?? "no reason recorded"}` })
      continue
    }
    const attempt = open.get(row.id)
    if (attempt === undefined) continue
    Object.assign(attempt, row)
    if (row.state !== "cleaned") continue
    if (attempt.cost?.modelCalls === 0) finish(row.id, { void: "no model call was served" })
    else if (!VERDICTS.has(attempt.verdict)) finish(row.id, { void: `the verdict is ${attempt.verdict}` })
    else {
      finish(row.id, {
        resolved: attempt.verdict === "resolved",
        usd: attemptUsd(attempt.cost),
        seconds: Number.isFinite(attempt.cost?.spanMillis) ? attempt.cost.spanMillis / 1000 : undefined
      })
    }
  }
  return finished
}

/** Every dollar a ledger records, crashed attempts included, or `undefined` once any is unknown. */
export const spent = (rows, { attemptUsd, costAttempts }) => {
  let total = 0
  for (const { cost } of costAttempts(rows)) {
    const usd = attemptUsd(cost)
    if (usd === undefined) return undefined
    total += usd
  }
  return total
}

/** The rows one finished run leaves behind, for the simulator and the tests. */
export const ledgerRows = (
  id,
  { calls = 5, resolved, seconds, usd, verdict = resolved ? "resolved" : "unresolved" }
) => [
  { kind: "instance", id, state: "pulled" },
  {
    kind: "instance",
    id,
    state: "ran",
    wallSeconds: Math.round(seconds),
    cost: { usd, frames: calls, modelCalls: calls, spanMillis: Math.round(seconds * 1000) }
  },
  { kind: "instance", id, state: "graded", verdict },
  { kind: "instance", id, state: "cleaned" }
]
