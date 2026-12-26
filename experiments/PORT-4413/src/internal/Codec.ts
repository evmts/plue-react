/**
 * Byte formats of the plan history objects.
 *
 * Every object is immutable and named by the SHA-256 of its bytes, so two
 * plans that share a part share the stored object. The hash always comes from
 * the injected `Digest` service; nothing here implements one.
 *
 * - A **declaration** is what an author wrote for one node: no id, key or
 *   generation. Its references name other nodes by distance (`-3` is "three
 *   nodes earlier"), so inserting a step does not rewrite those after it.
 * - A **leaves** object lists a run of nodes: id, generation, declaration.
 * - A **keys** object lists what moves in that run when nobody edits it: step
 *   keys, which an upstream edit moves, and the identities of functions
 *   declared without `Node.capture`, which every new process moves.
 * - A **tree** lists the runs in plan order.
 * - An **envelope** names one recorded generation and its tree.
 */
import { canonicalize } from "@smthrs/canonical"
import type * as Plan from "@smthrs/plan/Plan"

const text = new TextEncoder()
const utf8 = new TextDecoder("utf-8", { fatal: true })

/** A 32-byte hash as a 32-character string, cheap to compare and to key a map. */
export type Token = string

export const tokenOf = (bytes: Uint8Array): Token => String.fromCharCode(...bytes)

export const bytesOf = (token: Token): Uint8Array => {
  const bytes = new Uint8Array(token.length)
  for (let index = 0; index < token.length; index++) bytes[index] = token.charCodeAt(index)
  return bytes
}

const hexDigits = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"))

export const hexOf = (token: Token): string => {
  let out = ""
  for (let index = 0; index < token.length; index++) out += hexDigits[token.charCodeAt(index)]!
  return out
}

export const tokenOfHex = (hex: string): Token => {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new TypeError("Expected 64 lowercase hexadecimal characters")
  let out = ""
  for (let index = 0; index < hex.length; index += 2) out += String.fromCharCode(parseInt(hex.slice(index, index + 2), 16))
  return out
}

const keyPrefix = "key1_"

export const keyToken = (key: string): Token => {
  if (!key.startsWith(keyPrefix)) throw new TypeError("Expected a version-one step key")
  return tokenOfHex(key.slice(keyPrefix.length))
}

export const keyOf = (token: Token): string => keyPrefix + hexOf(token)

/** Recursive, so quick on real payloads and out of stack somewhere past 7,000 levels. */
const shallow = (value: unknown): string => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value)
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("A plan cannot hold a non-finite number")
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    let out = "["
    for (let index = 0; index < value.length; index++) {
      if (index > 0) out += ","
      out += value[index] === undefined ? "null" : shallow(value[index])
    }
    return out + "]"
  }
  if (typeof value !== "object") throw new TypeError(`A plan cannot hold a ${typeof value}`)
  const record = value as Record<string, unknown>
  let out = "{"
  for (const key of Object.keys(record).sort()) {
    const member = record[key]
    if (member === undefined) continue
    if (out.length > 1) out += ","
    out += `${JSON.stringify(key)}:${shallow(member)}`
  }
  return out + "}"
}

/**
 * RFC 8785 text of plain JSON data.
 *
 * Callers pass only `JSON.parse` output or nodes of a compiler-verified plan,
 * which are frozen mirrors of plain JSON. A value JSON cannot hold is refused
 * rather than guessed at. Data nested too deeply for the stack goes to the
 * shipped serializer, whose text `test/Codec.test.ts` holds this to.
 */
export const canonical = (value: unknown): string => {
  try {
    return shallow(value)
  } catch (cause) {
    if (cause instanceof RangeError) return canonicalize(value)
    throw cause
  }
}

export const encodeText = (value: string): Uint8Array => text.encode(value)

/** Node ids resolved to positions, for references inside one plan. */
export type Ordinals = ReadonlyMap<string, number>

const mapReferences = <A, B>(node: Reference<A>, resolve: (from: A) => B): Reference<B> => ({
  ...node,
  material: {
    ...node.material,
    inputs: node.material.inputs.map((input) =>
      input._tag === "Literal" ? input : { ...input, from: resolve(input.from) }
    )
  },
  dependsOn: node.dependsOn.map(resolve),
  conflicts: node.conflicts.map((conflict) => ({ ...conflict, with: resolve(conflict.with) }))
})

type InputOf<A> =
  | Extract<Plan.PlanNode["material"]["inputs"][number], { readonly _tag: "Literal" }>
  | { readonly _tag: "Ref"; readonly from: A; readonly path: ReadonlyArray<string> }
  | { readonly _tag: "Pending"; readonly from: A }

