/**
 * Where a declaration's records of reads are kept: each record in the cache's
 * content store, by the digest of its bytes, and the cache entry that is
 * looked up holds only each record's digest, its number of paths and its size.
 *
 * A record is written one line per path, sorted, after one line that holds
 * what the record says of the run as a whole, and compressed with gzip. It is
 * read back one line at a time from the compressed stream: the whole record
 * is never parsed as one value. A record whose bytes do not have its digest,
 * or whose lines are not the paths the entry counts, is no record: the step
 * runs again.
 *
 * @since 1.0.0
 */

import { createHash, randomBytes } from "node:crypto"
import * as NodeFs from "node:fs"
import * as Fs from "node:fs/promises"
import * as NodePath from "node:path"
import { pipeline as piped, Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import * as Zlib from "node:zlib"
import * as ObservedReads from "./ObservedReads.ts"
import { byCodeUnit } from "./Text.ts"

/**
 * One record in the content store, as the cache entry names it.
 *
 * @category models
 * @since 1.0.0
 */
export interface Reference {
  /** The SHA-256 of the compressed bytes, which is the record's name in the content store. */
  readonly digest: string
  /** The paths the record holds: reads, listed directories and files steps before it gave. */
  readonly paths: number
  /** The size of the compressed bytes. */
  readonly bytes: number
}

/**
 * Recorder proof attached to a sealed observed cache entry.
 *
 * @category models
 * @since 1.0.0
 */
export interface Proof {
  /** The recorder identity that produced the observed records (e.g. `smthrs-observe:<sha256>` or `strace`). */
  readonly recorder: string
  /** Explicit seal marker proving the entry came from a completed observed run. */
  readonly sealed: true
}

/**
 * The cache entry of a declaration's records.
 *
 * @category models
 * @since 1.0.0
 */
export interface Entry {
  readonly kind: "observed"
  readonly format: string
  readonly records: ReadonlyArray<Reference>
  readonly recorder?: string | undefined
  readonly sealed?: true | undefined
}

/**
 * Options for decoding observed record references from a cache entry.
 *
 * @category loading
 * @since 1.0.0
 */
export interface ReferenceOptions {
  /** When true, refuse entries that lack `{ recorder, sealed: true }` proof. */
  readonly requireSealed?: boolean | undefined
  /** When set alongside `requireSealed`, require the entry's `recorder` to match exactly. */
  readonly expectedRecorder?: string | undefined
}

/**
 * The content store of a cache directory, where records are kept.
 *
 * @category paths
 * @since 1.0.0
 */
export const contentStore = (root: string, cacheDirectory: string): string =>
  NodePath.join(root, ...cacheDirectory.split("/"), "cas")

const hex = /^[0-9a-f]{64}$/

/** What a record says of its run as a whole: everything but its paths, and how many of each kind it holds. */
interface Head {
  readonly format: string
  readonly id: string
  readonly reads: number
  readonly lists: number
  readonly links?: number
  readonly given?: number
  readonly stats?: number
  readonly from?: ObservedReads.Record["from"]
  readonly left?: true
  readonly made?: ObservedReads.Record["made"]
  readonly kept?: ObservedReads.Record["kept"]
  readonly variables?: ObservedReads.Record["variables"]
  readonly running?: ObservedReads.Record["running"]
  readonly served?: ObservedReads.Record["served"]
}

const sorted = <A extends ReadonlyArray<unknown>>(rows: ReadonlyArray<A>): ReadonlyArray<A> =>
  [...rows].sort((a, b) => byCodeUnit(a[0] as string, b[0] as string))

/** The lines of a record: its head, then its reads, listed directories and given files, each sorted by path. */
function* linesOf(record: ObservedReads.Record): Generator<string> {
  const given = record.given ?? []
  const links = record.links ?? []
  const stats = record.stats ?? []
  const head: Head = {
    format: ObservedReads.format,
    id: record.id!,
    reads: record.reads.length,
    lists: record.lists.length,
    ...(record.links === undefined ? {} : { links: links.length }),
    ...(record.given === undefined ? {} : { given: given.length }),
    ...(record.stats === undefined ? {} : { stats: stats.length }),
    ...(record.from === undefined ? {} : { from: record.from }),
    ...(record.left === undefined ? {} : { left: record.left }),
    ...(record.made === undefined ? {} : { made: record.made }),
    ...(record.kept === undefined ? {} : { kept: record.kept }),
    ...(record.variables === undefined ? {} : { variables: record.variables }),
    ...(record.running === undefined ? {} : { running: record.running }),
    ...(record.served === undefined ? {} : { served: record.served })
  }
  yield `${JSON.stringify(head)}\n`
  for (const row of sorted(record.reads)) yield `${JSON.stringify(row)}\n`
  for (const row of sorted(record.lists)) yield `${JSON.stringify(row)}\n`
  for (const row of sorted(links)) yield `${JSON.stringify(row)}\n`
  for (const row of sorted(given)) yield `${JSON.stringify(row)}\n`
  for (const row of sorted(stats)) yield `${JSON.stringify(row)}\n`
}

/** A pass-through that hashes and counts what goes through it. */
const tap = (hash: ReturnType<typeof createHash>, count: { bytes: number }): Transform =>
  new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk)
      count.bytes += chunk.length
      done(null, chunk)
    }
  })

