/**
 * Locally persisted per-key, per-action, and per-endpoint cache economics for
 * adaptive restore-vs-rerun decisions.
 *
 * Economics state is advisory, bounded, confined to the cache directory, and
 * read defensively as untrusted input. Corrupt, symlinked, or oversize files
 * degrade cleanly to fresh in-memory state and never fail a build.
 *
 * @since 1.0.0
 */

import { createHash, randomUUID } from "node:crypto"
import * as NodeFs from "node:fs"
import * as Fs from "node:fs/promises"
import * as NodePath from "node:path"
import { errorCode, optionalOpenFlag } from "./Fs.ts"

/**
 * Adaptive restore-vs-rerun cost policy for `openCache`.
 *
 * @category models
 * @since 1.0.0
 */
export interface AdaptiveRestoreOptions {
  /**
   * Controls how observed execution cost bounds remote restores:
   * - `"enforce"` (default): skip downloads predicted to be slower than local
   *   rerun and cancel slow restores once their waiting budget expires.
   * - `"observe"`: record economics and emit slow-restore diagnostics without
   *   skipping or cancelling restores.
   * - `"off"`: disable adaptive waiting budgets and pre-download skips.
   */
  readonly mode?: "enforce" | "observe" | "off" | undefined
  /** Lower bound in milliseconds for an adaptive waiting budget (default 50). */
  readonly minWaitMs?: number | undefined
  /** Upper bound in milliseconds for an adaptive waiting budget (default 60000). */
  readonly maxWaitMs?: number | undefined
  /** Fraction of observed execution time allotted to wait for a remote restore (default 0.85). */
  readonly waitBudgetRatio?: number | undefined
  /**
   * Predicted restore-to-execution ratio above which downloads are skipped
   * before transfer begins (default 0.95).
   */
  readonly skipRatio?: number | undefined
  /** Minimum implicit miss-to-put duration in ms treated as a real execution sample (default 15). */
  readonly minExecutionSampleMs?: number | undefined
  /** Number of consecutive skips before allowing one bounded recovery probe (default 8). */
  readonly probeEverySkips?: number | undefined
  /** Persists learned per-key, per-action, and endpoint economics locally (default true). */
  readonly persist?: boolean | undefined
}

/**
 * Explicit execution-cost observation callers may report to the cache handle.
 *
 * @category models
 * @since 1.0.0
 */
export interface CacheExecutionObservation {
  readonly key: string
  readonly target?: string | undefined
  readonly label?: string | undefined
  readonly durationMs: number
}

/**
 * Normalized adaptive restore policy.
 *
 * @private
 * @since 1.0.0
 */
export interface NormalizedAdaptiveRestoreOptions {
  readonly mode: "enforce" | "observe" | "off"
  readonly minWaitMs: number
  readonly maxWaitMs: number
  readonly waitBudgetRatio: number
  readonly skipRatio: number
  readonly minExecutionSampleMs: number
  readonly probeEverySkips: number
  readonly persist: boolean
}

/**
 * Default adaptive restore policy.
 *
 * @private
 * @since 1.0.0
 */
export const defaultAdaptiveRestoreOptions: NormalizedAdaptiveRestoreOptions = Object.freeze({
  mode: "enforce",
  minWaitMs: 50,
  maxWaitMs: 60_000,
  waitBudgetRatio: 0.85,
  skipRatio: 0.95,
  minExecutionSampleMs: 15,
  probeEverySkips: 8,
  persist: true
})

interface EndpointProfile {
  admittedConcurrency: number
  metadataLatencyMs: number | undefined
  metadataSamples: number
  blobTtfbMs: number | undefined
  throughputBytesPerMs: number | undefined
  transferSamples: number
  last429AtMs: number | undefined
  updatedAtMs: number
}

interface KeyProfile {
  observedExecMs: number | undefined
  execSamples: number
  lastRestoreMs: number | undefined
  lastRestoreBytes: number
  artifactCount: number
  lastDecision: "hit" | "budget_exceeded" | "skipped_slow_restore" | "miss"
  skipStreak: number
  updatedAtMs: number
}

interface ActionProfile {
  observedExecMs: number | undefined
  execSamples: number
  avgRestoreMs: number | undefined
  avgRestoreBytes: number | undefined
  restoreSamples: number
  slowRestoreCount: number
  skipStreak: number
  updatedAtMs: number
}

interface PersistedState {
  readonly version: 1
  readonly endpoints: Record<string, EndpointProfile>
  readonly keys: Record<string, KeyProfile>
  readonly actions: Record<string, ActionProfile>
}

/**
 * Lookup hints available before or after metadata resolution.
 *
 * @private
 * @since 1.0.0
 */
export interface RestoreCostHints {
  readonly expectedExecutionMs?: number | undefined
  readonly maxRestoreWaitMs?: number | undefined
  readonly target?: string | undefined
  readonly label?: string | undefined
  readonly maySkipHydration?: boolean | undefined
  readonly alreadyProbed?: boolean | undefined
}

/**
 * Decision produced before issuing a remote metadata lookup or CAS download.
 *
 * @private
 * @since 1.0.0
 */