/** A node's declaration, with references of type `A`. A verified node's effects are its material's. */
export interface Reference<A> {
  readonly kind: Plan.PlanNode["kind"]
  readonly material: Omit<Plan.PlanNode["material"], "inputs"> & { readonly inputs: ReadonlyArray<InputOf<A>> }
  readonly dependsOn: ReadonlyArray<A>
  readonly conflicts: ReadonlyArray<Omit<Plan.ConflictAnnotation, "with"> & { readonly with: A }>
  readonly strategy: Plan.PlanNode["strategy"]
  readonly runtime: Plan.PlanNode["runtime"]
  readonly priority: number
}

/** A node's declaration under ids. */
export type Declaration = Reference<string>

export const declarationOf = (node: Plan.PlanNode): Declaration => ({
  kind: node.kind,
  material: node.material,
  dependsOn: node.dependsOn,
  conflicts: node.conflicts,
  strategy: node.strategy,
  runtime: node.runtime,
  priority: node.priority
})

/** The part of a step's identity its author did not write. */
export interface Binding {
  readonly key: Token
  /** Digests taken out of the declaration, in the order a walk of its body meets them. */
  readonly identities: ReadonlyArray<string | null>
}

/** Whether a value identifies a function by a digest that lasts one process. */
const isOneProcess = (value: Record<string, unknown>): boolean =>
  value["_tag"] === "FunctionIdentity" && typeof value["resumeDigest"] === "string" &&
  (typeof value["digest"] === "string" || value["digest"] === null) &&
  typeof value["algorithm"] === "string" && value["algorithm"].startsWith("sha256-source-ephemeral/")

export const mapIdentities = (value: unknown, change: (digest: string | null) => string | null): unknown => {
  if (Array.isArray(value)) return value.map((member) => mapIdentities(member, change))
  if (typeof value !== "object" || value === null) return value
  const record = value as Record<string, unknown>
  return isOneProcess(record)
    ? { ...record, digest: change(record["digest"] as string | null) }
    : Object.fromEntries(Object.keys(record).sort().map((key) => [key, mapIdentities(record[key], change)]))
}

const withBody = <A>(declaration: Reference<A>, body: unknown): Reference<A> => ({
  ...declaration,
  material: { ...declaration.material, body: body as Plan.PlanNode["material"]["body"] }
})

export const encodeDeclaration = (declaration: Declaration, ordinal: number, ordinals: Ordinals) => {
  let identities: Array<string | null> = []
  let body: unknown = declaration.material.body
  try {
    body = mapIdentities(body, (digest) => (identities.push(digest), null))
  } catch (cause) {
    // A body too deep to walk keeps its identities where they are.
    if (!(cause instanceof RangeError)) throw cause
    identities = []
  }
  const relative = mapReferences(identities.length === 0 ? declaration : withBody(declaration, body), (from) => {
    const target = ordinals.get(from)
    if (target === undefined) throw new TypeError(`Plan node reference ${from} names no node`)
    return target - ordinal
  })
  return { bytes: text.encode(canonical(relative)), identities }
}

/** The distances a stored declaration refers across, so a reader can fetch just those ids. */
export const decodeDeclaration = (bytes: Uint8Array): Reference<number> =>
  JSON.parse(utf8.decode(bytes)) as Reference<number>

export const references = (declaration: Reference<number>): ReadonlyArray<number> => [
  ...declaration.material.inputs.flatMap((input) => input._tag === "Literal" ? [] : [input.from]),
  ...declaration.dependsOn,
  ...declaration.conflicts.map((conflict) => conflict.with)
]

export const resolveDeclaration = (
  declaration: Reference<number>,
  identities: Binding["identities"],
  ordinal: number,
  idAt: (ordinal: number) => string
): Declaration => {
  const resolved = mapReferences(declaration, (distance) => idAt(ordinal + distance))
  if (identities.length === 0) return resolved
  let next = 0
  const body = mapIdentities(resolved.material.body, () => identities[next++]!)
  if (next !== identities.length) throw new TypeError("Declaration does not match its identities")
  return withBody(resolved, body)
}

export const renameReferences = (declaration: Declaration, rename: (id: string) => string): Declaration =>
  mapReferences(declaration, rename)

/** One node as the history lists it. */
export interface Leaf {
  readonly id: string
  readonly generation: number
  readonly declaration: Token
}

const tag = (name: string, length: number) => {
  const bytes = new Uint8Array(length)
  bytes.set(text.encode(name))
  return { bytes, view: new DataView(bytes.buffer) }
}

