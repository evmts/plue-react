/**
 * Finds and records results by what their bodies read, over the real
 * `@smthrs/step-cache` store, with no schema change.
 *
 * A family's shapes are an append-only list: shape `n` is a cache entry under
 * `slotKey(family, n)`. The store's first-writer-wins `put` makes the append
 * safe between processes, and a swept or evicted slot only ends the list early,
 * which costs a rerun and never a wrong hit.
 */

import type { Json } from "@smthrs/canonical/BoundedJson"
import { deriveKey } from "@smthrs/keys"
import * as CacheStore from "@smthrs/step-cache/CacheStore"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { type Input, resultKey, slotKey } from "./ObservedKey.ts"
import { leaves, Shape } from "./Shape.ts"

/** How many shapes one family may learn. Past it a result is not recorded here. */
export const maximumShapes = 8

/** How many reads a recorded result keeps apart. The ones past it share one digest. */
export const maximumLeaves = 256

const Meta = Schema.Struct({
  shape: Shape,
  /** Pointer, kind of read, digest of what was seen. */
  leaves: Schema.Array(Schema.Tuple([Schema.String, Schema.String, Schema.String]))
})

const decodeShape = Schema.decodeUnknownOption(Shape)
const decodeMeta = Schema.decodeUnknownOption(Meta)

export interface Found {
  readonly hit: Option.Option<{ readonly key: string; readonly result: Json }>
  readonly shapes: ReadonlyArray<Shape>
}

export const find = Effect.fnUntraced(function*(family: string, input: Input) {
  const store = yield* CacheStore.CacheStore
  const shapes: Array<Shape> = []
  for (let index = 0; index < maximumShapes; index++) {
    const shape = Option.flatMap(yield* store.get(yield* slotKey(family, index)), (entry) => decodeShape(entry.result))
    if (Option.isNone(shape)) break
    shapes.push(shape.value)
    const key = yield* resultKey(family, shape.value, input)
    const entry = yield* store.get(key)
    if (Option.isSome(entry)) {
      return { hit: Option.some({ key, result: entry.value.result as Json }), shapes } satisfies Found as Found
    }
  }
  return { hit: Option.none(), shapes } satisfies Found as Found
})

const digests = (shape: Shape, input: Input) => {
  const all: ReadonlyArray<{ readonly pointer: string; readonly read: string; readonly seen: Json }> = leaves(
    shape,
    input.document
  )
  const kept = all.length <= maximumLeaves ? all : [
    ...all.slice(0, maximumLeaves - 1),
    { pointer: "", read: "rest", seen: all.slice(maximumLeaves - 1).map(({ pointer, seen }) => [pointer, seen]) }
  ]
  return Effect.forEach(kept, ({ pointer, read, seen }) =>
    Effect.map(
      deriveKey({ domain: "smithers/observed/leaf", version: 1, read, seen: JSON.stringify(seen) }),
      (digest) => [pointer, read, digest] as const
    ))
}

export interface Recording {
  readonly family: string
  readonly input: Input
  readonly shape: Shape
  /** The shapes {@link find} saw, so a known one is not appended again. */
  readonly known: ReadonlyArray<Shape>
  readonly result: Json
  readonly runId: string
}

/** Records a result, and its shape if new. Answers the result's key, or none when the family is full. */
export const record = Effect.fnUntraced(function*(recording: Recording) {
  const store = yield* CacheStore.CacheStore
  const { family, input, known, result, runId, shape } = recording
  const text = JSON.stringify(shape)
  const same = (other: Shape) => JSON.stringify(other) === text
  const isKnown = known.some(same)
  if (!isKnown && known.length >= maximumShapes) return Option.none<string>()
  const key = yield* resultKey(family, shape, input)
  const written = { createdAtMs: yield* Clock.currentTimeMillis, recordedRunId: runId, recordedEventSeq: 0 }
  // The result goes first: a crash before the slot leaves an entry nobody finds.
  yield* store.put({
    ...written,
    keyDigest: key,
    result,
    meta: { shape, leaves: yield* digests(shape, input) }
  })
  if (isKnown) return Option.some<string>(key)
  for (let index = known.length; index < maximumShapes; index++) {
    const slot = yield* slotKey(family, index)
    const outcome = yield* store.put({ ...written, keyDigest: slot, result: shape as Json, meta: {} })
    if (outcome._tag !== "Conflict") return Option.some<string>(key)
    const holder = Option.flatMap(yield* store.get(slot), (entry) => decodeShape(entry.result))
    if (Option.isSome(holder) && same(holder.value)) return Option.some<string>(key)
  }
  return Option.none<string>()
})

/**
 * Which reads of the result recorded under `key` come out differently in
 * `input`, as JSON Pointers. An empty list means none did, so the result still
 * stands for `input`; none means there is no such record. The empty pointer is
 * the payload itself, or a read past {@link maximumLeaves}.
 */
export const changedSince = Effect.fnUntraced(function*(key: string, input: Input) {
  const store = yield* CacheStore.CacheStore
  const meta = Option.flatMap(yield* store.get(key), (entry) => decodeMeta(entry.meta))
  if (Option.isNone(meta)) return Option.none<ReadonlyArray<string>>()
  const byRead = (all: ReadonlyArray<readonly [string, string, string]>) =>
    new Map(all.map(([pointer, read, digest]) => [`${read} ${pointer}`, { pointer, read, digest }]))
  const before = byRead(meta.value.leaves)
  const now = byRead(yield* digests(meta.value.shape, input))
  const changed = new Set<string>()
  const containers: Array<string> = []
  for (const [id, { pointer, read }] of [...before, ...now]) {
    if (before.get(id)?.digest === now.get(id)?.digest) continue
    changed.add(pointer)
    if (read !== "rest") containers.push(`${pointer}/`)
  }
  // A changed container is news; the members it lost or gained are not.
  return Option.some<ReadonlyArray<string>>(
    [...changed].filter((pointer) => !containers.some((container) => pointer.startsWith(container)))
  )
})
