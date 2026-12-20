/**
 * Which harness an onboarding step or a workflow should run, on request.
 *
 * Selection is a pure function of the `Harness` rows and the adapter's
 * {@link HarnessEvidence}: it spawns nothing and calls no provider. A row is
 * a local signal, so anything the evidence does not state stays an unknown in
 * the answer. The answer carries harness ids, codes and environment variable
 * names only: no account, email, path or credential value.
 *
 * @since 0.1.0
 */

import type { Harness } from "@smthrs/rpc/LocalApp"
import { detectHarnessesWith } from "./Detect.ts"
import { DETECTORS } from "./Detectors.ts"
import type { HarnessEvidence, HarnessEvidenceTable, HarnessHost, HarnessId } from "./HarnessHost.ts"

const SUBSCRIPTION_KEYS: ReadonlyMap<HarnessId, ReadonlyArray<string>> = new Map(
  DETECTORS.flatMap((detector) =>
    detector.subscriptionKeys === undefined ? [] : [[detector.id, detector.subscriptionKeys] as const]
  )
)

/**
 * The harnesses whose sign-in is a personal subscription, in contract order.
 *
 * @category constants
 * @since 0.1.0
 */
export const SUBSCRIPTION_HARNESS_IDS: ReadonlyArray<HarnessId> = [...SUBSCRIPTION_KEYS.keys()]

/**
 * A selection request. Nothing is selected unless `trigger` names who asked.
 *
 * `bound` is the agent a person or workflow fixed: it is the only harness
 * assessed. Otherwise `candidates` is the workflow's own preference order.
 * `personal` must be true for a subscription to count: a subscription
 * sign-in is used only on its owner's machine. `allowMetered` must be true
 * for a pay-per-use credential to count.
 *
 * @category models
 * @since 0.1.0
 */
export interface HarnessSelectionRequest {
  readonly trigger: "onboarding" | "workflow"
  readonly bound?: HarnessId
  readonly candidates?: ReadonlyArray<HarnessId>
  readonly personal?: boolean
  readonly allowMetered?: boolean
}

/**
 * Why a harness cannot be selected now. `rate-limited` is temporary; the
 * caller decides whether to wait.
 *
 * @category models
 * @since 0.1.0
 */
export type ReadinessBlocker =
  | "unsupported"
  | "not-installed"
  | "signed-out"
  | "expired"
  | "scope-missing"
  | "unreachable"
  | "quota-exhausted"
  | "rate-limited"
  | "subscription-personal-only"
  | "metered-not-authorized"

/**
 * What no evidence settles. `signal-only` means the account is known from
 * local files or a variable name alone.
 *
 * @category models
 * @since 0.1.0
 */
export type ReadinessUnknown =
  | "signal-only"
  | "billing-unknown"
  | "scope-unknown"
  | "reachability-unknown"
  | "quota-unknown"

/**
 * One assessed harness.
 *
 * @category models
 * @since 0.1.0
 */
export interface HarnessReadiness {
  readonly harness: HarnessId
  readonly credential: "subscription" | "metered" | "none"
  /** `ready` has no blocker and no unknown; `unverified` has no blocker. */
  readonly state: "ready" | "unverified" | "blocked"
  readonly blockers: ReadonlyArray<ReadinessBlocker>
  readonly unknowns: ReadonlyArray<ReadinessUnknown>
}

/**
 * The answer: one harness, or the codes a person or workflow acts on.
 *
 * `verified` is false while the chosen harness has unknowns. `withholdEnv`
 * names the variables a launcher drops so a subscription runs instead of a
 * coexisting metered key.
 *
 * @category models
 * @since 0.1.0
 */
export type HarnessSelection =
  | { readonly kind: "not-requested" }
  | { readonly kind: "needs-input"; readonly readiness: ReadonlyArray<HarnessReadiness> }
  | {
    readonly kind: "selected"
    readonly harness: HarnessId
    readonly credential: "subscription" | "metered"
    readonly verified: boolean
    readonly withholdEnv: ReadonlyArray<string>
    readonly readiness: ReadonlyArray<HarnessReadiness>
  }

type Usable = HarnessReadiness & { readonly credential: "subscription" | "metered" }

const isRequested = (request: HarnessSelectionRequest): boolean =>
  request.trigger === "onboarding" || request.trigger === "workflow"

const when = <Code>(condition: boolean, code: Code): ReadonlyArray<Code> => condition ? [code] : []

