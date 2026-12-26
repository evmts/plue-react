/**
 * Dedicated HTTP transport, adaptive transfer scheduling, bounded streaming
 * reads, and coherent in-flight coalescing for the CLI remote cache.
 *
 * Keeps keep-alive pooling and HTTP/2 multiplexing scoped strictly to the
 * single configured remote cache origin without intercepting any external
 * traffic or replacing process-global dispatchers.
 *
 * @since 1.0.0
 */

import * as Data from "effect/Data"
import type { Pool, RequestInit as UndiciRequestInit } from "undici"
import * as CacheEvidence from "./CacheEvidence.ts"

/**
 * Raised internally when a single caller's waiting budget expires before a
 * remote exchange finishes. Never degrades the remote store.
 *
 * @private
 * @since 1.0.0
 */
export class RestoreBudgetExceeded extends Data.TaggedError("smithers-build/RestoreBudgetExceeded")<{
  readonly elapsedMs: number
  readonly budgetMs: number
}> {}

/**
 * Raised internally when a caller cancels its own lookup via `AbortSignal`.
 * Never degrades the remote store.
 *
 * @private
 * @since 1.0.0
 */
export class LookupCancelled extends Data.TaggedError("smithers-build/LookupCancelled")<{
  readonly reason: unknown
}> {}

/**
 * Minimal response shape shared by `globalThis.fetch`, custom `fetch`
 * overrides, and `undici.fetch`.
 *
 * @private
 * @since 1.0.0
 */
export interface TransportResponse {
  readonly status: number
  readonly headers: { readonly get: (name: string) => string | null }
  readonly body: ReadableStream<Uint8Array> | null
}

/**
 * Transport handle owned by one `RemoteStore` instance.
 *
 * @private
 * @since 1.0.0
 */
export interface EndpointTransport {
  readonly kind: "undici-pool" | "custom-fetch"
  readonly fetch: (url: string, init: RequestInit) => Promise<TransportResponse>
  readonly close: () => Promise<void>
}

const matchesNoProxy = (hostname: string, port: string, noProxy: string | undefined): boolean => {
  if (noProxy === undefined || noProxy.trim() === "") return false
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  for (const rawEntry of noProxy.split(",")) {
    const entry = rawEntry.trim().toLowerCase()
    if (entry === "") continue
    if (entry === "*") return true
    const [entryHostRaw, entryPort] = entry.startsWith("[")
      ? (() => {
        const end = entry.indexOf("]")
        if (end < 0) return [entry, undefined] as const
        const rest = entry.slice(end + 1)
        return [entry.slice(1, end), rest.startsWith(":") ? rest.slice(1) : undefined] as const
      })()
      : (() => {
        const colon = entry.lastIndexOf(":")
        return colon > 0 ? [entry.slice(0, colon), entry.slice(colon + 1)] as const : [entry, undefined] as const
      })()
    if (entryPort !== undefined && entryPort !== port) continue
    const normalized = entryHostRaw.startsWith(".") ? entryHostRaw.slice(1) : entryHostRaw
    if (host === normalized || host.endsWith(`.${normalized}`)) return true
  }
  return false
}

const hasActiveProxyFor = (target: URL, env: Readonly<Record<string, string | undefined>>): boolean => {
  const noProxy = env["NO_PROXY"] ?? env["no_proxy"]
  const effectivePort = target.port !== "" ? target.port : target.protocol === "https:" ? "443" : "80"
  if (matchesNoProxy(target.hostname, effectivePort, noProxy)) return false
  const protocolProxy = target.protocol === "https:"
    ? (env["HTTPS_PROXY"] ?? env["https_proxy"])
    : (env["HTTP_PROXY"] ?? env["http_proxy"])
  const proxy = protocolProxy ?? env["ALL_PROXY"] ?? env["all_proxy"]
  return proxy !== undefined && proxy.trim() !== ""
}

