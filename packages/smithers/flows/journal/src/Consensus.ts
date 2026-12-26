/**
 * The injectable consensus strategy arbitrating the journal's ownership rules.
 *
 * The journal owns the consensus rules — single writer per run, fenced and
 * unfenced appends, commit-time admission, the generation fence, and steal
 * only on staleness plus liveness evidence, or on a same-host probe that
 * proves the owner's process gone — and this service is how a deployment chooses *how* those rules are
 * arbitrated: where the lease lives, how liveness is probed, and how the
 * fence is checked at commit time. `Consensus` lives here beside `OwnerId`
 * for the same reason `OwnerId` does: the journal is what it fences.
 * `@smthrs/run-store`'s `Ownership` keeps its public API and rules but
 * delegates arbitration to this strategy.
 *
 * Every operation that reasons about staleness takes the caller's clock
 * reading (`nowMs`) rather than reading a clock itself: staleness (R5) and
 * the monotonic lease stamp are defined against the arbitrating caller's
 * reading, exactly as `RunStore`'s compare-and-swap operations always were,
 * so the recorded lease never differs from the outcome the caller observed.
 *
 * Governing design: `packages/smithers/flows/journal/docs/concepts/owner-fence.md`.
 * Rule constants and their provenance:
 * `packages/smithers/flows/run-store/docs/concepts/leases.md`.
 *
 * Prior art: Effect `EventJournal` (`reference/effect` `unstable/eventlog`)
 * resolves multi-writer by merge with conflict surfacing; driving a run is not
 * mergeable, so this surface deviates to exclusive-writer admission. The
 * fencing and generation semantics follow Temporal's shard `rangeID`
 * (`reference/temporal/service/history/shard/context_impl.go`).
 *
 * @since 1.0.0
 */

import { afterRollback } from "@smthrs/database/DurableWriter"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { OwnerId } from "./OwnerId.ts"

/**
 * How often the supervision loop pulses to renew the owner's lease.
 *
 * @since 1.0.0
 * @category constants
 */
export const heartbeatInterval: Duration.Duration = Duration.seconds(1)

/**
 * How old a persisted heartbeat must be before a peer may steal the run.
 * Every strategy judges R5 staleness against this one definition.
 *
 * @since 1.0.0
 * @category constants
 */
export const heartbeatStaleAfter: Duration.Duration = Duration.seconds(30)

/**
 * How far the owner's wall clock may run behind a peer's before the lease
 * reasoning stops holding.
 *
 * The owner stamps its heartbeat from *its* clock and a would-be stealer
 * compares that stamp against *its own*, so the two hosts' clock offset is
 * subtracted directly from the owner's real safety margin. This constant names
 * that allowance instead of leaving it implicit in a "two ticks" arithmetic
 * accident, and it is a budgeted allowance, not a guarantee: see
 * {@link heartbeatWriteTolerance} for what happens once it is exceeded.
 *
 * @since 1.0.0
 * @category constants
 */
export const heartbeatSkewAllowance: Duration.Duration = Duration.seconds(10)

/**
 * How long heartbeat writes may go unconfirmed before ownership must be reconfirmed.
 *
 * A peer judges staleness by the persisted heartbeat and may steal the run the
 * instant it is {@link heartbeatStaleAfter} old, so an owner that tolerated
 * write failures for exactly that long would still be executing side effects
 * when the steal is admitted. The budget is therefore
 * {@link heartbeatStaleAfter} minus {@link heartbeatSkewAllowance} (the peer's
 * clock may already read that much later than the owner's) minus one
 * {@link heartbeatInterval} (reserved for one bounded compare-and-swap
 * reconfirmation before the owner interrupts).
 *
 * This bounds, but does not eliminate, overlap. Beyond
 * {@link heartbeatSkewAllowance} of clock offset a peer can be admitted while
 * the old owner is still running. *Durable* writes stay safe regardless — they
 * are fenced by the strategy's commit-time admission, so the displaced owner's
 * writes fail rather than corrupt. Non-durable external side effects (an HTTP
 * call, a spawned process) can genuinely overlap. That is inherent to any
 * wall-clock lease and is stated here rather than asserted away; a caller that
 * cannot tolerate any overlap needs an external fencing token at the side
 * effect itself, not a larger timeout.
 *
 * @since 1.0.0
 * @category constants
 */
