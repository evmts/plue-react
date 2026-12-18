/**
 * Remote HTTP cobuild client targeting `POST /cobuild/<id>` with write bearer
 * authentication, strict response validation, token redaction, and bounded
 * failure degradation.
 *
 * @since 1.0.0
 */

import * as Data from "effect/Data"
import {
  type CobuildStore,
  decodeAnswer,
  defaultConsecutiveFailureLimit,
  defaultMaxRetryAfterMs,
  defaultRequestTimeoutMs,
  isCobuildId,
  isOwnerNonce,
  isWellFormedText,
  type StoreResult
} from "./CobuildProtocol.ts"

class CobuildEndpointInvalid
  extends Data.TaggedError("smithers-build/CobuildEndpointInvalid")<{ readonly message: string }>
{}

const maximumResponseBytes = 64 * 1024
const maximumResponseChunks = 1_024
const utf8Decoder = new TextDecoder("utf-8", { fatal: true })

const normalizeEndpoint = (value: string): string => {
  const trimmed = value.trim()
  if (trimmed === "" || trimmed.length > 8 * 1024 || !isWellFormedText(trimmed)) {
    throw new CobuildEndpointInvalid({ message: "remote cobuild endpoint must be bounded well-formed text" })
  }
  const parsed = new URL(trimmed)
  const loopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]"
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new CobuildEndpointInvalid({
      message: "remote cobuild endpoint must use HTTPS (HTTP is allowed only on loopback)"
    })
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new CobuildEndpointInvalid({ message: "remote cobuild endpoint must not contain credentials" })
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new CobuildEndpointInvalid({ message: "remote cobuild endpoint must not contain a query or fragment" })
  }
  return parsed.href.replace(/\/+$/, "")
}

const cancelBody = (body: ReadableStream<Uint8Array> | null): void => {
  if (body === null) return
  try {
    void body.cancel().catch(() => undefined)
  } catch {
    // Best effort cancellation.
  }
}

const readBoundedText = async (response: Response): Promise<string | undefined> => {
  const declared = response.headers.get("content-length")
  let declaredLength: number | undefined
  if (declared !== null) {
    const parsed = Number(declared)
    if (!/^\d+$/.test(declared) || !Number.isSafeInteger(parsed) || parsed > maximumResponseBytes) {
      cancelBody(response.body)
      return undefined
    }
    declaredLength = parsed
  }
  const body = response.body
  if (body === null) return declaredLength === undefined || declaredLength === 0 ? "" : undefined
  const reader = body.getReader()
  let bytes = Buffer.allocUnsafe(Math.min(maximumResponseBytes, Math.max(512, declaredLength ?? 1024)))
  let total = 0
  let chunks = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks += 1
      if (chunks > maximumResponseChunks || !(value instanceof Uint8Array)) {
        void reader.cancel().catch(() => undefined)
        return undefined
      }
      if (value.byteLength === 0) continue
      total += value.byteLength
      if (total > maximumResponseBytes) {
        void reader.cancel().catch(() => undefined)
        return undefined
      }
      if (total > bytes.byteLength) {
        const grown = Buffer.allocUnsafe(Math.min(maximumResponseBytes, Math.max(bytes.byteLength * 2, total)))
        bytes.copy(grown, 0, 0, total - value.byteLength)
        bytes = grown
      }
      bytes.set(value, total - value.byteLength)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // Lock already released.
    }
  }
  if (declaredLength !== undefined && total !== declaredLength) return undefined
  try {
    return utf8Decoder.decode(bytes.subarray(0, total))
  } catch {
    return undefined
  }
}

const parseRetryAfterMs = (header: string | null, fallbackMs: number, maxMs: number): number => {
  const trimmed = header?.trim()
  if (trimmed === undefined || trimmed === "") return Math.min(fallbackMs, maxMs)
  if (/^\d+$/.test(trimmed)) return Math.min(maxMs, Math.max(50, Number(trimmed) * 1000))
  const at = Date.parse(trimmed)
  if (Number.isFinite(at)) return Math.min(maxMs, Math.max(50, at - Date.now()))
  return Math.min(fallbackMs, maxMs)
}