const toUndiciHeaders = (headers: RequestInit["headers"]): Array<[string, string]> | undefined => {
  if (headers === undefined) return undefined
  if (headers instanceof Headers) return [...headers.entries()]
  if (Array.isArray(headers)) {
    return headers
      .filter((entry): entry is [string, string] =>
        entry.length >= 2 && typeof entry[0] === "string" && typeof entry[1] === "string"
      )
      .map(([name, value]) => [name, value])
  }
  return Object.entries(headers).filter((entry): entry is [string, string] => typeof entry[1] === "string")
}

/**
 * Builds an endpoint-scoped transport. Uses a dedicated `undici.Pool` with
 * keep-alive and HTTP/2 multiplexing when the caller did not supply a custom
 * `fetch` and no proxy environment variable governs the endpoint.
 *
 * @private
 * @since 1.0.0
 */
export const createEndpointTransport = async (options: {
  readonly endpoint: string
  readonly customFetch: typeof globalThis.fetch | undefined
  readonly connections: number
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
}): Promise<EndpointTransport> => {
  const env = options.env ?? process.env
  const parsed = new URL(options.endpoint)
  if (options.customFetch !== undefined || hasActiveProxyFor(parsed, env)) {
    const fn = options.customFetch ?? globalThis.fetch
    return {
      kind: "custom-fetch",
      fetch: (url, init) => fn(url, init),
      close: async () => {}
    }
  }
  // Local plans and custom transports never need the remote client. Resolve
  // it before returning so the first fetch and close cannot race initialization.
  const { fetch: undiciFetch, Pool } = await import("undici")
  let pool: Pool | undefined
  const getPool = (): Pool => {
    if (pool === undefined) {
      pool = new Pool(parsed.origin, {
        connections: Math.max(2, options.connections),
        pipelining: 1,
        allowH2: parsed.protocol === "https:",
        keepAliveTimeout: 15_000,
        keepAliveMaxTimeout: 120_000,
        maxCachedSessions: 100
      })
    }
    return pool
  }
  return {
    kind: "undici-pool",
    fetch: async (url, init) => {
      const undiciInit: UndiciRequestInit = {
        method: init.method ?? "GET",
        redirect: init.redirect ?? "error",
        dispatcher: getPool()
      }
      const headers = toUndiciHeaders(init.headers)
      if (headers !== undefined) undiciInit.headers = headers
      if (init.body !== undefined && init.body !== null) {
        undiciInit.body = init.body as NonNullable<UndiciRequestInit["body"]>
      }
      if (init.signal !== undefined && init.signal !== null) undiciInit.signal = init.signal
      // Undici cancels an unread stream when its Response is collected.
      // Keep the owner alive until the caller consumes or discards the body.
      // Node and the ambient web types declare different BYOB overloads.
      const response = await undiciFetch(url, undiciInit) as TransportResponse
      return response
    },
    close: async () => {
      if (pool === undefined || pool.destroyed) return
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          pool.close(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 250)
          })
        ])
      } catch {
        // Fall through to destroy so sockets never leak.
      } finally {
        clearTimeout(timer)
      }
      if (!pool.destroyed) {
        try {
          await pool.destroy()
        } catch {
          // Teardown is best effort.
        }
      }
    }
  }
}

/**
 * Signal-aware adaptive concurrency limiter with TCP-style slow-start and AIMD
 * congestion avoidance.
 *
 * @private
 * @since 1.0.0
 */
export interface FastAdaptiveLimiter {
  <A>(run: (release: () => void) => Promise<A>, priority?: number, signal?: AbortSignal): Promise<A>
  /**
   * Halves admission for one refused exchange. `startedInEpoch` is the
   * {@link FastAdaptiveLimiter.epoch} read when that exchange started: a wave
   * of refusals admitted under one capacity is one congestion event and halves
   * once, not once per refusal. Omitted means the current epoch.
   */
  readonly busy: (startedInEpoch?: number) => void
  readonly admitted: () => void
  readonly capacity: () => number
  readonly peak: () => number
  readonly hasSeenBusy: () => boolean
  /** Counts halvings; an exchange reads it as it starts and hands it back to `busy`. */
  readonly epoch: () => number
}