export const heartbeatWriteTolerance: Duration.Duration = Duration.millis(
  Duration.toMillis(heartbeatStaleAfter) -
    Duration.toMillis(heartbeatSkewAllowance) -
    Duration.toMillis(heartbeatInterval)
)

const staleAfterMs = Duration.toMillis(heartbeatStaleAfter)

/**
 * Evidence that the owner in an exact run snapshot is no longer live.
 *
 * Defined here because R5 — steal requires staleness plus liveness evidence —
 * is a consensus rule every strategy validates. `@smthrs/run-store`'s
 * `Ownership` re-exports it alongside the probes that mint it.
 *
 * Two of the three kinds are collected outside the strategy:
 * `same-host-pid-dead` is a local process probe, and
 * `cross-host-unreachable-stale` is a reachability judgement the deployment
 * makes. `lease-expired` is different — it asserts only that the persisted
 * heartbeat is older than the staleness cutoff, which is the one claim a
 * strategy can check for itself, and `steal` checks it: the takeover refuses
 * any lease whose heartbeat is still inside the window. It is therefore
 * accepted from a claimant on any host, while the other two stay bound to the
 * host relation that makes them meaningful. `same-host-pid-dead` alone also
 * admits a steal inside the window; see {@link provesDeath}. The observation must carry the
 * exact instant supplied to the consuming operation: `checkedAtMs` must equal
 * that operation's `nowMs`. A caller that probes at T and calls at T+1 is
 * refused and must build fresh evidence.
 *
 * @since 1.0.0
 * @category models
 */
export const LivenessEvidence = Schema.Struct({
  expectedOwner: OwnerId,
  checkedAtMs: Schema.Number,
  kind: Schema.Literals(["same-host-pid-dead", "cross-host-unreachable-stale", "lease-expired"])
})

/**
 * Evidence that the owner in an exact run snapshot is no longer live.
 *
 * @since 1.0.0
 * @category models
 */
export type LivenessEvidence = typeof LivenessEvidence.Type

/**
 * Structural equality on the process identity tuple.
 *
 * @since 1.0.0
 * @category predicates
 */
export const sameOwner = (left: OwnerId, right: OwnerId): boolean =>
  left.hostId === right.hostId && left.pid === right.pid && left.nonce === right.nonce

/**
 * Validates liveness evidence against the owner it claims to disprove.
 *
 * The evidence must name the expected owner, carry the observer's current
 * clock reading, and respect the host rule: a `same-host-pid-dead` probe is
 * only meaningful from the same host, a `cross-host-unreachable-stale`
 * observation only from a different one, and `lease-expired` is host-neutral
 * because the strategy verifies the cutoff it names for itself.
 *
 * @since 1.0.0
 * @category predicates
 */
export const matchesEvidence = (
  expectedOwner: OwnerId,
  observer: OwnerId,
  nowMs: number,
  evidence: LivenessEvidence
): boolean => {
  if (!sameOwner(expectedOwner, evidence.expectedOwner) || evidence.checkedAtMs !== nowMs) return false
  switch (evidence.kind) {
    // A pid means nothing outside the host that owns the process namespace.
    case "same-host-pid-dead":
      return expectedOwner.hostId === observer.hostId
    // Unreachability is what a peer host observes; on the owner's own host it
    // would be an unprobed guess dressed as evidence.
    case "cross-host-unreachable-stale":
      return expectedOwner.hostId !== observer.hostId
    // The lease is host-neutral, and the strategy verifies the same
    // caller-clock cutoff named by this evidence.
    case "lease-expired":
      return true
  }
}

/**
 * Whether evidence proves the owner gone, so a steal need not wait for its
 * lease to go stale.
 *
 * The lease stands in for a question a peer cannot ask directly: is the owner
 * still running? A `same-host-pid-dead` probe asks it. The claimant read its
 * own host's process table and found no process behind the owner's pid, and a
 * process that does not exist renews no lease and writes nothing, so waiting
 * out `heartbeatStaleAfter` adds no safety. A run whose owner was killed with
 * `SIGKILL` is therefore reclaimed by the next process on the same host at
 * once.
 *
 * The evidence must still pass {@link matchesEvidence}, which binds the kind
 * to the same host. One more case is excluded here: an owner recorded with the
 * claimant's own pid names the claimant's process, which is running, so a
 * probe of that pid cannot report it gone. Such evidence keeps the staleness
 * cutoff.
 *
 * The other kinds never waive the cutoff. `cross-host-unreachable-stale` is a
 * judgement about a host this process cannot inspect, and `lease-expired` is
 * the cutoff itself.
 *
 * @since 1.0.0
 * @category predicates
 */