const redactTokens = (
  message: string,
  readers: ReadonlyArray<(() => string | undefined) | undefined>
): string => {
  let clean = message
  for (const read of readers) {
    if (read === undefined) continue
    let token: string | undefined
    try {
      token = read()
    } catch {
      token = undefined
    }
    if (typeof token === "string" && token.length > 0) clean = clean.split(token).join("[redacted]")
  }
  clean = clean.replace(/[\u0000-\u001f\u007f]+/g, " ")
  return clean.length > 300 ? `${clean.slice(0, 300)}...` : clean
}

class CobuildRequestError
  extends Data.TaggedError("smithers-build/CobuildRequestError")<{ readonly message: string }>
{}

const withRequestDeadline = async <A>(
  milliseconds: number,
  parentSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<A>
): Promise<A> => {
  if (parentSignal?.aborted) {
    throw parentSignal.reason ?? new CobuildRequestError({ message: "cobuild request aborted" })
  }
  const controller = new AbortController()
  // A custom transport or body stream can ignore AbortSignal. Wake the caller
  // immediately even when the underlying request will only stop at its deadline.
  let cancelled: PromiseWithResolvers<never> | undefined
  let onParentAbort: (() => void) | undefined
  if (parentSignal !== undefined) {
    cancelled = Promise.withResolvers<never>()
    onParentAbort = (): void => {
      controller.abort(parentSignal.reason)
      cancelled!.reject(controller.signal.reason)
    }
    parentSignal.addEventListener("abort", onParentAbort, { once: true })
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const cause = new CobuildRequestError({ message: `remote cobuild request timed out after ${milliseconds}ms` })
      controller.abort(cause)
      reject(cause)
    }, milliseconds)
    timer.unref?.()
  })
  const running = Promise.resolve().then(() => run(controller.signal))
  running.catch(() => undefined)
  try {
    return await (cancelled === undefined
      ? Promise.race([running, expiry])
      : Promise.race([running, expiry, cancelled.promise]))
  } finally {
    clearTimeout(timer)
    if (parentSignal !== undefined && onParentAbort !== undefined) {
      parentSignal.removeEventListener("abort", onParentAbort)
    }
  }
}

/**
 * Options for {@link makeRemoteStore}.
 *
 * @category models
 * @since 1.0.0
 */
export interface RemoteStoreOptions {
  readonly endpoint: string
  readonly writeToken: () => string | undefined
  readonly readToken?: (() => string | undefined) | undefined
  readonly fetch?: typeof globalThis.fetch | undefined
  readonly warn: (line: string) => void
  readonly requestTimeoutMs?: number | undefined
  readonly maxRetryAfterMs?: number | undefined
  readonly consecutiveFailureLimit?: number | undefined
}

/**
 * Creates a remote HTTP cobuild client targeting `POST /cobuild/<id>` with
 * write bearer authentication.
 *
 * @category constructors
 * @since 1.0.0
 */
