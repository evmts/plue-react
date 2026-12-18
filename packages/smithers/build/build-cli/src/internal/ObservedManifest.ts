/**
 * Verified per-path output digest manifests for observed producer steps.
 *
 * Each producer whose outputs are kept can write a canonical gzipped JSONL
 * manifest into the content-addressed store, recording the exact measured
 * state of every kept output path together with every deleted path and any
 * omitted paths. Preflight reads and verifies these manifests under strict
 * untrusted-cache rules; `ObservedOverlay` composes verified manifests
 * into a virtual filesystem view.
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
import { byCodeUnit } from "./Text.ts"

/**
 * Format tag written in the first line of every manifest; any other tag is rejected.
 *
 * @category constants
 * @since 1.0.0
 */
export const format = "smthrs-observed-manifest/1"

/**
 * Most output entries one manifest may hold, matching `ObservedReads.keptLimits.paths`.
 *
 * @category constants
 * @since 1.0.0
 */
export const maximumEntries = 300_000

/**
 * Uncompressed and per-line byte ceilings enforced while streaming a manifest from CAS.
 *
 * @category constants
 * @since 1.0.0
 */
export const readLimits: { readonly bytes: number; readonly line: number } = {
  bytes: 256 * 1024 * 1024,
  line: 16 * 1024 * 1024
}

/**
 * Reference to a gzipped manifest stored in the cache's content store.
 *
 * @category models
 * @since 1.0.0
 */
export interface Reference {
  /** SHA-256 hex digest of the compressed manifest bytes (its CAS filename). */
  readonly digest: string
  /** Number of entry lines following the manifest header. */
  readonly entries: number
  /** Exact size in bytes of the compressed manifest file in CAS. */
  readonly bytes: number
}

/**
 * Unwritten manifest data captured directly from a producer's outputs.
 *
 * @category models
 * @since 1.0.0
 */
export interface Draft {
  readonly archive: string
  readonly entries: ReadonlyArray<readonly [path: string, state: string]>
  /** Measured permissions and link counts. Directory counts are computed from the composed tree. */
  readonly stats?: ReadonlyMap<string, readonly [mode: number, nlink: number]>
  readonly gone: ReadonlyArray<string>
  readonly omitted?: ReadonlyArray<string> | undefined
}

/**
 * Verified per-path output manifest loaded from the content store.
 *
 * @category models
 * @since 1.0.0
 */
export interface Manifest {
  readonly archive: string
  readonly entries: ReadonlyMap<string, string>
  /** Earlier two-column rows carry no proof for a consumer that inspected metadata. */
  readonly stats?: Draft["stats"]
  readonly gone: ReadonlyArray<string>
  readonly omitted: ReadonlyArray<string>
}

/**
 * Expected binding and confinement policy verified when reading a manifest.
 *
 * @category models
 * @since 1.0.0
 */
export interface Expected {
  readonly archive: string
  readonly gone: ReadonlyArray<string>
  readonly allowPath: (path: string) => boolean
}

interface Head {
  readonly format: string
  readonly archive: string
  readonly entries: number
  readonly gone: ReadonlyArray<string>
  readonly omitted?: ReadonlyArray<string> | undefined
  readonly complete: true
}

const hex64 = /^[0-9a-f]{64}$/
const fileState = /^f:[0-9a-f]{64}(?::x)?$/
const headKeys = new Set(["format", "archive", "entries", "gone", "omitted", "complete"])

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * Whether `value` is a well-formed {@link Reference}.
 *
 * @category validation
 * @since 1.0.0
 */
export const isReference = (value: unknown): value is Reference => {
  if (!isPlainObject(value) || Object.keys(value).length !== 3) return false
  const { bytes, digest, entries } = value
  return typeof digest === "string" && hex64.test(digest) &&
    typeof entries === "number" && Number.isSafeInteger(entries) && entries >= 0 && entries <= maximumEntries &&
    typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes > 0
}

/**
 * Whether `state` is a concrete measured filesystem state that a manifest may hold:
 * directory (`d`), regular file (`f:<sha256>` or `f:<sha256>:x`), or symlink (`l:<target>`).
 *
 * @category validation
 * @since 1.0.0
 */
