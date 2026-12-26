/**
 * Git's object format on disk: a private bare repository this host writes, and any other repository it only reads.
 *
 * Objects are written as ordinary packs (one per snapshot, never a delta) with a version 2 index, so every Git tool
 * can open the store. Reading understands loose objects, packs with both delta kinds, and alternates, because the
 * user's own repository, read for `@-`, contains all of them.
 *
 * Tree bodies come from the package's own `Repository.encodeTree`; hashing, CRC and DEFLATE come from the host runtime.
 */
import { Repository } from "@smthrs/jj"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join, resolve } from "node:path"
import { crc32, deflateSync, inflateSync } from "node:zlib"

export type Kind = "commit" | "tree" | "blob" | "tag"
export interface GitObject {
  readonly kind: Kind
  readonly body: Buffer
}

const KINDS: ReadonlyArray<Kind | undefined> = [undefined, "commit", "tree", "blob", "tag"]
const OID = /^[0-9a-f]{40}$/

export const objectId = (kind: Kind, body: Uint8Array): string =>
  createHash("sha1").update(`${kind} ${body.length}\0`).update(body).digest("hex")

const errno = (cause: unknown): string | undefined => (cause as NodeJS.ErrnoException | undefined)?.code
const readIfPresent = (path: string): Buffer | undefined => {
  try {
    return fs.readFileSync(path)
  } catch (cause) {
    if (errno(cause) === "ENOENT" || errno(cause) === "ENOTDIR") return undefined
    throw cause
  }
}

/** Flushes a directory entry; a platform that cannot open a directory has no such barrier to offer. */
export const syncDirectory = (path: string): void => {
  let fd: number
  try {
    fd = fs.openSync(path, "r")
  } catch {
    return
  }
  try {
    fs.fsyncSync(fd)
  } catch {
    // As above.
  } finally {
    fs.closeSync(fd)
  }
}