const open = (name: string, bytes: Uint8Array, minimum: number): DataView => {
  if (bytes.length < minimum || utf8.decode(bytes.subarray(0, 4)) !== name) {
    throw new TypeError(`Expected a ${name} object`)
  }
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

const exactly = (bytes: Uint8Array, length: number): void => {
  if (bytes.length !== length) throw new TypeError(`Expected ${length} bytes, received ${bytes.length}`)
}

export const encodeLeaves = (leaves: ReadonlyArray<Leaf>): Uint8Array => {
  const ids = text.encode(JSON.stringify(leaves.map((leaf) => leaf.id)))
  const { bytes, view } = tag("PHL1", 12 + ids.length + leaves.length * 36)
  view.setUint32(4, leaves.length)
  view.setUint32(8, ids.length)
  bytes.set(ids, 12)
  let offset = 12 + ids.length
  for (const leaf of leaves) {
    view.setUint32(offset, leaf.generation)
    bytes.set(bytesOf(leaf.declaration), offset + 4)
    offset += 36
  }
  return bytes
}

export const decodeLeaves = (bytes: Uint8Array): ReadonlyArray<Leaf> => {
  const view = open("PHL1", bytes, 12)
  const count = view.getUint32(4)
  const start = 12 + view.getUint32(8)
  exactly(bytes, start + count * 36)
  const ids = JSON.parse(utf8.decode(bytes.subarray(12, start))) as ReadonlyArray<string>
  if (ids.length !== count) throw new TypeError("Leaf count does not match its ids")
  return ids.map((id, index) => {
    const offset = start + index * 36
    return {
      id,
      generation: view.getUint32(offset),
      declaration: tokenOf(bytes.subarray(offset + 4, offset + 36))
    }
  })
}

export const encodeKeys = (bindings: ReadonlyArray<Binding>): Uint8Array => {
  const identities = Object.fromEntries(
    bindings.flatMap((binding, index) => binding.identities.length === 0 ? [] : [[index, binding.identities]])
  )
  const listed = text.encode(canonical(identities))
  const { bytes, view } = tag("PHK1", 8 + bindings.length * 32 + listed.length)
  view.setUint32(4, bindings.length)
  bindings.forEach((binding, index) => bytes.set(bytesOf(binding.key), 8 + index * 32))
  bytes.set(listed, 8 + bindings.length * 32)
  return bytes
}

export const decodeKeys = (bytes: Uint8Array): ReadonlyArray<Binding> => {
  const count = open("PHK1", bytes, 8).getUint32(4)
  const start = 8 + count * 32
  const identities = JSON.parse(utf8.decode(bytes.subarray(start))) as Record<string, Binding["identities"]>
  return Array.from({ length: count }, (_, index) => ({
    key: tokenOf(bytes.subarray(8 + index * 32, 40 + index * 32)),
    identities: identities[index] ?? []
  }))
}

/** A run of consecutive nodes. */
export interface Run {
  readonly count: number
  readonly leaves: Token
  readonly keys: Token
}

export const encodeTree = (runs: ReadonlyArray<Run>): Uint8Array => {
  const { bytes, view } = tag("PHT1", 4 + runs.length * 68)
  runs.forEach((run, index) => {
    const offset = 4 + index * 68
    view.setUint32(offset, run.count)
    bytes.set(bytesOf(run.leaves), offset + 4)
    bytes.set(bytesOf(run.keys), offset + 36)
  })
  return bytes
}

export const decodeTree = (bytes: Uint8Array): ReadonlyArray<Run> => {
  const view = open("PHT1", bytes, 4)
  if ((bytes.length - 4) % 68 !== 0) throw new TypeError("Tree object has a partial run")
  return Array.from({ length: (bytes.length - 4) / 68 }, (_, index) => {
    const offset = 4 + index * 68
    return {
      count: view.getUint32(offset),
      leaves: tokenOf(bytes.subarray(offset + 4, offset + 36)),
      keys: tokenOf(bytes.subarray(offset + 36, offset + 68))
    }
  })
}

/** How long runs get. A stored tree lists its own runs, so any policy reads any history. */
export interface RunLength {
  /** Mean length, a power of two up to 256. */
  readonly mean: number
  readonly maximum: number
}

/**
 * Whether a run ends after this node.
 *
 * The declaration's own hash decides, so an inserted or removed step disturbs
 * the runs around it and no others. The hash is already uniform, which keeps
 * the lengths even whatever the ids look like.
 */
export const endsRun = (declaration: Token, length: number, policy: RunLength): boolean =>
  length >= policy.maximum || (declaration.charCodeAt(0) & (policy.mean - 1)) === 0

/** What one recorded generation of a plan is. */
export interface Envelope {
  readonly version: "flows/plan-history/v1"
  readonly planId: string
  readonly flow: string
  readonly generation: number
  readonly baseDigest: string
  readonly digest: string
  readonly nodes: number
  readonly tree: string
}

export const encodeEnvelope = (envelope: Envelope): Uint8Array => text.encode(canonical(envelope))

export const decodeEnvelope = (bytes: Uint8Array): Envelope => {
  const envelope = JSON.parse(utf8.decode(bytes)) as Envelope
  if (envelope.version !== "flows/plan-history/v1") throw new TypeError("Unknown plan history version")
  return envelope
}
