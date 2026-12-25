/**
 * Read-through result cache: a content-addressed local file store fronting an
 * optional HTTP remote.
 *
 * The local store answers reads first. Missing metadata is read through from
 * the remote; missing output files are hydrated from its verified CAS. A
 * complete local hit stays on disk. A put writes the local result, uploads
 * missing output blobs, then publishes remote metadata. A metadata lookup
 * that times out becomes a miss without retry. Three such deadlines without
 * an intervening hit or 404 switch this handle to local-only. Other failures
 * such as corrupt metadata disable remote access immediately.
 * HTTP 429 costs only the request it answered, after a short
 * bounded retry for content-store exchanges. A `findMissing` probe that
 * outlives its deadline after the same retry costs only that publication.
 * Content-store exchanges of one handle run with bounded concurrency.
 *
 * Every read on both sides is an untrusted read. A local entry file may have
 * been replaced by a symbolic link, a FIFO, or four gigabytes of noise; a
 * remote body may never end. Both are bounded and type-checked before anything
 * is parsed, and both degrade to a miss rather than to a hazard.
 *
 * @since 0.1.0
 */

import * as RetryPolicy from "@smthrs/flow/RetryPolicy"
import * as Config from "@smthrs/targets/Config"
import * as Data from "effect/Data"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { createHash, randomUUID } from "node:crypto"
import * as NodeFs from "node:fs"
import * as Fs from "node:fs/promises"
import * as NodePath from "node:path"
import * as NodeUtil from "node:util/types"
import { isCobuildId, isOwnerNonce } from "./internal/CobuildProtocol.ts"
import { errorCode, failureMessage, optionalOpenFlag } from "./internal/Fs.ts"
import * as OutputCas from "./internal/OutputCas.ts"
import {
  canPublishRemote,
  canReadRemote,
  createRemoteCircuitState,
  findMissingTimeoutLimit as remoteFindMissingTimeoutLimit,
  recordBusyWarning,
  recordConflictWarning,
  recordDegrade,
  recordFindMissingOutcome,
  recordLimitWarning,
  recordPublishDenied,
  recordPutEntryStatus,
  recordSlowWarning,
  shouldAbortHydrationSiblings
} from "./internal/RemoteCacheCircuit.ts"
import {
  type AdaptiveRestoreOptions,
  type CacheEconomicsStore,
  type CacheExecutionObservation,
  defaultAdaptiveRestoreOptions,
  endpointIdentifier,
  type NormalizedAdaptiveRestoreOptions,
  openEconomicsStore,
  type RestoreCostHints,
  type RestorePlan
} from "./internal/RemoteCacheEconomics.ts"
import {
  type CacheTargetTelemetry,
  type CacheTelemetryEvent,
  type CacheTelemetryOptions,
  type CacheTelemetrySnapshot,
  createTelemetryCollector,
  type NormalizedTelemetryConfig,
  type TelemetryCollector,
  telemetryFromEnvironment
} from "./internal/RemoteCacheTelemetry.ts"
import {
  cancelStream,
  createEndpointTransport,
  createSharedOperationGroup,
  discardResponseBody,
  type EndpointTransport,
  type FastAdaptiveLimiter,
  inspectCasOutput,
  LookupCancelled,
  makeFastAdaptiveLimiter,
  readBoundedStreamBytes,
  RestoreBudgetExceeded,
  type SharedWaiterOptions,
  type TransportResponse
} from "./internal/RemoteCacheTransport.ts"

export type {
  AdaptiveRestoreOptions,
  CacheExecutionObservation,
  CacheTargetTelemetry,
  CacheTelemetryEvent,
  CacheTelemetryOptions,
  CacheTelemetrySnapshot
}

/**
 * Per-lookup options for {@link CacheStore.get}.
 *
 * @category models
 * @since 1.0.0
 */
export interface CacheGetOptions {
  /** Cancels this caller's wait without aborting concurrent lookups that still wait. */
  readonly signal?: AbortSignal | undefined
  /** Read local metadata only, without fetching remote metadata or output blobs. */
  readonly localOnly?: boolean | undefined
  /** Known local execution cost in milliseconds, used to bound remote restore waiting. */
  readonly expectedExecutionMs?: number | undefined
  /** Explicit upper bound in milliseconds for remote restore waiting on this lookup. */
  readonly maxRestoreWaitMs?: number | undefined
  /** Optional target rule name for pre-metadata adaptive economics lookup. */
  readonly target?: string | undefined
  /** Optional target label for pre-metadata adaptive economics lookup. */
  readonly label?: string | undefined
  /**
   * Optional per-caller check evaluated after metadata lookup and before remote
   * blob hydration. When it resolves `true`, the caller's workspace already has
   * verified outputs matching `entry`, so remote CAS downloads are skipped for
   * this caller.
   */
  readonly outputsPresent?: ((entry: CachedResult) => Promise<boolean>) | undefined
}

/**
 * The cobuild lease one publication is made under, for {@link CacheStore.put}.
 *
 * The lease is the caller's: the cache only asks whether it is still held and
 * names it to the service, which refuses a result from a replaced owner.
 *
 * @category models
 * @since 1.0.0
 */
export interface CachePutCobuild {
  /** The cobuild the lease belongs to, sent as `Smithers-Cobuild-Id`. */
  readonly id: string
  /** This runner's lease generation, sent as `Smithers-Cobuild-Owner`. */
  readonly owner: string
  /**
   * Whether this runner still holds the lease. Asked before the first upload
   * and again immediately before the result entry is sent; `false` or a throw
   * skips the publication.
   */
  readonly isCurrent: () => boolean
  /**
   * Called exactly once per `put`: `true` only when the service stored or
   * confirmed the result entry (HTTP 200 or 201), `false` for every other
   * outcome, including a lost lease, a local-only result and a failed `put`.
   */
  readonly onPublish: (published: boolean) => void
}

/**
 * One stored target execution result.
 *
 * @category models
 * @since 0.1.0
 * @slop
 */
export interface CachedResult {
  readonly key: string
  readonly target: string
  readonly label: string
  readonly exitOk: boolean
  readonly output: unknown
  readonly storedAt: string
}

/**
 * The cache handle the engine reads and writes through.
 *
 * @category models
 * @since 0.1.0
 * @slop
 */
export interface CacheStore {
  get(key: string, options?: CacheGetOptions): Promise<CachedResult | null>
  /**
   * Stores only successful results; failed results are rejected before publication.
   * `shared: false` keeps it in the local tier only: a
   * result produced by an unconfined run is evidence for this machine and
   * nothing more, so it never reaches a store other machines read.
   */
  put(
    key: string,
    r: CachedResult,
    options?: {
      readonly shared?: boolean | undefined
      /** Observed local execution duration in milliseconds for adaptive restore economics. */
      readonly executionDurationMs?: number | undefined
      /**
       * Publishes under a cobuild lease: the remote result entry is sent only
       * while the lease is held, and the service refuses it from a replaced
       * owner. Omitted means an ordinary, unfenced publication.
       */
      readonly cobuild?: CachePutCobuild | undefined
    }
  ): Promise<void>
  /** Records an observed local execution duration for adaptive restore-vs-rerun decisions. */
  readonly recordExecutionCost?: ((observation: CacheExecutionObservation) => void) | undefined
  /** Returns a point-in-time snapshot of granular cache telemetry when opted in. */
  readonly telemetry?: (() => CacheTelemetrySnapshot) | undefined
  close(): Promise<void>
}

/**
 * The largest entry either store will read.
 *
 * An entry is one action's success value. Sixteen mebibytes is far above any
 * legitimate one and far below a size that threatens the process, so a store
 * that has been filled with a huge file answers a miss instead of turning a
 * cache lookup into an out-of-memory failure.
 *
 * @category constants
 * @since 0.1.0
 * @slop
 */
export const entryLimit = 16 * 1024 * 1024

/**
 * Members, array elements plus object keys, one stored output may hold.
 *
 * Every capture step sizes itself from this and {@link outputDepthLimit}:
 * the result encoder in `Executor.ts` and the outDir capture ceilings in
 * `PackageTree.ts`. A value either step accepts is therefore one the store
 * accepts, instead of being captured and then refused at `put`.
 *
 * @category constants
 * @since 0.1.0
 */
export const outputMemberLimit = 500_000

/**
 * Nesting levels below the root one stored output may hold.
 *
 * @category constants
 * @since 0.1.0
 */
export const outputDepthLimit = 256

/**
 * The action-cache publication ceiling shared by both remote backends.
 *
 * Local entries retain the larger {@link entryLimit}; a remote tier stores
 * entries in a database row and deliberately accepts no more than one MiB.
 *
 * @category constants
 * @since 0.1.0
 * @slop
 */
export const remoteEntryLimit = 1024 * 1024

/**
 * Bounds CPU and bookkeeping for adversarial response streams of tiny chunks.
 *
 * @category constants
 * @since 0.1.0
 * @slop
 */
export const maximumRemoteBodyChunks = 16_384

/**
 * The default deadline for action-cache metadata, including its whole body.
 *
 * @category constants
 * @since 0.1.0
 * @slop
 */
export const remoteTimeouts = { get: 3_000, put: 8_000 } as const

// Artifact exchanges include up to 16 MiB plus verification and fsync.
const remoteArtifactTimeouts = { get: 60_000, put: 60_000 } as const
const remoteFileResultTimestamp = "1970-01-01T00:00:00.000Z"

/**
 * The most content-store exchanges one cache handle runs at once, across all
 * target workers.
 *
 * Each exchange holds at most one 16 MiB artifact in memory, so a handle
 * holds at most this many. A restore of many small files is bound by round
 * trips and a large file by per-stream throughput, so both scale with it.
 * Admission starts at {@link initialRemoteTransferConcurrency} and doubles
 * after each full wave of admitted exchanges. The first `429` ends the
 * doubling: each wave of them halves admission once, and from then on only a
 * long run of admitted exchanges raises it by one, so the handle settles at
 * what the service admits.
 *
 * @category constants
 * @since 1.0.0
 */
export const remoteTransferConcurrency = 8

/**
 * How many content-store exchanges a fresh cache handle admits at first.
 *
 * Every cache service admits at least two artifact transfers at once per
 * isolate or process and answers the rest with `429`: the self-hosted service
 * and older hosted deployments admit exactly two. A handle starts there, or
 * at what this endpoint last admitted when that was learned recently, and
 * probes higher from it.
 *
 * @category constants
 * @since 1.0.0
 */
export const initialRemoteTransferConcurrency = 2

/** The total backoff one content-store exchange may wait before it is given up. */
const remoteTransferRetryBudgetMs = 8_000

/**
 * How one busy or slow content-store exchange is retried before it is given
 * up.
 *
 * A `429` from an artifact `GET`, `PUT`, or `findMissing` follows `busy`, and
 * a `findMissing` that outlives its deadline follows `slow`. Both wait 100 ms
 * doubled per attempt with full jitter, at most 2 s, and stop once the waits
 * would pass 8 s; a `Retry-After` longer than the time left stops at once. A
 * given-up exchange costs one entry: a miss for a restore, a skipped
 * publication for a put. The remote stays enabled.
 *
 * @category constants
 * @since 1.0.0
 */
export const remoteTransferRetry = {
  busy: RetryPolicy.make({
    initialMs: 100,
    factor: 2,
    maxMs: 2_000,
    maxAttempts: 6,
    jitterRatio: 1,
    expirationMs: remoteTransferRetryBudgetMs
  }),
  slow: RetryPolicy.make({
    initialMs: 100,
    factor: 2,
    maxMs: 2_000,
    maxAttempts: 3,
    jitterRatio: 1,
    expirationMs: remoteTransferRetryBudgetMs
  })
} as const

/**
 * How many publications in a row may lose their `findMissing` to timeouts
 * before the remote is disabled.
 *
 * One slow batch is a busy server and costs one publication. This many in a
 * row, with no successful probe between them, is a remote that does not
 * answer, and it is treated like any other remote failure.
 *
 * @category constants
 * @since 1.0.0
 */
export const findMissingTimeoutLimit = remoteFindMissingTimeoutLimit

/**
 * The stored entry shape both stores decode through.
 *
 * `key`, `target`, and `label` are required to be non-empty: an entry that
 * cannot name the action it came from cannot be trusted to answer for one.
 * `exitOk` must be a real boolean, so a truthy-looking value never admits a
 * failed run as a hit.
 */
const StoredResult = Schema.Struct({
  key: Schema.NonEmptyString,
  target: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
  exitOk: Schema.Boolean,
  output: Schema.Unknown,
  storedAt: Schema.NonEmptyString
})

const decodeStored = Schema.decodeUnknownOption(StoredResult)

/**
 * Decodes one candidate entry and requires it to answer for `key`.
 *
 * Both stores share this boundary. A well-formed entry filed under the wrong
 * key is a corrupt store, not a hit: returning it would answer one action with
 * another action's result, which is the one failure mode a content-addressed
 * cache must never have. The executor checks the entry's target and label on top
 * of this, so a store that reuses one key for two actions is caught there too.
 */
const decodeFor = (key: string, candidate: unknown): CachedResult | null => {
  const decoded = decodeStored(candidate)
  if (Option.isNone(decoded) || decoded.value.key !== key) return null
  try {
    return normalizeCachedResult(key, decoded.value)
  } catch {
    return null
  }
}

const wellFormedKey = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/
const maximumCacheKeyCodeUnits = 4_096

/**
 * Maps a cache key onto a name that is safe as a single path segment.
 *
 * A key that starts with a letter or digit, uses only letters, digits, dots,
 * underscores, and dashes, and is at most 200 characters long passes through
 * unchanged. Every other key becomes the lowercase hex SHA-256 of its UTF-16
 * code units. UTF-16 is deliberate: UTF-8 encoding replaces an unpaired
 * surrogate, which let two distinct JavaScript strings map to one file name.
 * Hashing the code units is injective up to SHA-256 and keeps the file name
 * inside the cache directory.
 *
 * @category utilities
 * @since 0.1.0
 * @slop
 */
export const sanitizeKey = (key: string): string => {
  if (typeof key !== "string" || key.length === 0 || key.length > maximumCacheKeyCodeUnits) {
    throw new TypeError(`cache key must contain 1 to ${maximumCacheKeyCodeUnits} UTF-16 code units`)
  }
  return wellFormedKey.test(key) ? key : createHash("sha256").update(Buffer.from(key, "utf16le")).digest("hex")
}

const combinedFailure = (primary: unknown, secondary: unknown, secondaryLabel: string): Error => {
  const combined = new Error(
    `${failureMessage(primary)}; ${secondaryLabel}: ${failureMessage(secondary)}`,
    { cause: new AggregateError([primary, secondary]) }
  ) as Error & { code?: string }
  const code = errorCode(primary)
  if (code !== undefined) combined.code = code
  return combined
}

