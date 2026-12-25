// Git's objects: unpacking a pack into them, naming them, and reading trees. Naming uses the platform's SHA-1, because
// that is what a git object id is; nothing here is a cryptographic primitive of its own.
import { inflateAt, InflateError } from "./inflate.ts"
import { SnapshotError } from "./protocol.ts"

export type ObjectType = "commit" | "tree" | "blob" | "tag"

export interface GitObject {
  readonly type: ObjectType
  readonly data: Uint8Array
}

export type ObjectStore = ReadonlyMap<string, GitObject>

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { ignoreBOM: true })
const TYPES: Readonly<Record<number, ObjectType>> = { 1: "commit", 2: "tree", 3: "blob", 4: "tag" }

const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"))
const hexOf = (bytes: Uint8Array, start = 0): string => {
  let text = ""
  for (let i = start; i < start + 20; i++) text += HEX[bytes[i]!]
  return text
}

const sha1 = async (bytes: Uint8Array): Promise<string> =>
  hexOf(new Uint8Array(await crypto.subtle.digest("SHA-1", bytes as Uint8Array<ArrayBuffer>)))

/** The id git gives this object. */
export const objectId = (object: GitObject): Promise<string> => {
  const header = encoder.encode(`${object.type} ${object.data.length}\0`)
  const whole = new Uint8Array(header.length + object.data.length)
  whole.set(header)
  whole.set(object.data, header.length)
  return sha1(whole)
}

const corrupt = (why: string): never => {
  throw new SnapshotError("corrupt", why)
}

/** Rebuilds a file from its base and git's copy/insert instructions. */
export const applyDelta = (base: Uint8Array, delta: Uint8Array, maxBytes: number): Uint8Array => {
  let at = 0
  const varint = (): number => {
    let value = 0
    let scale = 1
    for (;;) {
      if (at >= delta.length || scale > 2 ** 42) return corrupt("bad delta size")
      const byte = delta[at++]!
      value += (byte & 127) * scale
      scale *= 128
      if (byte < 128) return value
    }
  }
  if (varint() !== base.length) corrupt("delta for another base")
  const size = varint()
  if (size > maxBytes) throw new SnapshotError("too_large", "an object is over its limit")
  const out = new Uint8Array(size)
  let filled = 0
  while (at < delta.length) {
    const op = delta[at++]!
    if (op === 0) corrupt("bad delta instruction")
    if (op < 128) {
      if (at + op > delta.length || filled + op > size) corrupt("delta insert out of range")
      out.set(delta.subarray(at, at + op), filled)
      at += op
      filled += op
      continue
    }
    let offset = 0
    let length = 0
    for (let i = 0; i < 4; i++) if (op & (1 << i)) offset += (delta[at++] ?? 0) * 2 ** (8 * i)
    for (let i = 0; i < 3; i++) if (op & (16 << i)) length += (delta[at++] ?? 0) * 2 ** (8 * i)
    if (length === 0) length = 65536
    if (offset + length > base.length || filled + length > size) corrupt("delta copy out of range")
    out.set(base.subarray(offset, offset + length), filled)
    filled += length
  }
  if (filled !== size) corrupt("delta shorter than declared")
  return out
}

interface Entry {
  readonly type: ObjectType | undefined
  readonly data: Uint8Array
  /** An earlier entry's index, or an object id the pack may not contain. */
  readonly base: number | string | undefined
}

export interface UnpackLimits {
  readonly maxObjects: number
  readonly maxObjectBytes: number
  readonly maxTotalBytes: number
}

/**
 * Every object of `pack` by id. A thin pack's deltas may name bases in `known`. The pack's own checksum is verified,
 * and so is each id, since ids are computed here and never read from the server.
 */
