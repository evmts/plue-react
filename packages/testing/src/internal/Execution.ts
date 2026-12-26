/**
 * The shared rule both reference engines apply when a `run` names an execution
 * id that already exists.
 *
 * Accepting the id and silently running the original flow on the original
 * payload gave a caller no signal that its arguments were ignored, on the seam
 * that defines engine conformance. Joining an identical re-submission is still
 * the intended behaviour: an idempotent retry must not fail.
 *
 * This module is internal: `./internal/*` is null-mapped in the export map and
 * carries no compatibility promise.
 *
 * @since 0.0.0
 */

import * as Option from "effect/Option"
import { ExecutionConflictError } from "../TestingError.ts"
import { structuralKey } from "./Structural.ts"

/**
 * What an existing execution was started with.
 *
 * @since 0.0.0
 * @category models
 */
export interface ExecutionIdentity {
  readonly flowName: string
  readonly payloadKey: string
}

/**
 * Capture the claim before a caller or a step can mutate the payload.
 *
 * @since 0.0.0
 * @category constructors
 */
export const executionIdentity = (flowName: string, payload: unknown): ExecutionIdentity => ({
  flowName,
  payloadKey: structuralKey(payload)
})

/** Keeps an error field bounded: a payload is arbitrary caller data. */
const bounded = (value: string): string => value.length <= 200 ? value : `${value.slice(0, 197)}...`

/**
 * The conflict between an existing execution and a re-submission, if the two
 * disagree about the flow or the payload.
 *
 * @since 0.0.0
 * @category constructors
 */
export const conflict = (
  executionId: string,
  existing: ExecutionIdentity,
  submitted: ExecutionIdentity
): Option.Option<ExecutionConflictError> => {
  if (existing.flowName !== submitted.flowName) {
    return Option.some(
      new ExecutionConflictError({
        executionId,
        field: "flow",
        expected: existing.flowName,
        actual: submitted.flowName
      })
    )
  }
  const expected = existing.payloadKey
  const actual = submitted.payloadKey
  return expected === actual ? Option.none() : Option.some(
    new ExecutionConflictError({
      executionId,
      field: "payload",
      expected: bounded(expected),
      actual: bounded(actual)
    })
  )
}
