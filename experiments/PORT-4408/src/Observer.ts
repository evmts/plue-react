/**
 * A read-only view of a JSON document that records what is read through it.
 *
 * The rule every trap follows: whatever the body can learn is recorded, and
 * whatever is not recorded cannot be learned. The view therefore shows the
 * canonical document (sorted member names, no `undefined` members, no `-0`),
 * because a key cannot tell apart what canonical JSON erases.
 */

import type { Json } from "@smthrs/canonical/BoundedJson"
import { isContainer, names, type Shape } from "./Shape.ts"

interface Reads {
  /** The whole value was read, or the member was found missing. */
  whole: boolean
  /** The body holds the container, so it knows an object or an array is here. */
  entered: boolean
  /** The member names or the length were read. */
  keys: boolean
  readonly members: Map<string, Reads>
  view: object | undefined
}

const none = (): Reads => ({ whole: false, entered: false, keys: false, members: new Map(), view: undefined })

// `util.inspect` and `console.log` format a proxy's target and never reach a
// trap. This hook sits on the target, so they print the value and are recorded.
const inspectHook = Symbol.for("nodejs.util.inspect.custom")

const isIndex = (key: string) => /^(?:0|[1-9]\d*)$/.test(key)

export interface Observation {
  /** Hand this to the body in place of the document. */
  readonly view: unknown
  /** Stops recording and returns the reads. A later read through the view throws. */
  readonly finish: () => Shape
}

export const observe = (document: Json): Observation => {
  let open = true
  const root = none()

  const guard = () => {
    if (!open) throw new TypeError("Observed payload was read after its step settled")
  }
  const refuse = (): never => {
    throw new TypeError("Observed payload is read-only")
  }

  const look = (value: Json, reads: Reads): unknown => {
    if (!isContainer(value)) {
      reads.whole = true
      return value
    }
    reads.entered = true
    return reads.view ??= viewOf(value as { readonly [key: string]: Json }, reads)
  }

  const viewOf = (value: { readonly [key: string]: Json }, reads: Reads): object => {
    const array = Array.isArray(value)
    const own = (key: string) => Object.hasOwn(value, key)
    const reach = (key: string): Reads => {
      const known = reads.members.get(key)
      if (known !== undefined) return known
      const fresh = none()
      reads.members.set(key, fresh)
      return fresh
    }
    // A JSON array never has a member called `map`, so asking says nothing. An
    // object may have gained a member called `toString`, so asking does.
    const telling = (key: string) => !array || isIndex(key)
    const target: object = array ? new Array(value.length) : {}
    Object.defineProperty(target, inspectHook, {
      configurable: true,
      value: () => {
        guard()
        reads.whole = true
        return value
      }
    })
    return new Proxy(target, {
      get: (_, key) => {
        guard()
        if (typeof key === "symbol") return Reflect.get(target, key)
        if (array && key === "length") {
          reads.keys = true
          return value.length
        }
        if (own(key)) return look(value[key]!, reach(key))
        if (telling(key)) reach(key).whole = true
        return Reflect.get(target, key)
      },
      has: (_, key) => {
        guard()
        if (typeof key === "symbol" || (array && key === "length")) return Reflect.has(target, key)
        if (telling(key)) reach(key)
        return own(key) || Reflect.has(target, key)
      },
      ownKeys: () => {
        guard()
        reads.keys = true
        return array ? [...names(value), "length"] : [...names(value)]
      },
      getOwnPropertyDescriptor: (_, key) => {
        guard()
        if (typeof key === "symbol") return undefined
        if (array && key === "length") {
          reads.keys = true
          return Reflect.getOwnPropertyDescriptor(target, key)
        }
        if (telling(key)) reach(key)
        // `Object.keys` asks for a descriptor per member only to learn that it
        // is enumerable. A getter keeps that from counting as reading the value.
        return own(key)
          ? {
            configurable: true,
            enumerable: true,
            get: () => {
              guard()
              return look(value[key]!, reach(key))
            }
          }
          : undefined
      },
      set: refuse,
      defineProperty: refuse,
      deleteProperty: refuse,
      setPrototypeOf: refuse,
      preventExtensions: refuse
    })
  }

  return {
    view: look(document, root),
    finish: () => {
      open = false
      return shapeOf(root, document)
    }
  }
}

/**
 * The smallest shape that covers the reads. A container whose every member was
 * read whole is itself whole, and one whose members were all read alike says so
 * once, so a longer list with the same reads has the same shape.
 */
const shapeOf = (reads: Reads, value: Json | undefined): Shape => {
  if (reads.whole) return 1
  if (!reads.entered || !isContainer(value)) return 0
  const members: Array<readonly [string, Shape]> = []
  for (const [key, inner] of [...reads.members].sort(([a], [b]) => a < b ? -1 : 1)) {
    const present = Object.hasOwn(value, key)
    const shape = shapeOf(inner, present ? (value as { readonly [key: string]: Json })[key] : undefined)
    // The names already say which members exist.
    if (reads.keys && (!present || shape === 0)) continue
    members.push([key, shape])
  }
  if (!reads.keys) return [0, members]
  const count = names(value).length
  if (members.length === count) {
    if (members.every(([, shape]) => shape === 1)) return 1
    const first = JSON.stringify(members[0]![1])
    if (count > 1 && members.every(([, shape]) => JSON.stringify(shape) === first)) return [2, members[0]![1]]
  }
  return [1, members]
}