/**
 * Creates a transfer limiter that starts at `initial`, ramps quickly during
 * slow-start before any `429` (reaching `maximum` in a handful of admitted
 * transfers instead of hundreds), halves once per wave of `429`s into
 * conservative additive growth, and removes aborted waiters from the queue
 * immediately.
 *
 * @private
 * @since 1.0.0
 */
export const makeFastAdaptiveLimiter = (
  maximum: number,
  initial: number = maximum
): FastAdaptiveLimiter => {
  if (
    !Number.isSafeInteger(maximum) || maximum < 1 || !Number.isSafeInteger(initial) || initial < 1 ||
    initial > maximum
  ) {
    throw new TypeError("limiter permits must be a positive integer")
  }
  let capacity = initial
  let confirmed = initial
  let latestTicket = 0
  let seenBusy = false
  let active = 0
  let streak = 0
  let peakCapacity = initial
  let halvings = 0

  interface Waiter {
    readonly priority: number
    readonly start: () => void
  }

  let waiting: Array<Waiter> = []

  // A restore can discover chunks after a later tree fills the queue. If
  // it probes a new slot, a 429 puts it to sleep behind that whole tree.
  // Keep its place until a confirmed slot opens. A single restore can
  // still use the entire window, including the newly added slots.
  const available = (ticket: number): boolean => active < capacity && (active < confirmed || ticket >= latestTicket)

  const wake = (): void => {
    while (waiting.length > 0 && available(waiting[0]!.priority)) {
      active += 1
      waiting.shift()!.start()
    }
  }

  const limiter = async <A>(
    run: (release: () => void) => Promise<A>,
    priority = 0,
    signal?: AbortSignal
  ): Promise<A> => {
    if (signal?.aborted) throw signal.reason ?? new LookupCancelled({ reason: "aborted" })
    latestTicket = Math.max(latestTicket, priority)
    if (waiting.length === 0 && available(priority)) {
      active += 1
    } else {
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          waiting = waiting.filter((waiter) => waiter !== entry)
          wake()
          reject(signal?.reason ?? new LookupCancelled({ reason: "aborted" }))
        }
        const entry: Waiter = {
          priority,
          start: () => {
            signal?.removeEventListener("abort", onAbort)
            resolve()
          }
        }
        let index = waiting.length
        while (index > 0 && waiting[index - 1]!.priority > priority) index -= 1
        waiting.splice(index, 0, entry)
        signal?.addEventListener("abort", onAbort, { once: true })
      })
    }
    // A caller can hand completed network work off to a separate bounded
    // stage. Its promise still owns the result, even if the waiter detaches.
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      active -= 1
      wake()
    }
    try {
      if (signal?.aborted) throw signal.reason ?? new LookupCancelled({ reason: "aborted" })
      return await run(release)
    } finally {
      release()
    }
  }

  return Object.assign(limiter, {
    busy: (startedInEpoch = halvings): void => {
      seenBusy = true
      streak = 0
      // Doubling can overshoot by half a wave, and every exchange of that
      // wave is refused. They report one overload, so only the first halves:
      // one halving each would leave admission far below what the service takes.
      if (startedInEpoch !== halvings) return
      halvings += 1
      capacity = Math.max(1, Math.ceil(capacity / 2))
      confirmed = Math.min(confirmed, capacity)
    },
    admitted: (): void => {
      streak += 1
      if (streak === capacity && confirmed < capacity) {
        confirmed = capacity
        wake()
      }
      if (capacity >= maximum) return
      if (!seenBusy) {
        // Slow-start: grow quickly once one full wave at the current capacity
        // is admitted without a 429.
        if (streak >= capacity) {
          capacity = Math.min(maximum, capacity * 2)
          peakCapacity = Math.max(peakCapacity, capacity)
          streak = 0
          wake()
        }
        return
      }
      // Congestion avoidance after a 429: probe conservatively.
      if (streak >= capacity * 8) {
        capacity += 1
        peakCapacity = Math.max(peakCapacity, capacity)
        streak = 0
        wake()
      }
    },
    capacity: () => capacity,
    peak: () => peakCapacity,
    hasSeenBusy: () => seenBusy,
    epoch: () => halvings
  })
}

