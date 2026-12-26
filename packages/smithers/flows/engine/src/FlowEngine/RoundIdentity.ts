/**
 * The round identity a memory execution can be joined under.
 * @since 1.0.0
 */

import type { FlowRuntime } from "@smthrs/flow"
import type { Encoded } from "./Encoded.ts"

type Position = Parameters<Encoded["execute"]>[1]["round"]
type Mismatch = Pick<FlowRuntime.ExecutionIdentityConflict, "field" | "expected" | "actual">

/**
 * A poll can omit the predecessor supplied by the initial handoff.
 * @since 1.0.0
 * @category comparisons
 */
export const roundMismatch = (recorded: Position, requested: Position): Mismatch | undefined => {
  if (recorded.rootExecutionId !== requested.rootExecutionId) {
    return { field: "lineage", expected: recorded.rootExecutionId, actual: requested.rootExecutionId }
  }
  if (recorded.ordinal !== requested.ordinal) {
    return { field: "round", expected: String(recorded.ordinal), actual: String(requested.ordinal) }
  }
  if (requested.previousExecutionId !== undefined && recorded.previousExecutionId !== requested.previousExecutionId) {
    return {
      field: "parent",
      expected: recorded.previousExecutionId ?? "no parent",
      actual: requested.previousExecutionId
    }
  }
  return undefined
}