export const provesDeath = (evidence: LivenessEvidence, claimant: OwnerId): boolean =>
  evidence.kind === "same-host-pid-dead" && evidence.expectedOwner.pid !== claimant.pid

/**
 * Why a strategy refused a claim, steal, or recovery.
 *
 * @since 1.0.0
 * @category models
 */
export const RejectionReason = Schema.Literals([
  "already_claimed",
  "owner_held",
  "owner_live",
  "evidence_invalid",
  "claim_fresh",
  "claim_changed",
  "unavailable"
])

/**
 * Why a strategy refused a claim, steal, or recovery.
 *
 * @since 1.0.0
 * @category models
 */
export type RejectionReason = typeof RejectionReason.Type

/**
 * A granted claim, carrying the grant timestamp the later activation must
 * present (R4 — the generation fence).
 *
 * @since 1.0.0
 * @category models
 */
export const Claimed = Schema.TaggedStruct("Claimed", {
  grantedAtMs: Schema.Number
})

/**
 * A granted claim.
 *
 * @since 1.0.0
 * @category models
 */
export type Claimed = typeof Claimed.Type

/**
 * A refused claim, steal, or recovery, with the strategy's typed reason.
 *
 * @since 1.0.0
 * @category models
 */
export const Rejected = Schema.TaggedStruct("Rejected", {
  reason: RejectionReason
})

/**
 * A refused claim, steal, or recovery.
 *
 * @since 1.0.0
 * @category models
 */
export type Rejected = typeof Rejected.Type

/**
 * Outcome of `claim` and `steal`.
 *
 * @since 1.0.0
 * @category models
 */
export const ClaimOutcome = Schema.Union([Claimed, Rejected])

/**
 * Outcome of `claim` and `steal`.
 *
 * @since 1.0.0
 * @category models
 */
export type ClaimOutcome = typeof ClaimOutcome.Type

/**
 * A claim promoted to ownership.
 *
 * @since 1.0.0
 * @category models
 */
export const Activated = Schema.TaggedStruct("Activated", {})

/**
 * A claim promoted to ownership.
 *
 * @since 1.0.0
 * @category models
 */
export type Activated = typeof Activated.Type

/**
 * The claim or lease the caller presented no longer exists.
 *
 * @since 1.0.0
 * @category models
 */
export const Lost = Schema.TaggedStruct("Lost", {})

/**
 * The claim or lease the caller presented no longer exists.
 *
 * @since 1.0.0
 * @category models
 */
export type Lost = typeof Lost.Type

/**
 * Outcome of `activate`.
 *
 * @since 1.0.0
 * @category models
 */
export const ActivateOutcome = Schema.Union([Activated, Lost])

/**
 * Outcome of `activate`.
 *
 * @since 1.0.0
 * @category models
 */
export type ActivateOutcome = typeof ActivateOutcome.Type

/**
 * A renewed lease, carrying the monotonic heartbeat stamp the strategy
 * recorded — the maximum of the stored stamp and the caller's reading, so a
 * late pulse never moves the lease backwards.
 *
 * @since 1.0.0
 * @category models
 */
export const Renewed = Schema.TaggedStruct("Renewed", {
  heartbeatAtMs: Schema.Number
})

/**
 * A renewed lease.
 *
 * @since 1.0.0
 * @category models
 */
export type Renewed = typeof Renewed.Type

/**
 * Outcome of `heartbeat` and `reconfirm`.
 *
 * @since 1.0.0
 * @category models
 */
export const HeartbeatOutcome = Schema.Union([Renewed, Lost])

/**
 * Outcome of `heartbeat` and `reconfirm`.
 *
 * @since 1.0.0
 * @category models
 */
export type HeartbeatOutcome = typeof HeartbeatOutcome.Type

/**
 * A stale claim cleared after its claimant was proven dead.
 *
 * @since 1.0.0
 * @category models
 */
export const Recovered = Schema.TaggedStruct("Recovered", {})

/**
 * A stale claim cleared after its claimant was proven dead.
 *
 * @since 1.0.0
 * @category models
 */
export type Recovered = typeof Recovered.Type

/**
 * Outcome of `recover`.
 *
 * @since 1.0.0
 * @category models
 */
export const RecoverOutcome = Schema.Union([Recovered, Rejected])