/**
 * Cancels a response stream without letting a broken stream cancel reject.
 *
 * @private
 * @since 1.0.0
 */
export const cancelStream = (body: ReadableStream<Uint8Array> | null): void => {
  if (body === null) return
  try {
    void body.cancel().catch(() => undefined)
  } catch {
    // Cancellation is best effort and must not replace the cache outcome.
  }
}

const emptyBuffer = Buffer.alloc(0)
const maxDiscardDrainBytes = 8 * 1024
const maxDiscardDrainChunks = 8
const discardDrainTimeoutMs = 250

// Infer the zero-argument overload. Bun's ambient default reader also
// declares readMany, which Node's web streams do not implement.
const defaultReader = (body: ReadableStream<Uint8Array>) => body.getReader()

const drainSmallBody = async (body: ReadableStream<Uint8Array>): Promise<void> => {
  let reader: ReturnType<typeof defaultReader>
  try {
    reader = defaultReader(body)
  } catch {
    cancelStream(body)
    return
  }
  const timer = setTimeout(() => {
    try {
      void reader.cancel().catch(() => undefined)
    } catch {
      // Best-effort cancellation of a stalled small body.
    }
  }, discardDrainTimeoutMs)
  timer.unref?.()
  let total = 0
  let chunks = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return
      chunks += 1
      if (chunks > maxDiscardDrainChunks || !(value instanceof Uint8Array)) {
        try {
          void reader.cancel().catch(() => undefined)
        } catch {
          // Best-effort cancellation.
        }
        return
      }
      total += value.byteLength
      if (total > maxDiscardDrainBytes) {
        try {
          void reader.cancel().catch(() => undefined)
        } catch {
          // Best-effort cancellation.
        }
        return
      }
    }
  } catch {
    // Draining is best effort; socket teardown recovers on error.
  } finally {
    clearTimeout(timer)
    try {
      reader.releaseLock()
    } catch {
      // Ignore already-released reader locks.
    }
  }
}

/**
 * Releases an ignored response body without blocking the caller.
 *
 * When the server declares a small `Content-Length`, drains it in the
 * background with strict byte, chunk, and time bounds so HTTP/1.1 keep-alive
 * sockets return cleanly to the pool instead of resetting the TCP connection.
 * Undeclared, locked, or large bodies fall back immediately to `cancelStream`.
 *
 * @private
 * @since 1.0.0
 */
export const discardResponseBody = (response: TransportResponse): void => {
  const body = response.body
  if (body === null) return
  const declared = response.headers.get("content-length")
  if (declared !== null && /^\d+$/.test(declared)) {
    const length = Number(declared)
    if (length <= maxDiscardDrainBytes) {
      void drainSmallBody(body)
      return
    }
  }
  cancelStream(body)
}

const wrapSingleChunk = (chunk: Uint8Array): Buffer => {
  // Reuse the backing ArrayBuffer when it is not a tiny slice of a much larger
  // buffer; otherwise copy so callers never retain an oversized slab.
  if (chunk.buffer.byteLength <= chunk.byteLength * 2 + 8_192) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  }
  return Buffer.from(chunk)
}

/**
 * Reads a response body with hard byte and chunk ceilings and immediate
 * `AbortSignal` cancellation.
 *
 * Defers allocating an exact-sized buffer until a second chunk arrives: single-
 * chunk responses return zero-copy and truncated/empty responses with large
 * declared `Content-Length` never pre-allocate megabytes.
 *
 * @private
 * @since 1.0.0
 */
