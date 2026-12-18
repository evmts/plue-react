/**
 * Bounded handle readers for QuickJS values so unverified realm strings and
 * arbitrary error objects are never materialized unboundedly in host memory.
 *
 * @since 0.1.0
 */

import type { QuickJSContext, QuickJSHandle } from "quickjs-emscripten-core"
import * as JsonBoundary from "../JsonBoundary.ts"

/**
 * Maximum UTF-16 code units copied for a failure message or error property.
 *
 * @private
 * @category constants
 * @since 0.1.0
 */
export const maxFailureTextUnits = 16 * 1024

/**
 * Maximum UTF-16 code units copied for a `ctx.call` name.
 *
 * @private
 * @category constants
 * @since 0.1.0
 */
export const maxCallNameUnits = 64 * 1024

/**
 * Maximum UTF-16 code units accepted for a JSON-encoded `ctx.call` payload
 * or script outcome. Each character within `JsonBoundary.maxJsonSize` can
 * expand at most sixfold as `\u00xx`, plus structural punctuation.
 *
 * @private
 * @category constants
 * @since 0.1.0
 */
export const maxEncodedJsonUnits = JsonBoundary.maxJsonSize * 6 + 128

const truncatedErrorMessage = "[truncated] error message exceeded size limit"

/**
 * Returns `handle`'s UTF-16 length when the realm holds a primitive string
 * within `limit` code units, or `undefined` without copying text to V8.
 *
 * @private
 * @category gates
 * @since 0.1.0
 */
export const stringLengthWithin = (
  context: QuickJSContext,
  handle: QuickJSHandle,
  limit: number
): number | undefined => {
  if (limit < 0 || typeof context.typeof !== "function") return undefined
  if (context.typeof(handle) !== "string") return undefined
  return context.getProp(handle, "length").consume((lengthHandle) => {
    if (context.typeof(lengthHandle) !== "number") return undefined
    const length = context.getNumber(lengthHandle)
    return Number.isSafeInteger(length) && length >= 0 && length <= limit ? length : undefined
  })
}

/**
 * Copies `handle`'s text into host memory only when the realm reports it as
 * a primitive string of at most `limit` UTF-16 code units.
 *
 * @private
 * @category gates
 * @since 0.1.0
 */
export const stringOf = (
  context: QuickJSContext,
  handle: QuickJSHandle,
  limit: number
): string | undefined =>
  stringLengthWithin(context, handle, limit) === undefined ? undefined : context.getString(handle)

/**
 * Reads a bounded failure message from a QuickJS error/thrown handle without
 * calling `context.dump` on realm objects or copying unbounded strings.
 *
 * @private
 * @category gates
 * @since 0.1.0
 */
export const readFailureMessage = (
  context: QuickJSContext,
  handle: QuickJSHandle,
  limit: number = maxFailureTextUnits
): string => {
  if (typeof context.typeof !== "function") return "[error]"
  const kind = context.typeof(handle)
  if (kind === "string") {
    return stringOf(context, handle, limit) ?? truncatedErrorMessage
  }
  if (kind === "number") return String(context.getNumber(handle))
  if (kind === "boolean") return context.dump(handle) ? "true" : "false"
  if (kind === "undefined" || kind === "null") return kind
  if (kind === "object") {
    // Never `context.dump` an object: Proxy traps, getters, or deep object
    // graphs would marshal unboundedly into host V8 memory.
    try {
      const message = context.getProp(handle, "message").consume((property) => {
        const propertyKind = context.typeof(property)
        if (propertyKind !== "string") return undefined
        return stringOf(context, property, limit) ?? truncatedErrorMessage
      })
      if (message !== undefined) return message
      const name = context.getProp(handle, "name").consume((property) => stringOf(context, property, 256))
      return name ?? "[object]"
    } catch {
      return "[object]"
    }
  }
  return `[${kind}]`
}