/** A declaration can retain earlier immutable records. Remember the compressed bytes already verified for them. */
const loaded = new WeakMap<ObservedReads.Record, { readonly cas: string; readonly reference: Reference }>()

/** Recheck the compressed bytes instead of sorting, encoding and compressing every input again. */
const stillStored = async (cas: string, record: ObservedReads.Record): Promise<Reference | undefined> => {
  const from = loaded.get(record)
  if (from === undefined || from.cas !== NodePath.resolve(cas)) return undefined
  const { reference } = from
  const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = NodeFs.constants
  try {
    await using handle = await Fs.open(NodePath.join(cas, reference.digest), O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    const stats = await handle.stat()
    if (!stats.isFile() || stats.size !== reference.bytes) return undefined
    const hash = createHash("sha256")
    for await (const chunk of handle.createReadStream()) hash.update(chunk)
    return hash.digest("hex") === reference.digest ? reference : undefined
  } catch {
    return undefined
  }
}

/**
 * Writes one record into the content store, compressed, and answers how the
 * cache entry names it. A record already there is not written again: one
 * {@link read} from this content store keeps the reference it was read under
 * while its bytes are still there.
 *
 * @category storing
 * @since 1.0.0
 */
export const write = async (cas: string, record: ObservedReads.Record): Promise<Reference> => {
  const kept = await stillStored(cas, record)
  if (kept !== undefined) return kept
  await Fs.mkdir(cas, { recursive: true })
  const temporary = NodePath.join(cas, `.record-${process.pid}-${randomBytes(8).toString("hex")}`)
  const hash = createHash("sha256")
  const count = { bytes: 0 }
  try {
    await pipeline(
      Readable.from(linesOf(record)),
      Zlib.createGzip(),
      tap(hash, count),
      NodeFs.createWriteStream(temporary, { flags: "wx" })
    )
    const digest = hash.digest("hex")
    await Fs.rename(temporary, NodePath.join(cas, digest))
    return { digest, paths: ObservedReads.pathsOf(record), bytes: count.bytes }
  } finally {
    await Fs.rm(temporary, { force: true })
  }
}

/**
 * Writes each record of a declaration into the content store and answers the
 * cache entry that names them.
 *
 * @category storing
 * @since 1.0.0
 */
export const save = async (
  cas: string,
  stored: ObservedReads.Stored,
  proof?: Proof | undefined
): Promise<Entry> => {
  const records: Array<Reference> = []
  for (const record of stored.records) records.push(await write(cas, record))
  return {
    kind: "observed",
    format: ObservedReads.format,
    records,
    ...(proof === undefined ? {} : { recorder: proof.recorder, sealed: proof.sealed })
  }
}

/**
 * Whether `output` is a structurally valid, sealed observed cache entry carrying
 * non-empty recorder proof (and matching `expectedRecorder` when supplied).
 *
 * @category loading
 * @since 1.0.0
 */
export const isSealed = (
  output: unknown,
  expectedRecorder?: string | undefined
): output is Entry & Proof => {
  if (typeof output !== "object" || output === null) return false
  const value = output as {
    readonly kind?: unknown
    readonly format?: unknown
    readonly records?: unknown
    readonly recorder?: unknown
    readonly sealed?: unknown
  }
  if (value.kind !== "observed" || value.format !== ObservedReads.format || !Array.isArray(value.records)) return false
  if (value.sealed !== true || typeof value.recorder !== "string" || value.recorder.length === 0) return false
  if (expectedRecorder !== undefined && value.recorder !== expectedRecorder) return false
  if (value.records.length > ObservedReads.maximumRecords) return false
  return Array.from(value.records).every((reference: unknown) => {
    if (typeof reference !== "object" || reference === null) return false
    const { bytes, digest, paths } = reference as { readonly [key in keyof Reference]?: unknown }
    return typeof digest === "string" && hex.test(digest) && Number.isSafeInteger(paths) && (paths as number) >= 0 &&
      (paths as number) <= ObservedReads.maximumPaths && Number.isSafeInteger(bytes) && (bytes as number) > 0
  })
}

/**
 * The references of a cache entry; any other shape, or another format, names none.
 *
 * @category loading
 * @since 1.0.0
 */
export const references = (output: unknown, options?: ReferenceOptions | undefined): ReadonlyArray<Reference> => {
  if (typeof output !== "object" || output === null) return []
  if (options?.requireSealed === true && !isSealed(output, options.expectedRecorder)) return []
  const value = output as { readonly kind?: unknown; readonly format?: unknown; readonly records?: unknown }
  if (value.kind !== "observed" || value.format !== ObservedReads.format || !Array.isArray(value.records)) return []
  if (value.records.length > ObservedReads.maximumRecords) return []
  const valid = Array.from(value.records).every((reference: unknown) => {
    if (typeof reference !== "object" || reference === null) return false
    const { bytes, digest, paths } = reference as { readonly [key in keyof Reference]?: unknown }
    return typeof digest === "string" && hex.test(digest) && Number.isSafeInteger(paths) && (paths as number) >= 0 &&
      (paths as number) <= ObservedReads.maximumPaths && Number.isSafeInteger(bytes) && (bytes as number) > 0
  })
  return valid ? value.records as ReadonlyArray<Reference> : []
}

/**
 * The most a record may unpack to, and the most one line of it may hold, in
 * bytes. A record of {@link ObservedReads.maximumPaths} paths unpacks to a
 * few hundred megabytes at most, and its longest line names what one run
 * removed. A store another machine wrote can hold a few kilobytes that
 * unpack to gigabytes: such a record is none, and is given up on before it
 * is held in memory.
 *
 * @category loading
 * @since 1.0.0
 */
export const readLimits: { readonly bytes: number; readonly line: number } = {
  bytes: 1024 * 1024 * 1024,
  line: 64 * 1024 * 1024
}

/** A count of rows a head may give: a whole number from zero. */
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

/** The head of a record of `paths` paths, or nothing when the first line is no such head. */
const asHead = (value: unknown, paths: number): Head | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const { format, given = 0, id, links = 0, lists, reads, stats = 0 } = value as {
    readonly [key in keyof Head]?: unknown
  }
  if (format !== ObservedReads.format || typeof id !== "string") return undefined
  if (!isCount(reads) || !isCount(lists) || !isCount(links) || !isCount(given) || !isCount(stats)) return undefined
  if (stats > ObservedReads.maximumPaths) return undefined
  // The rows are counted before any is read: a head that promises more than the entry names is no head.
  return reads + lists + links + given === paths && paths <= ObservedReads.maximumPaths ? value as Head : undefined
}