export const readBoundedStreamBytes = async (
  response: TransportResponse,
  limit: number,
  maxChunks: number,
  signal?: AbortSignal
): Promise<Buffer | undefined> => {
  if (signal?.aborted) {
    cancelStream(response.body)
    throw signal.reason ?? new LookupCancelled({ reason: "aborted" })
  }
  const declared = response.headers.get("content-length")
  let declaredLength: number | undefined
  let wireDeclaredLength: number | undefined
  if (declared !== null) {
    const length = Number(declared)
    if (!/^\d+$/.test(declared) || !Number.isSafeInteger(length) || length > limit) {
      cancelStream(response.body)
      return undefined
    }
    wireDeclaredLength = length
    // Fetch transparently decompresses encoded responses. Content-Length
    // describes wire bytes there, while the stream and its hard limit count
    // decoded bytes. Only identity bodies can use an exact-sized buffer.
    const encoding = response.headers.get("content-encoding")?.trim().toLowerCase()
    if (!encoding || encoding === "identity") declaredLength = length
  }
  const body = response.body
  if (body === null) return wireDeclaredLength === undefined || wireDeclaredLength === 0 ? emptyBuffer : undefined

  const reader = body.getReader()
  const onAbort = (): void => {
    try {
      void reader.cancel(signal?.reason).catch(() => undefined)
    } catch {
      // Best-effort abort cancellation.
    }
  }
  signal?.addEventListener("abort", onAbort, { once: true })

  let first: Uint8Array | undefined
  let exact: Buffer | undefined
  let parts: Array<Uint8Array> | undefined
  let total = 0
  let chunks = 0
  let releaseFailed = false
  try {
    while (true) {
      if (signal?.aborted) {
        throw signal.reason ?? new LookupCancelled({ reason: "aborted" })
      }
      const { done, value } = await reader.read()
      if (done) break
      chunks += 1
      if (chunks > maxChunks || !(value instanceof Uint8Array)) {
        try {
          void reader.cancel().catch(() => undefined)
        } catch {
          // The refusal remains a refusal when cancellation itself fails.
        }
        return undefined
      }
      if (value.byteLength === 0) continue
      const nextTotal = total + value.byteLength
      if (nextTotal > limit || (declaredLength !== undefined && nextTotal > declaredLength)) {
        try {
          void reader.cancel().catch(() => undefined)
        } catch {
          // The refusal remains a refusal when cancellation itself fails.
        }
        return undefined
      }
      if (first === undefined && exact === undefined && parts === undefined) {
        first = value
      } else if (exact !== undefined) {
        exact.set(value, total)
      } else if (declaredLength !== undefined) {
        exact = Buffer.allocUnsafe(declaredLength)
        exact.set(first!, 0)
        exact.set(value, total)
        first = undefined
      } else {
        if (parts === undefined) {
          parts = [first!]
          first = undefined
        }
        parts.push(value)
      }
      total = nextTotal
    }
  } finally {
    signal?.removeEventListener("abort", onAbort)
    try {
      reader.releaseLock()
    } catch {
      releaseFailed = true
    }
  }
  if (signal?.aborted) throw signal.reason ?? new LookupCancelled({ reason: "aborted" })
  if (releaseFailed) return undefined
  if (declaredLength !== undefined && total !== declaredLength) return undefined
  if (total === 0) return emptyBuffer
  if (first !== undefined) return wrapSingleChunk(first)
  return exact !== undefined ? exact : Buffer.concat(parts!, total)
}

/**
 * Subscription options for one caller joining a coalesced in-flight transfer.
 *
 * @private
 * @since 1.0.0
 */
export interface SharedWaiterOptions {
  readonly signal?: AbortSignal | undefined
  readonly budgetMs?: number | undefined
  readonly startedAtMs?: number | undefined
  /** Records a join even if the waiter later cancels. */
  readonly onJoin?: (() => void) | undefined
}

/**
 * Outcome returned to a single subscriber of a coalesced in-flight operation.
 *
 * @private
 * @since 1.0.0
 */
