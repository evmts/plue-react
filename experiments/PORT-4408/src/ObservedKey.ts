/**
 * The three keys behind an observed result. All of them come from
 * `@smthrs/keys`'s `deriveKey`, so all of them are ordinary `key1_` stored
 * keys: no new format, and nothing already stored is read differently.
 */

import * as BoundedJson from "@smthrs/canonical/BoundedJson"
import { deriveKey } from "@smthrs/keys"
import * as CacheStore from "@smthrs/step-cache/CacheStore"
import type * as Schema from "effect/Schema"
import { isContainer, member, project, type Shape } from "./Shape.ts"

const version = 1

/** Everything that can change a result and is not the payload. */
export type Family = Schema.JsonObject

export const familyKey = (family: Family) => deriveKey({ domain: "smithers/observed/family", version, family })

/** Where the `index`-th known shape of a family is stored. */
export const slotKey = (family: string, index: number) =>
  deriveKey({ domain: "smithers/observed/slot", version, family, index })

/**
 * Where a result is stored: the family, what its body read, and what it saw there.
 *
 * The three parts go in as JSON text, which is unambiguous because every
 * document here is {@link ordered}. As nested values they would cost about 50
 * microseconds an object: `canonicalize` probes each object it has not met
 * before for thirteen kinds of built-in, by catching what each probe throws.
 */
export const resultKey = (family: string, shape: Shape, input: Input) =>
  deriveKey({
    domain: "smithers/observed/result",
    version,
    family,
    shape: JSON.stringify(shape),
    pinned: JSON.stringify(input.pinned),
    seen: JSON.stringify(project(shape, input.document))
  })

export interface Input {
  /** The payload as {@link ordered} plain JSON. */
  readonly document: BoundedJson.Json
  /** Key material whether or not the body reads it. */
  readonly pinned: BoundedJson.Json
}

export interface InputOptions {
  /** The step's declared idempotency key for this payload. */
  readonly declared?: unknown
  /** Top-level scalars that count only when the body reads them. */
  readonly traced?: ReadonlyArray<string> | undefined
}

const limits = {
  maxBytes: CacheStore.maximumJsonBytes,
  maxDepth: CacheStore.maximumJsonDepth,
  maxMembers: CacheStore.maximumJsonMembers,
  maxNodes: CacheStore.maximumJsonNodes
}

/** The same document for every payload with the same canonical JSON: sorted names, no `-0`. */
const ordered = (value: BoundedJson.Json): BoundedJson.Json =>
  !isContainer(value)
    ? Object.is(value, -0) ? 0 : value
    : Array.isArray(value)
    ? value.map(ordered)
    : Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered(member(value, key)!)]))

const read = (value: unknown): BoundedJson.Json | undefined => {
  const admitted = BoundedJson.admit(value, limits)
  return admitted.ok ? ordered(admitted.value) : undefined
}

const same = (left: BoundedJson.Json, right: BoundedJson.Json) => JSON.stringify(left) === JSON.stringify(right)

const parsed = (declared: unknown): unknown => {
  if (typeof declared !== "string") return declared
  try {
    return JSON.parse(declared)
  } catch {
    return declared
  }
}

const isRecord = (value: BoundedJson.Json): value is { readonly [key: string]: BoundedJson.Json } =>
  isContainer(value) && !Array.isArray(value)

/**
 * Takes a payload apart for keying, or answers `undefined` when it is not plain
 * bounded JSON (a `Date`, a class instance, an `undefined` member) and its reads
 * cannot be recorded faithfully.
 *
 * Two things stay key material though no body reads them:
 *
 * - Top-level scalars. `attempt`, `round` and `phase` members exist to make a
 *   step run again. Only the names in `traced` give that up.
 * - Whatever the declared key says that the payload does not, such as a prompt
 *   version. The author put it there because it changes the answer.
 */
export const inputOf = (payload: unknown, { declared, traced = [] }: InputOptions = {}): Input | undefined => {
  const document = read(payload)
  const key = declared === undefined ? document : read(parsed(declared))
  if (document === undefined || key === undefined) return undefined
  const beyond = same(key, document)
    ? []
    : !isRecord(key) || !isRecord(document)
    ? [key]
    : Object.entries(key).filter(([name, value]) => {
      const own = member(document, name)
      return own === undefined || !same(own, value)
    })
  const scalars = isRecord(document)
    ? Object.entries(document).filter(([name, value]) => !isContainer(value) && !traced.includes(name))
    : isContainer(document)
    ? []
    : [document]
  return { document, pinned: [scalars, beyond] }
}
