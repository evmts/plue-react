/**
 * Random step bodies: each reads a document in every way JavaScript offers,
 * and lets what it read decide what it reads next. A body's answer is
 * everything it learned, so two answers differ exactly when the body could tell
 * the documents apart.
 */

import { canonicalize } from "@smthrs/canonical"
import type { Json } from "@smthrs/canonical/BoundedJson"
import * as fc from "fast-check"
import { inspect } from "node:util"

const keys = ["a", "b", "c", "0", "1", "length", "toString", "__proto__", "x/y"] as const

export const document: fc.Arbitrary<Json> = fc.letrec<{ value: Json }>((tie) => ({
  value: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    fc.constantFrom<Json>(null, true, false, 0, 1, "", "a", "0", [], {}),
    fc.array(tie("value"), { maxLength: 4 }),
    fc.array(fc.tuple(fc.constantFrom(...keys), tie("value")), { maxLength: 5 }).map((members) => {
      const object = {}
      for (const [key, value] of members) {
        Object.defineProperty(object, key, { value, enumerable: true, configurable: true, writable: true })
      }
      return object as Json
    })
  )
})).value.map((value) => JSON.parse(canonicalize(value)) as Json)

const operations = [
  "get",
  "get",
  "get",
  "get",
  "has",
  "own",
  "keys",
  "size",
  "kind",
  "truthy",
  "values",
  "entries",
  "iterate",
  "json",
  "spread",
  "inspect",
  "descriptor",
  "map",
  "in",
  "root",
  "root",
  "skip"
] as const

export type Program = ReadonlyArray<readonly [(typeof operations)[number], string]>

export const program: fc.Arbitrary<Program> = fc.array(
  fc.tuple(fc.constantFrom(...operations), fc.constantFrom(...keys)),
  { minLength: 1, maxLength: 10 }
)

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null
const about = (value: unknown) =>
  isObject(value) ? (Array.isArray(value) ? "array" : "object") : `${typeof value} ${String(value)}`

export const run = (steps: Program, root: unknown): string => {
  const learned: Array<string> = []
  let here: unknown = root
  for (let index = 0; index < steps.length; index++) {
    const [operation, key] = steps[index]!
    if (!isObject(here) || operation === "root") {
      if (!isObject(here)) learned.push(about(here))
      here = root
      if (!isObject(here)) continue
    }
    const at = here
    // An inherited function (`{}.toString`) is not data and prints its source.
    const look = (value: unknown) => typeof value === "function" ? "function" : about(value)
    switch (operation) {
      case "get": {
        const next = at[key]
        learned.push(look(next))
        if (isObject(next) && next !== Object.prototype && (next as unknown) !== Array.prototype) here = next
        break
      }
      case "has":
        learned.push(String(key in at))
        break
      case "own":
        learned.push(String(Object.hasOwn(at, key)))
        break
      case "keys":
        learned.push(Object.keys(at).join())
        break
      case "size":
        learned.push(Array.isArray(at) ? String(at.length) : "not an array")
        break
      case "kind":
        learned.push(Object.prototype.toString.call(at))
        break
      case "truthy":
        learned.push(at[key] ? "yes" : "no")
        break
      case "values":
        learned.push(Object.values(at).map(about).join())
        break
      case "entries":
        learned.push(Object.entries(at).map(([name, value]) => `${name}=${about(value)}`).join())
        break
      case "iterate":
        if (Array.isArray(at)) { for (const each of at) learned.push(about(each)) }
        break
      case "json":
        learned.push(JSON.stringify(at))
        break
      case "spread":
        learned.push(Object.keys({ ...at }).join())
        break
      case "inspect":
        learned.push(inspect(at, { depth: 9 }))
        break
      case "descriptor": {
        const descriptor = Object.getOwnPropertyDescriptor(at, key)
        learned.push(
          descriptor === undefined ? "no" : about(descriptor.get === undefined ? descriptor.value : descriptor.get())
        )
        break
      }
      case "map":
        if (Array.isArray(at)) learned.push(at.map((each) => isObject(each) ? about(each[key]) : "leaf").join())
        break
      case "in":
        for (const name in at) learned.push(name)
        break
      // The next operation depends on what the last read said.
      case "skip":
        if ((learned.at(-1) ?? "").length % 2 === 0) index++
        break
    }
  }
  return learned.join("\n")
}

/** A copy with one member somewhere replaced, removed or added. */
export const edited = (value: Json, path: ReadonlyArray<number>, replacement: Json, remove: boolean): Json => {
  if (!isObject(value) || path.length === 0) return replacement
  const names = Object.keys(value)
  const slot = path[0]! % (names.length + 1)
  const copy = JSON.parse(JSON.stringify(value)) as Record<string, Json> | Array<Json>
  const set = (key: string, next: Json) =>
    Object.defineProperty(copy, key, { value: next, enumerable: true, configurable: true, writable: true })
  if (slot === names.length) {
    if (Array.isArray(copy)) copy.push(replacement)
    else set(keys[path[0]! % keys.length]!, replacement)
  } else if (remove && path.length === 1) {
    if (Array.isArray(copy)) copy.splice(slot, 1)
    else delete copy[names[slot]!]
  } else set(names[slot]!, edited((value as Record<string, Json>)[names[slot]!]!, path.slice(1), replacement, remove))
  return JSON.parse(canonicalize(copy)) as Json
}