const plainDataRecord = (value: unknown, what: string): Record<PropertyKey, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value) || NodeUtil.isProxy(value)) {
    throw new TypeError(`${what} must be a plain object`)
  }
  // A Proxy is refused above, and an ordinary object's prototype read cannot throw.
  const prototype = Object.getPrototypeOf(value) as object | null
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${what} must be a plain object`)
  }
  return value as Record<PropertyKey, unknown>
}

const exactDataKeys = (
  value: Record<PropertyKey, unknown>,
  allowed: ReadonlySet<string>,
  what: string
): void => {
  // Callers pass only values plainDataRecord admitted, so no Proxy trap runs here.
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) {
      throw new TypeError(`${what} contains an unknown property: ${String(key)}`)
    }
  }
}

const dataMember = (value: Record<PropertyKey, unknown>, name: string, what: string): unknown => {
  const descriptor = Object.getOwnPropertyDescriptor(value, name)
  if (descriptor === undefined) return undefined
  if (!("value" in descriptor) || descriptor.enumerable !== true) {
    throw new TypeError(`${what}.${name} must be an enumerable data property`)
  }
  return descriptor.value
}

const jsonStringBytes = (value: string): number => {
  let bytes = 2
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index)
    if (
      unit === 0x22 || unit === 0x5c || unit === 0x08 || unit === 0x09 || unit === 0x0a || unit === 0x0c ||
      unit === 0x0d
    ) {
      bytes += 2
    } else if (unit < 0x20 || (unit >= 0xd800 && unit <= 0xdfff)) {
      if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < value.length) {
        const next = value.charCodeAt(index + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4
          index += 1
          continue
        }
      }
      bytes += 6
    } else if (unit < 0x80) {
      bytes += 1
    } else if (unit < 0x800) {
      bytes += 2
    } else {
      bytes += 3
    }
    if (!Number.isSafeInteger(bytes) || bytes > entryLimit) return bytes
  }
  return bytes
}

const tooManyMembers = (): TypeError => new TypeError(`cached JSON has more than ${outputMemberLimit} members`)

const snapshotJson = (value: unknown): unknown => {
  const ancestors = new Set<object>()
  let members = 0
  let bytes = 0
  const addBytes = (count: number): void => {
    bytes += count
    if (!Number.isSafeInteger(bytes) || bytes > entryLimit) {
      throw new RangeError(`cached JSON exceeds its ${entryLimit}-byte limit`)
    }
  }
  const visit = (current: unknown, depth: number): unknown => {
    if (depth > outputDepthLimit) throw new TypeError(`cached JSON is nested deeper than ${outputDepthLimit} levels`)
    if (current === null) {
      addBytes(4)
      return null
    }
    if (typeof current === "string") {
      addBytes(jsonStringBytes(current))
      return current
    }
    if (typeof current === "boolean") {
      addBytes(current ? 4 : 5)
      return current
    }
    if (typeof current === "number") {
      if (!Number.isFinite(current) || Object.is(current, -0)) {
        throw new TypeError("cached JSON contains a lossy number")
      }
      addBytes(String(current).length)
      return current
    }
    if (typeof current !== "object" || current === null) {
      throw new TypeError("cached output must be an inert JSON value")
    }
    if (ancestors.has(current)) throw new TypeError("cached JSON contains a cycle")
    ancestors.add(current)
    try {
      if (Array.isArray(current)) {
        const lengthDescriptor = Object.getOwnPropertyDescriptor(current, "length")
        if (
          lengthDescriptor === undefined ||
          !("value" in lengthDescriptor) ||
          !Number.isSafeInteger(lengthDescriptor.value) ||
          lengthDescriptor.value < 0
        ) throw new TypeError("cached output contains an invalid array")
        const length = lengthDescriptor.value as number
        if (length > outputMemberLimit - members) throw tooManyMembers()
        const keys = Reflect.ownKeys(current).filter((key) => key !== "length")
        if (keys.length !== length) throw new TypeError("cached output contains a sparse or extended array")
        members += length
        addBytes(2 + Math.max(0, length - 1))
        const output: Array<unknown> = []
        for (let index = 0; index < length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(current, String(index))
          if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true) {
            throw new TypeError("cached output arrays must contain only data entries")
          }
          output.push(visit(descriptor.value, depth + 1))
        }
        return Object.freeze(output)
      }
      const record = plainDataRecord(current, "cached output object")
      const keys = Reflect.ownKeys(record)
      if (!keys.every((key) => typeof key === "string")) {
        throw new TypeError("cached output objects must not contain symbol properties")
      }
      if (keys.length > outputMemberLimit - members) throw tooManyMembers()
      members += keys.length
      addBytes(2 + Math.max(0, keys.length - 1) + keys.length)
      const entries: Array<readonly [string, unknown]> = []
      for (const key of keys.sort()) {
        const descriptor = Object.getOwnPropertyDescriptor(record, key)
        if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true) {
          throw new TypeError("cached output objects must contain only data properties")
        }
        addBytes(jsonStringBytes(key))
        entries.push([key, visit(descriptor.value, depth + 1)])
      }
      return Object.freeze(Object.fromEntries(entries))
    } finally {
      ancestors.delete(current)
    }
  }
  return visit(value, 0)
}

const isWellFormedText = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (index + 1 >= value.length) return false
      const next = value.charCodeAt(index + 1)
      if (next < 0xdc00 || next > 0xdfff) return false
      index += 1
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false
  }
  return true
}

const remoteKeySupported = (key: string): boolean =>
  isWellFormedText(key) &&
  Buffer.byteLength(key, "utf8") <= 512 &&
  !/[\u0000-\u001f\u007f]/.test(key)

const utf8Decoder = new TextDecoder("utf-8", { fatal: true })
const cachedResultKeys = new Set(["key", "target", "label", "exitOk", "output", "storedAt"])
const timeoutKeys = new Set(["get", "put"])
const cacheIoNames = [
  "openTemp",
  "statHandle",
  "rename",
  "writeContents",
  "openDirectory",
  "syncHandle",
  "beforeBlobSync",
  "closeHandle",
  "removeTemp"
] as const
const cacheIoKeys = new Set<string>(cacheIoNames)
const adaptiveRestoreKeys = new Set([
  "mode",
  "minWaitMs",
  "maxWaitMs",
  "waitBudgetRatio",
  "skipRatio",
  "minExecutionSampleMs",
  "probeEverySkips",
  "persist"
])
const telemetryKeys = new Set(["enabled", "onEvent", "log", "json"])
const getOptionKeys = new Set([
  "signal",
  "localOnly",
  "expectedExecutionMs",
  "maxRestoreWaitMs",
  "target",
  "label",
  "outputsPresent"
])
const putCobuildKeys = new Set(["id", "owner", "isCurrent", "onPublish"])
const putOptionKeys = new Set(["shared", "executionDurationMs", "cobuild"])
const executionObservationKeys = new Set(["key", "target", "label", "durationMs"])
const openCacheOptionKeys = new Set([
  "localMetadataPartition",
  "workspaceRoot",
  "cacheDirectory",
  "endpoint",
  "readToken",
  "writeToken",
  "publishNamespace",
  "fetch",
  "warn",
  "timeouts",
  "io",
  "platform",
  "adaptiveRestore",
  "telemetry"
])
const emptyGetOptions: CacheGetOptions = Object.freeze({})
const emptyPutOptions: {
  readonly shared?: boolean | undefined
  readonly executionDurationMs?: number | undefined
  readonly cobuild?: CachePutCobuild | undefined
} = Object.freeze({})

const normalizeCachedResult = (key: string, value: unknown): CachedResult => {
  const record = plainDataRecord(value, "cached result")
  exactDataKeys(record, cachedResultKeys, "cached result")
  const storedKey = dataMember(record, "key", "cached result")
  const target = dataMember(record, "target", "cached result")
  const label = dataMember(record, "label", "cached result")
  const exitOk = dataMember(record, "exitOk", "cached result")
  const output = dataMember(record, "output", "cached result")
  const storedAt = dataMember(record, "storedAt", "cached result")
  if (!Object.hasOwn(record, "output")) throw new TypeError("cached result output is required")
  if (typeof storedKey !== "string" || storedKey.length === 0 || storedKey !== key) {
    throw new TypeError("cached result key does not match")
  }
  for (const [name, member] of [["target", target], ["label", label], ["storedAt", storedAt]] as const) {
    if (
      typeof member !== "string" ||
      member.length === 0 ||
      member.length > 8 * 1024 ||
      !isWellFormedText(member) ||
      Buffer.byteLength(member, "utf8") > 8 * 1024
    ) throw new TypeError(`cached result ${name} must be bounded non-empty usable text`)
  }
  if (typeof exitOk !== "boolean") throw new TypeError("cached result exitOk must be a boolean")
  // The text loop above already refused a storedAt that is not a string.
  const storedAtMs = Date.parse(storedAt as string)
  if (!Number.isFinite(storedAtMs) || new Date(storedAtMs).toISOString() !== storedAt) {
    throw new TypeError("cached result storedAt must be a canonical ISO timestamp")
  }
  return Object.freeze({
    key: storedKey,
    target: target as string,
    label: label as string,
    exitOk,
    output: snapshotJson(output === undefined ? null : output),
    storedAt
  })
}

/** Reports whether `candidate` is `root` or below it, lexically. */
const inside = (root: string, candidate: string): boolean => {
  const relative = NodePath.relative(root, candidate)
  return relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(relative))
}

/**
 * Resolves a directory that must stay inside the workspace once symbolic links
 * are followed, or throws.
 *
 * `Config.normalizeDeclaredCacheDirectory` already refuses an absolute path
 * and any `..` segment in a declaration, which settles the lexical question. It cannot settle the
 * filesystem question: `.flows` may itself be a symbolic link to somewhere
 * else entirely, and every entry the cache published would then land outside
 * the workspace, writing files wherever the link points. A missing directory
 * is fine — it is created and validated again — but an existing one that
 * resolves out of the workspace fails the command.
 *
 * ## Boundary
 *
 * Validation resolves the path that exists at the moment it runs. Node has no
 * portable descriptor-relative open (`openat` with `RESOLVE_BENEATH`), so an
 * ancestor directory replaced by an outside-pointing symbolic link between
 * this check and a later write is not detected. Closing that window needs
 * platform-specific syscalls Node does not expose; what is closed here is the
 * durable case, a workspace whose cache directory is a link.
 */
const confineDirectory = async (
  boundary: string,
  directory: string,
  what = "cache directory"
): Promise<void> => {
  const resolved = await Fs.realpath(directory).catch((cause: unknown) => {
    if (errorCode(cause) === "ENOENT") return undefined
    throw cause
  })
  if (resolved !== undefined && !inside(boundary, resolved)) {
    throw new Error(
      what === "cache directory"
        ? `cache directory leaves the workspace: ${directory} resolves to ${resolved}`
        : `${what} leaves its allowed root: ${directory} resolves to ${resolved}`
    )
  }
}

/**
 * Creates the cache directory and refuses one that escapes the workspace.
 *
 * A directory outside the workspace, which only `--cache-dir` or
 * `S.Cache({ outside: true })` can choose, is created as named and skips the
 * workspace check; its `cache` child must still stay beneath it.
 *
 * The check runs before the directory is created, so an existing link is
 * caught, and again afterwards, so a link created concurrently with the
 * `mkdir` is caught too.
 *
 * @category validation
 * @since 0.1.0
 * @slop
 */
export const ensureCacheDirectory = async (
  workspaceRoot: string,
  cacheDirectory: string
): Promise<string> => {
  const root = await Fs.realpath(workspaceRoot)
  const normalized = Config.normalizeCacheDirectory(cacheDirectory)
  if (Config.isOutsideCacheDirectory(normalized)) {
    // The command line or the machine chose a directory outside the
    // workspace, so it is created where it is named. Its `cache` child is
    // still held beneath it.
    const base = NodePath.join(root, ...normalized.split("/"))
    await Fs.mkdir(base, { recursive: true })
    const real = await Fs.realpath(base)
    const cache = NodePath.join(real, "cache")
    await confineDirectory(real, cache, "result cache")
    await Fs.mkdir(cache, { recursive: true })
    await confineDirectory(real, cache, "result cache")
    return Fs.realpath(cache)
  }
  const segments = [...normalized.split("/"), "cache"]
  // Every ancestor is checked, and checked before anything is created: a
  // `.flows` that already points outside must fail the command rather than
  // have a `cache` directory created out there first.
  let directory = root
  for (const segment of segments) {
    directory = NodePath.join(directory, segment)
    await confineDirectory(root, directory)
  }
  await Fs.mkdir(directory, { recursive: true })
  await confineDirectory(root, directory)
  return Fs.realpath(directory)
}

const localPath = (cacheRoot: string, key: string): string => {
  const safe = sanitizeKey(key)
  return NodePath.join(cacheRoot, safe.slice(0, 2), `${safe}.json`)
}

/**
 * Reads one entry file as JSON, or null when it is absent, not a plain file,
 * too large, or not JSON.
 *
 * The whole read is defensive, because the file is untrusted input even in a
 * private workspace: a shared cache directory, a restored backup, or a hand
 * edit can put anything at the path.
 *
 * - `lstat` refuses a symbolic link, a FIFO, a device, a socket, and a
 *   directory before anything is opened, so a link planted at an entry path
 *   cannot make the cache read a file elsewhere.
 * - The open adds `O_NOFOLLOW` (never follow a link swapped in after the
 *   `lstat`) and `O_NONBLOCK` (a FIFO cannot block the open) where the platform
 *   provides them, so a hostile entry cannot stall the run.
 * - The descriptor is `fstat`-checked to be the same regular file the `lstat`
 *   saw, comparing device and inode, before a byte is read.
 * - The size is checked against {@link entryLimit} on the descriptor, so the
 *   bytes are never materialized before the limit is applied.
 *
 * Every failure is a miss. A cache is an optimization; it never gets to fail a
 * run, and it never gets to consume unbounded memory.
 */
const readEntryFile = async (path: string, io: CacheIo = {}): Promise<unknown> => {
  const statHandle = io.statHandle ?? statHandleLive
  const closeHandle = io.closeHandle ?? closeHandleLive
  let text: string | undefined
  // A concurrent writer publishes by renaming a new file onto this path, which
  // loses the identity check against a file that no longer exists. That is a
  // race, not a refusal, and retrying reads the newly published entry. Every
  // writer of one key writes the same bytes, so a retry cannot widen what is
  // accepted. A genuine refusal — a link, a FIFO, a directory, an oversize
  // file — returns immediately without retrying.
  for (let attempt = 0; attempt < 3 && text === undefined; attempt += 1) {
    let expected: NodeFs.BigIntStats
    try {
      expected = await Fs.lstat(path, { bigint: true })
    } catch {
      return null
    }
    if (!expected.isFile() || expected.size > BigInt(entryLimit) || expected.nlink !== 1n) return null
    let handle: Fs.FileHandle
    try {
      handle = await Fs.open(
        path,
        NodeFs.constants.O_RDONLY | optionalOpenFlag("O_NOFOLLOW") | optionalOpenFlag("O_NONBLOCK")
      )
    } catch {
      return null
    }
    let candidate: string | undefined
    try {
      const opened = await statHandle(handle)
      if (
        opened.isFile() &&
        opened.dev === expected.dev &&
        opened.ino === expected.ino &&
        opened.nlink === 1n &&
        opened.size === expected.size &&
        opened.size <= BigInt(entryLimit) &&
        opened.mtimeNs === expected.mtimeNs &&
        opened.ctimeNs === expected.ctimeNs
      ) {
        // One byte of slack detects growth after the descriptor stat without
        // ever allocating more than the advertised entry ceiling.
        const buffer = Buffer.allocUnsafe(Number(opened.size) + 1)
        let total = 0
        while (total < buffer.length) {
          // read(2) reports at most the requested length, so `total` never passes the buffer.
          const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total)
          if (bytesRead === 0) break
          total += bytesRead
        }
        const after = await statHandle(handle)
        if (
          after.isFile() &&
          after.dev === opened.dev &&
          after.ino === opened.ino &&
          after.nlink === opened.nlink &&
          after.size === opened.size &&
          after.mtimeNs === opened.mtimeNs &&
          after.ctimeNs === opened.ctimeNs &&
          BigInt(total) === opened.size
        ) {
          candidate = utf8Decoder.decode(buffer.subarray(0, total))
        }
      }
    } catch {
      candidate = undefined
    }
    try {
      await closeHandle(handle)
    } catch {
      candidate = undefined
    }
    text = candidate
  }
  if (text === undefined) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

const readLocal = async (cacheRoot: string, key: string, io: CacheIo): Promise<CachedResult | null> => {
  const path = localPath(cacheRoot, key)
  await confineDirectory(cacheRoot, NodePath.dirname(path), "cache shard directory")
  return decodeFor(key, await readEntryFile(path, io))
}

/**
 * Fault-injection seams for the local store. Production callers omit this and
 * get the real filesystem. Tests substitute individual operations to reproduce
 * failures a real filesystem cannot produce deterministically — a directory
 * that refuses fsync, a close that fails, a temp file that cannot be removed,
 * a temp name already taken, an entry a concurrent writer replaces mid-read.
 * `statHandle` and `closeHandle` also serve entry reads.
 * Injection replaces which operation runs, never what the store does with its
 * result, so the tested policy is the production policy.
 *
 * @category models
 * @since 0.1.0
 * @slop
 */
export interface CacheIo {
  readonly openTemp?: (temp: string) => Promise<Fs.FileHandle>
  readonly statHandle?: (handle: Fs.FileHandle) => Promise<NodeFs.BigIntStats>
  readonly rename?: (from: string, to: string) => Promise<void>
  readonly writeContents?: (handle: Fs.FileHandle, contents: string) => Promise<void>
  readonly openDirectory?: (directory: string) => Promise<Fs.FileHandle>
  /** Wait before syncing a downloaded blob. The store always performs the real sync. */
  readonly beforeBlobSync?: () => Promise<void>
  readonly syncHandle?: (handle: Fs.FileHandle) => Promise<void>
  readonly closeHandle?: (handle: Fs.FileHandle) => Promise<void>
  readonly removeTemp?: (temp: string) => Promise<void>
}

const openTempLive = (temp: string): Promise<Fs.FileHandle> => Fs.open(temp, "wx")
const statHandleLive = (handle: Fs.FileHandle): Promise<NodeFs.BigIntStats> => handle.stat({ bigint: true })
const writeContentsLive = (handle: Fs.FileHandle, contents: string): Promise<void> => handle.writeFile(contents, "utf8")
const openDirectoryLive = (platform: NodeJS.Platform) => (directory: string): Promise<Fs.FileHandle | undefined> =>
  platform === "win32" ? Promise.resolve(undefined) : Fs.open(directory, "r")
const syncHandleLive = (handle: Fs.FileHandle): Promise<void> => handle.sync()
const closeHandleLive = (handle: Fs.FileHandle): Promise<void> => handle.close()
const removeTempLive = (temp: string): Promise<void> => Fs.rm(temp, { force: true })

/**
 * Creates a sibling temporary file nobody else can be holding.
 *
 * The name is unique by construction and the handle is opened with exclusive
 * create, so two writers of the same entry can never share a temp file and a
 * stale temp left by a crashed process is never adopted. Bazel's
 * `DiskCacheClient.saveFile` takes the same position with a per-write UUID.
 *
 * The mode is left to the default so the published entry keeps the permissions
 * the umask asks for. A cache directory shared between accounts stays readable.
 */
const createTemp = async (
  directory: string,
  base: string,
  openTemp: (temp: string) => Promise<Fs.FileHandle>
): Promise<{ readonly handle: Fs.FileHandle; readonly temp: string }> => {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const temp = NodePath.join(directory, `.${base}.${process.pid.toString(36)}.${randomUUID()}.tmp`)
    try {
      return { handle: await openTemp(temp), temp }
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error
    }
  }
  throw new Error(`could not create a unique temporary file in ${directory}`)
}

/**
 * Error codes that mean the filesystem refuses fsync on a directory descriptor
 * it did hand out. Permission errors, bad descriptors, and anything unknown are
 * real I/O failures and propagate.
 */
const directorySyncUnsupported = new Set(["ENOTSUP", "EOPNOTSUPP", "EINVAL", "ENOSYS"])

/**
 * Flushes the directory entry created by the rename.
 *
 * POSIX needs this for the rename itself to survive a machine crash. Windows
 * exposes no portable directory descriptor through Node, so the barrier is
 * skipped there deliberately rather than attempted and swallowed.
 *
 * Everything else is real I/O. Opening the directory is an ordinary open and
 * its failures propagate; only the narrow fsync codes that mean "this
 * filesystem does not implement directory sync" are tolerated. The handle is
 * closed exactly once and a close failure propagates unless a sync failure is
 * already propagating, in which case the sync failure is the one reported.
 */
const syncDirectory = async (
  directory: string,
  openDirectory: (directory: string) => Promise<Fs.FileHandle | undefined>,
  syncHandle: (handle: Fs.FileHandle) => Promise<void>,
  closeHandle: (handle: Fs.FileHandle) => Promise<void>
): Promise<void> => {
  const handle = await openDirectory(directory)
  if (handle === undefined) return
  let primary: { readonly cause: unknown } | undefined
  try {
    await syncHandle(handle)
  } catch (cause) {
    if (!directorySyncUnsupported.has(errorCode(cause) ?? "")) primary = { cause }
  }
  try {
    await closeHandle(handle)
  } catch (cause) {
    primary ??= { cause }
  }
  if (primary !== undefined) throw primary.cause
}

/**
 * Renames the finished temp onto the entry path, tolerating a concurrent
 * writer that already published the same entry.
 *
 * POSIX rename is atomic and replaces the destination, so a concurrent
 * complete writer is invisible. Windows refuses a rename onto a destination
 * another process has open; entries are content addressed and every writer of
 * one key writes the same bytes, so an existing destination that decodes for
 * the key is an acceptable outcome rather than a failure. This mirrors Bazel's
 * `renameToleratingConcurrentCreation` and the Windows branch of
 * `VirtualActionInput.atomicallyWriteTo`.
 *
 * Returns true when the rename consumed the temp file.
 */
const renameTolerantly = async (
  temp: string,
  path: string,
  key: string,
  rename: (from: string, to: string) => Promise<void>,
  platform: NodeJS.Platform
): Promise<boolean> => {
  try {
    await rename(temp, path)
    return true
  } catch (error) {
    const code = errorCode(error)
    if (
      platform === "win32" &&
      (code === "EPERM" || code === "EACCES" || code === "EBUSY") &&
      decodeFor(key, await readEntryFile(path)) !== null
    ) return false
    throw error
  }
}

/**
 * Publishes one entry atomically.
 *
 * The bytes go to an exclusively created sibling temp file that is written,
 * fsynced, and closed before it is renamed onto the entry path, so a reader
 * observes either no entry or the whole entry. Failure discipline mirrors the
 * generated-file writer:
 *
 * - A close failure never publishes as success. When an earlier failure exists
 *   the diagnostic reports both while retaining the earlier error code.
 * - Temp removal is attempted on every path that did not consume the temp, and
 *   never masks a primary failure. Every removal failure is reported as a
 *   secondary cause, because the alternative is silently leaking one file per
 *   failed or concurrent writer.
 * - The containing directory is fsynced last, and its failures are real.
 */
const writeLocal = async (
  cacheRoot: string,
  key: string,
  result: CachedResult,
  io: CacheIo,
  platform: NodeJS.Platform
): Promise<void> => {
  // Both callers pass a result already normalized or decoded for `key`.
  const rename = io.rename ?? Fs.rename
  const openTemp = io.openTemp ?? openTempLive
  const writeContents = io.writeContents ?? writeContentsLive
  const openDirectory = io.openDirectory ?? openDirectoryLive(platform)
  const syncHandle = io.syncHandle ?? syncHandleLive
  const closeHandle = io.closeHandle ?? closeHandleLive
  const removeTemp = io.removeTemp ?? removeTempLive
  const path = localPath(cacheRoot, key)
  const directory = NodePath.dirname(path)
  const text = JSON.stringify(result)
  const bytes = Buffer.byteLength(text, "utf8")
  if (bytes > entryLimit) {
    throw new RangeError(`cache entry is ${bytes} bytes, exceeding its limit of ${entryLimit}`)
  }
  await Fs.mkdir(directory, { recursive: true })
  // The shard directory is created here, so it is validated here: a cache
  // directory swapped for an outside link between open and put must not
  // publish outside the workspace.
  await confineDirectory(cacheRoot, directory, "cache shard directory")
  const { handle, temp } = await createTemp(directory, NodePath.basename(path), openTemp)
  let tempConsumed = false
  let primary: { readonly cause: unknown } | undefined
  try {
    await writeContents(handle, text)
    await syncHandle(handle)
  } catch (cause) {
    primary = { cause }
  }
  try {
    await closeHandle(handle)
  } catch (cause) {
    primary = primary === undefined
      ? { cause }
      : { cause: combinedFailure(primary.cause, cause, "temporary file close also failed") }
  }
  if (primary === undefined) {
    try {
      tempConsumed = await renameTolerantly(temp, path, key, rename, platform)
    } catch (cause) {
      primary = { cause }
    }
  }
  if (!tempConsumed) {
    try {
      await removeTemp(temp)
    } catch (cause) {
      primary = primary === undefined
        ? {
          cause: new Error(
            `the entry was published but the temporary file ${temp} could not be removed: ${failureMessage(cause)}`
          )
        }
        : {
          cause: combinedFailure(
            primary.cause,
            cause,
            `temporary file ${temp} cleanup also failed`
          )
        }
    }
  }
  if (primary !== undefined) throw primary.cause
  await syncDirectory(directory, openDirectory, syncHandle, closeHandle)
}

/**
 * Bounds one asynchronous operation with a real deadline.
 *
 * Aborting the signal is a request, not a guarantee: a custom `fetch`, a
 * polyfill, or a body that never ends is free to ignore it, and the previous
 * implementation then waited forever with a timer that had already fired. The
 * deadline is therefore a race the timer can win on its own. The signal is
 * still aborted so a cooperating implementation releases its socket, and the
 * losing promise's rejection is absorbed so an abort that arrives after the
 * race never surfaces as an unhandled rejection.
 */
/** A remote exchange that outlived its deadline. */
class RemoteTimeout extends Error {}

/** A split credential has no writer in this job. Remote reads stay available. */
class ReadOnlyPublication extends Error {}

/** A remote CAS answer this client cannot use, or the run of timeouts that disables the remote. */
class RemoteCasFailure extends Data.TaggedError("smithers-build/RemoteCasFailure")<{ readonly message: string }> {}

const isCallerAbort = (cause: unknown): boolean =>
  cause instanceof RestoreBudgetExceeded || cause instanceof LookupCancelled

const abortableSleep = (milliseconds: number, signal?: AbortSignal): Promise<void> => {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new LookupCancelled({ reason: "aborted" }))
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason ?? new LookupCancelled({ reason: "aborted" }))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, milliseconds)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

const withDeadline = async <A>(
  operation: "get" | "put" | "findMissing",
  milliseconds: number,
  run: (signal: AbortSignal) => Promise<A>,
  outerSignal?: AbortSignal
): Promise<A> => {
  if (outerSignal?.aborted) throw outerSignal.reason ?? new LookupCancelled({ reason: "aborted" })
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onOuterAbort: (() => void) | undefined
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const cause = new RemoteTimeout(`remote cache ${operation} timed out after ${milliseconds}ms`)
      controller.abort(cause)
      reject(cause)
    }, milliseconds)
    if (outerSignal !== undefined) {
      onOuterAbort = (): void => {
        const reason = outerSignal.reason ?? new LookupCancelled({ reason: "aborted" })
        controller.abort(reason)
        reject(reason)
      }
      outerSignal.addEventListener("abort", onOuterAbort, { once: true })
    }
  })
  const running = Promise.resolve().then(() => run(controller.signal))
  running.catch(() => undefined)
  try {
    return await Promise.race([running, expiry])
  } finally {
    clearTimeout(timer)
    if (outerSignal !== undefined && onOuterAbort !== undefined) {
      outerSignal.removeEventListener("abort", onOuterAbort)
    }
  }
}

const cancelBody = cancelStream

/**
 * Reads a response body with a hard byte ceiling.
 *
 * `Content-Length` is checked first when the server declares one, so an
 * oversize body is refused before a byte is transferred. It is only a hint,
 * and a chunked or streaming body declares nothing at all, so the stream is
 * also read incrementally and abandoned the moment the accumulated length
 * passes the limit. `response.text()` and `response.json()` have neither
 * property: both buffer whatever arrives.
 */
const readBoundedBytes = (
  response: TransportResponse,
  limit: number,
  signal?: AbortSignal
): Promise<Buffer | undefined> => readBoundedStreamBytes(response, limit, maximumRemoteBodyChunks, signal)

const readBoundedBody = async (
  response: TransportResponse,
  limit: number,
  signal?: AbortSignal
): Promise<string | undefined> => {
  const bytes = await readBoundedBytes(response, limit, signal)
  if (bytes === undefined) return undefined
  try {
    return utf8Decoder.decode(bytes)
  } catch {
    return undefined
  }
}

const maximumRemoteTimeoutMs = 5 * 60 * 1000

/** Validates programmatic deadline overrides before a timer or filesystem mutation. */
const validateTimeouts = (
  value: unknown
): { readonly get: number; readonly put: number } => {
  if (value === undefined) return remoteTimeouts
  const record = plainDataRecord(value, "remote cache timeouts")
  exactDataKeys(record, timeoutKeys, "remote cache timeouts")
  const timeouts = {
    get: dataMember(record, "get", "remote cache timeouts"),
    put: dataMember(record, "put", "remote cache timeouts")
  }
  for (const operation of ["get", "put"] as const) {
    const milliseconds = timeouts[operation]
    if (
      typeof milliseconds !== "number" ||
      !Number.isSafeInteger(milliseconds) ||
      milliseconds < 1 ||
      milliseconds > maximumRemoteTimeoutMs
    ) {
      throw new TypeError(
        `remote cache ${operation} timeout must be an integer from 1 to ${maximumRemoteTimeoutMs}, ` +
          `received ${typeof milliseconds === "number" ? String(milliseconds) : typeof milliseconds}`
      )
    }
  }
  return { get: timeouts.get as number, put: timeouts.put as number }
}

/**
 * Options for {@link openCache}.
 *
 * @category models
 * @since 0.1.0
 * @slop
 */
export interface OpenCacheOptions {
  /** Host-only partition for local action metadata. Does not affect the remote key or content digests. */
  readonly localMetadataPartition?: string | undefined
  readonly workspaceRoot: string
  readonly cacheDirectory?: string | undefined
  readonly endpoint?: string | undefined
  /** Reads the bearer token at the instant an outbound request is built. */
  readonly readToken?: (() => string | undefined) | undefined
  /**
   * Reads the bearer token publications authenticate with. Omitted means the
   * deployment has one credential, and `readToken` serves both directions,
   * which is what every caller did before the credential split existed.
   */
  readonly writeToken?: (() => string | undefined) | undefined
  /**
   * The trust domain this process publishes into. Omitted means the trusted
   * one, whose keys are exactly the content keys the planner computes.
   */
  readonly publishNamespace?: string | undefined
  readonly fetch?: typeof globalThis.fetch | undefined
  readonly warn?: ((line: string) => void) | undefined
  /** Overrides metadata and artifact request deadlines; each includes its body. */
  readonly timeouts?: { readonly get: number; readonly put: number } | undefined
  readonly io?: CacheIo | undefined
  /** The host whose publication rules apply; a POSIX host can ask for the Windows answer. */
  readonly platform?: NodeJS.Platform | undefined
  /** Adaptive restore-vs-rerun cost policy and local economics persistence. */
  readonly adaptiveRestore?: AdaptiveRestoreOptions | undefined
  /** Opt-in granular operator telemetry (off by default unless `SMITHERS_CACHE_TELEMETRY` is set). */
  readonly telemetry?: boolean | CacheTelemetryOptions | undefined
}

interface NormalizedOpenCacheOptions {
  readonly localMetadataPartition: string | undefined
  readonly workspaceRoot: string
  readonly cacheDirectory: string
  readonly endpoint: string | undefined
  readonly readToken: () => string | undefined
  readonly writeToken: () => string | undefined
  readonly publishNamespace: string | undefined
  readonly customFetch: typeof globalThis.fetch | undefined
  readonly warn: (line: string) => void
  readonly timeouts: { readonly get: number; readonly put: number }
  readonly artifactTimeouts: { readonly get: number; readonly put: number }
  readonly io: CacheIo
  readonly platform: NodeJS.Platform
  readonly adaptiveRestore: NormalizedAdaptiveRestoreOptions
  readonly telemetry: NormalizedTelemetryConfig
}

/** A rejected cache setting with a diagnostic the operator can act on. */
class CacheConfigurationError extends Data.TaggedError("smithers-build/CacheConfigurationError")<{
  readonly message: string
}> {
  constructor(message: string) {
    super({ message })
  }
}

const normalizeEndpoint = (value: unknown): string | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== "string") throw new CacheConfigurationError("remote cache endpoint must be a string")
  if (value.length > 8 * 1024) {
    throw new CacheConfigurationError("remote cache endpoint must be bounded well-formed text")
  }
  const trimmed = value.trim()
  if (trimmed === "") return undefined
  if (trimmed.length > 8 * 1024 || !isWellFormedText(trimmed)) {
    throw new CacheConfigurationError("remote cache endpoint must be bounded well-formed text")
  }
  let endpoint: URL
  try {
    endpoint = new URL(trimmed)
  } catch {
    throw new CacheConfigurationError("remote cache endpoint must be an absolute URL")
  }
  const loopback = endpoint.hostname === "localhost" || endpoint.hostname === "127.0.0.1" ||
    endpoint.hostname === "[::1]"
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && loopback)) {
    throw new CacheConfigurationError("remote cache endpoint must use HTTPS (HTTP is allowed only on loopback)")
  }
  if (endpoint.username !== "" || endpoint.password !== "") {
    throw new CacheConfigurationError("remote cache endpoint must not contain credentials")
  }
  if (endpoint.search !== "" || endpoint.hash !== "") {
    throw new CacheConfigurationError("remote cache endpoint must not contain a query or fragment")
  }
  return endpoint.href.replace(/\/+$/, "")
}

const normalizeCacheIo = (value: unknown): CacheIo => {
  if (value === undefined) return Object.freeze({})
  const record = plainDataRecord(value, "cache I/O overrides")
  exactDataKeys(record, cacheIoKeys, "cache I/O overrides")
  const methods = Object.fromEntries(
    cacheIoNames.map((name) => [name, dataMember(record, name, "cache I/O overrides")])
  )
  for (const name of cacheIoNames) {
    const method = methods[name]
    if (method !== undefined && typeof method !== "function") {
      throw new TypeError(`cache I/O override ${name} must be a function`)
    }
  }
  return Object.freeze({
    ...(methods["openTemp"] === undefined ? {} : { openTemp: methods["openTemp"] as NonNullable<CacheIo["openTemp"]> }),
    ...(methods["statHandle"] === undefined
      ? {}
      : { statHandle: methods["statHandle"] as NonNullable<CacheIo["statHandle"]> }),
    ...(methods["rename"] === undefined ? {} : { rename: methods["rename"] as NonNullable<CacheIo["rename"]> }),
    ...(methods["writeContents"] === undefined
      ? {}
      : { writeContents: methods["writeContents"] as NonNullable<CacheIo["writeContents"]> }),
    ...(methods["openDirectory"] === undefined
      ? {}
      : { openDirectory: methods["openDirectory"] as NonNullable<CacheIo["openDirectory"]> }),
    ...(methods["beforeBlobSync"] === undefined
      ? {}
      : { beforeBlobSync: methods["beforeBlobSync"] as NonNullable<CacheIo["beforeBlobSync"]> }),
    ...(methods["syncHandle"] === undefined
      ? {}
      : { syncHandle: methods["syncHandle"] as NonNullable<CacheIo["syncHandle"]> }),
    ...(methods["closeHandle"] === undefined
      ? {}
      : { closeHandle: methods["closeHandle"] as NonNullable<CacheIo["closeHandle"]> }),
    ...(methods["removeTemp"] === undefined
      ? {}
      : { removeTemp: methods["removeTemp"] as NonNullable<CacheIo["removeTemp"]> })
  })
}

const namespaceName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/**
 * Validates the trust domain a process publishes into.
 *
 * The published key is `<namespace>/<key>` and a content key is bare hex, so a
 * namespace that cannot contain a separator cannot name a key any trusted
 * build computes. An unusable value fails the command: a job that meant to
 * publish somewhere untrusted must not silently publish to trunk instead.
 *
 * @category validation
 * @since 0.1.0
 * @slop
 */
export const normalizePublishNamespace = (
  value: unknown,
  what = "remote cache publishNamespace"
): string | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !namespaceName.test(value)) {
    throw new CacheConfigurationError(
      `${what} must be 1 to 64 characters of letters, digits, dots, underscores, and dashes, ` +
        "starting with a letter or digit"
    )
  }
  return value
}

/**
 * The trust domain a `SMITHERS_CACHE_NAMESPACE` value names.
 *
 * Unset or blank is the trusted keyspace: a post-merge publisher leaves the
 * variable out, and a CI job on `main` renders it empty, so both publish and
 * read the bare content key. Any other value must be a usable namespace.
 *
 * @category validation
 * @since 0.1.0
 */
export const publishNamespaceFromEnvironment = (value: string | undefined): string | undefined => {
  const declared = value?.trim()
  return declared === undefined || declared === ""
    ? undefined
    : normalizePublishNamespace(declared, "SMITHERS_CACHE_NAMESPACE")
}

const normalizeAdaptiveRestore = (value: unknown): NormalizedAdaptiveRestoreOptions => {
  if (value === undefined) return defaultAdaptiveRestoreOptions
  const record = plainDataRecord(value, "remote cache adaptiveRestore")
  exactDataKeys(record, adaptiveRestoreKeys, "remote cache adaptiveRestore")
  const mode = dataMember(record, "mode", "remote cache adaptiveRestore") ?? defaultAdaptiveRestoreOptions.mode
  const minWaitMs = dataMember(record, "minWaitMs", "remote cache adaptiveRestore") ??
    defaultAdaptiveRestoreOptions.minWaitMs
  const maxWaitMs = dataMember(record, "maxWaitMs", "remote cache adaptiveRestore") ??
    defaultAdaptiveRestoreOptions.maxWaitMs
  const waitBudgetRatio = dataMember(record, "waitBudgetRatio", "remote cache adaptiveRestore") ??
    defaultAdaptiveRestoreOptions.waitBudgetRatio
  const skipRatio = dataMember(record, "skipRatio", "remote cache adaptiveRestore") ??
    defaultAdaptiveRestoreOptions.skipRatio
  const minExecutionSampleMs = dataMember(record, "minExecutionSampleMs", "remote cache adaptiveRestore") ??
    defaultAdaptiveRestoreOptions.minExecutionSampleMs
  const probeEverySkips = dataMember(record, "probeEverySkips", "remote cache adaptiveRestore") ??
    defaultAdaptiveRestoreOptions.probeEverySkips
  const persist = dataMember(record, "persist", "remote cache adaptiveRestore") ??
    defaultAdaptiveRestoreOptions.persist

  if (mode !== "enforce" && mode !== "observe" && mode !== "off") {
    throw new TypeError("remote cache adaptiveRestore.mode must be \"enforce\", \"observe\", or \"off\"")
  }
  if (
    typeof minWaitMs !== "number" || !Number.isSafeInteger(minWaitMs) || minWaitMs < 1 ||
    minWaitMs > maximumRemoteTimeoutMs
  ) {
    throw new TypeError(`remote cache adaptiveRestore.minWaitMs must be an integer from 1 to ${maximumRemoteTimeoutMs}`)
  }
  if (
    typeof maxWaitMs !== "number" || !Number.isSafeInteger(maxWaitMs) || maxWaitMs < minWaitMs ||
    maxWaitMs > maximumRemoteTimeoutMs
  ) {
    throw new TypeError(
      `remote cache adaptiveRestore.maxWaitMs must be an integer from ${minWaitMs} to ${maximumRemoteTimeoutMs}`
    )
  }
  if (
    typeof waitBudgetRatio !== "number" || !Number.isFinite(waitBudgetRatio) || waitBudgetRatio <= 0 ||
    waitBudgetRatio > 10
  ) {
    throw new TypeError("remote cache adaptiveRestore.waitBudgetRatio must be a finite number in (0, 10]")
  }
  if (typeof skipRatio !== "number" || !Number.isFinite(skipRatio) || skipRatio <= 0 || skipRatio > 10) {
    throw new TypeError("remote cache adaptiveRestore.skipRatio must be a finite number in (0, 10]")
  }
  if (
    typeof minExecutionSampleMs !== "number" || !Number.isFinite(minExecutionSampleMs) ||
    minExecutionSampleMs < 0 || minExecutionSampleMs > maximumRemoteTimeoutMs
  ) {
    throw new TypeError(
      `remote cache adaptiveRestore.minExecutionSampleMs must be a finite number from 0 to ${maximumRemoteTimeoutMs}`
    )
  }
  if (
    typeof probeEverySkips !== "number" || !Number.isSafeInteger(probeEverySkips) || probeEverySkips < 1 ||
    probeEverySkips > 10_000
  ) {
    throw new TypeError("remote cache adaptiveRestore.probeEverySkips must be an integer from 1 to 10000")
  }
  if (typeof persist !== "boolean") {
    throw new TypeError("remote cache adaptiveRestore.persist must be a boolean")
  }
  return Object.freeze({
    mode,
    minWaitMs,
    maxWaitMs,
    waitBudgetRatio,
    skipRatio,
    minExecutionSampleMs,
    probeEverySkips,
    persist
  })
}

const normalizeTelemetry = (value: unknown, warn: (line: string) => void): NormalizedTelemetryConfig => {
  if (value === undefined) return telemetryFromEnvironment(process.env["SMITHERS_CACHE_TELEMETRY"], warn)
  if (typeof value === "boolean") {
    return Object.freeze({ enabled: value, onEvent: undefined, log: value ? warn : undefined, json: false })
  }
  const record = plainDataRecord(value, "remote cache telemetry")
  exactDataKeys(record, telemetryKeys, "remote cache telemetry")
  const enabledRaw = dataMember(record, "enabled", "remote cache telemetry")
  const onEvent = dataMember(record, "onEvent", "remote cache telemetry")
  const log = dataMember(record, "log", "remote cache telemetry")
  const json = dataMember(record, "json", "remote cache telemetry") ?? false
  if (enabledRaw !== undefined && typeof enabledRaw !== "boolean") {
    throw new TypeError("remote cache telemetry.enabled must be a boolean")
  }
  if (onEvent !== undefined && typeof onEvent !== "function") {
    throw new TypeError("remote cache telemetry.onEvent must be a function")
  }
  if (log !== undefined && typeof log !== "function") {
    throw new TypeError("remote cache telemetry.log must be a function")
  }
  if (typeof json !== "boolean") {
    throw new TypeError("remote cache telemetry.json must be a boolean")
  }
  const enabled = enabledRaw ?? (onEvent !== undefined || log !== undefined || json)
  const resolvedLog = !enabled
    ? undefined
    : log !== undefined
    ? (log as (line: string) => void)
    : onEvent === undefined
    ? warn
    : undefined
  return Object.freeze({
    enabled,
    onEvent: enabled ? (onEvent as ((event: CacheTelemetryEvent) => void) | undefined) : undefined,
    log: resolvedLog,
    json
  })
}

const normalizeGetOptions = (value: unknown): CacheGetOptions => {
  if (value === undefined) return emptyGetOptions
  const record = plainDataRecord(value, "cache get options")
  exactDataKeys(record, getOptionKeys, "cache get options")
  const signal = dataMember(record, "signal", "cache get options")
  const localOnly = dataMember(record, "localOnly", "cache get options")
  if (localOnly !== undefined && typeof localOnly !== "boolean") {
    throw new TypeError("cache get localOnly must be a boolean")
  }
  const expectedExecutionMs = dataMember(record, "expectedExecutionMs", "cache get options")
  const maxRestoreWaitMs = dataMember(record, "maxRestoreWaitMs", "cache get options")
  const target = dataMember(record, "target", "cache get options")
  const label = dataMember(record, "label", "cache get options")
  const outputsPresent = dataMember(record, "outputsPresent", "cache get options")
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw new TypeError("cache get signal must be an AbortSignal")
  }
  if (
    expectedExecutionMs !== undefined &&
    (typeof expectedExecutionMs !== "number" || !Number.isFinite(expectedExecutionMs) || expectedExecutionMs <= 0)
  ) {
    throw new TypeError("cache get expectedExecutionMs must be a finite positive number")
  }
  if (
    maxRestoreWaitMs !== undefined &&
    (typeof maxRestoreWaitMs !== "number" || !Number.isFinite(maxRestoreWaitMs) || maxRestoreWaitMs < 1 ||
      maxRestoreWaitMs > maximumRemoteTimeoutMs)
  ) {
    throw new TypeError(`cache get maxRestoreWaitMs must be a finite number from 1 to ${maximumRemoteTimeoutMs}`)
  }
  if (target !== undefined && (typeof target !== "string" || target.length === 0 || target.length > 8 * 1024)) {
    throw new TypeError("cache get target must be bounded non-empty text")
  }
  if (label !== undefined && (typeof label !== "string" || label.length === 0 || label.length > 8 * 1024)) {
    throw new TypeError("cache get label must be bounded non-empty text")
  }
  if (outputsPresent !== undefined && typeof outputsPresent !== "function") {
    throw new TypeError("cache get outputsPresent must be a function")
  }
  return {
    ...(signal === undefined ? {} : { signal }),
    ...(localOnly === undefined ? {} : { localOnly }),
    ...(expectedExecutionMs === undefined ? {} : { expectedExecutionMs }),
    ...(maxRestoreWaitMs === undefined ? {} : { maxRestoreWaitMs }),
    ...(target === undefined ? {} : { target }),
    ...(label === undefined ? {} : { label }),
    ...(outputsPresent === undefined
      ? {}
      : { outputsPresent: outputsPresent as NonNullable<CacheGetOptions["outputsPresent"]> })
  }
}

// A caller can abandon an uncooperative workspace check without cancelling
// another caller that shares the same metadata.
const checkWorkspace = async (
  check: NonNullable<CacheGetOptions["outputsPresent"]>,
  entry: CachedResult,
  signal?: AbortSignal
): Promise<boolean> => {
  if (signal?.aborted) return false
  let onAbort: (() => void) | undefined
  try {
    const pending = Promise.resolve().then(() => check(entry))
    if (signal === undefined) return (await pending) === true
    // Absorb late rejections when the caller's signal wins the race first.
    pending.catch(() => undefined)
    const cancelled = new Promise<false>((resolve) => {
      onAbort = () => resolve(false)
      signal.addEventListener("abort", onAbort, { once: true })
    })
    return (await Promise.race([pending, cancelled])) === true
  } catch {
    return false
  } finally {
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort)
  }
}

const normalizePutCobuild = (value: unknown): CachePutCobuild | undefined => {
  if (value === undefined) return undefined
  const record = plainDataRecord(value, "cache put cobuild")
  exactDataKeys(record, putCobuildKeys, "cache put cobuild")
  const id = dataMember(record, "id", "cache put cobuild")
  const owner = dataMember(record, "owner", "cache put cobuild")
  const isCurrent = dataMember(record, "isCurrent", "cache put cobuild")
  const onPublish = dataMember(record, "onPublish", "cache put cobuild")
  if (typeof id !== "string" || !isCobuildId(id)) {
    throw new TypeError("cache put cobuild id must be 64 lowercase hex characters")
  }
  if (typeof owner !== "string" || !isOwnerNonce(owner)) {
    throw new TypeError("cache put cobuild owner must be 32 lowercase hex characters")
  }
  if (typeof isCurrent !== "function") throw new TypeError("cache put cobuild isCurrent must be a function")
  if (typeof onPublish !== "function") throw new TypeError("cache put cobuild onPublish must be a function")
  return {
    id,
    owner,
    isCurrent: isCurrent as CachePutCobuild["isCurrent"],
    onPublish: onPublish as CachePutCobuild["onPublish"]
  }
}

/** Whether the caller still holds its lease; a check that throws is a lease that is not held. */
const holdsCobuildLease = (cobuild: CachePutCobuild): boolean => {
  try {
    return cobuild.isCurrent() === true
  } catch {
    return false
  }
}

const normalizePutOptions = (
  value: unknown
): {
  readonly shared?: boolean | undefined
  readonly executionDurationMs?: number | undefined
  readonly cobuild?: CachePutCobuild | undefined
} => {
  if (value === undefined) return emptyPutOptions
  const record = plainDataRecord(value, "cache put options")
  exactDataKeys(record, putOptionKeys, "cache put options")
  const shared = dataMember(record, "shared", "cache put options")
  const executionDurationMs = dataMember(record, "executionDurationMs", "cache put options")
  const cobuild = normalizePutCobuild(dataMember(record, "cobuild", "cache put options"))
  if (shared !== undefined && typeof shared !== "boolean") {
    throw new TypeError("cache put shared must be a boolean")
  }
  if (
    executionDurationMs !== undefined &&
    (typeof executionDurationMs !== "number" || !Number.isFinite(executionDurationMs) || executionDurationMs <= 0)
  ) {
    throw new TypeError("cache put executionDurationMs must be a finite positive number")
  }
  return {
    ...(shared === undefined ? {} : { shared }),
    ...(executionDurationMs === undefined ? {} : { executionDurationMs }),
    ...(cobuild === undefined ? {} : { cobuild })
  }
}

const normalizeExecutionObservation = (value: unknown): CacheExecutionObservation => {
  const record = plainDataRecord(value, "cache execution observation")
  exactDataKeys(record, executionObservationKeys, "cache execution observation")
  const key = dataMember(record, "key", "cache execution observation")
  const target = dataMember(record, "target", "cache execution observation")
  const label = dataMember(record, "label", "cache execution observation")
  const durationMs = dataMember(record, "durationMs", "cache execution observation")
  if (typeof key !== "string" || key.length === 0 || key.length > maximumCacheKeyCodeUnits) {
    throw new TypeError(`cache key must contain 1 to ${maximumCacheKeyCodeUnits} UTF-16 code units`)
  }
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs <= 0) {
    throw new TypeError("cache execution observation durationMs must be a finite positive number")
  }
  if (target !== undefined && (typeof target !== "string" || target.length === 0 || target.length > 8 * 1024)) {
    throw new TypeError("cache execution observation target must be bounded non-empty text")
  }
  if (label !== undefined && (typeof label !== "string" || label.length === 0 || label.length > 8 * 1024)) {
    throw new TypeError("cache execution observation label must be bounded non-empty text")
  }
  return {
    key,
    durationMs,
    ...(target === undefined ? {} : { target }),
    ...(label === undefined ? {} : { label })
  }
}

const normalizeOpenCacheOptions = (value: OpenCacheOptions): NormalizedOpenCacheOptions => {
  const record = plainDataRecord(value, "cache options")
  exactDataKeys(record, openCacheOptionKeys, "cache options")
  const localMetadataPartition = dataMember(record, "localMetadataPartition", "cache options")
  if (
    localMetadataPartition !== undefined &&
    (typeof localMetadataPartition !== "string" || !/^[a-f0-9]{64}$/.test(localMetadataPartition))
  ) {
    throw new TypeError("cache local metadata partition must be a SHA-256 digest")
  }
  const timeoutOverride = dataMember(record, "timeouts", "cache options")
  const timeouts = validateTimeouts(timeoutOverride)
  const workspaceRoot = dataMember(record, "workspaceRoot", "cache options")
  const cacheDirectory = dataMember(record, "cacheDirectory", "cache options")
  const readToken = dataMember(record, "readToken", "cache options") ?? (() => undefined)
  // One declared credential keeps serving both directions, so a deployment
  // that has not split its secrets behaves exactly as it did before.
  const writeToken = dataMember(record, "writeToken", "cache options") ?? readToken
  const customFetch = dataMember(record, "fetch", "cache options")
  const warn = dataMember(record, "warn", "cache options") ?? ((line: string) => process.stderr.write(`${line}\n`))
  const platform = dataMember(record, "platform", "cache options") ?? process.platform
  if (
    typeof workspaceRoot !== "string" ||
    workspaceRoot.length === 0 ||
    workspaceRoot.length > 32 * 1024 ||
    !isWellFormedText(workspaceRoot) ||
    workspaceRoot.includes("\0") ||
    Buffer.byteLength(workspaceRoot, "utf8") > 32 * 1024
  ) throw new TypeError("cache workspaceRoot must be bounded non-empty usable text")
  if (cacheDirectory !== undefined && typeof cacheDirectory !== "string") {
    throw new TypeError("cache cacheDirectory must be a string")
  }
  if (
    typeof cacheDirectory === "string" &&
    (cacheDirectory.length > 32 * 1024 || !isWellFormedText(cacheDirectory) || cacheDirectory.includes("\0"))
  ) throw new TypeError("cache cacheDirectory must be bounded usable text")
  if (typeof readToken !== "function") throw new TypeError("remote cache readToken must be a function")
  if (typeof writeToken !== "function") throw new TypeError("remote cache writeToken must be a function")
  if (customFetch !== undefined && typeof customFetch !== "function") {
    throw new TypeError("remote cache fetch must be a function")
  }
  if (typeof warn !== "function") throw new TypeError("remote cache warn must be a function")
  if (typeof platform !== "string") throw new TypeError("cache platform must be a string")
  const warnFn = warn as (line: string) => void
  return Object.freeze({
    workspaceRoot,
    localMetadataPartition,
    cacheDirectory: Config.normalizeCacheDirectory(cacheDirectory ?? Config.defaultCacheDirectory),
    endpoint: normalizeEndpoint(dataMember(record, "endpoint", "cache options")),
    readToken: readToken as () => string | undefined,
    writeToken: writeToken as () => string | undefined,
    publishNamespace: normalizePublishNamespace(dataMember(record, "publishNamespace", "cache options")),
    customFetch: customFetch as typeof globalThis.fetch | undefined,
    warn: warnFn,
    timeouts,
    artifactTimeouts: timeoutOverride === undefined ? remoteArtifactTimeouts : timeouts,
    io: normalizeCacheIo(dataMember(record, "io", "cache options")),
    platform: platform as NodeJS.Platform,
    adaptiveRestore: normalizeAdaptiveRestore(dataMember(record, "adaptiveRestore", "cache options")),
    telemetry: normalizeTelemetry(dataMember(record, "telemetry", "cache options"), warnFn)
  })
}

/** What one bounded remote GET settled on, inside its deadline. */
type Fetched =
  | { readonly _tag: "miss" }
  | { readonly _tag: "busy" }
  | { readonly _tag: "degrade"; readonly status?: number | undefined }
  | { readonly _tag: "aborted" }
  | { readonly _tag: "entry"; readonly result: CachedResult; readonly bytes: number; readonly durationMs: number }

type RemoteGetOutcome =
  | {
    readonly _tag: "entry"
    readonly result: CachedResult
    readonly coalesced: boolean
    readonly bytes: number
    readonly durationMs: number
  }
  | { readonly _tag: "miss"; readonly coalesced: boolean }
  | { readonly _tag: "budget_exceeded"; readonly elapsedMs: number; readonly budgetMs: number }
  | { readonly _tag: "cancelled"; readonly reason: unknown }

type HydrateOutcome =
  | {
    readonly _tag: "hydrated"
    readonly downloadedBytes: number
    readonly downloadedCount: number
    readonly wasProbe: boolean
  }
  | { readonly _tag: "failed" }
  | { readonly _tag: "adaptive_skip"; readonly plan: RestorePlan }
  | {
    readonly _tag: "budget_exceeded"
    readonly elapsedMs: number
    readonly budgetMs: number
    readonly downloadedBytes: number
    readonly artifactCount: number
  }
  | { readonly _tag: "cancelled"; readonly reason: unknown }

interface DownloadOutcome {
  readonly ok: boolean
  readonly bytes: number
}

interface UploadOutcome {
  readonly status: number | "aborted"
  readonly bytes: number
}

/** What became of one remote publication; only `published` stored or confirmed the result entry. */
type RemotePublication = "published" | "lease_lost" | "unpublished"

class RemoteStore {
  private readonly endpoint: string
  private readonly readToken: () => string | undefined
  private readonly writeToken: () => string | undefined
  private readonly publishNamespace: string | undefined
  private readonly transport: EndpointTransport
  private readonly warn: (line: string) => void
  private readonly timeouts: { readonly get: number; readonly put: number }
  private readonly artifactTimeouts: { readonly get: number; readonly put: number }
  private readonly economics: CacheEconomicsStore
  private readonly telemetry: TelemetryCollector
  private readonly beforeBlobSync: CacheIo["beforeBlobSync"]
  private readonly circuit = createRemoteCircuitState()
  // Count completed metadata exchanges, not waiters sharing the same request.
  private lookupTimeouts = 0
  private warnedLookupTimeout = false
  // Every content-store exchange of this handle, across all target workers,
  // shares one adaptive bound with slow-start and AIMD congestion avoidance.
  private readonly transfers: FastAdaptiveLimiter
  // Local artifact work (verification, chunking, assembly, and the exchanges
  // it waits on) shares a fixed bound, which bounds the memory it holds.
  private readonly work: FastAdaptiveLimiter
  // Coalesces concurrent metadata lookups, blob downloads, and blob uploads
  // across callers while preserving per-caller cancellation and wait budgets.
  private readonly metadataGets = createSharedOperationGroup<Fetched>()
  private readonly downloads = createSharedOperationGroup<DownloadOutcome>()
  // A transfer waiter detaches immediately on abort, even during a disk write.
  // Only the local write owns the temporary file, through its final unlink.
  private readonly blobWrites = new Map<AbortSignal, Promise<void>>()
  // Only verified small bodies may leave both permits before publication.
  // Keep this count until cleanup settles, even after timeout or cancellation.
  private publishingSmall = 0
  private readonly waitingSmall = new Set<() => void>()
  private readonly uploads = createSharedOperationGroup<UploadOutcome>()
  // Restores take permits in the order they were requested, so the first
  // target to ask finishes first instead of every target finishing last.
  private restores = 0

  private skipLimit(): void {
    if (!recordLimitWarning(this.circuit)) return
    this.warn("smthrs: remote cache entry exceeds limits; skipped one entry")
  }
  private skipSlowLookup(): void {
    if (!canReadRemote(this.circuit)) return
    this.lookupTimeouts += 1
    if (this.lookupTimeouts >= 3) {
      this.degrade("GET", { cause: new RemoteTimeout("3 consecutive lookup deadlines exceeded") })
    } else if (!this.warnedLookupTimeout) {
      this.warnedLookupTimeout = true
      this.warn(`smthrs: remote cache GET timed out after ${this.timeouts.get}ms; skipped one lookup`)
    }
  }

  private skipSlow(): void {
    if (!recordSlowWarning(this.circuit)) return
    this.warn("smthrs: remote cache findMissing timed out; skipped one publication")
  }

  currentConcurrency(): number {
    return this.transfers.capacity()
  }

  /**
   * Runs one exchange, retrying a `429` (and, when `retryTimeout`, a
   * deadline) on the {@link remoteTransferRetry} schedule. Resolves the last
   * status, `"timeout"` when the deadline outlived the budget, or `"aborted"`
   * when every subscriber detached. Other failures reject at once.
   */
  private async retrying(
    retryTimeout: boolean,
    run: (release: () => void) => Promise<{ readonly status: number; readonly retryAfter?: string | null | undefined }>,
    priority = 0,
    signal?: AbortSignal
  ): Promise<number | "timeout" | "aborted"> {
    let waited = 0
    for (let attempt = 1;; attempt += 1) {
      if (signal?.aborted) return "aborted"
      let outcome: number | "timeout"
      let retryAfterMs = 0
      let epoch = this.transfers.epoch()
      try {
        // Each attempt takes its own permit, so a lowered admission holds
        // back retries too, and a backoff wait holds no permit.
        const answer = await this.transfers(
          (release) => {
            epoch = this.transfers.epoch()
            return run(release)
          },
          priority,
          signal
        )
        outcome = answer.status
        const header = answer.retryAfter?.trim()
        if (header) {
          if (/^\d+$/.test(header)) retryAfterMs = Number(header) * 1000
          else {
            const deadline = Date.parse(header)
            if (Number.isFinite(deadline)) retryAfterMs = Math.max(0, deadline - Date.now())
          }
        }
      } catch (cause) {
        if (isCallerAbort(cause) || signal?.aborted) return "aborted"
        if (!(retryTimeout && cause instanceof RemoteTimeout)) throw cause
        outcome = "timeout"
      }
      if (outcome === 429) {
        this.transfers.busy(epoch)
        this.economics.recordConcurrency(this.transfers.capacity(), true)
        this.telemetry.setConcurrency(this.transfers.capacity(), this.transfers.peak())
      } else if (outcome !== "timeout") {
        if (outcome < 500) {
          this.transfers.admitted()
          this.economics.recordConcurrency(this.transfers.capacity(), false)
          this.telemetry.setConcurrency(this.transfers.capacity(), this.transfers.peak())
        }
        return outcome
      }
      if (signal?.aborted) return "aborted"
      if (!canReadRemote(this.circuit)) return outcome
      const policy = outcome === "timeout" ? remoteTransferRetry.slow : remoteTransferRetry.busy
      const next = RetryPolicy.nextDelay(policy, attempt, { random: Math.random(), elapsedMs: waited })
      if (Option.isNone(next) || retryAfterMs > remoteTransferRetryBudgetMs - waited) return outcome
      if (outcome === 429) this.telemetry.inc("retries429")
      else if (outcome === "timeout") this.telemetry.inc("retriesTimeout")
      const delay = Math.max(next.value, retryAfterMs)
      waited += delay
      try {
        await abortableSleep(delay, signal)
      } catch {
        return "aborted"
      }
    }
  }

  /** Reads missing outputs into the CAS; never writes a declared output path. */
  async hydrate(
    cas: string,
    output: unknown,
    context: {
      readonly emptyAtStart: boolean
      readonly key: string
      readonly target: string
      readonly label: string
      readonly hints: RestoreCostHints
      readonly signal?: AbortSignal | undefined
      readonly startedAtMs: number
      readonly alreadyProbed: boolean
    }
  ): Promise<HydrateOutcome> {
    if (context.signal?.aborted) return { _tag: "cancelled", reason: context.signal.reason }
    // Publications keep priority zero; each restore takes the next ticket.
    this.restores += 1
    const ticket = this.restores
    const hydrationController = new AbortController()
    let budgetTimer: ReturnType<typeof setTimeout> | undefined
    let missingFiles = 0
    let totalBudgetMs: number | undefined
    let wasProbe = context.alreadyProbed
    let downloadedBytes = 0
    let downloadedCount = 0
    let hydrationFailed = false
    const cancelledWrites: Array<Promise<void>> = []
    let abortReason:
      | { readonly _tag: "adaptive_skip"; readonly plan: RestorePlan }
      | { readonly _tag: "budget_exceeded"; readonly elapsedMs: number; readonly budgetMs: number }
      | { readonly _tag: "cancelled"; readonly reason: unknown }
      | undefined

    const onCallerAbort = (): void => {
      const reason = context.signal?.reason
      abortReason ??= { _tag: "cancelled", reason }
      hydrationController.abort(new LookupCancelled({ reason }))
    }
    context.signal?.addEventListener("abort", onCallerAbort, { once: true })

    const ensurePlan = (missingCount: number): boolean => {
      if (missingFiles > 0) return abortReason === undefined && !hydrationFailed
      missingFiles = Math.max(1, missingCount)
      const elapsedSoFar = Math.max(0, performance.now() - context.startedAtMs)
      const plan = this.economics.planHydration(
        context.key,
        context.target,
        context.label,
        missingFiles,
        elapsedSoFar,
        { ...context.hints, alreadyProbed: context.alreadyProbed },
        this.transfers.capacity()
      )
      if (plan.action === "skip_slow_restore") {
        abortReason = { _tag: "adaptive_skip", plan }
        hydrationController.abort(new RestoreBudgetExceeded({ elapsedMs: elapsedSoFar, budgetMs: plan.budgetMs ?? 0 }))
        return false
      }
      if (plan.action === "budget_exceeded") {
        abortReason = { _tag: "budget_exceeded", elapsedMs: elapsedSoFar, budgetMs: plan.budgetMs ?? 0 }
        hydrationController.abort(new RestoreBudgetExceeded({ elapsedMs: elapsedSoFar, budgetMs: plan.budgetMs ?? 0 }))
        return false
      }
      wasProbe = wasProbe || plan.probe
      if (plan.budgetMs !== undefined) {
        totalBudgetMs = elapsedSoFar + plan.budgetMs
        const budgetCap = totalBudgetMs
        budgetTimer = setTimeout(() => {
          const elapsedMs = Math.max(0, performance.now() - context.startedAtMs)
          abortReason ??= { _tag: "budget_exceeded", elapsedMs, budgetMs: budgetCap }
          hydrationController.abort(new RestoreBudgetExceeded({ elapsedMs, budgetMs: budgetCap }))
        }, plan.budgetMs)
      }
      return true
    }

    const scopedWork: OutputCas.Limiter = async (run) => {
      if (abortReason !== undefined || hydrationFailed || hydrationController.signal.aborted) {
        throw hydrationController.signal.reason ?? new LookupCancelled({ reason: "aborted" })
      }
      return this.work(
        async (release) => {
          if (abortReason !== undefined || hydrationFailed || hydrationController.signal.aborted) {
            throw hydrationController.signal.reason ?? new LookupCancelled({ reason: "aborted" })
          }
          return run(release)
        },
        ticket,
        hydrationController.signal
      )
    }

    try {
      const fetchBlob = async (digest: string, missingCount: number, releaseWork?: () => void) => {
        if (abortReason !== undefined || hydrationFailed || hydrationController.signal.aborted) return false
        if (!ensurePlan(missingCount)) return false
        if (totalBudgetMs !== undefined) {
          const elapsedMs = Math.max(0, performance.now() - context.startedAtMs)
          if (elapsedMs >= totalBudgetMs) {
            abortReason ??= { _tag: "budget_exceeded", elapsedMs, budgetMs: totalBudgetMs }
            hydrationController.abort(new RestoreBudgetExceeded({ elapsedMs, budgetMs: totalBudgetMs }))
            return false
          }
        }
        // One hydration-level budgetTimer aborts hydrationController.signal for
        // every in-flight blob of this restore without allocating a timer per blob.
        const joined = await this.downloads.runOrJoin(
          digest,
          (groupSignal) => this.download(cas, digest, ticket, groupSignal, releaseWork),
          {
            signal: hydrationController.signal,
            startedAtMs: context.startedAtMs
          }
        )
        if (joined._tag === "budget_exceeded") {
          abortReason ??= { _tag: "budget_exceeded", elapsedMs: joined.elapsedMs, budgetMs: joined.budgetMs }
          hydrationController.abort(
            new RestoreBudgetExceeded({ elapsedMs: joined.elapsedMs, budgetMs: joined.budgetMs })
          )
          return false
        }
        if (joined._tag === "cancelled") {
          if (hydrationFailed && abortReason === undefined) return false
          if (joined.reason instanceof RestoreBudgetExceeded) {
            abortReason ??= {
              _tag: "budget_exceeded",
              elapsedMs: joined.reason.elapsedMs,
              budgetMs: joined.reason.budgetMs
            }
          } else {
            abortReason ??= { _tag: "cancelled", reason: joined.reason }
          }
          return false
        }
        if (joined.coalesced) {
          this.telemetry.inc("coalescedDownloads")
          if (joined.value.ok) this.telemetry.addBytes("savedByDedup", joined.value.bytes)
        }
        if (joined.value.ok) {
          downloadedBytes += joined.value.bytes
          downloadedCount += 1
          return { verifiedBytes: joined.value.bytes }
        }
        // Any failed blob (404, 429, or degraded 5xx/transport) dooms this restore;
        // abort sibling downloads belonging solely to this restore immediately, freeing
        // transfer permits, sockets, and pending retry sleeps.
        if (shouldAbortHydrationSiblings(hydrationFailed, abortReason !== undefined)) {
          hydrationFailed = true
          // Abort dispatch is synchronous. Only writes whose transfer lost its last
          // waiter here must finish cleanup before the miss reaches the caller.
          const writing = [...this.blobWrites].filter(([signal]) => !signal.aborted)
          hydrationController.abort(new LookupCancelled({ reason: "hydration_failed" }))
          for (const [signal, write] of writing) if (signal.aborted) cancelledWrites.push(write)
        }
        return false
      }
      const ok = await OutputCas.hydrate(cas, output, fetchBlob, scopedWork, { emptyAtStart: context.emptyAtStart })
      if (abortReason !== undefined) {
        if (abortReason._tag === "adaptive_skip") return abortReason
        if (abortReason._tag === "cancelled") return abortReason
        return {
          _tag: "budget_exceeded",
          elapsedMs: abortReason.elapsedMs,
          budgetMs: abortReason.budgetMs,
          downloadedBytes,
          artifactCount: missingFiles
        }
      }
      return ok ? { _tag: "hydrated", downloadedBytes, downloadedCount, wasProbe } : { _tag: "failed" }
    } catch (cause) {
      if (abortReason !== undefined) {
        if (abortReason._tag === "adaptive_skip") return abortReason
        if (abortReason._tag === "cancelled") return abortReason
        return {
          _tag: "budget_exceeded",
          elapsedMs: abortReason.elapsedMs,
          budgetMs: abortReason.budgetMs,
          downloadedBytes,
          artifactCount: missingFiles
        }
      }
      if (hydrationFailed) return { _tag: "failed" }
      if (cause instanceof RestoreBudgetExceeded) {
        return {
          _tag: "budget_exceeded",
          elapsedMs: cause.elapsedMs,
          budgetMs: cause.budgetMs,
          downloadedBytes,
          artifactCount: missingFiles
        }
      }
      if (isCallerAbort(cause) || context.signal?.aborted) {
        return { _tag: "cancelled", reason: context.signal?.reason ?? cause }
      }
      if (cause instanceof OutputCas.OutputLimitError) this.skipLimit()
      else this.degrade("GET", { cause })
      return { _tag: "failed" }
    } finally {
      clearTimeout(budgetTimer)
      context.signal?.removeEventListener("abort", onCallerAbort)
      if (cancelledWrites.length > 0) await Promise.allSettled(cancelledWrites)
    }
  }

  /** Fetches one verified artifact into the CAS. */
  private async download(
    cas: string,
    digest: string,
    priority: number,
    groupSignal: AbortSignal,
    releaseWork?: () => void
  ): Promise<DownloadOutcome> {
    if (!canReadRemote(this.circuit) || groupSignal.aborted) return { ok: false, bytes: 0 }
    const endSpan = this.telemetry.beginRemoteSpan()
    let downloadedBytes = 0
    try {
      this.telemetry.inc("blobDownloads")
      const status = await this.retrying(
        false,
        (releaseTransfer) =>
          withDeadline("get", this.artifactTimeouts.get, async (signal) => {
            const reqStart = performance.now()
            const response = await this.transport.fetch(`${this.endpoint}/cas/${digest}`, {
              method: "GET",
              headers: this.headers("read"),
              redirect: "error",
              signal
            })
            const ttfbMs = performance.now() - reqStart
            if (response.status !== 200) {
              if (response.status === 404 || response.status === 429) discardResponseBody(response)
              else cancelBody(response.body)
              return { status: response.status, retryAfter: response.headers.get("retry-after") }
            }
            const bodyStart = performance.now()
            const bytes = await readBoundedBytes(response, OutputCas.chunkBytes, signal)
            const bodyMs = performance.now() - bodyStart
            if (bytes === undefined) {
              throw new RemoteCasFailure({ message: "remote CAS body exceeds its bound or is truncated" })
            }
            signal.throwIfAborted()
            if (this.telemetry.enabled) {
              this.telemetry.addPhaseMs("downloadMs", ttfbMs + bodyMs)
              this.telemetry.addBytes("downloaded", bytes.byteLength)
            }
            this.economics.recordBlobDownload(ttfbMs, bodyMs, bytes.byteLength)
            const verifyStart = this.telemetry.enabled ? performance.now() : 0
            // Fill a free writer slot even if verification finished while all
            // slots were busy. Waiting writes keep both permits until promoted.
            let handedOff = false
            const handOff = releaseWork && (() => {
              if (signal.aborted) return
              this.publishingSmall++
              handedOff = true
              releaseTransfer()
              releaseWork()
            })
            const write = OutputCas.writeBlob(
              cas,
              digest,
              bytes,
              signal,
              undefined,
              () => {
                // Count the backing allocation, not just a slice of a larger response.
                if (!handOff || bytes.buffer.byteLength > 64 * 1024) return
                if (this.publishingSmall < remoteTransferConcurrency) handOff()
                else this.waitingSmall.add(handOff)
              },
              this.beforeBlobSync,
              this.telemetry.enabled ? this.telemetry.addPhaseMs : undefined
            )
            this.blobWrites.set(groupSignal, write)
            try {
              await write
            } finally {
              if (handedOff) {
                this.publishingSmall--
                for (const promote of this.waitingSmall) {
                  this.waitingSmall.delete(promote)
                  promote()
                  if (this.publishingSmall === remoteTransferConcurrency) break
                }
              } else if (handOff) {
                this.waitingSmall.delete(handOff)
              }
              this.blobWrites.delete(groupSignal)
            }
            if (this.telemetry.enabled) {
              this.telemetry.addPhaseMs("verificationAndWriteMs", performance.now() - verifyStart)
            }
            downloadedBytes = bytes.byteLength
            return { status: 200 }
          }, groupSignal),
        priority,
        groupSignal
      )
      if (status === 200) return { ok: true, bytes: downloadedBytes }
      if (status === "aborted") return { ok: false, bytes: 0 }
      if (status === 429) {
        this.skipBusy()
        if (this.telemetry.enabled) this.telemetry.emit({ kind: "busy", key: digest, durationMs: 0, detail: "cas_get" })
      } else if (status !== 404) {
        this.degrade("GET", { status: status as number })
      }
      return { ok: false, bytes: 0 }
    } catch (cause) {
      if (isCallerAbort(cause) || groupSignal.aborted) return { ok: false, bytes: 0 }
      this.degrade("GET", { cause })
      return { ok: false, bytes: 0 }
    } finally {
      endSpan()
    }
  }

  private async upload(
    cas: string,
    digests: ReadonlyArray<string>,
    cobuild?: CachePutCobuild
  ): Promise<{ readonly ok: boolean; readonly leaseLost?: boolean | undefined; readonly uploadedBytes: number }> {
    const findMissingBatchSize = 128
    let uploadedBytes = 0
    for (let offset = 0; offset < digests.length; offset += findMissingBatchSize) {
      if (!canPublishRemote(this.circuit)) return { ok: false, uploadedBytes }
      if (offset > 0 && cobuild !== undefined && !holdsCobuildLease(cobuild)) {
        return { ok: false, leaseLost: true, uploadedBytes }
      }
      const batch = digests.slice(offset, offset + findMissingBatchSize)
      const batchSet = new Set(batch)
      // Bulk probes can perform one backend lookup per digest. Keep requests
      // small and allow 25ms per lookup above the metadata publication budget,
      // capped by the artifact budget (including an explicit timeout override).
      const milliseconds = Math.min(this.artifactTimeouts.get, this.timeouts.put + batch.length * 25)
      let missing: Array<string> = []
      const endProbeSpan = this.telemetry.beginRemoteSpan()
      let status: number | "timeout" | "aborted"
      try {
        this.telemetry.inc("findMissingProbes")
        const probeStart = this.telemetry.enabled ? performance.now() : 0
        // findMissing holds no 16 MiB artifact buffer, so it uses `transfers`
        // directly instead of tying up a `this.work` slot across retries.
        status = await this.retrying(true, () =>
          withDeadline("findMissing", milliseconds, async (signal) => {
            const response = await this.transport.fetch(`${this.endpoint}/cas/findMissing`, {
              method: "POST",
              headers: this.headers("write"),
              body: JSON.stringify({ digests: batch }),
              redirect: "error",
              signal
            })
            if (response.status !== 200) {
              if (response.status === 429) discardResponseBody(response)
              else cancelBody(response.body)
              return { status: response.status, retryAfter: response.headers.get("retry-after") }
            }
            const text = await readBoundedBody(response, 128 * 1024, signal)
            if (text === undefined) throw new RemoteCasFailure({ message: "invalid remote CAS missing-digest body" })
            const value = JSON.parse(text) as { missing?: unknown }
            if (value === null || !Array.isArray(value.missing) || value.missing.length > batch.length) {
              throw new RemoteCasFailure({ message: "invalid remote CAS missing-digest list" })
            }
            const seen = new Set<string>()
            for (const digest of value.missing) {
              if (typeof digest !== "string" || !batchSet.has(digest) || seen.has(digest)) {
                throw new RemoteCasFailure({ message: "invalid remote CAS missing-digest list" })
              }
              seen.add(digest)
            }
            missing = value.missing as Array<string>
            return { status: 200 }
          }))
        if (this.telemetry.enabled) this.telemetry.addPhaseMs("findMissingMs", performance.now() - probeStart)
      } finally {
        endProbeSpan()
      }
      const probeDecision = recordFindMissingOutcome(this.circuit, status)
      if (probeDecision === "degrade_timeout") {
        // A slow batch is a busy server, not a dead one: it costs this entry.
        // Only a run of them with no answer between disables the remote.
        this.degrade("PUT", {
          cause: new RemoteCasFailure({
            message: `remote cache findMissing timed out ${findMissingTimeoutLimit} publications in a row`
          })
        })
        return { ok: false, uploadedBytes }
      }
      if (probeDecision === "slow") {
        this.skipSlow()
        return { ok: false, uploadedBytes }
      }
      if (probeDecision === "busy") {
        this.skipBusy()
        return { ok: false, uploadedBytes }
      }
      if (probeDecision === "denied") {
        this.denyPublication()
        return { ok: false, uploadedBytes }
      }
      if (probeDecision === "degrade") {
        this.degrade("PUT", { status: status as number })
        return { ok: false, uploadedBytes }
      }
      for (let index = 0; index < missing.length; index += 1) {
        if (!canPublishRemote(this.circuit)) return { ok: false, uploadedBytes }
        if (index > 0 && cobuild !== undefined && !holdsCobuildLease(cobuild)) {
          return { ok: false, leaseLost: true, uploadedBytes }
        }
        const digest = missing[index]!
        const joined = await this.uploads.runOrJoin(
          digest,
          async (groupSignal): Promise<UploadOutcome> =>
            this.work(async () => {
              const bytes = await OutputCas.readBlob(cas, digest)
              // Zero-copy view onto the verified Buffer avoids allocating and
              // copying up to 16 MiB per upload attempt.
              const payload = new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength)
              const endUploadSpan = this.telemetry.beginRemoteSpan()
              try {
                this.telemetry.inc("blobUploads")
                const reqStart = this.telemetry.enabled ? performance.now() : 0
                const putStatus = await this.retrying(
                  false,
                  () =>
                    withDeadline("put", this.artifactTimeouts.put, async (signal) => {
                      const headers = this.headers("write")
                      headers.set("content-type", "application/octet-stream")
                      const response = await this.transport.fetch(`${this.endpoint}/cas/${digest}`, {
                        method: "PUT",
                        headers,
                        body: payload,
                        redirect: "error",
                        signal
                      })
                      if (response.status === 200 || response.status === 201 || response.status === 429) {
                        discardResponseBody(response)
                      } else {
                        cancelBody(response.body)
                      }
                      return { status: response.status, retryAfter: response.headers.get("retry-after") }
                    }, groupSignal),
                  0,
                  groupSignal
                )
                if ((putStatus === 200 || putStatus === 201) && this.telemetry.enabled) {
                  this.telemetry.addPhaseMs("uploadMs", performance.now() - reqStart)
                  this.telemetry.addBytes("uploaded", bytes.byteLength)
                }
                return { status: putStatus as number | "aborted", bytes: bytes.byteLength }
              } finally {
                endUploadSpan()
              }
            })
        )
        if (joined._tag !== "resolved") return { ok: false, uploadedBytes }
        const putStatus = joined.value.status
        if (joined.coalesced) {
          this.telemetry.inc("coalescedUploads")
          if (putStatus === 200 || putStatus === 201) this.telemetry.addBytes("savedByDedup", joined.value.bytes)
        }
        if (putStatus === 200 || putStatus === 201) {
          uploadedBytes += joined.value.bytes
          continue
        }
        if (putStatus === "aborted") return { ok: false, uploadedBytes }
        if (putStatus === 401 || putStatus === 403) this.denyPublication()
        else if (putStatus === 429) this.skipBusy()
        else this.degrade("PUT", { status: putStatus })
        return { ok: false, uploadedBytes }
      }
    }
    return { ok: true, uploadedBytes }
  }

  constructor(options: {
    readonly endpoint: string
    readonly readToken: () => string | undefined
    readonly writeToken: () => string | undefined
    readonly publishNamespace: string | undefined
    readonly transport: EndpointTransport
    readonly warn: (line: string) => void
    readonly timeouts: { readonly get: number; readonly put: number }
    readonly artifactTimeouts: { readonly get: number; readonly put: number }
    readonly economics: CacheEconomicsStore
    readonly telemetry: TelemetryCollector
    readonly beforeBlobSync: CacheIo["beforeBlobSync"]
  }) {
    this.endpoint = options.endpoint.replace(/\/+$/, "")
    this.readToken = options.readToken
    this.writeToken = options.writeToken
    this.publishNamespace = options.publishNamespace
    this.transport = options.transport
    this.warn = options.warn
    this.timeouts = options.timeouts
    this.artifactTimeouts = options.artifactTimeouts
    this.economics = options.economics
    this.telemetry = options.telemetry
    this.beforeBlobSync = options.beforeBlobSync
    const initialConcurrency = options.economics.warmInitialConcurrency(
      initialRemoteTransferConcurrency,
      remoteTransferConcurrency
    )
    this.transfers = makeFastAdaptiveLimiter(remoteTransferConcurrency, initialConcurrency)
    this.work = makeFastAdaptiveLimiter(remoteTransferConcurrency)
    this.telemetry.setConcurrency(this.transfers.capacity(), this.transfers.peak())
  }

  /**
   * The key one result is published under.
   *
   * Reads always use the bare content key, so an untrusted job still gets
   * every trusted hit. Only publication is namespaced, because publication is
   * the direction that can put a wrong answer where a trusted build will read
   * it. A job that names an untrusted domain therefore publishes into a
   * keyspace nothing trusted ever looks in, which holds even where the
   * credential split does not: a shared credential, or one that leaked.
   */
  private publishedKey(key: string): string {
    return this.publishNamespace === undefined ? key : `${this.publishNamespace}/${key}`
  }

  /**
   * Disables the remote for the rest of the process, naming why.
   *
   * The reason is the HTTP status, or a bounded description of the thrown
   * failure (a timeout, `ENOTFOUND host`, an invalid token) with every
   * credential value redacted, so an operator can tell a misconfigured token
   * from a network outage.
   */
  private degrade(operation: "GET" | "PUT", failure?: { readonly status: number } | { readonly cause: unknown }): void {
    if (!recordDegrade(this.circuit)) return
    const detail = failure === undefined
      ? "request failed"
      : "status" in failure
      ? `HTTP ${failure.status}`
      : this.describe(failure.cause)
    this.telemetry.emit({ kind: "degraded", key: operation, durationMs: 0, detail })
    this.warn(
      `smthrs: remote cache disabled after a failure: ${operation}` +
        (failure === undefined
          ? " request failed"
          : "status" in failure
          ? ` returned HTTP ${failure.status}`
          : ` request failed: ${this.describe(failure.cause)}`)
    )
  }

  /** A bounded, credential-free description of one thrown remote failure. */
  private describe(cause: unknown): string {
    const text = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined
    let message = cause instanceof Error ? cause.message : String(cause)
    const inner = cause instanceof Error ? cause.cause : undefined
    if (typeof inner === "object" && inner !== null) {
      const code = text((inner as { code?: unknown }).code)
      const host = text((inner as { hostname?: unknown }).hostname)
      if (code !== undefined) message += ` (${code}${host === undefined ? "" : ` ${host}`})`
    }
    for (const read of [this.readToken, this.writeToken]) {
      let token: string | undefined
      try {
        token = read()
      } catch {
        token = undefined
      }
      if (typeof token === "string" && token.length >= 4) message = message.split(token).join("[redacted]")
    }
    message = message.replace(/[\u0000-\u001f\u007f]+/g, " ")
    return message.length > 300 ? `${message.slice(0, 300)}...` : message
  }

  /**
   * Records that this credential may read but not publish.
   *
   * A refused publication is the read-only posture working, not a broken
   * remote: an untrusted job is meant to pull everything and publish nothing.
   * Degrading the whole store on it would cost that job every later cache hit
   * in the run, so only publication stops.
   */
  private denyPublication(): void {
    if (!recordPublishDenied(this.circuit)) return
    this.warn("smthrs: remote cache publication refused; this credential may only read")
  }

  /**
   * Records that the remote refused one request because it was busy.
   *
   * A `429` is the server's admission control or a credential budget doing
   * its job, not a broken remote. Only the request it answered is lost: a GET
   * becomes a miss and a PUT drops that one publication. Degrading the store
   * instead would let one busy isolate switch the cache off for the whole run.
   */
  private skipBusy(): void {
    if (!recordBusyWarning(this.circuit)) return
    this.warn("smthrs: remote cache busy (HTTP 429); skipped one request")
  }

  private skipConflict(): void {
    if (!recordConflictWarning(this.circuit)) return
    this.warn("smthrs: remote cache conflict; keeping the first published result")
  }

  private url(key: string): string {
    return `${this.endpoint}/ac/${encodeURIComponent(key)}`
  }

  private headers(direction: "read" | "write"): Headers {
    const headers = new Headers({ "content-type": "application/json" })
    const token = direction === "write" ? this.writeToken() : this.readToken()
    if (
      token !== undefined &&
      (typeof token !== "string" || token.length > 4_096 || !isWellFormedText(token) ||
        /[\u0000-\u001f\u007f]/.test(token) || Buffer.byteLength(token, "utf8") > 4_096)
    ) {
      throw new TypeError("remote cache token must be bounded control-free text")
    }
    // An explicitly separate writer can be unavailable on read-only jobs.
    // Never send anonymous writes in its place. A legacy anonymous endpoint
    // without split credentials still supports local development.
    if (direction === "write" && this.writeToken !== this.readToken && !token?.trim()) {
      throw new ReadOnlyPublication()
    }
    if (token !== undefined && token !== "") {
      headers.set("authorization", `Bearer ${token}`)
    }
    return headers
  }

  async get(key: string, waiter: SharedWaiterOptions = {}): Promise<RemoteGetOutcome> {
    if (!canReadRemote(this.circuit) || !remoteKeySupported(key)) return { _tag: "miss", coalesced: false }
    const joined = await this.metadataGets.runOrJoin(
      key,
      async (groupSignal): Promise<Fetched> => {
        if (!canReadRemote(this.circuit)) return { _tag: "miss" }
        if (groupSignal.aborted) return { _tag: "aborted" }
        const endSpan = this.telemetry.beginRemoteSpan()
        const reqStart = performance.now()
        this.telemetry.inc("metadataRequests")
        try {
          // The whole exchange runs inside one deadline: the request, the body,
          // and the parse. Reading the body outside it left a hung response able
          // to stall the run after the request itself had already come back.
          const fetched = await withDeadline(
            "get",
            this.timeouts.get,
            async (signal): Promise<Fetched> => {
              const response = await this.transport.fetch(this.url(key), {
                method: "GET",
                headers: this.headers("read"),
                redirect: "error",
                signal
              })
              if (response.status === 404) {
                discardResponseBody(response)
                const latency = performance.now() - reqStart
                this.telemetry.addPhaseMs("metadataLookupMs", latency)
                this.economics.recordMetadataLatency(latency)
                return { _tag: "miss" }
              }
              if (response.status === 429) {
                discardResponseBody(response)
                return { _tag: "busy" }
              }
              if (response.status !== 200) {
                cancelBody(response.body)
                return { _tag: "degrade", status: response.status }
              }
              const bytes = await readBoundedBytes(response, remoteEntryLimit, signal)
              if (bytes === undefined) return { _tag: "degrade" }
              let text: string
              try {
                text = utf8Decoder.decode(bytes)
              } catch {
                return { _tag: "degrade" }
              }
              let value: unknown
              try {
                value = JSON.parse(text) as unknown
              } catch {
                return { _tag: "degrade" }
              }
              const envelope = typeof value === "object" && value !== null && !Array.isArray(value) &&
                Object.hasOwn(value, "keyDigest") && Object.hasOwn(value, "result")
              if (envelope && (value as Record<string, unknown>)["keyDigest"] !== key) {
                return { _tag: "degrade" }
              }
              const candidate = envelope ? (value as Record<string, unknown>)["result"] : value
              const decoded = decodeFor(key, candidate)
              if (decoded === null) return { _tag: "degrade" }
              const latency = performance.now() - reqStart
              if (this.telemetry.enabled) {
                this.telemetry.addPhaseMs("metadataLookupMs", latency)
                this.telemetry.addBytes("downloaded", bytes.byteLength)
              }
              this.economics.recordMetadataLatency(latency)
              // The compared remote result has a canonical timestamp. Preserve
              // the publication time in the local receipt and cache inspection.
              const createdAtMs = envelope && Object.hasOwn(value as Record<string, unknown>, "createdAtMs")
                ? (value as Record<string, unknown>)["createdAtMs"]
                : undefined
              if (
                decoded.storedAt === remoteFileResultTimestamp && typeof createdAtMs === "number" &&
                Number.isSafeInteger(createdAtMs) && Math.abs(createdAtMs) <= 8_640_000_000_000_000
              ) {
                return {
                  _tag: "entry",
                  result: Object.freeze({ ...decoded, storedAt: new Date(createdAtMs).toISOString() }),
                  bytes: bytes.byteLength,
                  durationMs: latency
                }
              }
              return { _tag: "entry", result: decoded, bytes: bytes.byteLength, durationMs: latency }
            },
            groupSignal
          )
          if (fetched._tag === "entry" || fetched._tag === "miss") this.lookupTimeouts = 0
          if (fetched._tag === "busy") {
            this.skipBusy()
            if (this.telemetry.enabled) {
              this.telemetry.emit({ kind: "busy", key, durationMs: performance.now() - reqStart, detail: "ac_get" })
            }
          } else if (fetched._tag === "degrade") {
            this.degrade("GET", fetched.status === undefined ? undefined : { status: fetched.status })
          }
          return fetched
        } catch (cause) {
          if (isCallerAbort(cause) || groupSignal.aborted) return { _tag: "aborted" }
          if (cause instanceof RemoteTimeout) this.skipSlowLookup()
          else this.degrade("GET", { cause })
          return { _tag: "miss" }
        } finally {
          endSpan()
        }
      },
      this.telemetry.enabled ? { ...waiter, onJoin: () => this.telemetry.inc("coalescedGets") } : waiter
    )
    if (joined._tag === "cancelled") return { _tag: "cancelled", reason: joined.reason }
    if (joined._tag === "budget_exceeded") {
      return { _tag: "budget_exceeded", elapsedMs: joined.elapsedMs, budgetMs: joined.budgetMs }
    }
    if (joined.coalesced && this.telemetry.enabled && joined.value._tag === "entry") {
      this.telemetry.addBytes("savedByDedup", joined.value.bytes)
      this.telemetry.emit({
        kind: "coalesced",
        key,
        target: joined.value.result.target,
        label: joined.value.result.label,
        durationMs: joined.value.durationMs,
        bytes: joined.value.bytes,
        coalesced: true,
        detail: "ac_get"
      })
    }
    if (joined.value._tag === "entry") {
      return {
        _tag: "entry",
        result: joined.value.result,
        coalesced: joined.coalesced,
        bytes: joined.value.bytes,
        durationMs: joined.value.durationMs
      }
    }
    return { _tag: "miss", coalesced: joined.coalesced }
  }

  /**
   * Publishes one result and says what became of it.
   *
   * With `cobuild`, the lease is asked for before preparation/upload and again
   * immediately before the result entry is sent, and that one request names
   * the lease so the service can refuse a replaced owner with `412`. Blobs are
   * content-addressed and carry no lease. A lost lease costs this publication
   * only: the remote stays enabled and nothing is warned.
   */
  async put(
    key: string,
    result: CachedResult,
    ensureContentRoot: () => Promise<{ readonly cas: string }>,
    cobuild?: CachePutCobuild
  ): Promise<RemotePublication> {
    const published = this.publishedKey(key)
    if (!canPublishRemote(this.circuit) || !remoteKeySupported(published)) return "unpublished"
    if (cobuild !== undefined && !holdsCobuildLease(cobuild)) return "lease_lost"
    try {
      // The envelope names the key it is filed under, which is the namespaced
      // one. The result inside keeps the content key it was produced for, so
      // the entry a trusted build reads is byte-identical whoever publishes it.
      // File indexes carry no timestamps or machine identity. The stored
      // result's timestamp is canonical too, so identical publishers agree.
      // Metadata-only results skip CAS confinement, chunking, and the 16 MiB
      // `this.work` queue so cobuild lease holders never stall behind blob I/O.
      const casShape = inspectCasOutput(result.output)
      const encodeEnvelope = (
        remoteResult: CachedResult,
        digests: ReadonlyArray<string>
      ): { readonly body: string; readonly bodyBytes: number; readonly digests: ReadonlyArray<string> } => {
        const body = JSON.stringify({
          keyDigest: published,
          result: remoteResult,
          meta: {
            target: result.target,
            label: result.label,
            exitOk: result.exitOk,
            ...(digests.length === 0 ? {} : {
              boundary: { declaredOutputs: { outputs: digests.map((digest) => ({ digest })) } }
            })
          },
          createdAtMs: Date.parse(result.storedAt)
        })
        const bodyBytes = Buffer.byteLength(body, "utf8")
        if (bodyBytes > remoteEntryLimit) {
          throw new OutputCas.OutputLimitError(`remote cache request exceeds its ${remoteEntryLimit}-byte limit`)
        }
        return { body, bodyBytes, digests }
      }

      let prepared:
        | { readonly body: string; readonly bodyBytes: number; readonly digests: ReadonlyArray<string> }
        | undefined
      let cas: string | undefined
      if (casShape === "none") {
        prepared = encodeEnvelope(result, [])
      } else {
        // In split read/write mode, verify write credentials before touching
        // the content store or chunking large files on disk.
        if (this.writeToken !== this.readToken) this.headers("write")
        try {
          cas = (await ensureContentRoot()).cas
        } catch {
          return "unpublished"
        }
        const casDir = cas
        const prepareStart = this.telemetry.enabled ? performance.now() : 0
        prepared = await this.work(async () => {
          if (!canPublishRemote(this.circuit)) return undefined
          const value = await OutputCas.prepare(casDir, result.output)
          const remoteResult = value.digests.length === 0 ? result : {
            ...result,
            output: value.output,
            storedAt: remoteFileResultTimestamp
          }
          return encodeEnvelope(remoteResult, value.digests)
        })
        if (this.telemetry.enabled) this.telemetry.addPhaseMs("prepareMs", performance.now() - prepareStart)
      }
      if (prepared === undefined || !canPublishRemote(this.circuit)) return "unpublished"
      if (prepared.digests.length > 0) {
        const uploaded = await this.upload(cas!, prepared.digests, cobuild)
        if (uploaded.leaseLost) return "lease_lost"
        if (!uploaded.ok || !canPublishRemote(this.circuit)) return "unpublished"
        this.economics.recordPublicationShape(
          key,
          result.target,
          result.label,
          uploaded.uploadedBytes,
          prepared.digests.length
        )
      }
      const { body, bodyBytes } = prepared
      const endPutSpan = this.telemetry.beginRemoteSpan()
      let status: number | "lease_lost"
      try {
        const putStart = this.telemetry.enabled ? performance.now() : 0
        status = await withDeadline("put", this.timeouts.put, async (signal) => {
          const headers = this.headers("write")
          if (cobuild !== undefined) {
            // Asked last, with no await before the request leaves, so a lease
            // lost during the uploads never reaches the service as a result.
            if (!holdsCobuildLease(cobuild)) return "lease_lost"
            headers.set("Smithers-Cobuild-Id", cobuild.id)
            headers.set("Smithers-Cobuild-Owner", cobuild.owner)
          }
          const response = await this.transport.fetch(this.url(published), {
            method: "PUT",
            headers,
            body,
            redirect: "error",
            signal
          })
          // Draining small bodies or cancelling inside the deadline keeps keep-alive
          // warm without stalling on a server that holds the connection open.
          if (
            response.status === 200 || response.status === 201 || response.status === 409 ||
            response.status === 412 || response.status === 429
          ) {
            discardResponseBody(response)
          } else {
            cancelBody(response.body)
          }
          return response.status
        })
        if ((status === 200 || status === 201) && this.telemetry.enabled) {
          this.telemetry.addPhaseMs("uploadMs", performance.now() - putStart)
          this.telemetry.addBytes("uploaded", bodyBytes)
        }
      } finally {
        endPutSpan()
      }
      // A 412 against a fenced cobuild lease means another runner now owns it.
      switch (recordPutEntryStatus(status, cobuild !== undefined)) {
        case "published":
          return "published"
        case "lease_lost":
          return "lease_lost"
        case "denied":
          this.denyPublication()
          break
        case "busy":
          this.skipBusy()
          break
        case "conflict":
          this.skipConflict()
          break
        case "degrade":
          this.degrade("PUT", { status: status as number })
          break
      }
    } catch (cause) {
      if (cause instanceof ReadOnlyPublication) return "unpublished"
      if (cause instanceof OutputCas.OutputLimitError) this.skipLimit()
      else this.degrade("PUT", { cause })
    }
    return "unpublished"
  }

  async close(): Promise<void> {
    await Promise.all([
      this.metadataGets.drain(250),
      this.downloads.drain(250),
      this.uploads.drain(250)
    ])
    await this.transport.close()
  }
}

/**
 * Opens the workspace cache.
 *
 * Local entries live under `<workspaceRoot>/<cacheDirectory>/cache` as JSON
 * files addressed by sanitized key and published atomically: an exclusively
 * created sibling temporary file is written, synced, and closed before it is
 * renamed onto the entry path, so a reader sees either no entry or the whole
 * entry. The cache directory must stay inside the workspace once symbolic
 * links resolve, checked when it is opened and again when an entry is written.
 * Every entry read from either store is bounded, type-checked, and must name
 * the requested key, so a truncated, oversize, forged, or misfiled entry is a
 * miss rather than another action's result. `cacheDirectory` is the
 * workspace-relative directory the CLI resolved and defaults to `.flows`. When
 * `endpoint` names an HTTP cache, the store also reads through its `/ac`
 * route and the output store's `/cas` routes. A complete local hit never
 * touches the remote. Missing output blobs are verified before hydration;
 * publication uploads all referenced blobs before putting the result entry.
 *
 * @category constructors
 * @since 0.1.0
 * @slop
 */
export const openCache = async (opts: OpenCacheOptions): Promise<CacheStore> => {
  const options = normalizeOpenCacheOptions(opts)
  const workspaceRoot = await Fs.realpath(NodePath.resolve(options.workspaceRoot))
  const cacheRoot = await ensureCacheDirectory(
    workspaceRoot,
    options.cacheDirectory
  )
  const contentRoot = NodePath.join(workspaceRoot, ...options.cacheDirectory.split("/"), "cas")
  // An outside cache directory bounds its own content store.
  const boundary = Config.isOutsideCacheDirectory(options.cacheDirectory) ? NodePath.dirname(cacheRoot) : workspaceRoot
  const cacheBase = NodePath.dirname(cacheRoot)
  const transport = options.endpoint === undefined
    ? null
    : await createEndpointTransport({
      endpoint: options.endpoint,
      customFetch: options.customFetch,
      connections: remoteTransferConcurrency
    })
  const telemetry = createTelemetryCollector(
    options.telemetry,
    transport === null ? "local-only" : transport.kind
  )
  const economics: CacheEconomicsStore | null = options.endpoint === undefined
    ? null
    : await openEconomicsStore({
      cacheBase,
      boundary,
      endpointKey: endpointIdentifier(options.endpoint),
      policy: options.adaptiveRestore
    })
  const remote = options.endpoint === undefined || transport === null || economics === null
    ? null
    : new RemoteStore({
      beforeBlobSync: options.io.beforeBlobSync,
      endpoint: options.endpoint,
      readToken: options.readToken,
      writeToken: options.writeToken,
      publishNamespace: options.publishNamespace,
      transport,
      warn: options.warn,
      timeouts: options.timeouts,
      artifactTimeouts: options.artifactTimeouts,
      economics,
      telemetry
    })
  let contentRootCreated = false
  const ensureContentRoot = async () => {
    const resolved = await Fs.realpath(contentRoot).catch((cause: unknown) => {
      if (errorCode(cause) === "ENOENT") return undefined
      throw cause
    })
    if (resolved !== undefined) {
      if (!inside(boundary, resolved)) {
        throw new CacheConfigurationError(
          `content store leaves its allowed root: ${contentRoot} resolves to ${resolved}`
        )
      }
      if (contentRootCreated) return { cas: contentRoot, created: false }
    }
    // Only the caller that created the CAS itself can skip probing for
    // existing files. A prior ENOENT alone cannot distinguish racing writers.
    const created = await Fs.mkdir(contentRoot, { recursive: true })
    await confineDirectory(boundary, contentRoot, "content store")
    contentRootCreated = true
    return { cas: contentRoot, created: created === contentRoot }
  }
  // Use the local key for both the file name and the key checked inside the file.
  const partition = options.localMetadataPartition
  const localKey = (key: string) =>
    partition === undefined
      ? key
      : "peer-local-" + createHash("sha256").update(partition).update(key).digest("hex")
  const persist = (key: string, result: CachedResult) => {
    const diskKey = localKey(key)
    return writeLocal(
      cacheRoot,
      diskKey,
      partition === undefined ? result : { ...result, key: diskKey },
      options.io,
      options.platform
    )
  }
  // Coalesced remote reads share one frozen CachedResult reference; track which
  // references have been persisted or are being written locally so concurrent
  // callers never perform redundant temp-file writes and fsyncs.
  const persistedResults = new WeakSet<CachedResult>()
  const inflightLocalWrites = new Map<CachedResult, Promise<void>>()
  const writeLocalOnce = async (key: string, entry: CachedResult): Promise<void> => {
    if (persistedResults.has(entry)) return
    const existing = inflightLocalWrites.get(entry)
    if (existing !== undefined) {
      await existing
      return
    }
    const writeStart = telemetry.enabled ? performance.now() : 0
    const write = persist(key, entry)
      .then(() => {
        persistedResults.add(entry)
      })
      .catch(() => undefined)
      .finally(() => {
        if (inflightLocalWrites.get(entry) === write) inflightLocalWrites.delete(entry)
        if (telemetry.enabled) telemetry.addPhaseMs("localWriteMs", performance.now() - writeStart)
      })
    inflightLocalWrites.set(entry, write)
    await write
  }
  const recordCancelled = (
    key: string,
    startedAt: number,
    target?: string,
    label?: string
  ): null => {
    if (telemetry.enabled) {
      const elapsed = performance.now() - startedAt
      telemetry.addLookupMs(elapsed)
      telemetry.inc("cancelledLookups")
      telemetry.emit({ kind: "cancelled", key, target, label, durationMs: elapsed })
    }
    return null
  }
  // Learned economics are written once, when the handle closes: a lookup
  // that rewrote the file would spend on disk the time the cache saves.
  const recordAdaptiveSkip = (
    key: string,
    startedAt: number,
    plan: RestorePlan,
    phase: "pre_metadata" | "hydration",
    target?: string,
    label?: string
  ): null => {
    if (telemetry.enabled) {
      const elapsed = performance.now() - startedAt
      const saved = Math.max(0, (plan.predictedRestoreMs ?? 0) - (plan.expectedExecutionMs ?? 0))
      telemetry.addLookupMs(elapsed)
      telemetry.inc("adaptiveSkips")
      telemetry.inc("misses")
      if (plan.estimatedBytes > 0) telemetry.addBytes("avoidedBySkip", plan.estimatedBytes)
      telemetry.addAdaptiveSavingsMs(saved)
      if (target !== undefined && label !== undefined) {
        telemetry.recordTargetOutcome({ target, label, outcome: "adaptive_skip", estimatedMsSaved: saved })
      }
      telemetry.emit({
        kind: "adaptive_skip",
        key,
        target,
        label,
        durationMs: elapsed,
        bytes: plan.estimatedBytes,
        expectedExecutionMs: plan.expectedExecutionMs,
        predictedRestoreMs: plan.predictedRestoreMs,
        detail: phase
      })
      telemetry.logAdaptiveDecision(
        "adaptive_skip",
        label ?? key,
        `predicted ${Math.round(plan.predictedRestoreMs ?? 0)}ms vs recent local ${
          Math.round(plan.expectedExecutionMs ?? 0)
        }ms`
      )
    }
    economics?.recordPendingMiss(key)
    return null
  }
  const recordBudgetExceeded = (
    key: string,
    startedAt: number,
    elapsedMs: number,
    budgetMs: number,
    bytesReceived: number,
    artifactCount: number,
    target?: string,
    label?: string
  ): null => {
    economics?.recordSlowAbort(key, target, label, elapsedMs, bytesReceived, artifactCount)
    if (telemetry.enabled) {
      const totalElapsed = performance.now() - startedAt
      telemetry.addLookupMs(totalElapsed)
      telemetry.inc("budgetExceeded")
      telemetry.inc("misses")
      if (target !== undefined && label !== undefined) {
        telemetry.recordTargetOutcome({ target, label, outcome: "budget_exceeded", durationMs: totalElapsed })
      }
      const expectedExec = economics?.expectedExecutionMs(key, target, label)
      telemetry.emit({
        kind: "budget_exceeded",
        key,
        target,
        label,
        durationMs: totalElapsed,
        bytes: bytesReceived,
        expectedExecutionMs: expectedExec,
        detail: `budget=${Math.round(budgetMs)}ms`
      })
      telemetry.logAdaptiveDecision(
        "budget_exceeded",
        label ?? key,
        `waited ${Math.round(elapsedMs)}ms (budget ${Math.round(budgetMs)}ms)`
      )
    }
    economics?.recordPendingMiss(key)
    return null
  }
  return {
    async get(key: string, rawOptions?: CacheGetOptions): Promise<CachedResult | null> {
      const getOptions = normalizeGetOptions(rawOptions)
      const trackTime = telemetry.enabled || remote !== null
      const lookupStart = trackTime ? performance.now() : 0
      if (getOptions.signal?.aborted) {
        return recordCancelled(key, lookupStart, getOptions.target, getOptions.label)
      }
      const localReadStart = telemetry.enabled ? performance.now() : 0
      const disk = await readLocal(cacheRoot, localKey(key), options.io)
      const local = disk === null || partition === undefined ? disk : Object.freeze({ ...disk, key })
      if (telemetry.enabled) telemetry.addPhaseMs("localReadMs", performance.now() - localReadStart)
      if (getOptions.signal?.aborted) {
        return recordCancelled(key, lookupStart, local?.target ?? getOptions.target, local?.label ?? getOptions.label)
      }
      if (getOptions.localOnly || remote === null || economics === null) {
        if (telemetry.enabled) {
          const elapsed = performance.now() - lookupStart
          telemetry.addLookupMs(elapsed)
          if (local !== null) {
            telemetry.inc("localHits")
            telemetry.recordTargetOutcome({ target: local.target, label: local.label, outcome: "local_hit" })
            telemetry.emit({ kind: "local_hit", key, target: local.target, label: local.label, durationMs: elapsed })
          } else {
            telemetry.inc("misses")
            telemetry.emit({
              kind: "miss",
              key,
              target: getOptions.target,
              label: getOptions.label,
              durationMs: elapsed
            })
          }
        }
        return local
      }

      const hints: RestoreCostHints = {
        expectedExecutionMs: getOptions.expectedExecutionMs,
        maxRestoreWaitMs: getOptions.maxRestoreWaitMs,
        target: local?.target ?? getOptions.target,
        label: local?.label ?? getOptions.label,
        maySkipHydration: getOptions.outputsPresent !== undefined
      }
      let result: CachedResult | null = local
      let metadataFromRemote = false
      let metadataBytes = 0
      let metadataCoalesced = false
      let wasProbe = false

      if (result === null) {
        const prePlan = economics.planPreMetadata(key, hints, remote.currentConcurrency())
        wasProbe = prePlan.probe
        if (prePlan.action === "skip_slow_restore") {
          return recordAdaptiveSkip(key, lookupStart, prePlan, "pre_metadata", hints.target, hints.label)
        }
        const fetched = await remote.get(key, {
          signal: getOptions.signal,
          budgetMs: prePlan.budgetMs,
          startedAtMs: lookupStart
        })
        if (fetched._tag === "cancelled") {
          return recordCancelled(key, lookupStart, hints.target, hints.label)
        }
        if (fetched._tag === "budget_exceeded") {
          return recordBudgetExceeded(
            key,
            lookupStart,
            fetched.elapsedMs,
            fetched.budgetMs,
            0,
            0,
            hints.target,
            hints.label
          )
        }
        if (fetched._tag === "miss") {
          economics.recordPendingMiss(key)
          if (telemetry.enabled) {
            const elapsed = performance.now() - lookupStart
            telemetry.addLookupMs(elapsed)
            telemetry.inc("misses")
            telemetry.emit({
              kind: "miss",
              key,
              target: hints.target,
              label: hints.label,
              durationMs: elapsed,
              coalesced: fetched.coalesced
            })
          }
          return null
        }
        result = fetched.result
        metadataFromRemote = true
        metadataBytes = fetched.bytes
        metadataCoalesced = fetched.coalesced
      }

      const resolvedHints: RestoreCostHints = {
        ...hints,
        target: result.target,
        label: result.label
      }
      const casShape = inspectCasOutput(result.output)
      const hasArtifacts = casShape !== "none"
      let verifiedWorkspaceFastPath = false
      if (casShape === "files" && result.exitOk && getOptions.outputsPresent !== undefined) {
        verifiedWorkspaceFastPath = await checkWorkspace(getOptions.outputsPresent, result, getOptions.signal)
        if (getOptions.signal?.aborted) {
          return recordCancelled(key, lookupStart, result.target, result.label)
        }
      }

      let hydratedBytes = 0
      let hydratedArtifacts = 0
      if (hasArtifacts && !verifiedWorkspaceFastPath) {
        try {
          const { cas, created } = await ensureContentRoot()
          const hydrate = (entry: CachedResult, emptyAtStart: boolean) =>
            remote.hydrate(cas, entry.output, {
              emptyAtStart,
              key,
              target: entry.target,
              label: entry.label,
              hints: resolvedHints,
              signal: getOptions.signal,
              startedAtMs: lookupStart,
              alreadyProbed: wasProbe
            })
          let hydrated = await hydrate(result, created)
          if (hydrated._tag === "failed" && local !== null) {
            // Legacy local manifests can lack the remote chunk index. Use
            // the original deadline for both the fallback lookup and retry.
            const plan = economics.planPreMetadata(key, resolvedHints, remote.currentConcurrency())
            if (plan.action === "skip_slow_restore") {
              return recordAdaptiveSkip(key, lookupStart, plan, "pre_metadata", result.target, result.label)
            }
            wasProbe = plan.probe
            const fallback = await remote.get(key, {
              signal: getOptions.signal,
              budgetMs: plan.budgetMs,
              startedAtMs: lookupStart
            })
            if (fallback._tag === "cancelled") {
              return recordCancelled(key, lookupStart, result.target, result.label)
            }
            if (fallback._tag === "budget_exceeded") {
              return recordBudgetExceeded(
                key,
                lookupStart,
                fallback.elapsedMs,
                fallback.budgetMs,
                0,
                0,
                result.target,
                result.label
              )
            }
            if (fallback._tag !== "entry") return local
            result = fallback.result
            metadataFromRemote = true
            metadataBytes = fallback.bytes
            metadataCoalesced = fallback.coalesced
            hydrated = await hydrate(result, false)
          }
          if (hydrated._tag === "cancelled") {
            return recordCancelled(key, lookupStart, result.target, result.label)
          }
          if (hydrated._tag === "adaptive_skip") {
            return recordAdaptiveSkip(key, lookupStart, hydrated.plan, "hydration", result.target, result.label)
          }
          if (hydrated._tag === "budget_exceeded") {
            return recordBudgetExceeded(
              key,
              lookupStart,
              hydrated.elapsedMs,
              hydrated.budgetMs,
              hydrated.downloadedBytes,
              hydrated.artifactCount,
              result.target,
              result.label
            )
          }
          if (hydrated._tag === "failed") {
            if (local !== null) return local
            economics.recordPendingMiss(key)
            if (telemetry.enabled) {
              const elapsed = performance.now() - lookupStart
              telemetry.addLookupMs(elapsed)
              telemetry.inc("misses")
              telemetry.emit({ kind: "miss", key, target: result.target, label: result.label, durationMs: elapsed })
            }
            return null
          }
          hydratedBytes = hydrated.downloadedBytes
          hydratedArtifacts = hydrated.downloadedCount
          wasProbe = wasProbe || hydrated.wasProbe
        } catch {
          return local
        }
      }

      if (getOptions.signal?.aborted) return recordCancelled(key, lookupStart, result.target, result.label)
      if (result !== local) await writeLocalOnce(key, result)
      if (getOptions.signal?.aborted) return recordCancelled(key, lookupStart, result.target, result.label)

      if (!metadataFromRemote && hydratedArtifacts === 0) {
        if (telemetry.enabled) {
          const totalMs = performance.now() - lookupStart
          telemetry.addLookupMs(totalMs)
          telemetry.inc("localHits")
          telemetry.recordTargetOutcome({ target: result.target, label: result.label, outcome: "local_hit" })
          telemetry.emit({
            kind: "local_hit",
            key,
            target: result.target,
            label: result.label,
            durationMs: totalMs,
            ...(verifiedWorkspaceFastPath ? { detail: "outputs_present" } : {})
          })
        }
      } else {
        const totalMs = performance.now() - lookupStart
        const totalBytes = metadataBytes + hydratedBytes
        if (!verifiedWorkspaceFastPath) {
          economics.recordRestoreHit(key, result.target, result.label, totalMs, totalBytes, hydratedArtifacts, wasProbe)
        }
        if (telemetry.enabled) {
          telemetry.addLookupMs(totalMs)
          telemetry.inc("remoteHits")
          telemetry.recordTargetOutcome({
            target: result.target,
            label: result.label,
            outcome: "remote_hit",
            durationMs: totalMs,
            bytesDownloaded: totalBytes
          })
          const expectedExec = economics.expectedExecutionMs(
            key,
            result.target,
            result.label,
            getOptions.expectedExecutionMs
          )
          if (expectedExec !== undefined && totalMs > expectedExec) {
            telemetry.inc("slowerThanLocalHits")
            telemetry.recordTargetOutcome({ target: result.target, label: result.label, outcome: "slower_than_local" })
            telemetry.emit({
              kind: "slower_than_local",
              key,
              target: result.target,
              label: result.label,
              durationMs: totalMs,
              bytes: totalBytes,
              expectedExecutionMs: expectedExec
            })
            telemetry.logSlowRestore(result.label, totalMs, expectedExec)
          }
          telemetry.emit({
            kind: "remote_hit",
            key,
            target: result.target,
            label: result.label,
            durationMs: totalMs,
            bytes: totalBytes,
            expectedExecutionMs: expectedExec,
            coalesced: metadataCoalesced,
            ...(verifiedWorkspaceFastPath ? { detail: "outputs_present" } : {})
          })
        }
      }
      return result
    },
    async put(
      key: string,
      r: CachedResult,
      rawPutOptions?: {
        readonly shared?: boolean | undefined
        readonly executionDurationMs?: number | undefined
        readonly cobuild?: CachePutCobuild | undefined
      }
    ): Promise<void> {
      const putStart = telemetry.enabled ? performance.now() : 0
      const putOptions = normalizePutOptions(rawPutOptions)
      const cobuild = putOptions.cobuild
      let publication: RemotePublication = "unpublished"
      try {
        sanitizeKey(key)
        const result = normalizeCachedResult(key, r)
        if (!result.exitOk) throw new TypeError("only successful results may be cached")
        const writeStart = telemetry.enabled ? performance.now() : 0
        await persist(key, result)
        if (telemetry.enabled) telemetry.addPhaseMs("localWriteMs", performance.now() - writeStart)
        const implicitExecMs = economics?.consumePendingMiss(key)
        const observedExecMs = putOptions.executionDurationMs ??
          (implicitExecMs !== undefined &&
              implicitExecMs >= options.adaptiveRestore.minExecutionSampleMs &&
              implicitExecMs <= 60 * 60 * 1000
            ? implicitExecMs
            : undefined)
        if (observedExecMs !== undefined) {
          economics?.recordExecution({ key, target: result.target, label: result.label, durationMs: observedExecMs })
          if (telemetry.enabled) {
            telemetry.addPhaseMs("observedExecutionMs", observedExecMs)
            telemetry.recordTargetOutcome({
              target: result.target,
              label: result.label,
              outcome: "execution",
              durationMs: observedExecMs
            })
            telemetry.emit({
              kind: "execution_recorded",
              key,
              target: result.target,
              label: result.label,
              durationMs: observedExecMs
            })
          }
        }
        if (remote !== null && putOptions.shared !== false) {
          // Remote preparation may fail; the complete local result is already safe.
          publication = await remote.put(key, result, ensureContentRoot, cobuild)
            .catch((): RemotePublication => "unpublished")
        }
        if (telemetry.enabled) {
          if (publication === "published") telemetry.inc("published")
          const publishMs = performance.now() - putStart
          telemetry.addPublishMs(publishMs)
          telemetry.emit({
            kind: "put",
            key,
            target: result.target,
            label: result.label,
            durationMs: publishMs,
            ...(cobuild === undefined ? {} : { detail: `cobuild_${publication}` })
          })
        }
      } finally {
        if (cobuild !== undefined) {
          // Reported once whatever happened above, so a lease is never left
          // waiting on a publication that will not come.
          try {
            cobuild.onPublish(publication === "published")
          } catch {
            options.warn("smthrs: cobuild publication callback failed; the cached result is unaffected")
          }
        }
      }
    },
    recordExecutionCost(observation: CacheExecutionObservation): void {
      const normalized = normalizeExecutionObservation(observation)
      economics?.recordExecution(normalized)
      if (telemetry.enabled) {
        telemetry.addPhaseMs("observedExecutionMs", normalized.durationMs)
        if (normalized.target !== undefined && normalized.label !== undefined) {
          telemetry.recordTargetOutcome({
            target: normalized.target,
            label: normalized.label,
            outcome: "execution",
            durationMs: normalized.durationMs
          })
        }
        telemetry.emit({
          kind: "execution_recorded",
          key: normalized.key,
          target: normalized.target,
          label: normalized.label,
          durationMs: normalized.durationMs
        })
      }
    },
    telemetry(): CacheTelemetrySnapshot {
      return telemetry.snapshot()
    },
    async close(): Promise<void> {
      if (remote !== null) await remote.close()
      if (economics !== null) await economics.flush()
      telemetry.emitCloseSummary()
    }
  }
}