export type SharedJoinResult<A> =
  | { readonly _tag: "resolved"; readonly value: A; readonly coalesced: boolean }
  | { readonly _tag: "budget_exceeded"; readonly elapsedMs: number; readonly budgetMs: number }
  | { readonly _tag: "cancelled"; readonly reason: unknown }

/**
 * Coalesces concurrent operations by string key while isolating per-caller
 * cancellation and waiting budgets.
 *
 * The underlying shared operation receives one `AbortSignal` that aborts if and
 * only if every active subscriber has detached via cancellation or budget
 * expiry. Detached operations are tracked so `drain()` can await cleanup on
 * cache shutdown.
 *
 * @private
 * @since 1.0.0
 */
export interface SharedOperationGroup<A> {
  readonly runOrJoin: (
    key: string,
    start: (groupSignal: AbortSignal) => Promise<A>,
    waiter?: SharedWaiterOptions
  ) => Promise<SharedJoinResult<A>>
  readonly drain: (maxWaitMs?: number) => Promise<void>
}

/**
 * Creates a ref-counted in-flight coalescing group.
 *
 * @private
 * @since 1.0.0
 */
export const createSharedOperationGroup = <A>(): SharedOperationGroup<A> => {
  interface Entry {
    readonly controller: AbortController
    readonly promise: Promise<A>
    waiters: number
    settled: boolean
  }

  const inflight = new Map<string, Entry>()
  const detached = new Set<Promise<void>>()

  const trackDetached = (promise: Promise<A>): void => {
    const settled = promise.then(() => undefined, () => undefined)
    detached.add(settled)
    void settled.finally(() => {
      detached.delete(settled)
    })
  }

  return {
    runOrJoin: async (key, start, waiter = {}) => {
      const startedAt = waiter.startedAtMs ?? performance.now()
      if (waiter.signal?.aborted) {
        return { _tag: "cancelled", reason: waiter.signal.reason }
      }
      if (waiter.budgetMs !== undefined) {
        const elapsed = performance.now() - startedAt
        if (elapsed >= waiter.budgetMs) {
          return { _tag: "budget_exceeded", elapsedMs: elapsed, budgetMs: waiter.budgetMs }
        }
      }

      let entry = inflight.get(key)
      const coalesced = entry !== undefined
      if (entry === undefined) {
        const controller = new AbortController()
        const created: Entry = {
          controller,
          promise: undefined as unknown as Promise<A>,
          waiters: 0,
          settled: false
        }
        const promise = Promise.resolve().then(() => {
          if (controller.signal.aborted) return undefined as unknown as A
          return start(controller.signal)
        }).finally(() => {
          created.settled = true
          if (inflight.get(key) === created) inflight.delete(key)
        })
        // Absorb rejections when all subscribers have already detached.
        promise.catch(() => undefined)
        ;(created as { promise: Promise<A> }).promise = promise
        entry = created
        inflight.set(key, entry)
      }

      const current = entry
      current.waiters += 1

      let done = false
      let timer: ReturnType<typeof setTimeout> | undefined

      const detach = (abortReason: unknown): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        current.waiters = Math.max(0, current.waiters - 1)
        if (current.waiters === 0 && !current.settled) {
          // Only the last waiter can remove an unsettled entry. Delete
          // before notifying abort listeners that may start a new one.
          inflight.delete(key)
          trackDetached(current.promise)
          current.controller.abort(abortReason)
        }
      }

      return new Promise<SharedJoinResult<A>>((resolve, reject) => {
        const cleanupListeners = (): void => {
          clearTimeout(timer)
          waiter.signal?.removeEventListener("abort", onAbort)
        }

        const onAbort = (): void => {
          const reason = waiter.signal?.reason
          detach(new LookupCancelled({ reason }))
          cleanupListeners()
          resolve({ _tag: "cancelled", reason })
        }

        if (waiter.signal !== undefined) {
          waiter.signal.addEventListener("abort", onAbort, { once: true })
        }

        if (waiter.budgetMs !== undefined) {
          const remaining = Math.max(0, waiter.budgetMs - (performance.now() - startedAt))
          timer = setTimeout(() => {
            const elapsedMs = performance.now() - startedAt
            detach(new RestoreBudgetExceeded({ elapsedMs, budgetMs: waiter.budgetMs! }))
            cleanupListeners()
            resolve({ _tag: "budget_exceeded", elapsedMs, budgetMs: waiter.budgetMs! })
          }, remaining)
        }

        // A join observer can cancel synchronously. Subscribe first and
        // release this waiter if the observer throws.
        if (coalesced) {
          try {
            waiter.onJoin?.()
          } catch (cause) {
            detach(cause)
            cleanupListeners()
            reject(cause)
            return
          }
        }

        current.promise.then(
          (value) => {
            if (done) return
            done = true
            current.waiters = Math.max(0, current.waiters - 1)
            cleanupListeners()
            resolve({ _tag: "resolved", value, coalesced })
          },
          (cause) => {
            if (done) return
            done = true
            current.waiters = Math.max(0, current.waiters - 1)
            cleanupListeners()
            reject(cause)
          }
        )
      })
    },
    drain: async (maxWaitMs = 1_500) => {
      if (detached.size === 0) return
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.all([...detached]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, maxWaitMs)
          })
        ])
      } finally {
        clearTimeout(timer)
      }
    }
  }
}