export const isConcreteState = (state: string): boolean =>
  state === "d" || fileState.test(state) || (state.startsWith("l:") && state.length > 2 && !state.includes("\0"))

/** Whether `path` is a clean normalized absolute path suitable for `omitted`. */
const isOmittedPath = (path: string): boolean => {
  if (!path.startsWith("/") || path.length <= 1 || path.endsWith("/") || path.includes("\0")) return false
  return !path.slice(1).split("/").some((part) => part === "" || part === "." || part === "..")
}

/**
 * Parent directory of a record path (workspace-relative or absolute), or `undefined` at root.
 *
 * @category paths
 * @since 1.0.0
 */
export const parentOf = (path: string): string | undefined => {
  if (path === "." || path === "/") return undefined
  const slash = path.lastIndexOf("/")
  if (slash < 0) return "."
  return slash === 0 ? "/" : path.slice(0, slash)
}

/**
 * Final path segment of a record path.
 *
 * @category paths
 * @since 1.0.0
 */
export const baseOf = (path: string): string => {
  const slash = path.lastIndexOf("/")
  return slash < 0 ? path : path.slice(slash + 1)
}

/**
 * Strict ancestors of `path` from outermost to innermost (excluding `.` and `/`).
 *
 * @category paths
 * @since 1.0.0
 */
export const ancestorsOf = (path: string): ReadonlyArray<string> => {
  const result: Array<string> = []
  const start = path.startsWith("/") ? 1 : 0
  for (let slash = path.indexOf("/", start); slash >= 0; slash = path.indexOf("/", slash + 1)) {
    result.push(path.slice(0, slash))
  }
  return result
}

const statIdentity = (stat: NodeFs.BigIntStats): string =>
  `${stat.dev}:${stat.ino}:${stat.size}:${stat.mode}:${stat.nlink}:${stat.mtimeNs}:${stat.ctimeNs}`

const tap = (hash: ReturnType<typeof createHash>, count: { bytes: number }): Transform =>
  new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk)
      count.bytes += chunk.length
      done(null, chunk)
    }
  })

/**
 * Empty verified manifest for a producer record that left no files or deletions.
 *
 * @category constructors
 * @since 1.0.0
 */
export const empty = (archive: string): Manifest => ({
  archive,
  entries: new Map(),
  gone: [],
  omitted: []
})

/**
 * Captures a manifest {@link Draft} directly from the host files a producer left,
 * together with a post-archive stability check (`verifyStable`) to guard against
 * concurrent mutation between measurement and archiving.
 *
 * Returns `undefined` when any path fails confinement, cannot be measured to a
 * concrete state, duplicates another path, or violates parent/deletion invariants.
 *
 * @category capturing
 * @since 1.0.0
 */