/** Writes `path` whole or not at all: a private temporary, flushed, then renamed over it. */
export const writeAtomic = (path: string, bytes: string | Uint8Array, durable = true): void => {
  const temporary = `${path}.${process.pid}.tmp`
  const fd = fs.openSync(temporary, "w", 0o600)
  try {
    fs.writeFileSync(fd, bytes)
    if (durable) fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(temporary, path)
}

const copyVarint = (delta: Buffer, start: number): readonly [number, number] => {
  let value = 0, scale = 1, at = start, byte: number
  do {
    byte = delta[at++]!
    value += (byte & 0x7f) * scale
    scale *= 128
  } while (byte & 0x80)
  return [value, at]
}

/** Rebuilds an object from its delta: copy ranges of the base, or insert literal bytes. */
export const applyDelta = (base: Buffer, delta: Buffer): Buffer => {
  const [baseSize, afterBase] = copyVarint(delta, 0)
  const [size, start] = copyVarint(delta, afterBase)
  if (baseSize !== base.length) throw new Error("a delta names a base of another size")
  const out = Buffer.allocUnsafe(size)
  let at = start, written = 0
  while (at < delta.length) {
    const op = delta[at++]!
    if (op & 0x80) {
      let offset = 0, length = 0
      for (let i = 0; i < 4; i++) if (op & (1 << i)) offset += delta[at++]! * 2 ** (8 * i)
      for (let i = 0; i < 3; i++) if (op & (0x10 << i)) length += delta[at++]! * 2 ** (8 * i)
      if (length === 0) length = 0x10000
      if (offset + length > base.length || written + length > size) throw new Error("a delta copies outside its base")
      base.copy(out, written, offset, offset + length)
      written += length
    } else {
      if (op === 0 || at + op > delta.length || written + op > size) throw new Error("a delta is malformed")
      delta.copy(out, written, at, at + op)
      at += op
      written += op
    }
  }
  if (written !== size) throw new Error("a delta is truncated")
  return out
}

const listIfPresent = (directory: string): Array<string> => {
  try {
    return fs.readdirSync(directory)
  } catch {
    return []
  }
}

/** One pack and its version 2 index, looked up by binary search so opening a store parses nothing. */
class Pack {
  readonly path: string
  readonly count: number
  private readonly index: Buffer
  private fd: number | undefined
  private length = 0

  constructor(indexPath: string) {
    this.path = indexPath.replace(/\.idx$/, ".pack")
    this.index = fs.readFileSync(indexPath)
    if (this.index.readUInt32BE(0) !== 0xff744f63 || this.index.readUInt32BE(4) !== 2) {
      throw new Error(`${indexPath} is not a version 2 pack index`)
    }
    this.count = this.index.readUInt32BE(8 + 255 * 4)
  }

  oidAt(at: number): string {
    return this.index.toString("hex", 1032 + at * 20, 1052 + at * 20)
  }

  /** Where `oid` is in the index, or would be. */
  seek(oid: Buffer): number {
    const first = oid[0]!
    let low = first === 0 ? 0 : this.index.readUInt32BE(8 + (first - 1) * 4)
    let high = this.index.readUInt32BE(8 + first * 4)
    while (low < high) {
      const middle = (low + high) >>> 1
      const order = this.index.compare(oid, 0, 20, 1032 + middle * 20, 1052 + middle * 20)
      if (order >= 0) high = middle
      else low = middle + 1
    }
    return low
  }

  /** The offset of the object `oid` names, or `undefined`. */
  find(oid: Buffer): number | undefined {
    const at = this.seek(oid)
    const found = at < this.count && this.index.compare(oid, 0, 20, 1032 + at * 20, 1052 + at * 20) === 0
    return found ? this.offsetAt(at) : undefined
  }

  offsetAt(at: number): number {
    const offsets = 1032 + this.count * 24
    const offset = this.index.readUInt32BE(offsets + at * 4)
    if (offset < 0x80000000) return offset
    return Number(this.index.readBigUInt64BE(offsets + this.count * 4 + (offset - 0x80000000) * 8))
  }

  bytes(offset: number, length: number): Buffer {
    if (this.fd === undefined) {
      this.fd = fs.openSync(this.path, "r")
      this.length = fs.fstatSync(this.fd).size
    }
    const buffer = Buffer.allocUnsafe(Math.max(0, Math.min(length, this.length - offset)))
    let read = 0
    while (read < buffer.length) {
      const count = fs.readSync(this.fd, buffer, read, buffer.length - read, offset + read)
      if (count === 0) throw new Error(`${this.path} ends inside an object`)
      read += count
    }
    return buffer
  }

  /** An entry's type, inflated size, and where its payload starts. */
  header(offset: number): { readonly type: number; readonly size: number; readonly at: number; readonly head: Buffer } {
    const head = this.bytes(offset, 64)
    let byte = head[0]!, at = 1, scale = 16
    const type = (byte >> 4) & 7
    let size = byte & 15
    while (byte & 0x80) {
      byte = head[at++]!
      size += (byte & 0x7f) * scale
      scale *= 128
    }
    return { type, size, at, head }
  }

  inflate(offset: number, size: number): Buffer {
    // A DEFLATE stream is never longer than this for `size` bytes; bytes past its end belong to the next entry.
    const out = inflateSync(this.bytes(offset, size + (size >>> 10) + 128))
    if (out.length !== size) throw new Error(`${this.path} holds an object of the wrong size`)
    return out
  }

  close(): void {
    if (this.fd !== undefined) fs.closeSync(this.fd)
    this.fd = undefined
  }
}

/** A repository's `objects` directory, read only, with its alternates. */
export class ObjectReader {
  readonly directory: string
  private packs: Map<string, Pack> | undefined
  private alternates: ReadonlyArray<ObjectReader> | undefined
  private readonly depth: number

  constructor(directory: string, depth = 0) {
    this.directory = directory
    this.depth = depth
  }

  protected opened(): Map<string, Pack> {
    if (this.packs === undefined) this.packs = new Map()
    return this.packs
  }

  /** Picks up packs written since the last look; answers whether there were any. */
  refresh(): boolean {
    const packs = this.opened()
    const names = listIfPresent(join(this.directory, "pack")).filter((name) => name.endsWith(".idx"))
    let changed = false
    for (const [name, pack] of packs) {
      if (names.includes(name)) continue
      pack.close()
      packs.delete(name)
      changed = true
    }
    for (const name of names) {
      if (packs.has(name)) continue
      packs.set(name, new Pack(join(this.directory, "pack", name)))
      changed = true
    }
    return changed
  }

  private others(): ReadonlyArray<ObjectReader> {
    if (this.alternates === undefined) {
      const listed = readIfPresent(join(this.directory, "info", "alternates"))?.toString("utf8") ?? ""
      this.alternates = this.depth > 4 ? [] : listed.split("\n").filter((line) => line !== "" && !line.startsWith("#"))
        .map((line) => new ObjectReader(resolve(this.directory, line), this.depth + 1))
    }
    return this.alternates
  }

  /** Whether this directory itself, alternates excluded, holds a packed object. */
  hasPacked(oid: string): boolean {
    if (this.packs === undefined) this.refresh()
    const key = Buffer.from(oid, "hex")
    for (const pack of this.opened().values()) if (pack.find(key) !== undefined) return true
    return false
  }

  private packed(oid: string): GitObject | undefined {
    const key = Buffer.from(oid, "hex")
    for (const pack of this.opened().values()) {
      const offset = pack.find(key)
      if (offset !== undefined) return this.entry(pack, offset)
    }
    return undefined
  }

  private entry(pack: Pack, start: number): GitObject {
    const deltas: Array<Buffer> = []
    let offset = start, base: GitObject | undefined
    while (base === undefined) {
      const { at, head, size, type } = pack.header(offset)
      const kind = KINDS[type]
      if (kind !== undefined) {
        base = { kind, body: pack.inflate(offset + at, size) }
      } else if (type === 6) {
        let cursor = at, byte = head[cursor++]!, distance = byte & 0x7f
        while (byte & 0x80) {
          byte = head[cursor++]!
          distance = (distance + 1) * 128 + (byte & 0x7f)
        }
        deltas.push(pack.inflate(offset + cursor, size))
        offset -= distance
      } else if (type === 7) {
        deltas.push(pack.inflate(offset + at + 20, size))
        base = this.read(head.toString("hex", at, at + 20))
        if (base === undefined) throw new Error(`${pack.path} needs a base object the repository lacks`)
      } else {
        throw new Error(`${pack.path} holds an entry of unknown type ${type}`)
      }
    }
    return { kind: base.kind, body: deltas.reduceRight((body, delta) => applyDelta(body, delta), base.body) }
  }

  read(oid: string): GitObject | undefined {
    if (!OID.test(oid)) return undefined
    if (this.packs === undefined) this.refresh()
    const found = this.packed(oid)
    if (found !== undefined) return found
    const loose = readIfPresent(join(this.directory, oid.slice(0, 2), oid.slice(2)))
    if (loose !== undefined) {
      const raw = inflateSync(loose)
      const end = raw.indexOf(0)
      return { kind: raw.toString("latin1", 0, raw.indexOf(32)) as Kind, body: raw.subarray(end + 1) }
    }
    if (this.refresh()) {
      const late = this.packed(oid)
      if (late !== undefined) return late
    }
    for (const other of this.others()) {
      const elsewhere = other.read(oid)
      if (elsewhere !== undefined) return elsewhere
    }
    return undefined
  }

  /** Every object, here and in the alternates, whose id starts with `prefix`; one may be named twice. */
  *starting(prefix: string): Generator<string> {
    if (this.packs === undefined) this.refresh()
    const key = Buffer.from(prefix.padEnd(40, "0"), "hex")
    for (const pack of this.opened().values()) {
      for (let at = pack.seek(key); at < pack.count && pack.oidAt(at).startsWith(prefix); at++) yield pack.oidAt(at)
    }
    for (const folder of listIfPresent(this.directory)) {
      if (folder.length !== 2 || !folder.startsWith(prefix.slice(0, 2))) continue
      for (const name of listIfPresent(join(this.directory, folder))) {
        if (OID.test(folder + name) && (folder + name).startsWith(prefix)) yield folder + name
      }
    }
    for (const other of this.others()) yield* other.starting(prefix)
  }

  close(): void {
    for (const pack of this.packs?.values() ?? []) pack.close()
    this.packs = undefined
    for (const other of this.alternates ?? []) other.close()
    this.alternates = undefined
  }
}

const packHeader = (count: number): Buffer => {
  const header = Buffer.from("PACK\0\0\0\x02\0\0\0\0", "latin1")
  header.writeUInt32BE(count, 8)
  return header
}

/** Bytes of pack body held in memory before they are spilled to the temporary file. */
const SPILL = 4 * 1024 * 1024
/** How many packs a store may collect before the small ones are folded into one. */
export const PACK_LIMIT = 48
const SMALL_PACK = 32 * 1024 * 1024

/** The private store: a reader that can also publish one pack at a time. */
export class ObjectStore extends ObjectReader {
  private pending = new Map<string, { readonly crc: number; readonly offset: number }>()
  private bodies = new Map<string, GitObject>()
  private chunks: Array<Buffer> = []
  private held = 0
  private size = 12
  private spill: { readonly fd: number; readonly path: string } | undefined

  /** Adds an object to the pack being written, unless the store already holds it. */
  add(kind: Kind, body: Buffer, known?: string): string {
    const oid = known ?? objectId(kind, body)
    if (this.pending.has(oid) || this.hasPacked(oid)) return oid
    const header: Array<number> = []
    let rest = Math.floor(body.length / 16)
    header.push((KINDS.indexOf(kind) << 4) | (body.length % 16) | (rest > 0 ? 0x80 : 0))
    while (rest > 0) {
      header.push((rest % 128) | (rest >= 128 ? 0x80 : 0))
      rest = Math.floor(rest / 128)
    }
    this.append(oid, Buffer.concat([Buffer.from(header), deflateSync(body, { level: 1 })]))
    // Trees and commits are read back within the operation that writes them.
    if (kind !== "blob") this.bodies.set(oid, { kind, body })
    return oid
  }

  private append(oid: string, entry: Buffer): void {
    this.pending.set(oid, { crc: crc32(entry), offset: this.size })
    this.chunks.push(entry)
    this.size += entry.length
    this.held += entry.length
    if (this.held >= SPILL) this.flushChunks()
  }

  private flushChunks(): void {
    if (this.spill === undefined) {
      const path = join(this.directory, "pack", `tmp-${process.pid}.pack`)
      fs.mkdirSync(join(this.directory, "pack"), { recursive: true, mode: 0o700 })
      const fd = fs.openSync(path, "w+", 0o600)
      fs.writeSync(fd, packHeader(0), 0, 12, 0)
      this.spill = { fd, path }
    }
    const bytes = Buffer.concat(this.chunks)
    for (let written = 0; written < bytes.length;) {
      written += fs.writeSync(
        this.spill.fd,
        bytes,
        written,
        bytes.length - written,
        this.size - bytes.length + written
      )
    }
    this.chunks = []
    this.held = 0
  }

  override read(oid: string): GitObject | undefined {
    return this.bodies.get(oid) ?? super.read(oid)
  }

  /** Drops whatever was added since the last {@link commit}. */
  abandon(): void {
    if (this.spill !== undefined) {
      fs.closeSync(this.spill.fd)
      fs.unlinkSync(this.spill.path)
    }
    this.spill = undefined
    this.pending = new Map()
    this.bodies = new Map()
    this.chunks = []
    this.held = 0
    this.size = 12
  }

  /**
   * Publishes the pack: flushed, then named, then its index the same way. A reader finds a pack only through its
   * index, so a host that dies at any point here leaves either the whole pack or an ignored temporary.
   */
  commit(): void {
    if (this.pending.size === 0) return
    this.flushChunks()
    const { fd, path } = this.spill!
    fs.writeSync(fd, packHeader(this.pending.size), 0, 12, 0)
    const sum = createHash("sha1")
    const window = Buffer.allocUnsafe(Math.min(this.size, 1 << 20))
    for (let at = 0; at < this.size;) {
      const count = fs.readSync(fd, window, 0, Math.min(window.length, this.size - at), at)
      sum.update(window.subarray(0, count))
      at += count
    }
    const trailer = sum.digest()
    fs.writeSync(fd, trailer, 0, 20, this.size)
    fs.fsyncSync(fd)
    const base = join(this.directory, "pack", `pack-${trailer.toString("hex")}`)
    fs.closeSync(fd)
    fs.renameSync(path, `${base}.pack`)
    this.spill = undefined
    writeAtomic(`${base}.idx`, this.encodeIndex(trailer))
    syncDirectory(join(this.directory, "pack"))
    this.abandon()
    this.refresh()
  }

  private encodeIndex(trailer: Buffer): Buffer {
    const entries = [...this.pending].sort(([a], [b]) => (a < b ? -1 : 1))
    const large = entries.filter(([, entry]) => entry.offset >= 0x80000000)
    const index = Buffer.alloc(1032 + entries.length * 28 + large.length * 8 + 40)
    index.writeUInt32BE(0xff744f63, 0)
    index.writeUInt32BE(2, 4)
    const buckets = new Uint32Array(256)
    entries.forEach(([oid, { crc, offset }], at) => {
      buckets[Number.parseInt(oid.slice(0, 2), 16)]!++
      index.write(oid, 1032 + at * 20, 20, "hex")
      index.writeUInt32BE(crc, 1032 + entries.length * 20 + at * 4)
      const position = offset < 0x80000000 ? offset : 0x80000000 + large.findIndex(([name]) => name === oid)
      index.writeUInt32BE(position, 1032 + entries.length * 24 + at * 4)
    })
    large.forEach(([, { offset }], at) => index.writeBigUInt64BE(BigInt(offset), 1032 + entries.length * 28 + at * 8))
    let total = 0
    buckets.forEach((count, bucket) => index.writeUInt32BE(total += count, 8 + bucket * 4))
    trailer.copy(index, index.length - 40)
    createHash("sha1").update(index.subarray(0, index.length - 20)).digest().copy(index, index.length - 20)
    return index
  }

  /**
   * Folds the small packs into one when there are more than {@link PACK_LIMIT}, so a store with thousands of
   * snapshots stays a handful of files. The old packs go only after the new one is published.
   */
  consolidate(): void {
    if (this.opened().size <= PACK_LIMIT) return
    const small = [...this.opened()].filter(([, pack]) => fs.statSync(pack.path).size < SMALL_PACK)
    if (small.length <= PACK_LIMIT) return
    for (const [, pack] of small) {
      const offsets = Array.from({ length: pack.count }, (_, at) => ({ at, offset: pack.offsetAt(at) }))
        .sort((a, b) => a.offset - b.offset)
      const end = fs.statSync(pack.path).size - 20
      offsets.forEach(({ at, offset }, position) => {
        const oid = pack.oidAt(at)
        // This store writes no deltas, so an entry's bytes mean the same in any pack.
        if (!this.pending.has(oid)) {
          this.append(oid, pack.bytes(offset, (offsets[position + 1]?.offset ?? end) - offset))
        }
      })
    }
    this.commit()
    for (const [name, pack] of small) {
      pack.close()
      fs.unlinkSync(join(this.directory, "pack", name))
      fs.unlinkSync(pack.path)
    }
    this.refresh()
  }
}

/** A path's content in a tree, flattened: the mode and the object. */
export interface FileEntry {
  readonly mode: Repository.Mode
  readonly oid: string
}
export type Files = ReadonlyMap<string, FileEntry>

export const parseTree = (body: Buffer): Array<Repository.TreeEntry> => {
  const entries: Array<Repository.TreeEntry> = []
  for (let at = 0; at < body.length;) {
    const space = body.indexOf(32, at), end = body.indexOf(0, space)
    const mode = body.toString("latin1", at, space), name = body.toString("utf8", space + 1, end)
    // Git refuses to check these out too: they would put a file outside the tree or into the repository itself.
    if (/^(?:\.{0,2}|\.git|\.jj)$|\//i.test(name)) throw new Error(`a tree has an entry named ${JSON.stringify(name)}`)
    entries.push({
      name,
      // Old Git wrote group-writable files as 100664; every reader takes that as an ordinary file.
      mode: (mode === "40000" ? "040000" : mode === "100664" ? "100644" : mode) as Repository.Mode,
      oid: body.toString("hex", end + 1, end + 21)
    })
    at = end + 21
  }
  return entries
}

/** Every file under a tree, by its path from the root. */
export const flatten = (reader: ObjectReader, tree: string): Map<string, FileEntry> => {
  const files = new Map<string, FileEntry>()
  const pending: Array<readonly [string, string]> = [["", tree]]
  while (pending.length > 0) {
    const [prefix, oid] = pending.pop()!
    if (oid === Repository.EMPTY_TREE) continue
    const object = reader.read(oid)
    if (object?.kind !== "tree") throw new Error(`the repository lacks tree ${oid}`)
    for (const { mode, name, oid: child } of parseTree(object.body)) {
      if (mode === "040000") pending.push([`${prefix}${name}/`, child])
      else files.set(prefix + name, { mode, oid: child })
    }
  }
  return files
}

/** Writes the trees that hold `files` and answers the root's id. */
export const writeTrees = (store: ObjectStore, files: Files): string => {
  const directories = new Map<string, Array<Repository.TreeEntry>>([["", []]])
  const directory = (path: string): Array<Repository.TreeEntry> => {
    let entries = directories.get(path)
    if (entries === undefined) {
      directory(path.slice(0, Math.max(0, path.lastIndexOf("/"))))
      directories.set(path, entries = [])
    }
    return entries
  }
  for (const [path, { mode, oid }] of files) {
    const slash = path.lastIndexOf("/")
    directory(path.slice(0, Math.max(0, slash))).push({ name: path.slice(slash + 1), mode, oid })
  }
  let root = Repository.EMPTY_TREE
  // A directory is inserted after every ancestor, so the reverse order writes children first.
  for (const [path, entries] of [...directories].reverse()) {
    const oid = store.add("tree", Buffer.from(Repository.encodeTree(entries)))
    if (path === "") root = oid
    else {
      const slash = path.lastIndexOf("/")
      directories.get(path.slice(0, Math.max(0, slash)))!.push({ name: path.slice(slash + 1), mode: "040000", oid })
    }
  }
  return root
}