/**
 * Outcome of `recover`.
 *
 * @since 1.0.0
 * @category models
 */
export type RecoverOutcome = typeof RecoverOutcome.Type

/**
 * Failure raised by a consensus strategy.
 *
 * `fence_lost` is `guard`'s refusal: the supplied owner no longer holds the
 * run, so the fenced write it joins must not commit. `persistence_failed`
 * wraps a strategy's storage failure; the original cause is preserved so the
 * durable writer's retry classification still sees a transient conflict
 * through the wrapper.
 *
 * @since 1.0.0
 * @category errors
 */
export class ConsensusError extends Schema.TaggedError<ConsensusError>()("@smthrs/journal/ConsensusError", {
  code: Schema.Literals(["fence_lost", "persistence_failed"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown)
}) {}

/**
 * Consensus operations.
 *
 * The rules being arbitrated are strategy-independent; a strategy
 * chooses where the lease lives and how the fence is checked at commit time.
 * The claim lifecycle is two-phase, exactly as `RunStore`'s always was:
 * `claim` (or `steal`, its evidence-gated form) reserves the run and returns
 * the grant timestamp, `activate` presents that grant to take ownership, and
 * `release` clears whichever of the caller's claim or ownership still stands.
 * Given the claim's grant timestamp, `release` clears only that claim: an
 * owner that claimed its own stale run keeps its ownership when it drops the
 * claim.
 * `recover` clears a *third party's* stale claim after its claimant was proven
 * dead — the relocated `recoverClaim` mechanic. `guard` is the commit-time
 * admission check (R3) `Journal.emitDurable`, `checkpoint`, and `compact`
 * join: it succeeds while the owner holds the run and fails with `fence_lost`
 * otherwise.
 *
 * Heartbeats and lease state are the strategy's private evidence and never
 * enter the journal.
 *
 * @since 1.0.0
 * @category models
 */
export interface Service {
  /**
   * Holds a named resource lease through work, with heartbeat supervision.
   * For a fresh same-host lease with a different pid, return false only
   * after confirming process death. For an expired lease, false only permits
   * a takeover conditional on the persisted heartbeat still being stale.
   */
  readonly withPermit: <A, E, R>(
    key: string,
    owner: OwnerId,
    isAlive: (
      owner: OwnerId,
      context: { readonly claimant: OwnerId; readonly heartbeatAtMs: number | null; readonly nowMs: number }
    ) => Effect.Effect<boolean>,
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | ConsensusError, R>

  readonly claim: (
    runId: string,
    claimant: OwnerId,
    nowMs: number
  ) => Effect.Effect<ClaimOutcome, ConsensusError>
  readonly activate: (
    runId: string,
    owner: OwnerId,
    grantedAtMs: number,
    nowMs: number
  ) => Effect.Effect<ActivateOutcome, ConsensusError>
  readonly heartbeat: (
    runId: string,
    owner: OwnerId,
    nowMs: number
  ) => Effect.Effect<HeartbeatOutcome, ConsensusError>
  /** Renews only while this owner holds the lease and no takeover claim is pending. */
  readonly reconfirm: (
    runId: string,
    owner: OwnerId,
    nowMs: number
  ) => Effect.Effect<HeartbeatOutcome, ConsensusError>
  /**
   * Clears the caller's claim and ownership, or only the claim granted at
   * `claimedAtMs` when that grant is supplied.
   */
  readonly release: (runId: string, owner: OwnerId, claimedAtMs?: number) => Effect.Effect<void, ConsensusError>
  readonly steal: (
    runId: string,
    claimant: OwnerId,
    nowMs: number,
    evidence: LivenessEvidence
  ) => Effect.Effect<ClaimOutcome, ConsensusError>
  readonly recover: (
    runId: string,
    staleClaimant: OwnerId,
    grantedAtMs: number,
    observer: OwnerId,
    nowMs: number,
    evidence: LivenessEvidence
  ) => Effect.Effect<RecoverOutcome, ConsensusError>
  readonly guard: (runId: string, owner: OwnerId) => Effect.Effect<void, ConsensusError>
}

/**
 * Context service for the injected consensus strategy.
 *
 * @since 1.0.0
 * @category services
 */
export class Consensus extends Context.Service<Consensus, Service>()("@smthrs/journal/Consensus") {}

/**
 * Constructs a consensus service from an implementation.
 *
 * @since 1.0.0
 * @category constructors
 */
export const make = (implementation: Service): Service => Consensus.of(implementation)

const rejected = (reason: RejectionReason): Rejected => ({ _tag: "Rejected", reason })
const claimed = (grantedAtMs: number): Claimed => ({ _tag: "Claimed", grantedAtMs })
const lost: Lost = { _tag: "Lost" }
const activated: Activated = { _tag: "Activated" }
const recovered: Recovered = { _tag: "Recovered" }

/**
 * The refusal `guard` raises for an owner that no longer holds the run.
 *
 * @since 1.0.0
 * @category errors
 */
export const fenceLost = (runId: string, owner: OwnerId): ConsensusError =>
  new ConsensusError({
    code: "fence_lost",
    message: `run ${runId} is no longer owned by ${owner.hostId}:${owner.pid}:${owner.nonce}`
  })

/**
 * Constructs a strategy that arbitrates nothing: claims are refused, leases
 * are never held, and every fenced write is rejected.
 *
 * @since 1.0.0
 * @category constructors
 */
export const makeNoop = (overrides: Partial<Service> = {}): Service =>
  Consensus.of({
    claim: Effect.fn("Consensus.claim")(() => Effect.succeed(rejected("unavailable"))),
    activate: Effect.fn("Consensus.activate")(() => Effect.succeed(lost)),
    heartbeat: Effect.fn("Consensus.heartbeat")(() => Effect.succeed(lost)),
    reconfirm: Effect.fn("Consensus.reconfirm")(() => Effect.succeed(lost)),
    release: Effect.fn("Consensus.release")(() => Effect.void),
    steal: Effect.fn("Consensus.steal")(() => Effect.succeed(rejected("unavailable"))),
    recover: Effect.fn("Consensus.recover")(() => Effect.succeed(rejected("unavailable"))),
    guard: Effect.fn("Consensus.guard")((runId: string, owner: OwnerId) => Effect.fail(fenceLost(runId, owner))),
    withPermit: () =>
      Effect.fail(new ConsensusError({ code: "persistence_failed", message: "resource leases unavailable" })),
    ...overrides
  })

/**
 * Provides the refusing strategy stub.
 *
 * @since 1.0.0
 * @category layers
 */
export const layerNoop = (overrides: Partial<Service> = {}): Layer.Layer<Consensus> =>
  Layer.succeed(Consensus)(makeNoop(overrides))

interface LocalLease {
  owner: { readonly id: OwnerId; readonly grantedAtMs: number; heartbeatAtMs: number } | undefined
  claim: { readonly id: OwnerId; readonly claimedAtMs: number } | undefined
}

const snapshot = (lease: LocalLease | undefined): LocalLease | undefined =>
  lease && {
    owner: lease.owner && { ...lease.owner },
    claim: lease.claim && { ...lease.claim }
  }

const sameLease = (left: LocalLease | undefined, right: LocalLease | undefined): boolean =>
  left === undefined || right === undefined
    ? left === right
    : (left.owner === undefined || right.owner === undefined
      ? left.owner === right.owner
      : sameOwner(left.owner.id, right.owner.id) && left.owner.grantedAtMs === right.owner.grantedAtMs &&
        left.owner.heartbeatAtMs === right.owner.heartbeatAtMs) &&
      (left.claim === undefined || right.claim === undefined
        ? left.claim === right.claim
        : sameOwner(left.claim.id, right.claim.id) && left.claim.claimedAtMs === right.claim.claimedAtMs)

/**
 * Constructs the in-memory single-process strategy.
 *
 * @since 1.0.0
 * @category constructors
 */
export const makeLocal: Effect.Effect<Service> = Effect.sync(() => {
  const leases = new Map<string, LocalLease>()

  const leaseOf = (runId: string): LocalLease => {
    const existing = leases.get(runId)
    if (existing !== undefined) return existing
    const fresh: LocalLease = { owner: undefined, claim: undefined }
    leases.set(runId, fresh)
    return fresh
  }

  const prune = (runId: string, lease: LocalLease): void => {
    if (lease.owner === undefined && lease.claim === undefined) {
      leases.delete(runId)
    }
  }

  // The lease is not in the database, so each change registers its own undo
  // with the managed write it runs in: a transition whose transaction rolls
  // back leaves the lease as it found it, as `SqlConsensus`'s does. An undo
  // restores only a lease still in the state its change left, so it never
  // reverts a transition another fiber made outside the write.
  const transactional = <A>(runId: string, apply: () => A): Effect.Effect<A> =>
    Effect.suspend(() => {
      const before = snapshot(leases.get(runId))
      const result = apply()
      const after = snapshot(leases.get(runId))
      if (sameLease(before, after)) return Effect.succeed(result)
      return afterRollback(Effect.sync(() => {
        if (!sameLease(snapshot(leases.get(runId)), after)) return
        if (before === undefined) leases.delete(runId)
        else leases.set(runId, before)
      })).pipe(Effect.as(result))
    })

  const service: Service = Consensus.of({
    withPermit: (key, owner, isAlive, effect) =>
      resourcePermit(service, () => Effect.sync(() => leases.get(key)), key, owner, isAlive, effect),
    claim: Effect.fn("Consensus.claim")((runId: string, claimant: OwnerId, nowMs: number) =>
      transactional(runId, () => {
        const lease = leaseOf(runId)
        if (lease.claim !== undefined) return rejected("already_claimed")
        if (lease.owner !== undefined) return rejected("owner_held")
        lease.claim = { id: claimant, claimedAtMs: nowMs }
        return claimed(nowMs)
      })
    ),
    activate: Effect.fn("Consensus.activate")((
      runId: string,
      owner: OwnerId,
      grantedAtMs: number,
      nowMs: number
    ) =>
      transactional(runId, () => {
        const lease = leaseOf(runId)
        if (
          lease.claim === undefined ||
          !sameOwner(lease.claim.id, owner) ||
          lease.claim.claimedAtMs !== grantedAtMs
        ) {
          prune(runId, lease)
          return lost
        }
        lease.claim = undefined
        lease.owner = { id: owner, grantedAtMs, heartbeatAtMs: nowMs }
        return activated
      })
    ),
    heartbeat: Effect.fn("Consensus.heartbeat")((runId: string, owner: OwnerId, nowMs: number) =>
      transactional(runId, () => {
        const lease = leases.get(runId)
        if (lease?.owner === undefined || !sameOwner(lease.owner.id, owner)) return lost
        lease.owner.heartbeatAtMs = Math.max(lease.owner.heartbeatAtMs, nowMs)
        return ({ _tag: "Renewed", heartbeatAtMs: lease.owner.heartbeatAtMs } satisfies Renewed)
      })
    ),
    reconfirm: Effect.fn("Consensus.reconfirm")((runId: string, owner: OwnerId, nowMs: number) =>
      transactional(runId, () => {
        const lease = leases.get(runId)
        if (lease?.owner === undefined || lease.claim !== undefined || !sameOwner(lease.owner.id, owner)) return lost
        lease.owner.heartbeatAtMs = Math.max(lease.owner.heartbeatAtMs, nowMs)
        return ({ _tag: "Renewed", heartbeatAtMs: lease.owner.heartbeatAtMs } satisfies Renewed)
      })
    ),
    release: Effect.fn("Consensus.release")((runId: string, owner: OwnerId, claimedAtMs?: number) =>
      transactional(runId, () => {
        const lease = leases.get(runId)
        if (lease === undefined) return
        if (
          lease.claim !== undefined &&
          sameOwner(lease.claim.id, owner) &&
          (claimedAtMs === undefined || lease.claim.claimedAtMs === claimedAtMs)
        ) {
          lease.claim = undefined
        }
        if (claimedAtMs === undefined && lease.owner !== undefined && sameOwner(lease.owner.id, owner)) {
          lease.owner = undefined
        }
        prune(runId, lease)
      })
    ),
    steal: Effect.fn("Consensus.steal")((
      runId: string,
      claimant: OwnerId,
      nowMs: number,
      evidence: LivenessEvidence
    ) =>
      transactional(runId, () => {
        if (!matchesEvidence(evidence.expectedOwner, claimant, nowMs, evidence)) {
          return rejected("evidence_invalid")
        }
        const lease = leases.get(runId)
        if (lease?.claim !== undefined) return rejected("already_claimed")
        if (lease?.owner === undefined || !sameOwner(lease.owner.id, evidence.expectedOwner)) {
          return rejected("evidence_invalid")
        }
        if (!provesDeath(evidence, claimant) && lease.owner.heartbeatAtMs >= nowMs - staleAfterMs) {
          return rejected("owner_live")
        }
        lease.claim = { id: claimant, claimedAtMs: nowMs }
        return claimed(nowMs)
      })
    ),
    recover: Effect.fn("Consensus.recover")((
      runId: string,
      staleClaimant: OwnerId,
      grantedAtMs: number,
      observer: OwnerId,
      nowMs: number,
      evidence: LivenessEvidence
    ) =>
      transactional(runId, () => {
        if (!matchesEvidence(staleClaimant, observer, nowMs, evidence)) return rejected("evidence_invalid")
        const lease = leases.get(runId)
        if (
          lease?.claim === undefined ||
          !sameOwner(lease.claim.id, staleClaimant) ||
          lease.claim.claimedAtMs !== grantedAtMs
        ) {
          return rejected("claim_changed")
        }
        if (lease.claim.claimedAtMs >= nowMs - staleAfterMs) return rejected("claim_fresh")
        lease.claim = undefined
        prune(runId, lease)
        return recovered
      })
    ),
    guard: Effect.fn("Consensus.guard")((runId: string, owner: OwnerId) =>
      Effect.suspend(() => {
        const lease = leases.get(runId)
        return lease?.owner !== undefined && sameOwner(lease.owner.id, owner)
          ? Effect.void
          : Effect.fail(fenceLost(runId, owner))
      })
    )
  })
  return service
})

/**
 * Provides the in-memory single-process strategy.
 *
 * The lease lives in process memory, so R3 is exact within the process — the
 * strategy's transitions and the serialized append transactions interleave
 * atomically on one event loop — and browser support needs nothing beyond
 * this layer plus the browser-safe journal. State is per layer build: provide
 * one instance to every service that must agree on it, which is what
 * `SqlJournal.layerWith` and `RunStore.layerWith` exist for.
 *
 * The lease is not in the database, so each transition made inside a managed
 * `DurableWriter` write (every `RunStore` and `Journal.transact` write)
 * registers its undo with `DurableWriter.afterRollback`: when the write rolls
 * back, is interrupted, or is replayed after a busy conflict, the lease
 * returns to what it was before the write. A transition made outside a
 * managed write, including inside a raw SQL transaction, stands. `SqlConsensus`
 * keeps the lease in the database itself; prefer it wherever a database is
 * present.
 *
 * @since 1.0.0
 * @category layers
 */
export const layerLocal: Layer.Layer<Consensus> = Layer.effect(Consensus, makeLocal)

/** The first wait of a contended permit's poll; it doubles up to one heartbeat. */
const permitPollMinMs = 50

/**
 * Shares the existing consensus lease lifecycle with named engine resources.
 * The reader is private to the strategy; resource leases never create runs.
 *
 * Heartbeats reconfirm the lease every {@link heartbeatInterval}, each bounded
 * by one interval. A `Lost` outcome is ownership news and interrupts the work
 * with `fence_lost`, as does a renewal failing with `fence_lost`. A slow
 * renewal or a storage failure is not: the persisted lease
 * stays held until {@link heartbeatStaleAfter}, so misses are retried until
 * the lease has gone unconfirmed for {@link heartbeatWriteTolerance}, measured
 * from the timestamp of the last renewal the strategy confirmed. Past that
 * budget the work is interrupted with `persistence_failed`, carrying the last
 * failure as its cause.
 *
 * A waiter polls the lease with exponential backoff capped at one heartbeat
 * interval. A release that fails after the work settled is logged, never
 * raised: the work's exit stands and the lease expires by staleness.
 * @since 1.0.0
 * @category constructors
 */
export const resourcePermit = <A, E, R>(
  strategy: Omit<Service, "withPermit">,
  read: () => Effect.Effect<LocalLease | undefined, ConsensusError>,
  key: string,
  owner: OwnerId,
  isAlive: Parameters<Service["withPermit"]>[2],
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E | ConsensusError, R> =>
  Effect.uninterruptibleMask((restore) => {
    // The stamp of the last lease write the strategy confirmed: activation,
    // then each renewal. Misses are budgeted against it, never against a
    // completion time, so a slow write cannot extend the budget.
    let confirmedAtMs = 0
    // Releasing is best effort. The work's own exit is the result the caller
    // asked for, so a storage failure here is logged and the lease is left to
    // go stale, where a peer's liveness check recovers it. Dying instead
    // would replace a successful result with an untyped defect.
    const release = strategy.release(key, owner).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("resource permit release failed; the lease expires by staleness", cause).pipe(
          Effect.annotateLogs({ resource: key })
        )
      )
    )
    const acquire = Effect.gen(function*() {
      // A waiter polls with capped exponential backoff: quick while the
      // holder is likely to finish soon, then no more often than the holder
      // heartbeats, which is the fastest the lease can change hands by expiry.
      let waitMs = permitPollMinMs
      while (true) {
        const admitted = yield* Effect.uninterruptible(Effect.gen(function*() {
          // A held resource needs a read, not a rejected write transaction on
          // every poll. Leave the writer available for its owner's heartbeat.
          const lease = yield* restore(read())
          const nowMs = yield* Clock.currentTimeMillis
          let grant = lease?.owner === undefined && lease?.claim === undefined
            ? yield* strategy.claim(key, owner, nowMs)
            : rejected("owner_held")
          if (grant._tag === "Rejected") {
            const held = lease?.claim === undefined
              ? lease?.owner
              : { id: lease.claim.id, heartbeatAtMs: lease.claim.claimedAtMs }
            if (held === undefined) return false
            const expired = held.heartbeatAtMs < nowMs - staleAfterMs
            const localPeer = lease?.claim === undefined && held.id.hostId === owner.hostId && held.id.pid !== owner.pid
            if (
              (expired || localPeer) &&
              !(yield* restore(isAlive(held.id, { claimant: owner, heartbeatAtMs: held.heartbeatAtMs, nowMs })))
            ) {
              // A negative answer about an expired snapshot may be based
              // solely on its age. Never let it bypass a concurrent renewal.
              const evidence: LivenessEvidence = {
                expectedOwner: held.id,
                checkedAtMs: nowMs,
                kind: expired ? "lease-expired" : "same-host-pid-dead"
              }
              if (lease?.claim !== undefined) {
                yield* strategy.recover(key, held.id, lease.claim.claimedAtMs, owner, nowMs, evidence)
              } else {
                grant = yield* strategy.steal(key, owner, nowMs, evidence)
              }
            }
          }
          if (grant._tag !== "Claimed") return false
          const activationMs = yield* Clock.currentTimeMillis
          const activated = yield* strategy.activate(key, owner, grant.grantedAtMs, activationMs).pipe(
            Effect.onError(() => release)
          )
          if (activated._tag === "Activated") {
            // Activation itself may have stalled. Leave time for the first
            // pulse or release and reacquire before entering the body.
            const age = (yield* Clock.currentTimeMillis) - activationMs
            if (age + Duration.toMillis(heartbeatInterval) < Duration.toMillis(heartbeatWriteTolerance)) {
              confirmedAtMs = activationMs
              return true
            }
          }
          yield* strategy.release(key, owner)
          return false
        }))
        if (admitted) return
        yield* restore(Effect.sleep(waitMs))
        waitMs = Math.min(waitMs * 2, Duration.toMillis(heartbeatInterval))
      }
    })
    const pulse = Effect.gen(function*() {
      const intervalMs = Duration.toMillis(heartbeatInterval)
      const toleranceMs = Duration.toMillis(heartbeatWriteTolerance)
      let waitMs = intervalMs
      while (true) {
        yield* Effect.sleep(waitMs)
        const nowMs = yield* Clock.currentTimeMillis
        const renewed = yield* Effect.result(
          strategy.reconfirm(key, owner, nowMs).pipe(Effect.timeout(heartbeatInterval))
        )
        if (renewed._tag === "Success") {
          if (renewed.success._tag !== "Renewed") return yield* Effect.fail(fenceLost(key, owner))
          confirmedAtMs = Math.max(confirmedAtMs, nowMs)
          waitMs = intervalMs
          continue
        }
        if (renewed.failure instanceof ConsensusError && renewed.failure.code === "fence_lost") {
          return yield* Effect.fail(renewed.failure)
        }
        // A timeout or storage error is a miss, not lost ownership. The
        // budget reserves one interval, so the last retry starts before it
        // ends and finishes before a peer may judge the lease stale.
        const unconfirmedMs = (yield* Clock.currentTimeMillis) - confirmedAtMs
        if (unconfirmedMs >= toleranceMs) {
          return yield* Effect.fail(
            new ConsensusError({
              code: "persistence_failed",
              message: `resource ${key} lease went unconfirmed for ${unconfirmedMs} ms`,
              cause: renewed.failure
            })
          )
        }
        waitMs = Math.min(intervalMs, toleranceMs - unconfirmedMs)
      }
    })
    return acquire.pipe(
      Effect.andThen(() =>
        restore(Effect.raceFirst(effect, pulse)).pipe(
          Effect.ensuring(release)
        )
      )
    )
  })