const blocked = (harness: HarnessId, blocker: ReadinessBlocker): HarnessReadiness => ({
  harness,
  credential: "none",
  state: "blocked",
  blockers: [blocker],
  unknowns: []
})

const assess = (
  harness: HarnessId,
  request: HarnessSelectionRequest,
  harnesses: ReadonlyArray<Harness>,
  evidence: HarnessEvidenceTable
): HarnessReadiness => {
  const row = harnesses.find((candidate) => candidate.id === harness)
  if (row === undefined) return blocked(harness, "unsupported")
  const facts: HarnessEvidence = evidence[harness] ?? {}
  if (facts.supported === false) return blocked(harness, "unsupported")
  if (row.status === "unavailable") return blocked(harness, "not-installed")
  if (row.status === "binary-only" || facts.account === "signed-out") return blocked(harness, "signed-out")
  const subscription = row.status === "signed-in" && SUBSCRIPTION_KEYS.has(harness) && facts.billing !== "metered"
  const blockers: ReadonlyArray<ReadinessBlocker> = [
    ...when(facts.account === "expired", "expired" as const),
    ...when(facts.scope === "missing", "scope-missing" as const),
    ...when(facts.reachable === false, "unreachable" as const),
    ...when(facts.quota === "exhausted", "quota-exhausted" as const),
    ...when(facts.quota === "rate-limited", "rate-limited" as const),
    ...when(subscription && request.personal !== true, "subscription-personal-only" as const),
    ...when(!subscription && request.allowMetered !== true, "metered-not-authorized" as const)
  ]
  const unknowns: ReadonlyArray<ReadinessUnknown> = [
    ...when(facts.account !== "active" && facts.account !== "expired", "signal-only" as const),
    ...when(subscription && facts.billing !== "subscription", "billing-unknown" as const),
    ...when(facts.scope !== "granted" && facts.scope !== "missing", "scope-unknown" as const),
    ...when(typeof facts.reachable !== "boolean", "reachability-unknown" as const),
    ...when(
      facts.quota !== "available" && facts.quota !== "exhausted" && facts.quota !== "rate-limited",
      "quota-unknown" as const
    )
  ]
  return {
    harness,
    credential: subscription ? "subscription" : "metered",
    state: blockers.length > 0 ? "blocked" : unknowns.length > 0 ? "unverified" : "ready",
    blockers,
    unknowns
  }
}

const rank = (readiness: Usable): number =>
  (readiness.credential === "subscription" ? 0 : 2) + (readiness.state === "ready" ? 0 : 1)

/**
 * Choose a harness from detected rows and adapter evidence.
 *
 * Order: a ready subscription, an unverified subscription, a ready metered
 * credential, an unverified metered credential; ties keep the request's
 * candidate order. A bound harness is never replaced by another. Blocked
 * harnesses are reported, not retried: the caller decides what happens next.
 *
 * @category selection
 * @since 0.1.0
 */
export const selectHarness = (
  request: HarnessSelectionRequest,
  harnesses: ReadonlyArray<Harness>,
  evidence: HarnessEvidenceTable = {}
): HarnessSelection => {
  if (!isRequested(request)) return { kind: "not-requested" }
  const ids = request.bound === undefined ? [...new Set(request.candidates ?? [])] : [request.bound]
  const readiness = ids.map((id) => assess(id, request, harnesses, evidence))
  const chosen = readiness
    .filter((candidate): candidate is Usable => candidate.state !== "blocked")
    .sort((left, right) => rank(left) - rank(right))[0]
  if (chosen === undefined) return { kind: "needs-input", readiness }
  return {
    kind: "selected",
    harness: chosen.harness,
    credential: chosen.credential,
    verified: chosen.state === "ready",
    withholdEnv: chosen.credential === "subscription" ? [...SUBSCRIPTION_KEYS.get(chosen.harness)!] : [],
    readiness
  }
}

/**
 * Detect, then select, only when the request names its trigger.
 *
 * A request without a trigger returns `not-requested` and reads nothing from
 * the host.
 *
 * @category selection
 * @since 0.1.0
 */
export const selectHarnessWith = async (
  host: HarnessHost,
  request: HarnessSelectionRequest
): Promise<HarnessSelection> =>
  isRequested(request)
    ? selectHarness(
      request,
      await detectHarnessesWith(host, request.bound === undefined ? request.candidates ?? [] : [request.bound]),
      host.evidence
    )
    : { kind: "not-requested" }