export const makeRemoteStore = (options: RemoteStoreOptions): CobuildStore => {
  const endpoint = normalizeEndpoint(options.endpoint)
  const fetchFn = options.fetch ?? globalThis.fetch
  const timeoutMs = options.requestTimeoutMs ?? defaultRequestTimeoutMs
  const maxRetryAfterMs = options.maxRetryAfterMs ?? defaultMaxRetryAfterMs
  const failureLimit = options.consecutiveFailureLimit ?? defaultConsecutiveFailureLimit
  let coordinatorSeen = false
  let disabled: "unauthorized" | "unsupported" | "unavailable" | undefined
  let consecutiveFailures = 0
  let throttledWarned = false
  let transientWarned = false

  const warnOnceDisabled = (kind: "unauthorized" | "unsupported" | "unavailable", line: string): void => {
    if (disabled !== undefined) return
    disabled = kind
    options.warn(line)
  }

  return {
    kind: "remote",
    disabledReason: () => disabled,
    async send(cobuildId, op, owner, signal): Promise<StoreResult> {
      if (signal?.aborted) return { ok: false, kind: "aborted", reason: "aborted" }
      if (!isCobuildId(cobuildId) || !isOwnerNonce(owner)) {
        return { ok: false, kind: "unavailable", reason: "invalid cobuild id or owner nonce" }
      }
      if (disabled !== undefined) {
        return { ok: false, kind: disabled, reason: `remote cobuild disabled (${disabled})` }
      }
      let token: string | undefined
      try {
        token = options.writeToken()?.trim()
      } catch {
        // Credential readers can fail during renewal. Never expose their diagnostics.
        token = undefined
      }
      if (
        token === undefined || token === "" || token.length > 4_096 ||
        /[^\x21-\x7e]/.test(token)
      ) {
        warnOnceDisabled("unauthorized", "smthrs: remote cobuild disabled: write credential unavailable")
        return { ok: false, kind: "unauthorized", reason: "write credential unavailable" }
      }
      const url = `${endpoint}/cobuild/${cobuildId}`
      const headers = new Headers({
        "content-type": "application/json",
        authorization: `Bearer ${token}`
      })
      const body = JSON.stringify({ op, owner })
      try {
        const result = await withRequestDeadline(timeoutMs, signal, async (requestSignal): Promise<StoreResult> => {
          const response = await fetchFn(url, {
            method: "POST",
            headers,
            body,
            redirect: "error",
            signal: requestSignal
          })
          if (response.status === 200) {
            const text = await readBoundedText(response)
            if (text === undefined) {
              return { ok: false, kind: "unavailable", reason: "remote cobuild response body invalid or oversized" }
            }
            let parsed: unknown
            try {
              parsed = JSON.parse(text) as unknown
            } catch {
              return { ok: false, kind: "unavailable", reason: "remote cobuild returned invalid JSON" }
            }
            const decoded = decodeAnswer(parsed)
            if (decoded === undefined) {
              return { ok: false, kind: "unavailable", reason: "remote cobuild returned malformed payload" }
            }
            return { ok: true, state: decoded.state, retryAfterMs: decoded.retryAfterMs }
          }
          cancelBody(response.body)
          if (response.status === 401 || response.status === 403) {
            return { ok: false, kind: "unauthorized", status: response.status, reason: `HTTP ${response.status}` }
          }
          if (response.status === 404 || response.status === 405 || response.status === 501) {
            return { ok: false, kind: "unsupported", status: response.status, reason: `HTTP ${response.status}` }
          }
          if (response.status === 429) {
            return {
              ok: false,
              kind: "throttled",
              status: 429,
              retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after"), 1_000, maxRetryAfterMs),
              reason: "HTTP 429"
            }
          }
          return { ok: false, kind: "unavailable", status: response.status, reason: `HTTP ${response.status}` }
        })
        if (result.ok) {
          coordinatorSeen = true
          consecutiveFailures = 0
          return result
        }
        if (result.kind === "unauthorized") {
          warnOnceDisabled(
            "unauthorized",
            `smthrs: remote cobuild refused (${result.reason}); this credential may only read`
          )
          return result
        }
        if (result.kind === "unsupported") {
          // A coordinator that already answered may still have active owners.
          // Losing its route must not permit an unfenced legacy publication.
          if (coordinatorSeen) {
            warnOnceDisabled("unavailable", "smthrs: remote cobuild route lost; continuing locally")
            return { ...result, kind: "unavailable" }
          }
          warnOnceDisabled(
            "unsupported",
            `smthrs: remote cobuild unavailable (${result.reason}); continuing without remote cobuild`
          )
          return result
        }
        if (result.kind === "throttled") {
          if (!throttledWarned) {
            throttledWarned = true
            options.warn("smthrs: remote cobuild throttled (HTTP 429); backing off")
          }
          return result
        }
        consecutiveFailures += 1
        if (consecutiveFailures >= failureLimit) {
          warnOnceDisabled(
            "unavailable",
            `smthrs: remote cobuild disabled after ${consecutiveFailures} failures (${result.reason})`
          )
        } else if (!transientWarned) {
          transientWarned = true
          options.warn(`smthrs: remote cobuild unavailable (${result.reason}); failing open`)
        }
        return result
      } catch (cause) {
        if (signal?.aborted) return { ok: false, kind: "aborted", reason: "aborted" }
        const reason = redactTokens(cause instanceof Error ? cause.message : String(cause), [
          () => token,
          options.readToken
        ])
        consecutiveFailures += 1
        if (consecutiveFailures >= failureLimit) {
          warnOnceDisabled(
            "unavailable",
            `smthrs: remote cobuild disabled after ${consecutiveFailures} failures: ${reason}`
          )
        } else if (!transientWarned) {
          transientWarned = true
          options.warn(`smthrs: remote cobuild unavailable (${reason}); failing open`)
        }
        return { ok: false, kind: "unavailable", reason }
      }
    }
  }
}