export interface RestorePlan {
  readonly action: "proceed" | "skip_slow_restore" | "budget_exceeded"
  readonly budgetMs: number | undefined
  readonly expectedExecutionMs: number | undefined
  readonly predictedRestoreMs: number | undefined
  readonly estimatedBytes: number
  readonly probe: boolean
}

const maxEconomicsFileBytes = 512 * 1024
const maxPersistedEndpoints = 16
const maxPersistedKeys = 512
const maxPersistedActions = 256
const maxPendingMisses = 1_024
const warmConcurrencyTtlMs = 15 * 60 * 1000
const busyCooldownMs = 5 * 60 * 1000
const ewmaAlpha = 0.35

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex")
const actionId = (target: string, label: string): string => sha256(`${target}\0${label}`).slice(0, 32)
const keyId = (key: string): string => sha256(key).slice(0, 32)

/**
 * Computes a credential-free identifier for one normalized endpoint URL.
 *
 * @private
 * @since 1.0.0
 */
export const endpointIdentifier = (endpoint: string): string => sha256(endpoint).slice(0, 32)

const isFinitePositive = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0

const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0

const ewma = (previous: number | undefined, sample: number): number =>
  previous === undefined ? sample : previous * (1 - ewmaAlpha) + sample * ewmaAlpha

const insideRoot = (root: string, candidate: string): boolean => {
  const relative = NodePath.relative(root, candidate)
  return relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(relative))
}

const isConfinedPath = async (boundary: string, path: string): Promise<boolean> => {
  try {
    const dir = NodePath.dirname(path)
    const resolvedDir = await Fs.realpath(dir)
    if (!insideRoot(boundary, resolvedDir)) return false
    const resolvedFile = await Fs.realpath(path).catch((cause: unknown) => {
      if (errorCode(cause) === "ENOENT") return undefined
      throw cause
    })
    return resolvedFile === undefined || insideRoot(boundary, resolvedFile)
  } catch {
    return false
  }
}

const emptyState = (): PersistedState => ({ version: 1, endpoints: {}, keys: {}, actions: {} })

const parseEndpointProfile = (value: unknown): EndpointProfile | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const admittedConcurrency = record["admittedConcurrency"]
  const metadataSamples = record["metadataSamples"]
  const transferSamples = record["transferSamples"]
  const updatedAtMs = record["updatedAtMs"]
  if (
    typeof admittedConcurrency !== "number" || !Number.isSafeInteger(admittedConcurrency) ||
    admittedConcurrency < 1 || admittedConcurrency > 64 ||
    typeof metadataSamples !== "number" || !Number.isSafeInteger(metadataSamples) || metadataSamples < 0 ||
    typeof transferSamples !== "number" || !Number.isSafeInteger(transferSamples) || transferSamples < 0 ||
    !isFiniteNonNegative(updatedAtMs)
  ) return undefined
  return {
    admittedConcurrency,
    metadataLatencyMs: isFiniteNonNegative(record["metadataLatencyMs"]) ? record["metadataLatencyMs"] : undefined,
    metadataSamples,
    blobTtfbMs: isFiniteNonNegative(record["blobTtfbMs"]) ? record["blobTtfbMs"] : undefined,
    throughputBytesPerMs: isFinitePositive(record["throughputBytesPerMs"]) ? record["throughputBytesPerMs"] : undefined,
    transferSamples,
    last429AtMs: isFiniteNonNegative(record["last429AtMs"]) ? record["last429AtMs"] : undefined,
    updatedAtMs
  }
}

const parseKeyProfile = (value: unknown): KeyProfile | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const execSamples = record["execSamples"]
  const lastRestoreBytes = record["lastRestoreBytes"]
  const artifactCount = record["artifactCount"]
  const lastDecision = record["lastDecision"]
  const skipStreak = record["skipStreak"]
  const updatedAtMs = record["updatedAtMs"]
  if (
    typeof execSamples !== "number" || !Number.isSafeInteger(execSamples) || execSamples < 0 ||
    !isFiniteNonNegative(lastRestoreBytes) ||
    typeof artifactCount !== "number" || !Number.isSafeInteger(artifactCount) || artifactCount < 0 ||
    (lastDecision !== "hit" && lastDecision !== "budget_exceeded" &&
      lastDecision !== "skipped_slow_restore" && lastDecision !== "miss") ||
    typeof skipStreak !== "number" || !Number.isSafeInteger(skipStreak) || skipStreak < 0 ||
    !isFiniteNonNegative(updatedAtMs)
  ) return undefined
  return {
    observedExecMs: isFinitePositive(record["observedExecMs"]) ? record["observedExecMs"] : undefined,
    execSamples,
    lastRestoreMs: isFiniteNonNegative(record["lastRestoreMs"]) ? record["lastRestoreMs"] : undefined,
    lastRestoreBytes,
    artifactCount,
    lastDecision,
    skipStreak,
    updatedAtMs
  }
}

