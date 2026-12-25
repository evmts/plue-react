/** The answers both the cause index and the plain SQL reads give, so they can be compared field by field. */

import type { Difference } from "./Failure.ts"

/** One problem, and the runs it broke. */
export interface Cause {
  /** Stable while the problem's text is: the first 12 hexadecimal digits of its SHA-256. */
  readonly id: string
  readonly action: string
  readonly tag: string
  readonly text: string
  /** Every settled run it failed. */
  readonly failed: number
  /** Those of them nobody has retried yet: the runs resuming the cause would start. */
  readonly open: number
  readonly firstAtMs: number
  readonly lastAtMs: number
}

/** A run to resume. */
export interface OpenRun {
  readonly runId: string
  readonly flow: string
  readonly atMs: number
}

/** What sets a problem's runs apart, and the good runs either side of it. */
export interface Explanation {
  readonly differences: ReadonlyArray<Difference>
  /** The last run of the first failure's flow, created before it, that worked. */
  readonly lastGood: OpenRun | null
  /** The first run of the last failure's flow, created after it, that worked. */
  readonly nextGood: OpenRun | null
}

/**
 * The runs that count, over `flows_runs r`: started by a person, a trigger or
 * an agent rather than by another run. A later round of a run counts as its
 * first round does.
 */
export const startedAtTop = `(CASE WHEN r.lineage_id IS NULL OR r.lineage_id = r.run_id THEN r.execution_parent_id
    ELSE (SELECT root.execution_parent_id FROM flows_runs root WHERE root.run_id = r.lineage_id) END) IS NULL`

/** Most open first, then most failed, then by text: a total order. */
export const byWeight = (
  left: { readonly open: number; readonly failed: number; readonly id: string },
  right: { readonly open: number; readonly failed: number; readonly id: string }
): number => right.open - left.open || right.failed - left.failed || (left.id < right.id ? -1 : 1)