export const unpack = async (
  pack: Uint8Array,
  known: ObjectStore,
  limits: UnpackLimits
): Promise<Map<string, GitObject>> => {
  if (pack.length < 32 || decoder.decode(pack.subarray(0, 4)) !== "PACK") corrupt("not a pack")
  const view = new DataView(pack.buffer, pack.byteOffset, pack.byteLength)
  if (view.getUint32(4) !== 2) corrupt("unknown pack version")
  const count = view.getUint32(8)
  if (count > limits.maxObjects) throw new SnapshotError("too_large", "too many objects")
  const body = pack.subarray(0, pack.length - 20)
  if (await sha1(body) !== hexOf(pack, pack.length - 20)) corrupt("pack checksum")

  const entries: Array<Entry> = []
  const indexOf = new Map<number, number>()
  let total = 0
  let at = 12
  const next = (): number => at < body.length ? body[at++]! : corrupt("pack ends early")
  for (let i = 0; i < count; i++) {
    const start = at
    let byte = next()
    const kind = (byte >> 4) & 7
    let size = byte & 15
    for (let scale = 16; byte >= 128; scale *= 128) {
      if (scale > 2 ** 42) corrupt("bad object size")
      byte = next()
      size += (byte & 127) * scale
    }
    if (size > limits.maxObjectBytes) throw new SnapshotError("too_large", "an object is over its limit")
    total += size
    if (total > limits.maxTotalBytes) throw new SnapshotError("too_large", "the repository is over its limit")
    let base: number | string | undefined
    if (kind === 6) {
      byte = next()
      let distance = byte & 127
      while (byte >= 128) {
        byte = next()
        distance = (distance + 1) * 128 + (byte & 127)
      }
      base = indexOf.get(start - distance) ?? corrupt("delta base is not an entry")
    } else if (kind === 7) {
      if (at + 20 > body.length) corrupt("pack ends early")
      base = hexOf(body, at)
      at += 20
    } else if (TYPES[kind] === undefined) corrupt("unknown object type")
    try {
      const { end, output } = inflateAt(body, at, size)
      at = end
      entries.push({ type: TYPES[kind], data: output, base })
    } catch (error) {
      if (error instanceof InflateError) corrupt(`inflate: ${error.message}`)
      throw error
    }
    indexOf.set(start, i)
  }
  if (at !== body.length) corrupt("bytes after the last object")

  const objects = new Map<string, GitObject>()
  const done: Array<GitObject | undefined> = new Array(count)
  let waiting: Array<number> = entries.map((_, i) => i)
  while (waiting.length > 0) {
    const blocked: Array<number> = []
    const ready: Array<GitObject> = []
    for (const i of waiting) {
      const entry = entries[i]!
      if (entry.base === undefined) {
        ready.push(done[i] = { type: entry.type!, data: entry.data })
        continue
      }
      const base = typeof entry.base === "number"
        ? done[entry.base]
        : objects.get(entry.base) ?? known.get(entry.base)
      if (base === undefined) {
        blocked.push(i)
        continue
      }
      const data = applyDelta(base.data, entry.data, limits.maxObjectBytes)
      total += data.length
      if (total > limits.maxTotalBytes) throw new SnapshotError("too_large", "the repository is over its limit")
      ready.push(done[i] = { type: base.type, data })
    }
    if (ready.length === 0) corrupt("a delta's base is missing")
    const ids = await Promise.all(ready.map(objectId))
    ids.forEach((id, i) => objects.set(id, ready[i]!))
    waiting = blocked
  }
  return objects
}

export interface TreeEntry {
  readonly mode: string
  readonly name: string
  readonly id: string
}

export const readTree = (data: Uint8Array): Array<TreeEntry> => {
  const entries: Array<TreeEntry> = []
  for (let at = 0; at < data.length;) {
    const end = data.indexOf(0, at)
    if (end < 0 || end + 21 > data.length) corrupt("bad tree")
    const text = decoder.decode(data.subarray(at, end))
    const space = text.indexOf(" ")
    const name = text.slice(space + 1)
    if (space < 1 || name === "" || name === "." || name === ".." || name.includes("/")) corrupt("bad tree entry")
    entries.push({ mode: text.slice(0, space), name, id: hexOf(data, end + 1) })
    at = end + 21
  }
  return entries
}

export const treeOf = (commit: GitObject | undefined): string => {
  const match = commit?.type === "commit" ? /^tree ([0-9a-f]{40})\n/.exec(decoder.decode(commit.data)) : null
  return match === null ? corrupt("the commit is missing") : match[1]!
}
