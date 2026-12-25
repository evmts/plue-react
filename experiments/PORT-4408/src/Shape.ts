/**
 * Which parts of a JSON document a step body looked at, and what those parts
 * say in any other document.
 *
 * A {@link Shape} holds no values, so one recorded shape can be put over a new
 * document. {@link project} is total: it answers for a document that no longer
 * has the member, or that holds a string where an object used to be.
 */

import type { Json } from "@smthrs/canonical/BoundedJson"
import * as Schema from "effect/Schema"

/**
 * - `0`: only whether the member exists.
 * - `1`: the whole value, or that there is none.
 * - `[2, each]`: the member names (or length), and `each` under every member.
 * - `[keys, members]`: that this is an object or an array, its member names or
 *   length when `keys` is 1, and the listed members.
 */
export type Shape = 0 | 1 | readonly [2, Shape] | readonly [0 | 1, ReadonlyArray<readonly [string, Shape]>]

export const Shape: Schema.Codec<Shape> = Schema.suspend((): Schema.Codec<Shape> =>
  Schema.Union([
    Schema.Literals([0, 1]),
    Schema.Tuple([Schema.Literal(2), Shape]),
    Schema.Tuple([Schema.Literals([0, 1]), Schema.Array(Schema.Tuple([Schema.String, Shape]))])
  ])
)

type Container = ReadonlyArray<Json> | { readonly [key: string]: Json }

export const isContainer = (value: Json | undefined): value is Container => typeof value === "object" && value !== null

/** An own member. An array's `length` is not one: it is part of `keys`. */
export const member = (value: Container, key: string): Json | undefined =>
  Object.hasOwn(value, key) && !(Array.isArray(value) && key === "length")
    ? (value as { readonly [key: string]: Json })[key]
    : undefined

/** Member names, or indices for an array. Equal documents list them in the same order. */
export const names = (value: Container): ReadonlyArray<string> => Object.keys(value)

const kind = (value: Container) => Array.isArray(value) ? "array" : "object"

const size = (value: Container): Json => Array.isArray(value) ? value.length : names(value)

/**
 * What `shape` sees in `value`. Two documents with equal projections under one
 * shape answer every read that shape stands for identically.
 */
export const project = (shape: Shape, value: Json | undefined): Json => {
  if (shape === 0) return value !== undefined
  if (value === undefined) return []
  if (shape === 1 || !isContainer(value)) return [value]
  if (shape[0] === 2) {
    return [
      kind(value),
      size(value),
      names(value).map((key) => project(shape[1], member(value, key)))
    ]
  }
  return [
    kind(value),
    shape[0] === 1 ? size(value) : null,
    shape[1].map(([key, inner]) => [key, project(inner, member(value, key))])
  ]
}

/** One separately comparable read, for telling a person which one changed. */
export interface Leaf {
  /** RFC 6901 JSON Pointer; the empty string is the whole document. */
  readonly pointer: string
  readonly read: "value" | "presence" | "members" | "kind"
  readonly seen: Json
}

export const leaves = (shape: Shape, value: Json | undefined, pointer = ""): ReadonlyArray<Leaf> => {
  if (shape === 0) return [{ pointer, read: "presence", seen: project(shape, value) }]
  if (shape === 1 || !isContainer(value)) return [{ pointer, read: "value", seen: project(1, value) }]
  const under = (key: string) => `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`
  const own: Leaf = shape[0] === 0
    ? { pointer, read: "kind", seen: kind(value) }
    : { pointer, read: "members", seen: [kind(value), size(value)] }
  const inner = shape[0] === 2
    ? names(value).flatMap((key) => leaves(shape[1], member(value, key), under(key)))
    : shape[1].flatMap(([key, each]) => leaves(each, member(value, key), under(key)))
  return [own, ...inner]
}