const parseActionProfile = (value: unknown): ActionProfile | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const execSamples = record["execSamples"]
  const restoreSamples = record["restoreSamples"]
  const slowRestoreCount = record["slowRestoreCount"]
  const skipStreak = record["skipStreak"]
  const updatedAtMs = record["updatedAtMs"]
  if (
    typeof execSamples !== "number" || !Number.isSafeInteger(execSamples) || execSamples < 0 ||
    typeof restoreSamples !== "number" || !Number.isSafeInteger(restoreSamples) || restoreSamples < 0 ||
    typeof slowRestoreCount !== "number" || !Number.isSafeInteger(slowRestoreCount) || slowRestoreCount < 0 ||
    typeof skipStreak !== "number" || !Number.isSafeInteger(skipStreak) || skipStreak < 0 ||
    !isFiniteNonNegative(updatedAtMs)
  ) return undefined
  return {
    observedExecMs: isFinitePositive(record["observedExecMs"]) ? record["observedExecMs"] : undefined,
    execSamples,
    avgRestoreMs: isFiniteNonNegative(record["avgRestoreMs"]) ? record["avgRestoreMs"] : undefined,
    avgRestoreBytes: isFiniteNonNegative(record["avgRestoreBytes"]) ? record["avgRestoreBytes"] : undefined,
    restoreSamples,
    slowRestoreCount,
    skipStreak,
    updatedAtMs
  }
}

const decodePersistedState = (candidate: unknown): PersistedState => {
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return emptyState()
  const record = candidate as Record<string, unknown>
  if (record["version"] !== 1) return emptyState()
  const decodeRecord = <A>(
    raw: unknown,
    parse: (entry: unknown) => A | undefined,
    limit: number
  ): Record<string, A> => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {}
    const out: Record<string, A> = {}
    let count = 0
    for (const [entryKey, entryValue] of Object.entries(raw as Record<string, unknown>)) {
      if (count >= limit || !/^[a-f0-9]{32}$/.test(entryKey)) continue
      const parsed = parse(entryValue)
      if (parsed !== undefined) {
        out[entryKey] = parsed
        count += 1
      }
    }
    return out
  }
  return {
    version: 1,
    endpoints: decodeRecord(record["endpoints"], parseEndpointProfile, maxPersistedEndpoints),
    keys: decodeRecord(record["keys"], parseKeyProfile, maxPersistedKeys),
    actions: decodeRecord(record["actions"], parseActionProfile, maxPersistedActions)
  }
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true })

