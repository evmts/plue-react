/**
 * Opt-in granular telemetry for CLI remote cache operations.
 *
 * Records per-phase timings (local read, metadata lookup, download,
 * verification/assembly, local write, preparation, findMissing, upload,
 * observed execution), wall time versus summed worker time, bytes transferred
 * and avoided, concurrency, deduplication, and adaptive restore decisions.
 * Never records tokens, authorization headers, or credential values.
 *
 * @since 1.0.0
 */

/**
 * Opt-in telemetry configuration for `openCache`.
 *
 * @category models
 * @since 1.0.0
 */
export interface CacheTelemetryOptions {
  /** Enables granular metric collection and `store.telemetry()` snapshots. */
  readonly enabled?: boolean | undefined
  /** Receives each structured cache event as operations settle. */
  readonly onEvent?: ((event: CacheTelemetryEvent) => void) | undefined
  /** Receives concise operator-facing log lines (slow restores, skips, and close summary). */
  readonly log?: ((line: string) => void) | undefined
  /** Emits the close summary as compact JSON instead of human-readable text. */
  readonly json?: boolean | undefined
}

/**
 * One structured cache telemetry event emitted when opted in.
 *
 * @category models
 * @since 1.0.0
 */
export interface CacheTelemetryEvent {
  readonly kind:
    | "local_hit"
    | "remote_hit"
    | "miss"
    | "adaptive_skip"
    | "budget_exceeded"
    | "slower_than_local"
    | "cancelled"
    | "put"
    | "execution_recorded"
    | "coalesced"
    | "degraded"
    | "busy"
  readonly key: string
  readonly target?: string | undefined
  readonly label?: string | undefined
  readonly durationMs: number
  readonly bytes?: number | undefined
  readonly expectedExecutionMs?: number | undefined
  readonly predictedRestoreMs?: number | undefined
  readonly coalesced?: boolean | undefined
  readonly detail?: string | undefined
}

/**
 * Per-target aggregated timing and savings breakdown.
 *
 * @category models
 * @since 1.0.0
 */
export interface CacheTargetTelemetry {
  readonly target: string
  readonly label: string
  readonly localHits: number
  readonly remoteHits: number
  readonly adaptiveSkips: number
  readonly budgetExceeded: number
  readonly slowerThanLocalHits: number
  readonly restoreMs: number
  readonly observedExecutionMs: number
  readonly bytesDownloaded: number
  readonly estimatedMsSaved: number
}

/**
 * Point-in-time granular telemetry snapshot for one cache handle.
 *
 * @category models
 * @since 1.0.0
 */
export interface CacheTelemetrySnapshot {
  readonly transport: "undici-pool" | "custom-fetch" | "local-only"
  readonly wallTimeMs: number
  readonly activeRemoteWallTimeMs: number
  readonly summedLookupTimeMs: number
  readonly summedPublishTimeMs: number
  readonly phases: {
    readonly localReadMs: number
    readonly metadataLookupMs: number
    readonly downloadMs: number
    readonly verificationAndWriteMs: number
    // Older cache stores can supply a snapshot with only the combined timer.
    readonly blobDigestMs?: number
    readonly blobOpenMs?: number
    readonly blobWriteMs?: number
    readonly blobSyncMs?: number
    readonly blobCloseMs?: number
    readonly blobPublishMs?: number
    readonly localWriteMs: number
    readonly prepareMs: number
    readonly findMissingMs: number
    readonly uploadMs: number
    readonly observedExecutionMs: number
  }
  readonly counts: {
    readonly localHits: number
    readonly remoteHits: number
    readonly misses: number
    readonly published: number
    readonly metadataRequests: number
    readonly blobDownloads: number
    readonly blobUploads: number
    readonly findMissingProbes: number
    readonly coalescedGets: number
    readonly coalescedDownloads: number
    readonly coalescedUploads: number
    readonly adaptiveSkips: number
    readonly budgetExceeded: number
    readonly slowerThanLocalHits: number
    readonly cancelledLookups: number
    readonly retries429: number
    readonly retriesTimeout: number
  }
  readonly bytes: {
    readonly downloaded: number
    readonly uploaded: number
    readonly savedByDedup: number
    readonly avoidedBySkip: number
  }
  readonly concurrency: {
    readonly current: number
    readonly peak: number
  }
  readonly estimatedMsSavedByAdaptive: number
  readonly byTarget: ReadonlyArray<CacheTargetTelemetry>
}