/**
 * Reads one record from the content store, a line at a time. `undefined`
 * when it is not there or cannot be read, its bytes do not have its digest
 * or its size, it unpacks to more than `limits` allow, or its lines are not
 * a record of the paths the entry counts.
 *
 * @category loading
 * @since 1.0.0
 */
export const read = async (
  cas: string,
  reference: Reference,
  limits: typeof readLimits = readLimits
): Promise<ObservedReads.Record | undefined> => {
  const file = NodePath.join(cas, reference.digest)
  // Opened once: the file measured is the file read, whatever takes its name away meanwhile.
  const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = NodeFs.constants
  try {
    await using handle = await Fs.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    const stats = await handle.stat()
    if (!stats.isFile() || stats.size !== reference.bytes) return undefined
    const hash = createHash("sha256")
    const count = { bytes: 0 }
    // Decode small records in memory and stream larger ones. Both parse one line at a time.
    // Read one extra byte to detect growth. A positional read leaves the stream at zero
    // if the file needs another read or expands beyond the small-record budget.
    let small: Buffer | undefined
    if (stats.size <= 16_384 && limits.bytes >= 128 * 1024) {
      const bytes = Buffer.allocUnsafe(stats.size + 1)
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
      if (bytesRead === stats.size) {
        const input = bytes.subarray(0, stats.size)
        try {
          small = Zlib.gunzipSync(input, { maxOutputLength: 128 * 1024 })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ERR_BUFFER_TOO_LARGE") throw error
        }
        if (small !== undefined) {
          hash.update(input)
          count.bytes = input.length
        }
      }
    }
    // A failure of any part ends every part: the loop below then fails, and the record is none.
    const unpacked = small === undefined
      ? piped(handle.createReadStream({ start: 0 }), tap(hash, count), Zlib.createGunzip(), () => undefined)
      : [small]
    let head: Head | undefined
    const reads: Array<readonly [string, string] | readonly [string, string, string]> = []
    const lists: Array<ObservedReads.Record["lists"][number]> = []
    const links: Array<NonNullable<ObservedReads.Record["links"]>[number]> = []
    const given: Array<NonNullable<ObservedReads.Record["given"]>[number]> = []
    const statRows: Array<NonNullable<ObservedReads.Record["stats"]>[number]> = []
    /** Takes one line; `false` when it is no line of this record. */
    const take = (line: string): boolean => {
      const value: unknown = JSON.parse(line)
      if (head === undefined) {
        head = asHead(value, reference.paths)
        return head !== undefined
      }
      if (reads.length < head.reads) reads.push(value as (typeof reads)[number])
      else if (lists.length < head.lists) lists.push(value as (typeof lists)[number])
      else if (links.length < (head.links ?? 0)) links.push(value as (typeof links)[number])
      else if (given.length < (head.given ?? 0)) given.push(value as (typeof given)[number])
      else if (statRows.length < (head.stats ?? 0)) statRows.push(value as (typeof statRows)[number])
      else return false
      return true
    }
    const fragments: Array<Buffer> = []
    let lineBytes = 0
    let unpackedBytes = 0
    try {
      for await (const chunk of unpacked as AsyncIterable<Buffer> | Array<Buffer>) {
        unpackedBytes += chunk.length
        if (unpackedBytes > limits.bytes) return undefined
        let start = 0
        while (start < chunk.length) {
          const newline = chunk.indexOf(0x0a, start)
          const end = newline < 0 ? chunk.length : newline
          lineBytes += end - start
          if (lineBytes > limits.line) return undefined
          const part = chunk.subarray(start, end)
          if (newline < 0) {
            fragments.push(part)
            break
          }
          if (fragments.length === 0) {
            if (!take(part.toString("utf8"))) return undefined
          } else {
            fragments.push(part)
            if (!take(Buffer.concat(fragments, lineBytes).toString("utf8"))) return undefined
            fragments.length = 0
          }
          lineBytes = 0
          start = newline + 1
        }
      }
      if (lineBytes > 0 && !take(Buffer.concat(fragments, lineBytes).toString("utf8"))) return undefined
    } finally {
      if (!Array.isArray(unpacked)) unpacked.destroy()
    }
    if (head === undefined || hash.digest("hex") !== reference.digest || count.bytes !== reference.bytes) {
      return undefined
    }
    // Each row is assigned to an unfilled bucket, whose total capacity equals reference.paths.
    if (
      reads.length + lists.length + links.length + given.length !== reference.paths ||
      statRows.length !== (head.stats ?? 0)
    ) return undefined
    const record = ObservedReads.asRecord({
      reads,
      lists,
      ...(head.links === undefined ? {} : { links }),
      ...(head.from === undefined ? {} : { from: head.from }),
      ...(head.given === undefined ? {} : { given }),
      ...(head.stats === undefined ? {} : { stats: statRows }),
      ...(head.left === undefined ? {} : { left: head.left }),
      ...(head.made === undefined ? {} : { made: head.made }),
      ...(head.kept === undefined ? {} : { kept: head.kept }),
      ...(head.variables === undefined ? {} : { variables: head.variables }),
      ...(head.running === undefined ? {} : { running: head.running }),
      ...(head.served === undefined ? {} : { served: head.served }),
      id: head.id
    })
    if (record === undefined || ObservedReads.pathsOf(record) !== reference.paths) return undefined
    loaded.set(record, { cas: NodePath.resolve(cas), reference: Object.freeze({ ...reference }) })
    return record
  } catch {
    return undefined
  }
}