export const capture = (options: {
  readonly archive: string
  readonly keep: ReadonlyArray<string>
  readonly gone: ReadonlyArray<string>
  readonly omitted?: ReadonlyArray<string> | undefined
  readonly resolveHostPath: (name: string) => string
  readonly measure: (hostPath: string) => string
  readonly allowPath: (name: string) => boolean
  readonly lstat?: ((hostPath: string) => NodeFs.BigIntStats | undefined) | undefined
}): { readonly draft: Draft; readonly verifyStable: () => boolean } | undefined => {
  if (!hex64.test(options.archive) || options.keep.length > maximumEntries) return undefined
  const lstat = options.lstat ??
    ((hostPath: string) => NodeFs.lstatSync(hostPath, { bigint: true, throwIfNoEntry: false }))
  const goneSet = new Set<string>()
  for (const name of options.gone) {
    if (!options.allowPath(name) || goneSet.has(name)) return undefined
    goneSet.add(name)
  }
  const omittedSet = new Set<string>()
  for (const path of options.omitted ?? []) {
    if (!isOmittedPath(path)) return undefined
    omittedSet.add(path)
  }
  if (omittedSet.size > maximumEntries) return undefined
  const sortedKeep = [...options.keep].sort(byCodeUnit)
  const entries: Array<readonly [string, string]> = []
  const stats = new Map<string, readonly [number, number]>()
  const byPath = new Map<string, string>()
  const snapshots: Array<readonly [hostPath: string, identity: string]> = []
  for (let index = 0; index < sortedKeep.length; index += 1) {
    const name = sortedKeep[index]!
    if ((index > 0 && sortedKeep[index - 1] === name) || !options.allowPath(name) || goneSet.has(name)) {
      return undefined
    }
    for (const anc of ancestorsOf(name)) {
      if (goneSet.has(anc)) return undefined
      const ancState = byPath.get(anc)
      if (ancState !== undefined && ancState !== "d") return undefined
    }
    const hostPath = options.resolveHostPath(name)
    const before = lstat(hostPath)
    if (before === undefined) return undefined
    const beforeId = statIdentity(before)
    const state = options.measure(hostPath)
    if (!isConcreteState(state)) return undefined
    const after = lstat(hostPath)
    if (after === undefined || statIdentity(after) !== beforeId) return undefined
    entries.push([name, state])
    stats.set(name, [Number(before.mode & 0o7777n), before.isDirectory() ? -1 : Number(before.nlink)])
    byPath.set(name, state)
    snapshots.push([hostPath, beforeId])
  }
  const omitted = [...omittedSet].sort(byCodeUnit)
  const draft: Draft = {
    archive: options.archive,
    entries,
    stats,
    gone: [...options.gone],
    ...(omitted.length === 0 ? {} : { omitted })
  }
  const verifyStable = (): boolean => {
    for (const [hostPath, expectedId] of snapshots) {
      const current = lstat(hostPath)
      if (current === undefined || statIdentity(current) !== expectedId) return false
    }
    return true
  }
  return { draft, verifyStable }
}

function* linesOf(draft: Draft): Generator<string> {
  const head: Head = {
    format,
    archive: draft.archive,
    entries: draft.entries.length,
    gone: draft.gone,
    ...(draft.omitted === undefined || draft.omitted.length === 0 ? {} : { omitted: draft.omitted }),
    complete: true
  }
  yield `${JSON.stringify(head)}\n`
  for (const row of [...draft.entries].sort((left, right) => byCodeUnit(left[0], right[0]))) {
    const stat = draft.stats?.get(row[0])
    yield `${JSON.stringify(stat === undefined ? row : [...row, ...stat])}\n`
  }
}

/**
 * Writes a manifest draft into the content store as gzipped JSONL and returns its {@link Reference}.
 *
 * @category storing
 * @since 1.0.0
 */
export const write = async (cas: string, draft: Draft): Promise<Reference> => {
  await Fs.mkdir(cas, { recursive: true })
  const temporary = NodePath.join(cas, `.manifest-${process.pid}-${randomBytes(8).toString("hex")}`)
  const hash = createHash("sha256")
  const count = { bytes: 0 }
  try {
    await pipeline(
      Readable.from(linesOf(draft)),
      Zlib.createGzip(),
      tap(hash, count),
      NodeFs.createWriteStream(temporary, { flags: "wx" })
    )
    const digest = hash.digest("hex")
    await Fs.rename(temporary, NodePath.join(cas, digest))
    return { digest, entries: draft.entries.length, bytes: count.bytes }
  } finally {
    await Fs.rm(temporary, { force: true })
  }
}

