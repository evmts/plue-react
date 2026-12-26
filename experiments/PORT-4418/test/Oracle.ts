/** The right answers, worked out the slow and obvious way from every stored run. */

import { DatabaseSync } from "node:sqlite"
import { facets } from "../bench/Store.ts"
import { causeIdOf } from "../src/CauseIndex.ts"
import * as Failure from "../src/Failure.ts"
import * as Fingerprint from "../src/Fingerprint.ts"
import type { Cause, Explanation, OpenRun } from "../src/Model.ts"

interface Stored {
  readonly run_id: string
  readonly status: string
  readonly parent: string | null
  readonly lineage_id: string | null
  readonly created_at_ms: number
  readonly finished_at_ms: number
  readonly state: any
}

export interface Answers {
  readonly causes: ReadonlyArray<Cause>
  readonly open: Readonly<Record<string, ReadonlyArray<OpenRun>>>
  readonly explained: Readonly<Record<string, Explanation>>
}

const earlier = (left: OpenRun, right: OpenRun) => left.atMs - right.atMs || (left.runId < right.runId ? -1 : 1)

export const answers = (filename: string): Answers => {
  const db = new DatabaseSync(filename, { readOnly: true })
  const runs = db.prepare(
    `SELECT run_id, status, execution_parent_id AS parent, lineage_id, created_at_ms, finished_at_ms, state_json FROM flows_runs`
  ).all().map((row: any): Stored => ({ ...row, state: JSON.parse(row.state_json) }))
  db.close()
  const byId = new Map(runs.map((run) => [run.run_id, run]))
  const retried = new Set(runs.map((run) => run.state.retryFrom?.source))
  const settled = runs.filter((run) =>
    (run.status === "completed" || run.status === "failed") &&
    (byId.get(run.lineage_id ?? run.run_id) ?? run).parent === null &&
    run.state.result?._tag !== "Handoff"
  )
  const flowOf = (run: Stored): string => run.state.flowName
  const facetsOf = (run: Stored) =>
    Failure.facetsOf(facets, flowOf(run), JSON.stringify(run.state.origin ?? null), JSON.stringify(run.state.payload ?? null))

  const failed = settled.filter((run) => run.status === "failed")
  const problems = failed.map((run) =>
    Failure.problemOf(
      run.state.failure === undefined ? null : JSON.stringify(run.state.failure),
      JSON.stringify(run.state.result?.exit?.cause ?? null)
    )
  )
  const cells = (some: ReadonlyArray<Stored>) => {
    const counts = new Map<string, number>()
    for (const run of some) {
      for (const [facet, value] of [["", ""], ...facetsOf(run)]) {
        const key = JSON.stringify([flowOf(run), facet, value])
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
    }
    return [...counts].map(([key, count]) => [...(JSON.parse(key) as [string, string, string]), count] as const)
  }
  const good = (failure: OpenRun, side: "before" | "after"): OpenRun | null => {
    const at = byId.get(failure.runId)!
    const compare = (left: Stored, right: Stored) =>
      left.created_at_ms - right.created_at_ms || (left.run_id < right.run_id ? -1 : left.run_id > right.run_id ? 1 : 0)
    const near = runs
      .filter((run) => run.status === "completed" && flowOf(run) === failure.flow &&
        (side === "before" ? compare(run, at) < 0 : compare(run, at) > 0))
      .sort((left, right) => side === "before" ? compare(right, left) : compare(left, right))[0]
    return near === undefined ? null : { runId: near.run_id, flow: failure.flow, atMs: near.created_at_ms }
  }

  const all = cells(settled)
  const causes: Array<Cause> = []
  const open: Record<string, ReadonlyArray<OpenRun>> = {}
  const explained: Record<string, Explanation> = {}
  const named = problems.map((problem) => JSON.stringify(problem))
  const distinct = [...new Set(named)]
  for (const { action, members, tag, text } of Fingerprint.consolidate(distinct.map((name) => JSON.parse(name)))) {
    const id = causeIdOf({ action, tag, text })
    const mine = failed.filter((_, index) => members.some((member) => distinct[member] === named[index]))
    const listed = mine.map((run) => ({ runId: run.run_id, flow: flowOf(run), atMs: run.finished_at_ms })).sort(earlier)
    open[id] = listed.filter(({ runId }) => !retried.has(runId))
    causes.push({
      id, action, tag, text,
      failed: listed.length,
      open: open[id]!.length,
      firstAtMs: listed[0]!.atMs,
      lastAtMs: listed.at(-1)!.atMs
    })
    explained[id] = {
      differences: Failure.differences(cells(mine), all),
      lastGood: good(listed[0]!, "before"),
      nextGood: good(listed.at(-1)!, "after")
    }
  }
  causes.sort((left, right) => right.open - left.open || right.failed - left.failed || (left.id < right.id ? -1 : 1))
  return { causes, open, explained }
}