/**
 * Resolved telemetry configuration.
 *
 * @private
 * @since 1.0.0
 */
export interface NormalizedTelemetryConfig {
  readonly enabled: boolean
  readonly onEvent: ((event: CacheTelemetryEvent) => void) | undefined
  readonly log: ((line: string) => void) | undefined
  readonly json: boolean
}

/**
 * Active telemetry collector used internally by `Cache.ts`.
 *
 * @private
 * @since 1.0.0
 */
export interface TelemetryCollector {
  readonly enabled: boolean
  readonly beginRemoteSpan: () => () => void
  readonly addPhaseMs: (
    phase: keyof CacheTelemetrySnapshot["phases"],
    ms: number
  ) => void
  readonly addLookupMs: (ms: number) => void
  readonly addPublishMs: (ms: number) => void
  readonly addBytes: (bucket: keyof CacheTelemetrySnapshot["bytes"], count: number) => void
  readonly inc: (counter: keyof CacheTelemetrySnapshot["counts"], delta?: number) => void
  readonly setConcurrency: (current: number, peak: number) => void
  readonly addAdaptiveSavingsMs: (ms: number) => void
  readonly recordTargetOutcome: (entry: {
    readonly target: string
    readonly label: string
    readonly outcome:
      | "local_hit"
      | "remote_hit"
      | "adaptive_skip"
      | "budget_exceeded"
      | "slower_than_local"
      | "execution"
    readonly durationMs?: number | undefined
    readonly bytesDownloaded?: number | undefined
    readonly estimatedMsSaved?: number | undefined
  }) => void
  readonly emit: (event: CacheTelemetryEvent) => void
  readonly logSlowRestore: (label: string, restoreMs: number, expectedExecMs: number) => void
  readonly logAdaptiveDecision: (
    kind: "adaptive_skip" | "budget_exceeded",
    label: string,
    detail: string
  ) => void
  readonly snapshot: () => CacheTelemetrySnapshot
  readonly emitCloseSummary: () => void
}

/**
 * Resolves `SMITHERS_CACHE_TELEMETRY` when no programmatic option was given.
 *
 * @private
 * @since 1.0.0
 */
export const telemetryFromEnvironment = (
  value: string | undefined,
  warn: (line: string) => void
): NormalizedTelemetryConfig => {
  const raw = value?.trim().toLowerCase()
  if (raw === undefined || raw === "" || raw === "0" || raw === "false" || raw === "off") {
    return { enabled: false, onEvent: undefined, log: undefined, json: false }
  }
  if (raw === "json") {
    return { enabled: true, onEvent: undefined, log: warn, json: true }
  }
  return { enabled: true, onEvent: undefined, log: warn, json: false }
}

const round2 = (value: number): number => Math.round(value * 100) / 100
const noop = (): void => undefined

/**
 * Creates a telemetry collector for one cache handle.
 *
 * @private
 * @since 1.0.0
 */