const casHex = /^[a-f0-9]{64}$/

const isValidCasFileRef = (candidate: unknown): boolean => {
  if (typeof candidate !== "object" || candidate === null) return false
  const entry = candidate as Record<string, unknown>
  return typeof entry["digest"] === "string" && casHex.test(entry["digest"]) &&
    (entry["index"] === undefined || (typeof entry["index"] === "string" && casHex.test(entry["index"])))
}

/**
 * Classifies whether a stored output references verified CAS files, holds no
 * file references, or carries a malformed CAS manifest structure that must be
 * routed through `OutputCas` validation rather than a workspace fast path.
 *
 * @private
 * @since 1.0.0
 */
export const inspectCasOutput = (output: unknown): "none" | "files" | "invalid" => {
  // A result stored with its evidence is classified by the result it holds.
  const evidence = CacheEvidence.decode(output)
  return inspectManifests(evidence === undefined ? output : evidence.result)
}

const inspectManifests = (output: unknown): "none" | "files" | "invalid" => {
  if (typeof output !== "object" || output === null) return "none"
  const value = output as Record<string, unknown>
  const kind = value["kind"]
  if (kind === "directory-archive") return isValidCasFileRef(value) ? "files" : "invalid"
  if (kind !== "build" && kind !== "target-outputs") return "none"
  const manifests = value["manifests"]
  const files = value["files"]
  if (!Array.isArray(manifests) || (files !== undefined && !Array.isArray(files))) return "invalid"
  let hasFiles = false
  for (const candidate of manifests) {
    if (
      typeof candidate !== "object" || candidate === null ||
      !Array.isArray((candidate as Record<string, unknown>)["entries"])
    ) return "invalid"
    for (const entry of (candidate as { readonly entries: ReadonlyArray<unknown> }).entries) {
      if (typeof entry !== "object" || entry === null) return "invalid"
      if ((entry as Record<string, unknown>)["kind"] === "file") {
        if (!isValidCasFileRef(entry)) return "invalid"
        hasFiles = true
      }
    }
  }
  if (files !== undefined) {
    for (const entry of files) {
      if (!isValidCasFileRef(entry)) return "invalid"
      hasFiles = true
    }
  }
  return hasFiles ? "files" : "none"
}

/**
 * Only these output kinds can refer to CAS blobs. The CAS walker counts
 * missing files during verification, avoiding a second scan of the manifest.
 *
 * @private
 * @since 1.0.0
 */
export const mayReferenceCas = (output: unknown): boolean => inspectCasOutput(output) !== "none"
