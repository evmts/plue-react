/**
 * Explicit circuit-breaker, read/write posture, `findMissing` timeout latching,
 * single-emission warning latches, and hydration cancellation predicates for
 * `RemoteStore`.
 *
 * Verified against `spec/lean/remote_cache/RemoteCircuit.lean`.
 *
 * @since 1.0.0
 */

/**
 * Consecutive `findMissing` timeouts without an answer required to degrade the remote store.
 *
 * @private
 * @since 1.0.0
 */
export const findMissingTimeoutLimit = 3

/**
 * Mutable circuit-breaker and single-warning latch state owned by one `RemoteStore`.
 *
 * @private
 * @since 1.0.0
 */
export interface RemoteCircuitState {
  degraded: boolean
  publishDenied: boolean
  findMissingTimeouts: number
  conflictWarned: boolean
  busyWarned: boolean
  limitWarned: boolean
  slowWarned: boolean
}

/**
 * Outcome of classifying one `POST /cas/findMissing` probe status.
 *
 * @private
 * @since 1.0.0
 */
export type FindMissingDecision = "ok" | "slow" | "degrade_timeout" | "busy" | "denied" | "degrade"

/**
 * Outcome of classifying one `PUT /ac/:key` publication response.
 *
 * @private
 * @since 1.0.0
 */
export type PutEntryDecision = "published" | "lease_lost" | "denied" | "busy" | "conflict" | "degrade"

/**
 * Creates the healthy initial state for one `RemoteStore` handle.
 *
 * @private
 * @since 1.0.0
 */
export const createRemoteCircuitState = (): RemoteCircuitState => ({
  degraded: false,
  publishDenied: false,
  findMissingTimeouts: 0,
  conflictWarned: false,
  busyWarned: false,
  limitWarned: false,
  slowWarned: false
})

/**
 * Whether remote reads remain enabled.
 *
 * @private
 * @since 1.0.0
 */
export const canReadRemote = (state: Readonly<RemoteCircuitState>): boolean => !state.degraded

/**
 * Whether remote publications remain enabled.
 *
 * @private
 * @since 1.0.0
 */
export const canPublishRemote = (state: Readonly<RemoteCircuitState>): boolean =>
  !state.degraded && !state.publishDenied

/**
 * Latches the store into permanent local-only `degraded` mode.
 * Returns `true` only on the first transition so telemetry and warning fire once.
 *
 * @private
 * @since 1.0.0
 */
export const recordDegrade = (state: RemoteCircuitState): boolean => {
  if (state.degraded) return false
  state.degraded = true
  return true
}

/**
 * Latches write-only refusal without disabling remote reads.
 * Returns `true` only on the first transition so warning fires once.
 *
 * @private
 * @since 1.0.0
 */
export const recordPublishDenied = (state: RemoteCircuitState): boolean => {
  if (state.publishDenied) return false
  state.publishDenied = true
  return true
}

const latchWarning = (
  state: RemoteCircuitState,
  key: "conflictWarned" | "busyWarned" | "limitWarned" | "slowWarned"
): boolean => {
  if (state[key]) return false
  state[key] = true
  return true
}

/**
 * Latches the one-time `409` conflict warning.
 *
 * @private
 * @since 1.0.0
 */
export const recordConflictWarning = (state: RemoteCircuitState): boolean => latchWarning(state, "conflictWarned")

/**
 * Latches the one-time `429` busy warning.
 *
 * @private
 * @since 1.0.0
 */
export const recordBusyWarning = (state: RemoteCircuitState): boolean => latchWarning(state, "busyWarned")

/**
 * Latches the one-time entry size-limit warning.
 *
 * @private
 * @since 1.0.0
 */
export const recordLimitWarning = (state: RemoteCircuitState): boolean => latchWarning(state, "limitWarned")

/**
 * Latches the one-time `findMissing` slow-probe warning.
 *
 * @private
 * @since 1.0.0
 */
export const recordSlowWarning = (state: RemoteCircuitState): boolean => latchWarning(state, "slowWarned")

/**
 * Updates consecutive `findMissing` timeout tracking and returns the transition decision.
 *
 * @private
 * @since 1.0.0
 */
export const recordFindMissingOutcome = (
  state: RemoteCircuitState,
  status: number | "timeout" | "aborted"
): FindMissingDecision => {
  if (status === "timeout") {
    state.findMissingTimeouts += 1
    return state.findMissingTimeouts >= findMissingTimeoutLimit ? "degrade_timeout" : "slow"
  }
  if (status === 429) return "busy"
  if (status === 401 || status === 403) return "denied"
  if (status !== 200) return "degrade"
  state.findMissingTimeouts = 0
  return "ok"
}

/**
 * Classifies one `PUT /ac/:key` metadata response according to the circuit model.
 *
 * @private
 * @since 1.0.0
 */
export const recordPutEntryStatus = (
  status: number | "lease_lost",
  withCobuildLease: boolean
): PutEntryDecision => {
  if (status === 200 || status === 201) return "published"
  if (status === "lease_lost" || (status === 412 && withCobuildLease)) return "lease_lost"
  if (status === 401 || status === 403) return "denied"
  if (status === 429) return "busy"
  if (status === 409) return "conflict"
  return "degrade"
}

/**
 * Determines whether sibling downloads for one `hydrate()` restore should be aborted
 * after a blob failure, regardless of whether the failure also tripped `degraded`.
 *
 * @private
 * @since 1.0.0
 */
export const shouldAbortHydrationSiblings = (
  alreadyFailed: boolean,
  hasAbortReason: boolean
): boolean => !alreadyFailed && !hasAbortReason