export const createTelemetryCollector = (
  config: NormalizedTelemetryConfig,
  transport: "undici-pool" | "custom-fetch" | "local-only"
): TelemetryCollector => {
  const openedAt = performance.now()
  let activeRemoteSpans = 0
  let remoteSpanStart = 0
  let activeRemoteWallTimeMs = 0
  let summedLookupTimeMs = 0
  let summedPublishTimeMs = 0
  let estimatedMsSavedByAdaptive = 0
  let currentConcurrency = 0
  let peakConcurrency = 0
  let loggedSlowLines = 0
  const maxOperatorLines = 25

  const phases = {
    localReadMs: 0,
    metadataLookupMs: 0,
    downloadMs: 0,
    verificationAndWriteMs: 0,
    blobDigestMs: 0,
    blobOpenMs: 0,
    blobWriteMs: 0,
    blobSyncMs: 0,
    blobCloseMs: 0,
    blobPublishMs: 0,
    localWriteMs: 0,
    prepareMs: 0,
    findMissingMs: 0,
    uploadMs: 0,
    observedExecutionMs: 0
  }

  const counts = {
    localHits: 0,
    remoteHits: 0,
    misses: 0,
    published: 0,
    metadataRequests: 0,
    blobDownloads: 0,
    blobUploads: 0,
    findMissingProbes: 0,
    coalescedGets: 0,
    coalescedDownloads: 0,
    coalescedUploads: 0,
    adaptiveSkips: 0,
    budgetExceeded: 0,
    slowerThanLocalHits: 0,
    cancelledLookups: 0,
    retries429: 0,
    retriesTimeout: 0
  }

  const bytes = {
    downloaded: 0,
    uploaded: 0,
    savedByDedup: 0,
    avoidedBySkip: 0
  }

  interface MutableTargetStats {
    readonly target: string
    readonly label: string
    localHits: number
    remoteHits: number
    adaptiveSkips: number
    budgetExceeded: number
    slowerThanLocalHits: number
    restoreMs: number
    observedExecutionMs: number
    bytesDownloaded: number
    estimatedMsSaved: number
  }

  const targets = new Map<string, MutableTargetStats>()

  const targetRow = (target: string, label: string): MutableTargetStats => {
    const id = `${target}\0${label}`
    let row = targets.get(id)
    if (row === undefined) {
      row = {
        target,
        label,
        localHits: 0,
        remoteHits: 0,
        adaptiveSkips: 0,
        budgetExceeded: 0,
        slowerThanLocalHits: 0,
        restoreMs: 0,
        observedExecutionMs: 0,
        bytesDownloaded: 0,
        estimatedMsSaved: 0
      }
      targets.set(id, row)
    }
    return row
  }

  const safeLog = (log: (line: string) => void, line: string): void => {
    try {
      log(line)
    } catch {
      // Operator logging must never fail cache operations.
    }
  }

  const snapshot = (): CacheTelemetrySnapshot => {
    const now = performance.now()
    const inFlightRemote = activeRemoteSpans > 0 ? Math.max(0, now - remoteSpanStart) : 0
    const byTarget: Array<CacheTargetTelemetry> = [...targets.values()]
      .map((row) =>
        Object.freeze({
          target: row.target,
          label: row.label,
          localHits: row.localHits,
          remoteHits: row.remoteHits,
          adaptiveSkips: row.adaptiveSkips,
          budgetExceeded: row.budgetExceeded,
          slowerThanLocalHits: row.slowerThanLocalHits,
          restoreMs: round2(row.restoreMs),
          observedExecutionMs: round2(row.observedExecutionMs),
          bytesDownloaded: row.bytesDownloaded,
          estimatedMsSaved: round2(row.estimatedMsSaved)
        })
      )
      .sort((a, b) => (b.restoreMs + b.estimatedMsSaved) - (a.restoreMs + a.estimatedMsSaved))
    return Object.freeze({
      transport,
      wallTimeMs: round2(Math.max(0, now - openedAt)),
      activeRemoteWallTimeMs: round2(activeRemoteWallTimeMs + inFlightRemote),
      summedLookupTimeMs: round2(summedLookupTimeMs),
      summedPublishTimeMs: round2(summedPublishTimeMs),
      phases: Object.freeze({
        localReadMs: round2(phases.localReadMs),
        metadataLookupMs: round2(phases.metadataLookupMs),
        downloadMs: round2(phases.downloadMs),
        verificationAndWriteMs: round2(phases.verificationAndWriteMs),
        blobDigestMs: round2(phases.blobDigestMs),
        blobOpenMs: round2(phases.blobOpenMs),
        blobWriteMs: round2(phases.blobWriteMs),
        blobSyncMs: round2(phases.blobSyncMs),
        blobCloseMs: round2(phases.blobCloseMs),
        blobPublishMs: round2(phases.blobPublishMs),
        localWriteMs: round2(phases.localWriteMs),
        prepareMs: round2(phases.prepareMs),
        findMissingMs: round2(phases.findMissingMs),
        uploadMs: round2(phases.uploadMs),
        observedExecutionMs: round2(phases.observedExecutionMs)
      }),
      counts: Object.freeze({ ...counts }),
      bytes: Object.freeze({ ...bytes }),
      concurrency: Object.freeze({ current: currentConcurrency, peak: peakConcurrency }),
      estimatedMsSavedByAdaptive: round2(estimatedMsSavedByAdaptive),
      byTarget: Object.freeze(byTarget)
    })
  }

  return {
    enabled: config.enabled,
    beginRemoteSpan: () => {
      if (!config.enabled) return noop
      if (activeRemoteSpans === 0) remoteSpanStart = performance.now()
      activeRemoteSpans += 1
      let ended = false
      return () => {
        if (ended) return
        ended = true
        activeRemoteSpans = Math.max(0, activeRemoteSpans - 1)
        if (activeRemoteSpans === 0) {
          activeRemoteWallTimeMs += Math.max(0, performance.now() - remoteSpanStart)
        }
      }
    },
    addPhaseMs: (phase, ms) => {
      if (!config.enabled || !Number.isFinite(ms) || ms <= 0) return
      phases[phase] += ms
    },
    addLookupMs: (ms) => {
      if (!config.enabled || !Number.isFinite(ms) || ms <= 0) return
      summedLookupTimeMs += ms
    },
    addPublishMs: (ms) => {
      if (!config.enabled || !Number.isFinite(ms) || ms <= 0) return
      summedPublishTimeMs += ms
    },
    addBytes: (bucket, count) => {
      if (!config.enabled || !Number.isFinite(count) || count <= 0) return
      bytes[bucket] += count
    },
    inc: (counter, delta = 1) => {
      if (!config.enabled || !Number.isFinite(delta)) return
      counts[counter] += delta
    },
    setConcurrency: (current, peak) => {
      if (!config.enabled) return
      currentConcurrency = current
      if (peak > peakConcurrency) peakConcurrency = peak
    },
    addAdaptiveSavingsMs: (ms) => {
      if (!config.enabled || !Number.isFinite(ms) || ms <= 0) return
      estimatedMsSavedByAdaptive += ms
    },
    recordTargetOutcome: (entry) => {
      if (!config.enabled) return
      const row = targetRow(entry.target, entry.label)
      switch (entry.outcome) {
        case "local_hit":
          row.localHits += 1
          break
        case "remote_hit":
          row.remoteHits += 1
          row.restoreMs += entry.durationMs ?? 0
          row.bytesDownloaded += entry.bytesDownloaded ?? 0
          break
        case "adaptive_skip":
          row.adaptiveSkips += 1
          row.estimatedMsSaved += entry.estimatedMsSaved ?? 0
          break
        case "budget_exceeded":
          row.budgetExceeded += 1
          row.restoreMs += entry.durationMs ?? 0
          break
        case "slower_than_local":
          row.slowerThanLocalHits += 1
          break
        case "execution":
          row.observedExecutionMs += entry.durationMs ?? 0
          break
      }
    },
    emit: (event) => {
      if (!config.enabled || config.onEvent === undefined) return
      try {
        config.onEvent(event)
      } catch {
        // Telemetry listeners must never interfere with cache execution.
      }
    },
    logSlowRestore: (label, restoreMs, expectedExecMs) => {
      if (!config.enabled || config.log === undefined || loggedSlowLines >= maxOperatorLines) return
      loggedSlowLines += 1
      safeLog(
        config.log,
        `smthrs: remote cache restore for ${label} took ${Math.round(restoreMs)}ms ` +
          `(recent local run ${Math.round(expectedExecMs)}ms)`
      )
    },
    logAdaptiveDecision: (kind, label, detail) => {
      if (!config.enabled || config.log === undefined || loggedSlowLines >= maxOperatorLines) return
      loggedSlowLines += 1
      const verb = kind === "adaptive_skip" ? "skipped slow remote restore" : "cancelled remote restore after budget"
      safeLog(config.log, `smthrs: ${verb} for ${label} (${detail})`)
    },
    snapshot,
    emitCloseSummary: () => {
      if (!config.enabled || config.log === undefined) return
      const data = snapshot()
      if (config.json) {
        safeLog(config.log, JSON.stringify({ kind: "smithers-cache-telemetry", ...data }))
        return
      }
      safeLog(
        config.log,
        `smthrs: cache telemetry transport=${data.transport} wall=${data.wallTimeMs}ms ` +
          `remoteWall=${data.activeRemoteWallTimeMs}ms workerLookup=${data.summedLookupTimeMs}ms ` +
          `hits=${data.counts.localHits}local/${data.counts.remoteHits}remote misses=${data.counts.misses} ` +
          `dedup=${data.counts.coalescedGets}get/${data.counts.coalescedDownloads}blob ` +
          `adaptive=${data.counts.adaptiveSkips}skip/${data.counts.budgetExceeded}budget ` +
          `bytes=${data.bytes.downloaded}down/${data.bytes.uploaded}up peakConc=${data.concurrency.peak}`
      )
    }
  }
}
