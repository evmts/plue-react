/**
 * TypeScript helpers for catching exceptions from property getters and
 * proxy traps while classifying errors.
 *
 * @since 1.0.0
 */

import { isSmithersErrorCode, type SmithersErrorCode } from "./ErrorCode.ts"
import type { SmithersError } from "./SmithersError.vibe"

/**
 * The fields checked across module copies. A foreign error can have these
 * fields without an Effect tag or a `toJSON` method.
 *
 * @category models
 * @since 1.0.0
 */
export interface SmithersErrorShape extends Error {
  readonly code: SmithersErrorCode
  readonly summary: string
  readonly docsUrl: string
  readonly details?: object | undefined
}

/**
 * Check the local constructor without importing it back into this module at
 * runtime. A proxy can throw during the prototype lookup.
 *
 * @throws {never}
 * @private
 * @since 1.0.0
 */
export const isSmithersErrorInstance = (value: unknown, ErrorClass: typeof SmithersError): boolean => {
  try {
    return value instanceof ErrorClass
  } catch {
    return false
  }
}

/**
 * Whether `value` has the structural fields of a {@link SmithersError}.
 *
 * Use this refinement when a consumer must accept an instance produced by
 * another module instance and needs more assurance than a forgeable `name`
 * check. The value must still be an `Error` with a code from the documented
 * closed vocabulary and string summary and documentation URL fields.
 * `details` must be undefined or a non-null, non-array object.
 *
 * Inspecting the value runs caller code: a property getter, or a proxy trap
 * reached by the prototype lookup, belongs to whoever built the error. Every
 * read is inside a `try`, so an inspection that throws answers `false` instead
 * of escaping and replacing the failure being classified.
 *
 * @param value - Any value to inspect, including errors from another module copy.
 * @returns Whether the required structural fields match; throwing inspection returns `false`.
 * @category refinements
 * @since 1.0.0
 */
export const hasSmithersErrorShape = (value: unknown): value is SmithersErrorShape => {
  try {
    if (!(value instanceof Error)) return false
    const candidate = value as Error & Record<string, unknown>
    const details = candidate.details
    return isSmithersErrorCode(candidate.code) &&
      typeof candidate.summary === "string" &&
      typeof candidate.docsUrl === "string" &&
      (details === undefined || (typeof details === "object" && details !== null && !Array.isArray(details)))
  } catch {
    return false
  }
}