const asHead = (value: unknown, reference: Reference, expected: Expected): Head | undefined => {
  if (!isPlainObject(value)) return undefined
  for (const key of Object.keys(value)) if (!headKeys.has(key)) return undefined
  const { archive, complete, entries, format: tag, gone, omitted } = value
  if (tag !== format || complete !== true || archive !== expected.archive || entries !== reference.entries) {
    return undefined
  }
  if (!Array.isArray(gone) || gone.length !== expected.gone.length) return undefined
  const goneSeen = new Set<string>()
  const parsedGone: Array<string> = []
  for (let index = 0; index < gone.length; index += 1) {
    const item: unknown = gone[index]
    if (
      typeof item !== "string" || item !== expected.gone[index] || !expected.allowPath(item) || goneSeen.has(item)
    ) return undefined
    goneSeen.add(item)
    parsedGone.push(item)
  }
  let parsedOmitted: Array<string> | undefined
  if (omitted !== undefined) {
    if (!Array.isArray(omitted) || omitted.length > maximumEntries) return undefined
    parsedOmitted = []
    for (let index = 0; index < omitted.length; index += 1) {
      const item: unknown = omitted[index]
      if (typeof item !== "string" || !isOmittedPath(item)) return undefined
      if (index > 0 && byCodeUnit(parsedOmitted[index - 1]!, item) >= 0) return undefined
      parsedOmitted.push(item)
    }
  }
  return {
    format: tag,
    archive,
    entries,
    gone: parsedGone,
    ...(parsedOmitted === undefined ? {} : { omitted: parsedOmitted }),
    complete: true
  }
}

/**
 * Reads and verifies one manifest from the content store, streaming one line at a
 * time under `O_NOFOLLOW | O_NONBLOCK`, exact size/digest checks, decompression
 * ceilings, archive/gone binding, path confinement, and structural invariants.
 * Returns `undefined` on any failure or mismatch.
 *
 * @category loading
 * @since 1.0.0
 */
export const read = async (
  cas: string,
  reference: Reference,
  expected: Expected,
  limits: typeof readLimits = readLimits
): Promise<Manifest | undefined> => {
  if (!isReference(reference) || !hex64.test(expected.archive)) return undefined
  const file = NodePath.join(cas, reference.digest)
  const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = NodeFs.constants
  try {
    await using handle = await Fs.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    const stats = await handle.stat()
    if (!stats.isFile() || stats.size !== reference.bytes) return undefined
    const hash = createHash("sha256")
    const count = { bytes: 0 }
    const unpacked = piped(handle.createReadStream(), tap(hash, count), Zlib.createGunzip(), () => undefined)
    let head: Head | undefined
    let goneSet: ReadonlySet<string> = new Set()
    const entries = new Map<string, string>()
    const metadata = new Map<string, readonly [number, number]>()
    let previousPath: string | undefined
    const take = (line: string): boolean => {
      const value: unknown = JSON.parse(line)
      if (head === undefined) {
        head = asHead(value, reference, expected)
        if (head === undefined) return false
        goneSet = new Set(head.gone)
        return true
      }
      if (entries.size >= head.entries) return false
      if (!Array.isArray(value) || (value.length !== 2 && value.length !== 4)) return false
      const [path, state, mode, nlink]: ReadonlyArray<unknown> = value
      if (typeof path !== "string" || typeof state !== "string") return false
      if (!expected.allowPath(path) || !isConcreteState(state)) return false
      if (value.length === 4) {
        if (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o7777) return false
        if (typeof nlink !== "number" || !Number.isSafeInteger(nlink) || (state === "d" ? nlink !== -1 : nlink < 1)) {
          return false
        }
        if (state.startsWith("f:") && state.endsWith(":x") !== ((mode & 0o111) !== 0)) return false
        metadata.set(path, [mode, nlink])
      }
      if (previousPath !== undefined && byCodeUnit(previousPath, path) >= 0) return false
      if (goneSet.has(path)) return false
      for (const anc of ancestorsOf(path)) {
        if (goneSet.has(anc)) return false
        const ancState = entries.get(anc)
        if (ancState !== undefined && ancState !== "d") return false
      }
      entries.set(path, state)
      previousPath = path
      return true
    }
    const fragments: Array<Buffer> = []
    let lineBytes = 0
    let unpackedBytes = 0
    try {
      for await (const chunk of unpacked as AsyncIterable<Buffer>) {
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
      unpacked.destroy()
    }
    if (
      head === undefined || hash.digest("hex") !== reference.digest || count.bytes !== reference.bytes ||
      entries.size !== reference.entries
    ) return undefined
    return {
      archive: head.archive,
      entries,
      ...(metadata.size > 0 ? { stats: metadata } : {}),
      gone: head.gone,
      omitted: head.omitted ?? []
    }
  } catch {
    return undefined
  }
}
