/**
 * Wire protocol primitives, key derivation, and validation for cobuild
 * coordination.
 *
 * @since 1.0.0
 */

import { createHash, randomBytes } from "node:crypto"

/**
 * Environment variable opting a run into cobuild coordination for one attempt.
 *
 * @category constants
 * @since 1.0.0
 */
export const contextEnvName = "SMITHERS_COBUILD_CONTEXT"

/**
 * Environment variable opting a trusted run into cross-commit cobuild
 * coordination across overlapping SHAs within one trust domain.
 *
 * @category constants
 * @since 1.0.0
 */
export const domainEnvName = "SMITHERS_COBUILD_DOMAIN"

/**
 * Environment variable naming an untrusted publish namespace (such as a pull
 * request or feature branch). Cross-commit cobuild domains refuse runs that
 * carry a publish namespace.
 *
 * @category constants
 * @since 1.0.0
 */
export const cacheNamespaceEnvName = "SMITHERS_CACHE_NAMESPACE"

/**
 * Fixed lease lifetime in milliseconds (30 seconds).
 *
 * @category constants
 * @since 1.0.0
 */
export const defaultLeaseTtlMs = 30_000

/**
 * Bounded lifetime for terminal (`finished` or `failed`) local cobuild records
 * in milliseconds (1 hour), matching the remote coordinator's terminal TTL.
 *
 * @category constants
 * @since 1.0.0
 */
export const defaultTerminalTtlMs = 3_600_000

/**
 * Default lease renewal cadence in milliseconds (10 seconds).
 *
 * @category constants
 * @since 1.0.0
 */
export const defaultRenewIntervalMs = 10_000

/**
 * Default poll interval returned by the local store when another process holds
 * an active lease.
 *
 * @category constants
 * @since 1.0.0
 */
export const defaultBusyRetryMs = 500

/**
 * Default per-request HTTP deadline for cobuild RPCs, including response body.
 *
 * @category constants
 * @since 1.0.0
 */
export const defaultRequestTimeoutMs = 3_000

/**
 * Ceiling for any server-supplied or Retry-After backoff interval.
 *
 * @category constants
 * @since 1.0.0
 */
export const defaultMaxRetryAfterMs = 10_000

/**
 * Consecutive transport or 5xx failures before remote cobuild degrades for the
 * rest of the invocation.
 *
 * @category constants
 * @since 1.0.0
 */
export const defaultConsecutiveFailureLimit = 3

/**
 * Maximum age of a short-lived local mutex lockfile before another process
 * reclaims it after a crash.
 *
 * @category constants
 * @since 1.0.0
 */
export const defaultStaleLockMs = 5_000

const maximumContextBytes = 512
const cobuildIdPattern = /^[0-9a-f]{64}$/
const ownerNoncePattern = /^[0-9a-f]{32}$/
const controlCharacters = /[\u0000-\u001f\u007f]/
const validStates: ReadonlySet<string> = new Set(["owned", "busy", "finished", "failed", "lost"])

/**
 * Coordination scope of a cobuild session:
 * - `"attempt"` coordinates peers inside one explicit attempt context and may
 *   share failures within that attempt.
 * - `"domain"` coordinates overlapping commits across SHAs in one trusted
 *   domain using verified content keys, never sharing failures across commits.
 *
 * @category models
 * @since 1.0.0
 */
export type CobuildScope = "attempt" | "domain"

/**
 * Operations accepted by the cobuild protocol.
 *
 * @category models
 * @since 1.0.0
 */
export type CobuildOp = "acquire" | "renew" | "finish" | "fail"

/**
 * Coordination states returned by a cobuild backend.
 *
 * @category models
 * @since 1.0.0
 */
export type CobuildState = "owned" | "busy" | "finished" | "failed" | "lost"

/**
 * Decoded HTTP 200 (or local store) cobuild response payload.
 *
 * @category models
 * @since 1.0.0
 */
export interface CobuildAnswer {
  readonly state: CobuildState
  readonly retryAfterMs: number
}

/**
 * Result of one cobuild store operation.
 *
 * @category models
 * @since 1.0.0
 */
export type StoreResult =
  | { readonly ok: true; readonly state: CobuildState; readonly retryAfterMs: number }
  | {
    readonly ok: false
    readonly kind: "unauthorized" | "unsupported" | "throttled" | "unavailable" | "aborted"
    readonly status?: number | undefined
    readonly retryAfterMs?: number | undefined
    readonly reason: string
  }

/**
 * A cobuild coordination backend (local filesystem or remote HTTP).
 *
 * @category models
 * @since 1.0.0
 */
export interface CobuildStore {
  readonly kind: "local" | "remote"
  readonly send: (
    cobuildId: string,
    op: CobuildOp,
    owner: string,
    signal?: AbortSignal | undefined
  ) => Promise<StoreResult>
  /**
   * Local-only release of an active owned lease after clean cancellation or
   * non-publication. Never deletes a finished, failed, or foreign-owned record.
   */
  readonly release?: ((cobuildId: string, owner: string) => Promise<void>) | undefined
  readonly disabledReason?: (() => "unauthorized" | "unsupported" | "unavailable" | undefined) | undefined
}

/**
 * Normalized result of reading `SMITHERS_COBUILD_CONTEXT`.
 *
 * @category models
 * @since 1.0.0
 */
export type NormalizedContext =
  | { readonly kind: "unset" }
  | { readonly kind: "valid"; readonly value: string }
  | { readonly kind: "invalid"; readonly reason: string }

/**
 * Reports whether `value` contains no lone UTF-16 surrogates.
 *
 * @category validation
 * @since 1.0.0
 */