const readPersistedState = async (
  boundary: string,
  filePath: string,
  skipConfinementCheck = false
): Promise<PersistedState> => {
  if (!skipConfinementCheck && !await isConfinedPath(boundary, filePath)) return emptyState()
  let stat: NodeFs.BigIntStats
  try {
    stat = await Fs.lstat(filePath, { bigint: true })
  } catch {
    return emptyState()
  }
  if (!stat.isFile() || stat.size > BigInt(maxEconomicsFileBytes) || stat.nlink !== 1n) return emptyState()
  let handle: Fs.FileHandle
  try {
    handle = await Fs.open(
      filePath,
      NodeFs.constants.O_RDONLY | optionalOpenFlag("O_NOFOLLOW") | optionalOpenFlag("O_NONBLOCK")
    )
  } catch {
    return emptyState()
  }
  try {
    const opened = await handle.stat({ bigint: true })
    if (
      !opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino ||
      opened.size > BigInt(maxEconomicsFileBytes)
    ) return emptyState()
    const bytes = Buffer.allocUnsafe(Number(opened.size))
    let total = 0
    while (total < bytes.length) {
      const { bytesRead } = await handle.read(bytes, total, bytes.length - total, total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    const text = utf8Decoder.decode(bytes.subarray(0, total))
    return decodePersistedState(JSON.parse(text) as unknown)
  } catch {
    return emptyState()
  } finally {
    await handle.close().catch(() => undefined)
  }
}

const pruneByUpdatedAt = <A extends { readonly updatedAtMs: number }>(
  records: Record<string, A>,
  limit: number
): Record<string, A> => {
  const entries = Object.entries(records)
  if (entries.length <= limit) return records
  entries.sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs)
  return Object.fromEntries(entries.slice(0, limit))
}

/** Drops all but the `limit` most recently updated records in place; returns how many remain. */
const trimToNewest = <A extends { readonly updatedAtMs: number }>(
  records: Record<string, A>,
  limit: number
): number => {
  // Records made in one millisecond tie, so the later insertion counts as newer.
  const entries = Object.entries(records).map(([id, entry], order) => ({ id, updatedAtMs: entry.updatedAtMs, order }))
  if (entries.length <= limit) return entries.length
  entries.sort((a, b) => b.updatedAtMs - a.updatedAtMs || b.order - a.order)
  for (const { id } of entries.slice(limit)) delete records[id]
  return limit
}

const mergeTables = <A extends { readonly updatedAtMs: number }>(
  disk: Record<string, A>,
  memory: Record<string, A>,
  limit: number
): Record<string, A> => {
  const merged: Record<string, A> = { ...disk }
  for (const [id, entry] of Object.entries(memory)) {
    const existing = merged[id]
    if (existing === undefined || entry.updatedAtMs >= existing.updatedAtMs) {
      merged[id] = entry
    }
  }
  return pruneByUpdatedAt(merged, limit)
}

/**
 * Runtime economics store for one `openCache` handle.
 *
 * @private
 * @since 1.0.0
 */
export interface CacheEconomicsStore {
  readonly policy: NormalizedAdaptiveRestoreOptions
  readonly warmInitialConcurrency: (defaultInitial: number, maxConcurrency: number) => number
  readonly recordPendingMiss: (key: string, atMs?: number) => void
  readonly consumePendingMiss: (key: string, atMs?: number) => number | undefined
  readonly recordExecution: (observation: CacheExecutionObservation) => void
  readonly recordPublicationShape: (
    key: string,
    target: string,
    label: string,
    bytes: number,
    artifacts: number
  ) => void
  readonly recordMetadataLatency: (latencyMs: number) => void
  readonly recordBlobDownload: (ttfbMs: number, bodyMs: number, bytes: number) => void
  readonly recordSlowAbort: (
    key: string,
    target: string | undefined,
    label: string | undefined,
    elapsedMs: number,
    bytesReceived: number,
    artifactCount: number
  ) => void
  readonly recordRestoreHit: (
    key: string,
    target: string,
    label: string,
    totalMs: number,
    bytes: number,
    artifactCount: number,
    wasProbe?: boolean
  ) => void
  readonly recordConcurrency: (admitted: number, saw429: boolean) => void
  readonly expectedExecutionMs: (key: string, target?: string, label?: string, explicit?: number) => number | undefined
  readonly planPreMetadata: (key: string, hints: RestoreCostHints, currentConcurrency: number) => RestorePlan
  readonly planHydration: (
    key: string,
    target: string,
    label: string,
    missingArtifacts: number,
    elapsedSoFarMs: number,
    hints: RestoreCostHints,
    currentConcurrency: number
  ) => RestorePlan
  readonly flush: () => Promise<void>
}

/**
 * Opens or initializes the confined local economics store beneath `cacheBase`.
 *
 * @private
 * @since 1.0.0
 */
export const openEconomicsStore = async (options: {
  readonly cacheBase: string
  readonly boundary: string
  readonly endpointKey: string | undefined
  readonly policy: NormalizedAdaptiveRestoreOptions
}): Promise<CacheEconomicsStore> => {
  const filePath = NodePath.join(options.cacheBase, "economics.json")
  const state: PersistedState = options.policy.persist
    ? await readPersistedState(options.boundary, filePath)
    : emptyState()
  const pendingMisses = new Map<string, number>()
  let dirty = false
  let flushing: Promise<void> | undefined

  const getOrCreateEndpoint = (now: number): EndpointProfile | undefined => {
    if (options.endpointKey === undefined) return undefined
    let entry = state.endpoints[options.endpointKey]
    if (entry === undefined) {
      entry = {
        admittedConcurrency: 2,
        metadataLatencyMs: undefined,
        metadataSamples: 0,
        blobTtfbMs: undefined,
        throughputBytesPerMs: undefined,
        transferSamples: 0,
        last429AtMs: undefined,
        updatedAtMs: now
      }
      state.endpoints[options.endpointKey] = entry
    }
    return entry
  }

  // A run can touch far more keys and actions than are persisted. Each table
  // is trimmed to its newest persisted share before it passes twice that, so
  // the handle holds a bounded number of profiles however long it lives.
  let keyCount = Object.keys(state.keys).length
  let actionCount = Object.keys(state.actions).length

  const getOrCreateKey = (key: string, now: number): KeyProfile => {
    const id = keyId(key)
    let entry = state.keys[id]
    if (entry === undefined) {
      if (keyCount >= maxPersistedKeys * 2) keyCount = trimToNewest(state.keys, maxPersistedKeys)
      keyCount += 1
      entry = {
        observedExecMs: undefined,
        execSamples: 0,
        lastRestoreMs: undefined,
        lastRestoreBytes: 0,
        artifactCount: 0,
        lastDecision: "miss",
        skipStreak: 0,
        updatedAtMs: now
      }
      state.keys[id] = entry
    }
    return entry
  }

  const getOrCreateAction = (target: string, label: string, now: number): ActionProfile => {
    const id = actionId(target, label)
    let entry = state.actions[id]
    if (entry === undefined) {
      if (actionCount >= maxPersistedActions * 2) actionCount = trimToNewest(state.actions, maxPersistedActions)
      actionCount += 1
      entry = {
        observedExecMs: undefined,
        execSamples: 0,
        avgRestoreMs: undefined,
        avgRestoreBytes: undefined,
        restoreSamples: 0,
        slowRestoreCount: 0,
        skipStreak: 0,
        updatedAtMs: now
      }
      state.actions[id] = entry
    }
    return entry
  }

  const lookupKeyProfile = (key: string): KeyProfile | undefined => keyCount === 0 ? undefined : state.keys[keyId(key)]

  const lookupActionProfile = (target?: string, label?: string): ActionProfile | undefined =>
    actionCount === 0 || target === undefined || label === undefined
      ? undefined
      : state.actions[actionId(target, label)]

  const expectedExecutionFromProfiles = (
    k: KeyProfile | undefined,
    a: ActionProfile | undefined,
    explicit?: number
  ): number | undefined => {
    if (isFinitePositive(explicit)) return explicit
    if (k !== undefined && k.execSamples >= 1 && k.observedExecMs !== undefined) return k.observedExecMs
    if (a !== undefined && a.execSamples >= 1 && a.observedExecMs !== undefined) return a.observedExecMs
    return undefined
  }

  const expectedExecutionMs = (
    key: string,
    target?: string,
    label?: string,
    explicit?: number
  ): number | undefined => {
    if (isFinitePositive(explicit)) return explicit
    return expectedExecutionFromProfiles(lookupKeyProfile(key), lookupActionProfile(target, label), undefined)
  }

  const computeBudgetMs = (
    expectedExec: number | undefined,
    explicitMaxWait: number | undefined
  ): number | undefined => {
    if (options.policy.mode !== "enforce") return explicitMaxWait
    if (expectedExec === undefined) return explicitMaxWait
    const adaptive = Math.max(
      options.policy.minWaitMs,
      Math.min(options.policy.maxWaitMs, Math.round(expectedExec * options.policy.waitBudgetRatio))
    )
    return explicitMaxWait === undefined ? adaptive : Math.min(adaptive, explicitMaxWait)
  }

  const estimateDownloadMs = (
    artifactCount: number,
    estimatedBytes: number,
    concurrency: number,
    ep: EndpointProfile | undefined,
    k: KeyProfile | undefined,
    a: ActionProfile | undefined,
    missingFraction = 1
  ): number | undefined => {
    const waves = Math.ceil(Math.max(1, artifactCount) / Math.max(1, concurrency))
    let estimate: number | undefined
    if (ep !== undefined && ep.transferSamples >= 1) {
      const ttfb = ep.blobTtfbMs ?? 0
      const transfer = estimatedBytes > 0 && ep.throughputBytesPerMs !== undefined && ep.throughputBytesPerMs > 0
        ? estimatedBytes / ep.throughputBytesPerMs
        : 0
      const endpointEstimate = waves * ttfb + transfer
      if (endpointEstimate > 0) estimate = endpointEstimate
    }
    if (
      k !== undefined && k.lastRestoreMs !== undefined &&
      (k.lastDecision === "budget_exceeded" || k.lastRestoreBytes > 0)
    ) {
      const scaledKeyMs = k.lastRestoreMs * missingFraction
      estimate = estimate === undefined ? scaledKeyMs : Math.max(estimate, scaledKeyMs)
    }
    if (a !== undefined && a.avgRestoreMs !== undefined && a.restoreSamples >= 1) {
      const scaledActionMs = a.avgRestoreMs * missingFraction
      estimate = estimate === undefined ? scaledActionMs : Math.max(estimate, scaledActionMs * 0.85)
    }
    return estimate
  }

  const flush = async (): Promise<void> => {
    // One writer at a time: a caller that arrives during a write waits for it,
    // then writes only if something changed since that write began.
    while (flushing !== undefined) await flushing
    if (!options.policy.persist || !dirty) return
    const run = async (): Promise<void> => {
      dirty = false
      if (!await isConfinedPath(options.boundary, filePath)) return
      const disk = await readPersistedState(options.boundary, filePath, true)
      const merged: PersistedState = {
        version: 1,
        endpoints: mergeTables(disk.endpoints, state.endpoints, maxPersistedEndpoints),
        keys: mergeTables(disk.keys, state.keys, maxPersistedKeys),
        actions: mergeTables(disk.actions, state.actions, maxPersistedActions)
      }
      const text = JSON.stringify(merged)
      if (Buffer.byteLength(text, "utf8") > maxEconomicsFileBytes) return
      const dir = NodePath.dirname(filePath)
      const temp = NodePath.join(dir, `.economics.${process.pid.toString(36)}.${randomUUID()}.tmp`)
      let renamed = false
      try {
        const handle = await Fs.open(temp, "wx", 0o600)
        try {
          await handle.writeFile(text, "utf8")
        } finally {
          await handle.close()
        }
        await Fs.rename(temp, filePath)
        renamed = true
      } catch {
        // Advisory economics persistence never fails a cache operation.
      } finally {
        if (!renamed) await Fs.rm(temp, { force: true }).catch(() => undefined)
      }
    }
    flushing = run().finally(() => {
      flushing = undefined
    })
    await flushing
  }

  const adaptiveEnabled = options.policy.mode !== "off"

  return {
    policy: options.policy,
    warmInitialConcurrency: (defaultInitial, maxConcurrency) => {
      if (options.endpointKey === undefined) return defaultInitial
      const ep = state.endpoints[options.endpointKey]
      if (ep === undefined) return defaultInitial
      const now = Date.now()
      if (now - ep.updatedAtMs > warmConcurrencyTtlMs) return defaultInitial
      if (ep.last429AtMs !== undefined && now - ep.last429AtMs < busyCooldownMs) {
        return Math.min(defaultInitial, Math.max(1, ep.admittedConcurrency))
      }
      return Math.max(defaultInitial, Math.min(maxConcurrency, ep.admittedConcurrency))
    },
    recordPendingMiss: (key, atMs = performance.now()) => {
      if (!adaptiveEnabled) return
      const id = keyId(key)
      // A repeated miss refreshes its insertion order without taking another slot.
      pendingMisses.delete(id)
      if (pendingMisses.size >= maxPendingMisses) {
        const oldest = pendingMisses.keys().next().value
        if (oldest !== undefined) pendingMisses.delete(oldest)
      }
      pendingMisses.set(id, atMs)
    },
    consumePendingMiss: (key, atMs = performance.now()) => {
      if (pendingMisses.size === 0) return undefined
      const id = keyId(key)
      const started = pendingMisses.get(id)
      if (started === undefined) return undefined
      pendingMisses.delete(id)
      const elapsed = atMs - started
      return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : undefined
    },
    recordExecution: (observation) => {
      if (!adaptiveEnabled || !isFinitePositive(observation.durationMs)) return
      const now = Date.now()
      const k = getOrCreateKey(observation.key, now)
      k.observedExecMs = ewma(k.observedExecMs, observation.durationMs)
      k.execSamples += 1
      k.updatedAtMs = now
      if (observation.target !== undefined && observation.label !== undefined) {
        const a = getOrCreateAction(observation.target, observation.label, now)
        a.observedExecMs = ewma(a.observedExecMs, observation.durationMs)
        a.execSamples += 1
        a.updatedAtMs = now
      }
      dirty = true
    },
    recordPublicationShape: (key, target, label, bytes, artifacts) => {
      if (!adaptiveEnabled || !isFiniteNonNegative(bytes) || artifacts < 0) return
      const now = Date.now()
      const k = getOrCreateKey(key, now)
      k.lastRestoreBytes = Math.max(k.lastRestoreBytes, bytes)
      k.artifactCount = Math.max(k.artifactCount, artifacts)
      k.updatedAtMs = now
      const a = getOrCreateAction(target, label, now)
      if (bytes > 0) a.avgRestoreBytes = ewma(a.avgRestoreBytes, bytes)
      a.updatedAtMs = now
      dirty = true
    },
    recordMetadataLatency: (latencyMs) => {
      if (!adaptiveEnabled || !isFiniteNonNegative(latencyMs)) return
      const now = Date.now()
      const ep = getOrCreateEndpoint(now)
      if (ep === undefined) return
      ep.metadataLatencyMs = ewma(ep.metadataLatencyMs, latencyMs)
      ep.metadataSamples += 1
      ep.updatedAtMs = now
      dirty = true
    },
    recordBlobDownload: (ttfbMs, bodyMs, bytes) => {
      if (!adaptiveEnabled) return
      const now = Date.now()
      const ep = getOrCreateEndpoint(now)
      if (ep === undefined) return
      if (isFiniteNonNegative(ttfbMs)) ep.blobTtfbMs = ewma(ep.blobTtfbMs, ttfbMs)
      if (bytes >= 1024 && isFinitePositive(bodyMs)) {
        ep.throughputBytesPerMs = ewma(ep.throughputBytesPerMs, bytes / bodyMs)
      }
      ep.transferSamples += 1
      ep.updatedAtMs = now
      dirty = true
    },
    recordSlowAbort: (key, target, label, elapsedMs, bytesReceived, artifactCount) => {
      if (!adaptiveEnabled) return
      const now = Date.now()
      const ep = getOrCreateEndpoint(now)
      // Right-censored observation: when the waiting budget cut off a stalled
      // transfer before completion, its true duration strictly exceeded elapsedMs.
      const censoredMs = Math.max(elapsedMs * 1.5, elapsedMs / Math.max(0.1, options.policy.waitBudgetRatio) * 1.1)
      if (ep !== undefined && isFinitePositive(elapsedMs)) {
        if (artifactCount === 0 && bytesReceived === 0) {
          ep.metadataLatencyMs = ewma(ep.metadataLatencyMs, censoredMs)
          ep.metadataSamples += 1
        } else {
          if (bytesReceived > 0) {
            ep.throughputBytesPerMs = ewma(ep.throughputBytesPerMs, bytesReceived / elapsedMs)
          } else {
            ep.blobTtfbMs = ewma(ep.blobTtfbMs, censoredMs)
          }
          ep.transferSamples += 1
        }
        ep.updatedAtMs = now
      }
      const k = getOrCreateKey(key, now)
      k.lastDecision = "budget_exceeded"
      k.lastRestoreMs = Math.max(k.lastRestoreMs ?? 0, censoredMs)
      if (artifactCount > 0) k.artifactCount = Math.max(k.artifactCount, artifactCount)
      k.skipStreak = 0
      k.updatedAtMs = now
      if (target !== undefined && label !== undefined) {
        const a = getOrCreateAction(target, label, now)
        a.avgRestoreMs = ewma(a.avgRestoreMs, censoredMs)
        a.restoreSamples += 1
        a.slowRestoreCount += 1
        a.skipStreak = 0
        a.updatedAtMs = now
      }
      dirty = true
    },
    recordRestoreHit: (key, target, label, totalMs, bytes, artifactCount, wasProbe = false) => {
      if (!adaptiveEnabled) return
      const now = Date.now()
      const k = getOrCreateKey(key, now)
      k.lastDecision = "hit"
      k.lastRestoreMs = totalMs
      if (bytes > 0) k.lastRestoreBytes = bytes
      k.artifactCount = artifactCount
      k.skipStreak = 0
      k.updatedAtMs = now
      const a = getOrCreateAction(target, label, now)
      a.avgRestoreMs = wasProbe ? totalMs : ewma(a.avgRestoreMs, totalMs)
      if (bytes > 0) a.avgRestoreBytes = ewma(a.avgRestoreBytes, bytes)
      a.restoreSamples += 1
      a.skipStreak = 0
      if (wasProbe) {
        a.slowRestoreCount = 0
        const ep = getOrCreateEndpoint(now)
        if (ep !== undefined) {
          ep.blobTtfbMs = Math.min(ep.blobTtfbMs ?? totalMs, totalMs)
          ep.metadataLatencyMs = Math.min(ep.metadataLatencyMs ?? totalMs, totalMs)
          if (bytes >= 1024 && isFinitePositive(totalMs)) {
            ep.throughputBytesPerMs = Math.max(ep.throughputBytesPerMs ?? 0, bytes / totalMs)
          }
          ep.updatedAtMs = now
        }
      } else if (a.observedExecMs !== undefined && totalMs > a.observedExecMs) {
        a.slowRestoreCount += 1
      }
      a.updatedAtMs = now
      dirty = true
    },
    recordConcurrency: (admitted, saw429) => {
      if (options.endpointKey === undefined) return
      const existing = state.endpoints[options.endpointKey]
      const now = Date.now()
      if (
        existing !== undefined && existing.admittedConcurrency === admitted && !saw429 &&
        now - existing.updatedAtMs < 60_000
      ) {
        return
      }
      const ep = existing ?? getOrCreateEndpoint(now)!
      ep.admittedConcurrency = admitted
      if (saw429) ep.last429AtMs = now
      ep.updatedAtMs = now
      dirty = true
    },
    expectedExecutionMs,
    planPreMetadata: (key, hints, currentConcurrency) => {
      if (options.policy.mode !== "enforce") {
        return {
          action: "proceed",
          budgetMs: hints.maxRestoreWaitMs,
          expectedExecutionMs: hints.expectedExecutionMs,
          predictedRestoreMs: undefined,
          estimatedBytes: 0,
          probe: false
        }
      }
      const k = lookupKeyProfile(key)
      const a = lookupActionProfile(hints.target, hints.label)
      const expectedExec = expectedExecutionFromProfiles(k, a, hints.expectedExecutionMs)
      const budgetMs = computeBudgetMs(expectedExec, hints.maxRestoreWaitMs)
      if (expectedExec === undefined) {
        return {
          action: "proceed",
          budgetMs,
          expectedExecutionMs: undefined,
          predictedRestoreMs: undefined,
          estimatedBytes: 0,
          probe: false
        }
      }
      const ep = options.endpointKey === undefined ? undefined : state.endpoints[options.endpointKey]
      const estimatedBytes = k?.lastRestoreBytes ?? a?.avgRestoreBytes ?? 0
      const threshold = expectedExec * options.policy.skipRatio

      // Case 1: endpoint metadata latency alone is already slower than rerunning locally.
      if (
        ep !== undefined && ep.metadataSamples >= 2 && ep.metadataLatencyMs !== undefined &&
        ep.metadataLatencyMs > threshold
      ) {
        // Rotating among known keys must still allow the action to probe for recovery.
        const streak = Math.max(k?.skipStreak ?? 0, a?.skipStreak ?? 0)
        if (streak >= options.policy.probeEverySkips) {
          if (k !== undefined) k.skipStreak = 0
          if (a !== undefined) a.skipStreak = 0
          dirty = true
          return {
            action: "proceed",
            budgetMs,
            expectedExecutionMs: expectedExec,
            predictedRestoreMs: ep.metadataLatencyMs,
            estimatedBytes,
            probe: true
          }
        }
        const now = Date.now()
        const keyEntry = getOrCreateKey(key, now)
        keyEntry.lastDecision = "skipped_slow_restore"
        keyEntry.skipStreak += 1
        keyEntry.updatedAtMs = now
        if (a !== undefined) {
          a.skipStreak += 1
          a.updatedAtMs = now
        }
        dirty = true
        return {
          action: "skip_slow_restore",
          budgetMs,
          expectedExecutionMs: expectedExec,
          predictedRestoreMs: ep.metadataLatencyMs,
          estimatedBytes,
          probe: false
        }
      }

      // Case 2: this exact key previously failed budget or was skipped with remote blobs.
      // When the caller can skip blob hydration via a verified workspace check, still allow
      // the lightweight metadata check so it can take the workspace fast path.
      if (
        hints.maySkipHydration !== true &&
        k !== undefined && k.artifactCount > 0 &&
        (k.lastDecision === "budget_exceeded" || k.lastDecision === "skipped_slow_restore")
      ) {
        const metaEst = ep?.metadataLatencyMs ?? 0
        const downloadEst = estimateDownloadMs(k.artifactCount, estimatedBytes, currentConcurrency, ep, k, a) ?? 0
        const totalPredicted = metaEst + downloadEst
        if (totalPredicted > threshold) {
          const streak = Math.max(k.skipStreak, a?.skipStreak ?? 0)
          if (streak >= options.policy.probeEverySkips) {
            k.skipStreak = 0
            if (a !== undefined) a.skipStreak = 0
            dirty = true
            return {
              action: "proceed",
              budgetMs,
              expectedExecutionMs: expectedExec,
              predictedRestoreMs: totalPredicted,
              estimatedBytes,
              probe: true
            }
          }
          const now = Date.now()
          k.lastDecision = "skipped_slow_restore"
          k.skipStreak += 1
          k.updatedAtMs = now
          if (a !== undefined) {
            a.skipStreak += 1
            a.updatedAtMs = now
          }
          dirty = true
          return {
            action: "skip_slow_restore",
            budgetMs,
            expectedExecutionMs: expectedExec,
            predictedRestoreMs: totalPredicted,
            estimatedBytes,
            probe: false
          }
        }
      }

      return {
        action: "proceed",
        budgetMs,
        expectedExecutionMs: expectedExec,
        predictedRestoreMs: undefined,
        estimatedBytes,
        probe: false
      }
    },
    planHydration: (key, target, label, missingArtifacts, elapsedSoFarMs, hints, currentConcurrency) => {
      if (options.policy.mode !== "enforce" || missingArtifacts <= 0) {
        const totalBudget = hints.maxRestoreWaitMs
        const remainingBudget = totalBudget === undefined ? undefined : Math.max(0, totalBudget - elapsedSoFarMs)
        if (missingArtifacts > 0 && remainingBudget !== undefined && remainingBudget <= 0) {
          return {
            action: "budget_exceeded",
            budgetMs: 0,
            expectedExecutionMs: hints.expectedExecutionMs,
            predictedRestoreMs: elapsedSoFarMs,
            estimatedBytes: 0,
            probe: false
          }
        }
        return {
          action: "proceed",
          budgetMs: remainingBudget,
          expectedExecutionMs: hints.expectedExecutionMs,
          predictedRestoreMs: undefined,
          estimatedBytes: 0,
          probe: false
        }
      }
      const k = lookupKeyProfile(key)
      const a = lookupActionProfile(target, label)
      const expectedExec = expectedExecutionFromProfiles(k, a, hints.expectedExecutionMs)
      const totalBudget = computeBudgetMs(expectedExec, hints.maxRestoreWaitMs)
      const remainingBudget = totalBudget === undefined ? undefined : Math.max(0, totalBudget - elapsedSoFarMs)
      const ep = options.endpointKey === undefined ? undefined : state.endpoints[options.endpointKey]
      const missingFraction = k !== undefined && k.artifactCount > 0 && missingArtifacts < k.artifactCount
        ? missingArtifacts / k.artifactCount
        : 1
      const rawEstimatedBytes = Math.max(k?.lastRestoreBytes ?? 0, Math.round(a?.avgRestoreBytes ?? 0))
      const estimatedBytes = Math.round(rawEstimatedBytes * missingFraction)

      if (remainingBudget !== undefined && remainingBudget <= 0) {
        return {
          action: "budget_exceeded",
          budgetMs: 0,
          expectedExecutionMs: expectedExec,
          predictedRestoreMs: elapsedSoFarMs,
          estimatedBytes,
          probe: false
        }
      }
      if (expectedExec === undefined) {
        return {
          action: "proceed",
          budgetMs: remainingBudget,
          expectedExecutionMs: undefined,
          predictedRestoreMs: undefined,
          estimatedBytes,
          probe: false
        }
      }

      const predictedDownload = estimateDownloadMs(
        missingArtifacts,
        estimatedBytes,
        currentConcurrency,
        ep,
        k,
        a,
        missingFraction
      )
      const totalPredicted = predictedDownload === undefined ? undefined : elapsedSoFarMs + predictedDownload
      const threshold = expectedExec * options.policy.skipRatio
      const hasEvidence = (ep !== undefined && ep.transferSamples >= 1) ||
        (k !== undefined && k.lastDecision === "budget_exceeded") ||
        (a !== undefined && a.slowRestoreCount >= 1)

      if (hints.alreadyProbed === true) {
        return {
          action: "proceed",
          budgetMs: remainingBudget,
          expectedExecutionMs: expectedExec,
          predictedRestoreMs: totalPredicted,
          estimatedBytes,
          probe: true
        }
      }

      if (hasEvidence && totalPredicted !== undefined && totalPredicted > threshold) {
        const streak = Math.max(k?.skipStreak ?? 0, a?.skipStreak ?? 0)
        if (streak >= options.policy.probeEverySkips) {
          if (k !== undefined) k.skipStreak = 0
          if (a !== undefined) a.skipStreak = 0
          dirty = true
          return {
            action: "proceed",
            budgetMs: remainingBudget,
            expectedExecutionMs: expectedExec,
            predictedRestoreMs: totalPredicted,
            estimatedBytes,
            probe: true
          }
        }
        const now = Date.now()
        const keyEntry = getOrCreateKey(key, now)
        keyEntry.lastDecision = "skipped_slow_restore"
        keyEntry.artifactCount = Math.max(keyEntry.artifactCount, missingArtifacts)
        keyEntry.skipStreak += 1
        keyEntry.updatedAtMs = now
        const actionEntry = getOrCreateAction(target, label, now)
        actionEntry.skipStreak += 1
        actionEntry.updatedAtMs = now
        dirty = true
        return {
          action: "skip_slow_restore",
          budgetMs: remainingBudget,
          expectedExecutionMs: expectedExec,
          predictedRestoreMs: totalPredicted,
          estimatedBytes,
          probe: false
        }
      }

      return {
        action: "proceed",
        budgetMs: remainingBudget,
        expectedExecutionMs: expectedExec,
        predictedRestoreMs: totalPredicted,
        estimatedBytes,
        probe: false
      }
    },
    flush
  }
}