/**
 * The records a cache entry names, read from the content store, and why any
 * other it names could not be: `missing` when the content store does not
 * hold it, as where a cache was carried without its content store;
 * `changed` when its bytes are not the ones stored.
 *
 * @category loading
 * @since 1.0.0
 */
export const loadAll = async (
  cas: string,
  output: unknown,
  options?: ReferenceOptions | undefined
): Promise<{
  readonly records: ReadonlyArray<ObservedReads.Record>
  readonly unread: ReadonlyArray<"missing" | "changed">
}> => {
  const records: Array<ObservedReads.Record> = []
  const unread: Array<"missing" | "changed"> = []
  const seen = new Set<string>()
  for (const reference of references(output, options)) {
    if (seen.has(reference.digest)) continue
    seen.add(reference.digest)
    const record = await read(cas, reference)
    if (record !== undefined) records.push(record)
    else unread.push(NodeFs.existsSync(NodePath.join(cas, reference.digest)) ? "changed" : "missing")
  }
  return { records, unread }
}

/**
 * The records a cache entry names, each read from the content store. A
 * record that cannot be read is left out, as an entry of another form is.
 *
 * @category loading
 * @since 1.0.0
 */
export const load = async (cas: string, output: unknown): Promise<ReadonlyArray<ObservedReads.Record>> =>
  (await loadAll(cas, output)).records

/**
 * Why a step whose cache entry names records runs when none of them could be
 * read, or `undefined` when nothing was left unread.
 *
 * @category loading
 * @since 1.0.0
 */
export const unreadReason = (unread: ReadonlyArray<"missing" | "changed">): string | undefined =>
  unread.length === 0
    ? undefined
    : unread.includes("missing")
    ? "its record of what it read is not in the cache's content store, the cas directory beside the cache's entries"
    : "its record of what it read is not as it was stored in the cache's content store"