export const isWellFormedText = (value: string): boolean => {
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

/**
 * Reports whether `value` contains ASCII control characters.
 *
 * @category validation
 * @since 1.0.0
 */
export const hasControlCharacters = (value: string): boolean => controlCharacters.test(value)

/**
 * Validates `SMITHERS_COBUILD_CONTEXT`. Unset or blank disables cobuild with
 * zero semantic changes; invalid values disable cobuild with a diagnostic.
 *
 * @category validation
 * @since 1.0.0
 */
export const normalizeContext = (value: string | undefined): NormalizedContext => {
  if (value === undefined) return { kind: "unset" }
  const trimmed = value.trim()
  if (trimmed === "") return { kind: "unset" }
  if (!isWellFormedText(trimmed) || controlCharacters.test(trimmed)) {
    return { kind: "invalid", reason: "must be control-free well-formed UTF-8 text" }
  }
  if (Buffer.byteLength(trimmed, "utf8") > maximumContextBytes) {
    return { kind: "invalid", reason: `must be at most ${maximumContextBytes} UTF-8 bytes` }
  }
  return { kind: "valid", value: trimmed }
}

/**
 * Validates `SMITHERS_COBUILD_DOMAIN`. Unset or blank leaves cross-commit
 * domain coordination disabled; invalid values disable it with a diagnostic.
 *
 * @category validation
 * @since 1.0.0
 */
export const normalizeDomain = (value: string | undefined): NormalizedContext => normalizeContext(value)

/**
 * Reads an untrusted publish namespace string. Any non-blank value is returned
 * trimmed so trust guards fail closed even on malformed namespace values.
 *
 * @category validation
 * @since 1.0.0
 */
export const normalizePublishNamespace = (value: string | undefined): string | undefined => {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

/**
 * Computes the 64 lowercase hex SHA-256 cobuild identifier from the attempt
 * context and the target's complete cache key.
 *
 * @category keys
 * @since 1.0.0
 */
export const cobuildKey = (context: string, fullKey: string): string =>
  createHash("sha256")
    .update(
      `smithers-cobuild/1\u0000${Buffer.byteLength(context, "utf8")}:${context}\u0000` +
        `${Buffer.byteLength(fullKey, "utf8")}:${fullKey}`,
      "utf8"
    )
    .digest("hex")

/**
 * Computes the 64 lowercase hex SHA-256 cobuild identifier for cross-commit
 * coordination within a trusted domain. Uses a distinct domain-separation
 * prefix so domain leases never collide with attempt-scoped leases.
 *
 * @category keys
 * @since 1.0.0
 */
export const cobuildDomainKey = (domain: string, fullKey: string): string =>
  createHash("sha256")
    .update(
      `smithers-cobuild-domain/1\u0000${Buffer.byteLength(domain, "utf8")}:${domain}\u0000` +
        `${Buffer.byteLength(fullKey, "utf8")}:${fullKey}`,
      "utf8"
    )
    .digest("hex")

/**
 * Computes an isolated local-only cobuild identifier bound to a publish
 * namespace so namespaced runs sharing a local cache directory can never
 * collide with trusted unnamespaced leases.
 *
 * @category keys
 * @since 1.0.0
 */
export const cobuildNamespacedKey = (namespace: string, context: string, fullKey: string): string =>
  createHash("sha256")
    .update(
      `smithers-cobuild-ns/1\u0000${Buffer.byteLength(namespace, "utf8")}:${namespace}\u0000` +
        `${Buffer.byteLength(context, "utf8")}:${context}\u0000` +
        `${Buffer.byteLength(fullKey, "utf8")}:${fullKey}`,
      "utf8"
    )
    .digest("hex")

/**
 * Derives the cobuild identifier for a session's scope, value, target key, and
 * optional publish namespace.
 *
 * @category keys
 * @since 1.0.0
 */
export const cobuildKeyFor = (
  scope: CobuildScope,
  scopeValue: string,
  fullKey: string,
  publishNamespace?: string | undefined
): string => {
  if (scope === "domain") return cobuildDomainKey(scopeValue, fullKey)
  return publishNamespace === undefined
    ? cobuildKey(scopeValue, fullKey)
    : cobuildNamespacedKey(publishNamespace, scopeValue, fullKey)
}

/**
 * Generates a fresh 32 lowercase hex owner nonce for one acquisition attempt.
 *
 * @category keys
 * @since 1.0.0
 */
export const newOwnerNonce = (): string => randomBytes(16).toString("hex")

/**
 * Checks whether `value` is a valid 64 lowercase hex cobuild identifier.
 *
 * @category validation
 * @since 1.0.0
 */
export const isCobuildId = (value: string): boolean => cobuildIdPattern.test(value)

/**
 * Checks whether `value` is a valid 32 lowercase hex owner nonce.
 *
 * @category validation
 * @since 1.0.0
 */
export const isOwnerNonce = (value: string): boolean => ownerNoncePattern.test(value)

/**
 * Strictly decodes a cobuild response JSON object `{ state, retryAfterMs }`.
 *
 * @category validation
 * @since 1.0.0
 */
export const decodeAnswer = (value: unknown): CobuildAnswer | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const prototype = Object.getPrototypeOf(value) as object | null
  if (prototype !== Object.prototype && prototype !== null) return undefined
  const record = value as Record<string, unknown>
  const state = record["state"]
  const retryAfterMs = record["retryAfterMs"]
  if (typeof state !== "string" || !validStates.has(state)) return undefined
  if (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) return undefined
  return { state: state as CobuildState, retryAfterMs }
}
