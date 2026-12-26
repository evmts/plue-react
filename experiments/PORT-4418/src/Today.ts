/**
 * Today: the published reads, composed the only way they answer the question.
 * `RunCatalogRead.listRuns` finds the failed runs, 200 at a time;
 * `RunInspection.inspect` opens each one, because no list says why a run
 * failed; and runs are grouped by the failure exactly as it reads.
 *
 * No published read says that a run has been retried, so `open` is unknown and
 * every failed run is offered.
 */

import { RunCatalogRead, RunInspection } from "@smthrs/engine-store"
import * as Effect from "effect/Effect"

export interface Found {
  readonly runId: string
  readonly action: string
  readonly tag: string
  readonly message: string
}

/** Every failed top-level run with its failure, and how many reads that took. */
export const failures: Effect.Effect<
  { readonly runs: ReadonlyArray<Found>; readonly reads: number },
  unknown,
  RunCatalogRead.RunCatalogRead | RunInspection.RunInspection
> = Effect.gen(function*() {
  const catalog = yield* RunCatalogRead.RunCatalogRead
  const inspection = yield* RunInspection.RunInspection
  const runs: Array<Found> = []
  let reads = 0
  let cursor: string | null = null
  do {
    const page: RunCatalogRead.RunPage = yield* catalog.listRuns({
      filters: { status: "failed", parentRunId: null },
      limit: RunCatalogRead.maximumPageSize,
      ...(cursor === null ? {} : { cursor })
    })
    reads++
    for (const { runId } of page.runs) {
      const { run } = yield* inspection.inspect(runId)
      reads++
      runs.push({
        runId,
        action: run.failure?.action ?? "",
        tag: run.failure?.tag ?? run.result?.text ?? "",
        message: run.failure?.message ?? ""
      })
    }
    cursor = page.cursor
  } while (cursor !== null)
  return { runs, reads }
})

/** Runs by failure, exactly as each reads. */
export const grouped = (
  runs: ReadonlyArray<Found>,
  by: (run: Found) => string = (run) => JSON.stringify([run.action, run.tag, run.message])
): ReadonlyArray<ReadonlyArray<string>> => {
  const groups = new Map<string, Array<string>>()
  for (const run of runs) {
    const key = by(run)
    const group = groups.get(key)
    if (group === undefined) groups.set(key, [run.runId])
    else group.push(run.runId)
  }
  return [...groups.values()]
}
