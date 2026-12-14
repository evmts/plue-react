/**
 * What a run may spend across its model calls, and what happens when it has
 * spent it.
 *
 * Two ceilings already existed and neither is this one. `Sandbox.Limits` bounds
 * one cell's own execution, and `Agent.Options.maxFrames` bounds one loop's
 * turns. Both are per call. Nothing accumulated what a run had spent across its
 * steps, so `Envelope.budget` — the tokens, dollars and milliseconds a control plane
 * APPROVED for a plan — bound nothing at all: a plan could be admitted for a
 * thousand tokens and spend a million.
 *
 * Old smithers spelled this `<Aspects tokenBudget latencySlo>` and enforced it
 * at dispatch, from usage accumulated over the run. This is the same rule at
 * the same place: the enforcement points are the model boundary in
 * {@link module:FlowEngineLike}, which every model call of the agent loop
 * passes through, and {@link module:ModelStep}'s public `run`, which reserves
 * and records against the `Budget` in its context the same way. A budget
 * cannot be evaded by a step that assembles its own loop over either.
 *
 * Its accounting and admission rules are:
 *
 * - **The accumulator is per run, keyed by the model step's content key, and
 *   projected from the journal.** Every call writes a {@link usageEvent}
 *   record and the run's first question writes a {@link budgetStartedEvent}
 *   record on the journal's DURABLE channel. A skip-remaining refusal writes a
 *   {@link budgetLatchedEvent} record there too. A budget entering a run folds
 *   all three back before it decides anything. This is what makes a budget survive
 *   a restart: the engine resumes a run from its recorded NODE results and
 *   never re-enters a settled step's body, so memory-only usage would hand a
 *   resumed run a second token allowance and a memory-only clock would re-arm
 *   its latency allowance. Keying by the content key is the other half: a
 *   replayed call and its own recovered record are the same key, so it counts
 *   once. Keying the accumulator itself by execution id is the third: one
 *   layer built at composition level serves every run the engine drives, and a
 *   single shared tally would spend run A's tokens out of run B's allowance.
 * - **The accounting fails closed.** A budget whose record could not be
 *   written, whose ledger could not be read or decoded, or whose ledger is
 *   longer than one recovery reads raises {@link AccountingUnavailable}
 *   instead of answering. Every one of those is a run that would come back
 *   from a restart with an allowance it has already spent, and the difference
 *   between a budget and a decoration is that it refuses rather than guesses.
 *   Only the {@link budgetWarningEvent} record is allowed to be lost: nothing
 *   reads it back, so losing one costs a line in an operator view and no
 *   decision.
 * - **Admission reserves a soft forecast.** Before dispatch, `reserve` counts
 *   actual spend plus all in-flight estimates, using the largest observed
 *   call. Before a positive cost is known, one call holds the whole allowance.
 *   Zero refuses new calls unless `warn` explicitly permits them. Scope exit
 *   releases reservations; recorded usage replaces the estimate. `check` only
 *   previews admission and must not be used as a concurrency guard. A step
 *   that already holds a reservation is asked again on every engine attempt:
 *   the latch and every ceiling are checked against everything but its own
 *   hold, so a retry of a step whose failed attempt spent the allowance is
 *   refused.
 * - **A daily cap counts calls in flight.** Settled spend comes from the
 *   ledger; every reservation this instance holds, on any run, adds its run's
 *   forecast, and at least one token while that run has no cost to project.
 *   A fresh run's first call is projected at its `tokens.max`.
 * - **An evaluator reading is refused only by a spent ceiling.** A judge or
 *   monitor reading is small next to the primary call a forecast projects, so
 *   `admitReading` projects nothing: it refuses only once the run's ceiling is
 *   already spent (or latched), under the same `onExceeded` policy (#3010).
 *
 * A forecast is not a provider billing cap: admitted calls may cost more than
 * estimated, including the first call. One shared Budget instance coordinates
 * concurrent calls of each run; independent instances are not a distributed
 * quota service. Durable execution ownership must prevent multiple hosts from
 * dispatching the same run concurrently.
 *
 * - **A USD ceiling charges each call its price.** `usd` admits calls the same
 *   way `tokens` does, in dollars: each call costs its {@link Pricing.cost}, the
 *   provider's reported charge or its usage at the rate card. A call whose
 *   model has no price leaves the run's spend unknown, so admission under a USD
 *   ceiling then fails closed rather than counting it as free.
 *
 * `onExceeded` is the composition's choice of what that means: `fail` reports a
 * typed {@link BudgetExceeded}, `warn` journals and proceeds,
 * `skip-remaining` latches, so every later call in the run is refused without
 * asking a provider anything, and `park` refuses the call without latching so
 * the host can suspend the run until an operator approves a raised ceiling
 * ({@link raise}, {@link raisedBy}).
 *
 * @since 0.1.0
 */

import type * as ControlSchema from "@smthrs/control/ControlSchema"
import { digest } from "@smthrs/core/Digest"
import { FlowRuntime } from "@smthrs/flow"
import * as Fault from "@smthrs/flow/Fault"
import type * as RetryPolicy from "@smthrs/flow/RetryPolicy"
import * as EngineLike from "@smthrs/harness/EngineLike"
import type * as HarnessError from "@smthrs/harness/HarnessError"
import { Journal, JournalEvent } from "@smthrs/journal"
import type * as ModelEvent from "@smthrs/model/ModelEvent"
import type * as ModelRequest from "@smthrs/model/ModelRequest"
import * as Pricing from "@smthrs/model/Pricing"
import { BudgetOnExceeded } from "@smthrs/registry/Descriptor"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import { failureJson } from "./internal/FailureJson.ts"
import type * as RunawayGuard from "./RunawayGuard.ts"

/**
 * What a composition wants done when a budget runs out.
 *
 * @category models
 * @since 0.1.0
 */
export const OnExceeded = BudgetOnExceeded

/**
 * What a composition wants done when a budget runs out.
 *
 * @category models
 * @since 0.1.0
 */
export type OnExceeded = typeof OnExceeded.Type

/**
 * The soft token admission ceiling for one run, and what exceeding it means.
 * Actual provider charges can exceed their pre-dispatch forecasts.
 *
 * @category models
 * @since 0.1.0
 */
export interface TokenBudget {
  /** Non-negative safe integer; omit the whole token policy for no ceiling. */
  readonly max: number
  readonly onExceeded?: OnExceeded | undefined
}

/**
 * The active-time ceiling for one run, and what exceeding it means.
 *
 * It bounds when a call may START, not how long one may take: a call already
 * in flight is the provider's clock, and cutting it off is
 * `Agent.Options.modelCallMs`, which exists and is a different budget.
 * Its zero is the run's first budget question and is durable, so a park or
 * process restart does not grant the run the whole interval again. Time the
 * run spends suspended, waiting on an approval, a question, or a budget raise,
 * is not active time: {@link Service.suspend} and {@link Service.resume}
 * record those spans durably and the ceiling subtracts them (#2120).
 *
 * @category models
 * @since 0.1.0
 */
export interface LatencyBudget {
  /** Finite, non-negative milliseconds; fractional durations are allowed. */
  readonly maxMillis: number
  readonly onExceeded?: OnExceeded | undefined
}

/**
 * The soft USD admission ceiling for one run, and what exceeding it means.
 *
 * Each call is charged its {@link Pricing.cost} under {@link Policy.prices}
 * over the rate card; a forecast is the largest call so far, as for
 * {@link TokenBudget}. A recorded call with no price makes the run's spend
 * unknown, and admission then fails with {@link AccountingUnavailable}; price
 * such a model with a {@link Policy.prices} row. `park` asks for a raised
 * `Envelope.budget.usd`, as a token ceiling asks for raised `tokens`.
 *
 * @category models
 * @since 1.0.0-rc.1
 */
export interface UsdBudget {
  /** Finite, non-negative dollars. */
  readonly max: number
  readonly onExceeded?: OnExceeded | undefined
}

/**
 * Relative charges for uncached input, cache-read, cache-write and output
 * tokens: the shape of a {@link Pricing.Rates} row.
 * @category schemas
 * @since 0.1.0
 */
export const TokenWeights = Pricing.Rates

/** Per-model token charges keyed by canonical model ID.
 * @category models
 * @since 0.1.0
 */
export type Weights = Readonly<Record<string, typeof TokenWeights.Type>>

/**
 * Everything one composition declares about spending.
 *
 * An empty policy is a real policy: it accumulates usage and refuses nothing,
 * which is what a run wants when the numbers are for reporting.
 *
 * @category models
 * @since 0.1.0
 */
export interface Policy {
  readonly weights?: Weights | undefined
  /**
   * USD rate rows over {@link Pricing.table}, keyed by model id or seat. They
   * price the `costUsd` of each usage record; they never change the token ceiling.
   */
  readonly prices?: Readonly<Record<string, Pricing.Rates>> | undefined
  readonly tokens?: TokenBudget | undefined
  readonly usd?: UsdBudget | undefined
  readonly latency?: LatencyBudget | undefined
  /**
   * Tokens per UTC day across every run recorded in the {@link Options.ledger}.
   * A crossed cap always fails; it is a tripwire, never a park or a skip.
   */
  readonly daily?: DailyBudget | undefined
}

/**
 * The per-UTC-day token ceiling across runs.
 *
 * @category models
 * @since 1.0.0-rc.1
 */
export interface DailyBudget {
  /** Positive safe integer. */
  readonly max: number
}

/**
 * One charged model step as a {@link Ledger} keeps it.
 *
 * @category models
 * @since 1.0.0-rc.1
 */
export interface LedgerEntry {
  /** The UTC day, `YYYY-MM-DD`, the step was charged on. */
  readonly day: string
  readonly runId: string
  readonly stepKey: string
  readonly spent: number
  /** The step's USD cost; absent when the model is unpriced. */
  readonly costUsd?: number | undefined
  readonly costSource?: Pricing.CostSource | undefined
  /**
   * Present when the provider reported no usable token count for the step (see
   * {@link reportsTokens}): `spent` is then what could be counted, not what
   * the provider charged.
   */
  readonly unreported?: true | undefined
}

/**
 * Durable spend that outlives one run and one process: what a per-day cap sums,
 * and what a run without a journal recovers its own spend from.
 *
 * `record` is idempotent in `(runId, stepKey)`; the first entry wins.
 *
 * @category services
 * @since 1.0.0-rc.1
 */
export interface Ledger {
  readonly total: (day: string) => Effect.Effect<number, unknown>
  readonly record: (entry: LedgerEntry) => Effect.Effect<void, unknown>
  /** One run's charged steps, by step key. */
  readonly run: (runId: string) => Effect.Effect<ReadonlyMap<string, Charge>, unknown>
}

/**
 * What one step was charged: its tokens, and its USD when its model is priced.
 *
 * @category models
 * @since 1.0.0-rc.1
 */
export type Charge = Pick<LedgerEntry, "spent" | "costUsd" | "unreported">

/**
 * An in-process {@link Ledger}, for tests and hosts with no durable store.
 *
 * @category constructors
 * @since 1.0.0-rc.1
 */
export const memoryLedger = (): Ledger => {
  const entries = new Map<string, LedgerEntry>()
  const id = (runId: string, stepKey: string) => JSON.stringify([runId, stepKey])
  return {
    total: (day) =>
      Effect.sync(() => {
        let sum = 0
        for (const entry of entries.values()) if (entry.day === day) sum += entry.spent
        return sum
      }),
    record: (entry) =>
      Effect.sync(() => {
        const key = id(entry.runId, entry.stepKey)
        if (!entries.has(key)) entries.set(key, entry)
      }),
    run: (runId) =>
      Effect.sync(() =>
        new Map(
          [...entries.values()].filter((entry) => entry.runId === runId).map((entry) => [
            entry.stepKey,
            {
              spent: entry.spent,
              ...(entry.costUsd === undefined ? {} : { costUsd: entry.costUsd }),
              ...(entry.unreported === true ? { unreported: true as const } : {})
            }
          ])
        )
      )
  }
}

const utcDay = (millis: number): string => new Date(millis).toISOString().slice(0, 10)

/**
 * Invalid spending policy or accounting bounds, rejected when the budget is
 * built, before a model can be dispatched. Omit a ceiling to leave it unbounded;
 * `NaN`, infinity, negative limits, and unknown exceeded policies are not opt-outs.
 *
 * @category errors
 * @since 1.0.0-rc.0
 */
export class ConfigurationError extends Schema.TaggedError<ConfigurationError>()(
  "flows/agent/BudgetConfigurationError",
  { message: Schema.String }
) {}

/**
 * A run that would exceed what it was approved for.
 *
 * `used` is actual spend, `reserved` the forecast held by other in-flight
 * calls, `max` the soft admission ceiling, and `next` the refused call's
 * forecast. The largest observed call sets forecasts; before a positive cost
 * is known, one call reserves the full token allowance.
 *
 * @category errors
 * @since 0.1.0
 */
export class BudgetExceeded extends Schema.TaggedError<BudgetExceeded>()(
  "flows/agent/BudgetExceeded",
  {
    scope: Schema.Literals(["tokens", "usd", "latency", "daily"]),
    onExceeded: OnExceeded,
    used: Schema.Number,
    /** Forecast held by other in-flight calls; absent on older encoded errors. */
    reserved: Schema.optional(Schema.Number),
    max: Schema.Number,
    next: Schema.Number,
    message: Schema.String
  }
) {}

/**
 * The tag {@link Skipped} carries on the wire.
 *
 * @category errors
 * @since 0.1.0
 */
export const skippedTag = "flows/agent/Skipped"

/**
 * A model call refused because the run's budget already latched.
 *
 * `skip-remaining` is not the same verdict as `fail`. `fail` reports the call
 * that would have overspent; `skip-remaining` reports every call after it,
 * including calls in steps that had nothing to do with the overspend. An
 * operator reading a run needs to tell the step that broke the budget from the
 * steps the broken budget skipped, and a supervisor needs to know that no
 * retry can change the answer: the latch is permanent for the run.
 *
 * The failure carries the {@link BudgetExceeded} it latched on, so the numbers
 * are the same ones the first refusal reported.
 *
 * @category errors
 * @since 0.1.0
 */
export class Skipped extends Schema.TaggedError<Skipped>()(
  skippedTag,
  {
    budget: BudgetExceeded,
    message: Schema.String
  }
) {}

// A cap stopping a run is policy, never the platform: something may be looping.
Fault.register("flows/agent/BudgetExceeded", "policy")
Fault.register(skippedTag, "policy")
Fault.register("flows/agent/BudgetConfigurationError", "bug")

/**
 * The budget could not account a run, so it will not say what the run may
 * spend.
 *
 * A budget is a projection of a durable ledger, and every way that ledger can
 * be unavailable is a way a resumed run gets its allowance back: a usage
 * record that was not written, a ledger that could not be read, a ledger
 * longer than one recovery reads. None of them is a smaller number — they are
 * an UNKNOWN number, and answering "proceed" to an unknown is how a run that
 * has spent its whole envelope keeps spending.
 *
 * So the seam fails instead. `phase` says which half broke: `record` is the
 * write after a call the accumulator counted, `recover` is the read a run
 * makes before its first decision. A usage `record` failure is worth retrying:
 * the model step it accounts is sealed, so a re-dispatch replays the recorded
 * answer and writes the record again rather than paying a provider twice. A
 * clock-zero `record` failure happens before the call and retries the write.
 * `cause` preserves the encodable shape of the underlying storage failure so
 * an operator keeps its tag, code, and fields alongside the human summary.
 *
 * @category errors
 * @since 0.1.0
 */
export class AccountingUnavailable extends Schema.TaggedError<AccountingUnavailable>()(
  "flows/agent/BudgetAccountingUnavailable",
  {
    phase: Schema.Literals(["record", "recover"]),
    /** The run whose ledger is unavailable. */
    runId: Schema.String,
    message: Schema.String,
    /**
     * The encodable storage or codec failure that made the ledger unavailable.
     *
     * @since 1.0.0-rc.0
     */
    cause: Schema.optional(Schema.Unknown)
  }
) {}
Fault.register("flows/agent/BudgetAccountingUnavailable", "infra")

/**
 * The error tags no retry can turn into a success.
 *
 * A {@link Skipped} step is a verdict, not a transient failure: the latch is
 * set for the rest of the run, so a re-dispatch spends an attempt to be
 * refused identically without asking a provider anything.
 *
 * @category errors
 * @since 0.1.0
 */
export const nonRetryableTags: ReadonlyArray<string> = [skippedTag]

/**
 * Adds {@link nonRetryableTags} to a retry policy.
 *
 * A composition that retries model-backed steps builds its policy through
 * this. `RetryPolicy` classifies by tag, and a policy that does not name
 * {@link Skipped} re-dispatches every skipped step through its whole ladder.
 *
 * @example
 * ```ts
 * import * as Budget from "@smthrs/agent/Budget"
 * import { RetryPolicy } from "@smthrs/flow"
 *
 * const policy = Budget.neverRetrySkipped(RetryPolicy.defaultRetryPolicy)
 * ```
 *
 * @category errors
 * @since 0.1.0
 */
export const neverRetrySkipped = (policy: RetryPolicy.RetryPolicy): RetryPolicy.RetryPolicy => ({
  ...policy,
  nonRetryable: [
    ...(policy.nonRetryable ?? []),
    ...nonRetryableTags.filter((tag) => !(policy.nonRetryable ?? []).includes(tag))
  ]
})

/**
 * What one run has spent so far.
 *
 * @category models
 * @since 0.1.0
 */
export interface Usage {
  readonly tokens: number
  /** Charged sealed steps and unsealed invocations, each counted exactly once. */
  readonly calls: number
  /** The largest single call, which is what the next one is projected to cost. */
  readonly largestCall: number
  /**
   * How many accounting charges contain incomplete or unusable token usage ({@link reportsTokens}), so
   * `tokens` is a lower bound on what the provider charged. Absent when every
   * call reported one.
   */
  readonly unreported?: number
}

/**
 * The answer to "may this call be made".
 *
 * @category models
 * @since 0.1.0
 */
export type Verdict =
  | { readonly _tag: "proceed" }
  | { readonly _tag: "warn"; readonly exceeded: BudgetExceeded }
  | {
    readonly _tag: "refuse"
    /** The ceiling and the numbers that broke it. */
    readonly exceeded: BudgetExceeded
    /**
     * The error the caller raises. It is {@link Skipped} once the run has
     * latched and the {@link BudgetExceeded} itself otherwise, so the step
     * that broke the budget and the steps the broken budget skipped report
     * different failures.
     */
    readonly failure: BudgetExceeded | Skipped
  }

/**
 * The budget a composition enforces.
 *
 * @category services
 * @since 0.1.0
 */
export interface Service {
  /**
   * Optional host billing guard around each physical provider invocation, including reissues.
   * The receipt contains no credentials and is saved with the sealed answer.
   * A replay reconciles that receipt without reserving or calling the provider.
   */
  readonly reserveCall?:
    | ((request: ModelRequest.ModelRequest) => Effect.Effect<
      string,
      AccountingUnavailable | HarnessError.HarnessError
    >)
    | undefined
  /**
   * Durably checkpoints a physical call's usage before its answer is sealed.
   * Runs uninterruptibly as the provider stream closes. Hosts that reconcile
   * terminal executions use it to retain usage even when cancellation prevents
   * the later ledger settlement. This records usage; it does not charge it.
   */
  readonly checkpointCall?:
    | ((receipt: string, usage: ModelEvent.Usage, settled: boolean) => Effect.Effect<void, AccountingUnavailable>)
    | undefined
  /** Idempotently reconciles a physical call's receipt, after its answer is sealed. */
  readonly recordCall?:
    | ((receipt: string, usage: ModelEvent.Usage, settled: boolean) => Effect.Effect<void, AccountingUnavailable>)
    | undefined
  /**
   * Decides whether the model call keyed by `stepKey` may be made.
   *
   * The key is what makes a verdict attributable, and attribution is the whole
   * difference between a budget and a trap on a resumed run. A run resumes by
   * re-executing its frames, so it asks this again for every model step it has
   * already paid for — and those steps replay from the journal without asking a
   * provider anything. A projection that adds the next call's estimate to a
   * ledger that already holds this very step refuses a call that costs zero,
   * and a run killed after its last model call comes back dead on arrival.
   *
   * So a step the ledger has already counted proceeds, whatever the ceiling
   * says. `undefined` is the honest answer for a caller with no key, and it
   * gets the projection, because a call the ledger cannot recognize is a call
   * the run has not made.
   */
  readonly check: (stepKey: string | undefined) => Effect.Effect<Verdict, AccountingUnavailable>
  /**
   * Atomically admits a sealed step and reserves its forecast until the
   * current scope closes. Use this at dispatch; `check` is advisory only.
   * `record` reconciles the forecast with actual usage. Duplicate keys share
   * one reservation, assuming the engine deduplicates their provider work.
   * One Budget instance must serve all concurrent calls of a run.
   */
  readonly reserve: (stepKey: string) => Effect.Effect<Verdict, AccountingUnavailable, Scope.Scope>
  /**
   * Decides whether a paid evaluator reading, accounted later under
   * `stepKey`, may be taken.
   *
   * A reading is not projected at the size of the run's largest call, which
   * is a primary call's: it proceeds while any allowance is left, and is
   * refused only once the ceiling is already spent (tokens at or past their
   * maximum, the latency allowance or the UTC day's spend exhausted, or a
   * `skip-remaining` latch), under the same `onExceeded` policy a primary call
   * gets. A key the ledger already holds proceeds, as a replay does. It
   * reserves nothing: `record` accounts what the reading paid.
   */
  readonly admitReading: (stepKey: string) => Effect.Effect<Verdict, AccountingUnavailable>
  /**
   * Accounts finite, non-negative usage, idempotently in its step key. A
   * failed/uncommitted write remains pending and retryable; new uncounted
   * steps fail closed until it commits. Retries must supply the same cost.
   */
  readonly record: (
    stepKey: string,
    usage: ModelEvent.Usage,
    modelId?: string,
    quality?: { readonly unreported?: true }
  ) => Effect.Effect<void, AccountingUnavailable>
  /** What the CURRENT run has spent. Outside a run, what the caller recorded. */
  readonly usage: Effect.Effect<Usage, AccountingUnavailable>
  /**
   * What one named run has spent, whether or not this process is driving it.
   *
   * A budget accounts per run, so a composition-level service holds many
   * tallies and `usage` alone cannot name which. A run this process is driving
   * answers from its live accumulator; any other run answers from the durable
   * usage records it left, which is how a supervisor reads the spend of a run
   * that is parked, finished, or owned by another host.
   * {@link module:Budget.looseRunId} names the tally of calls recorded outside
   * any run.
   */
  readonly usageOf: (runId: string) => Effect.Effect<Usage, AccountingUnavailable>
  /**
   * Records that the CURRENT run suspended now, so the time until it resumes
   * is not charged to its latency ceiling. A run already suspended keeps its
   * earlier start.
   */
  readonly suspend: Effect.Effect<void, AccountingUnavailable>
  /**
   * Records that the CURRENT run is executing again, closing its open
   * suspension at `at` (now when omitted). Admission closes one too, because a
   * run making a model call is executing. A host that could not record the
   * resume retries it with the instant the run actually resumed, and does no
   * work until it succeeds: until then the span stays open, and the work would
   * be subtracted as parked time.
   */
  readonly resume: (at?: number) => Effect.Effect<void, AccountingUnavailable>
  /**
   * Forgets one run's in-memory account because the run has ended. A host
   * calls it from the finalizer of the scope that lives as long as the run
   * ({@link releaseOnClose}), never at a park: a memory-only account that is
   * released cannot be rebuilt, so a run asked about again afterwards starts a
   * new allowance. An account with a call in flight or uncommitted usage is
   * kept. Absent on a service that holds no accounts.
   *
   * @since 1.0.0-rc.18
   */
  readonly release?: ((runId: string) => Effect.Effect<void>) | undefined
}

/**
 * The {@link Service} tag.
 *
 * @category services
 * @since 0.1.0
 */
export class Budget extends Context.Service<Budget, Service>()("@smthrs/agent/Budget") {}

/**
 * A registered budget park: the wait the run suspends under, and the failure
 * that suspends its frame.
 *
 * @category models
 * @since 1.0.0-rc.1
 */
export interface Parked {
  readonly waiting: FlowRuntime.WaitingAnnotation
  readonly failure: HarnessError.HarnessError
}

/**
 * Parks a run whose `park` budget refused a call.
 *
 * The host that owns approvals provides it: it registers the request for a
 * {@link raise}d budget and answers with the {@link Parked} wait. The model
 * boundary declares that wait when the frame suspends, not before, because
 * the run's other fibers re-declare their own waits until then. A composition
 * without it fails the call with the {@link BudgetExceeded}, as `fail` does.
 *
 * @category services
 * @since 1.0.0-rc.1
 */
export class Parking extends Context.Service<Parking, {
  readonly park: (exceeded: BudgetExceeded) => Effect.Effect<Parked, HarnessError.HarnessError>
  /**
   * Whether a {@link RunawayGuard.Timeout} parks the run. When false every
   * timeout keeps its own behavior: an exhausted model call fails the run, and
   * a tool call or cell reports its timeout to the cell.
   */
  readonly guardsTimeouts: boolean
  /**
   * Parks the run on a tripped timeout with its {@link RunawayGuard.incident}
   * facts. A subject the operator already continued asks again under a new
   * request; one the operator stopped fails with {@link RunawayGuard.stopped}.
   */
  readonly trip: (timeout: RunawayGuard.Timeout) => Effect.Effect<Parked, HarnessError.HarnessError>
  /**
   * Admits work on a subject a timeout may have parked: how many times the
   * operator chose Continue for it, the park when its question is still
   * open, or {@link RunawayGuard.stopped} when the operator chose Stop. The
   * decisions are read once per host drive, because a decision only takes
   * effect by driving the run again.
   */
  readonly admit: (
    subject: string
  ) => Effect.Effect<
    { readonly _tag: "proceed"; readonly continued: number } | { readonly _tag: "park"; readonly parked: Parked },
    HarnessError.HarnessError
  >
}>()("@smthrs/agent/Budget/Parking") {}

/**
 * The journal event one allowed-over-budget call writes.
 *
 * @category records
 * @since 0.1.0
 */
export const budgetWarningEvent = "flows.agent.budget-warning.v1"

/**
 * The journal event one accounted model call writes.
 *
 * Unlike {@link budgetWarningEvent}, which is evidence, this record is READ
 * BACK: a budget entering a resumed run projects its accumulator from these
 * records, because the engine resumes from recorded node results and never
 * re-enters a settled step. That is why it goes on the DURABLE channel and the
 * warning does not. The lossy channel is documented as droppable telemetry —
 * `Dropped` receipts and `drop-oldest` evictions are acceptable there — and a
 * dropped record here would silently hand a resumed run a second allowance.
 *
 * The write is unfenced. A budget is a client of the run it accounts for, not
 * its owner, and the record advances nothing. A stable producer identity per
 * step deduplicates retries durably; different usage under that identity is
 * an error. The accumulator counts actual spend immediately but keeps its
 * write pending until the outer transaction commits, so rollback or an
 * interrupted write can never turn a retry into a successful no-op. A
 * composition with no journal at all (the reference memory engine) still
 * accounts within one process and simply recovers nothing across a restart.
 *
 * A write that FAILS is a different thing from a composition that keeps no
 * journal, and it is not ignored: it raises {@link AccountingUnavailable}, so
 * the step that made the call fails rather than the run continuing with spend
 * only this process remembers. The read side fails closed the same way when a
 * current-version record does not decode through {@link UsageRecord}: that is
 * a ledger this budget cannot read, not evidence that the call never happened.
 * If forward-compatible skipping is ever wanted, it must be gated on an
 * explicit version-field mismatch rather than on a failed current-version
 * decode.
 *
 * @category records
 * @since 0.1.0
 */
export const usageEvent = "flows.agent.usage.v1"

/**
 * The payload one {@link usageEvent} record carries.
 *
 * This is the wire format of a DURABLE record read back on resume, so it has
 * an owner on both the write and read side. A record that does not decode is a
 * ledger this budget cannot read rather than a call that never happened, and
 * recovery fails closed instead of handing the run that allowance again.
 *
 * The cost field is `spent` and not `tokens` because the journal REDACTS a
 * field whose name reads as a credential: `@smthrs/journal`'s
 * `Redaction.isSensitiveKey` strips one trailing plural and tests the suffix,
 * so `tokens` canonicalizes to `token` and the production `SqlJournal` writes
 * `"[REDACTED]"` in place of the number. Under the old field name every usage
 * record this module wrote came back unreadable, and the read side dropped it
 * silently, so the durable projection was a no-op wherever a real journal was
 * composed. `spent` names the same number and names no credential. Records
 * written under the old name do not decode; they never carried a readable
 * number either, so nothing is lost by refusing them.
 *
 * @category records
 * @since 1.0.0-rc.0
 */
export const UsageRecord = Schema.Struct({
  stepKey: Schema.String,
  spent: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Absent for an unpriced model and in records written before pricing. */
  costUsd: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  costSource: Schema.optional(Pricing.CostSource),
  /**
   * What the spend was for, as the controller declared it when it made the
   * call: an `EngineLike.SpendPurpose`. A string and not that closed set,
   * because this record is read back on resume and a purpose a later host
   * adds must not make an older one refuse the ledger. Absent for a spend
   * nothing declared, and in records written before spends were labelled.
   */
  purpose: Schema.optional(Schema.String),
  /** The controller's frame the spend belongs to; travels with `purpose`. */
  frame: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  /**
   * Present when this one charge covers readings of more than one purpose:
   * each purpose's share of `spent` and of `costUsd`, counted the way the
   * record itself is. A reader totalling by purpose takes the parts in place
   * of `purpose`; they add up to `spent`.
   */
  parts: Schema.optional(Schema.Array(Schema.Struct({
    purpose: Schema.String,
    spent: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    costUsd: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))
  }))),
  /** Present when the provider reported no usable token count for the step; absent in older records. */
  unreported: Schema.optional(Schema.Literal(true))
})

/**
 * What a usage record says its spend was for: the purpose and frame the
 * controller declared, and the split when one charge covers readings of more
 * than one purpose.
 *
 * `usage` is one model's share of a boundary, so only that model's readings
 * are its parts. Readings that do not add up to it describe some other
 * charge, and the record keeps the declared purpose whole rather than a split
 * that would not sum. Labelling only: nothing here is read back by admission.
 */
const attributed = (
  label: EngineLike.Spend | undefined,
  usage: ModelEvent.Usage,
  modelId: string | undefined,
  share: (usage: ModelEvent.Usage) => Charge,
  total: Charge
): Pick<typeof UsageRecord.Type, "purpose" | "frame" | "parts"> => {
  if (label === undefined) return {}
  const declared = { purpose: label.purpose as string, frame: label.frame }
  const shares = new Map<string, { inputTokens: number; outputTokens: number }>()
  for (const reading of label.readings?.() ?? []) {
    if (reading.modelId !== modelId) continue
    const held = shares.get(reading.purpose)
    shares.set(reading.purpose, {
      inputTokens: (held?.inputTokens ?? 0) + reading.usage.inputTokens,
      outputTokens: (held?.outputTokens ?? 0) + reading.usage.outputTokens
    })
  }
  const purposes = [...shares]
  const adds = (counter: "inputTokens" | "outputTokens"): boolean =>
    purposes.reduce((sum, [, held]) => sum + held[counter], 0) === usage[counter]
  if (purposes.length === 0 || !adds("inputTokens") || !adds("outputTokens")) return declared
  const parts = purposes.map(([purpose, held]) => ({ purpose, ...share(held) }))
  // Input/output counts alone do not determine a charge: reported totals,
  // cache counters and reported USD can all change it. Refuse a misleading
  // split and keep the declared purpose when those details are unavailable.
  const usd = parts.reduce((sum, part) => sum + (part.costUsd ?? 0), 0)
  if (
    parts.reduce((sum, part) => sum + part.spent, 0) !== total.spent ||
    (total.costUsd === undefined
      ? parts.some((part) => part.costUsd !== undefined)
      : parts.some((part) => part.costUsd === undefined) ||
        Math.abs(usd - total.costUsd) > Number.EPSILON * Math.max(usd, total.costUsd) * parts.length)
  ) return declared
  const [sole] = purposes
  return purposes.length === 1
    ? { ...declared, purpose: sole![0] }
    : { ...declared, parts }
}

/**
 * The journal event one run's latency clock zero is written to.
 *
 * Like {@link usageEvent}, this record is READ BACK on resume. A run whose
 * zero is not recovered re-arms its whole latency allowance on every park,
 * reclaim, or process restart, so the run's first budget decision writes it
 * durably and later recoveries keep the earliest value they find. Suspended
 * spans closed before it are not subtracted from the latency clock.
 *
 * @category records
 * @since 1.0.0-rc.0
 */
export const budgetStartedEvent = "flows.agent.budget-started.v1"

/**
 * The payload one {@link budgetStartedEvent} record carries.
 *
 * This is a durable wire format owned by both the first writer and every
 * resumed reader. An undecodable current-version payload leaves the latency
 * ledger unknown, so recovery fails closed instead of choosing a new zero.
 *
 * @category records
 * @since 1.0.0-rc.0
 */
export const BudgetStartedRecord = Schema.Struct({
  startedAt: Schema.Finite
})

/**
 * The journal event a run's suspension start is written to.
 *
 * Read back with {@link budgetResumedEvent} on recovery: a run parked in one
 * process and answered in another must not be charged the parked wall time.
 *
 * @category records
 * @since 1.0.0-rc.1
 */
export const budgetSuspendedEvent = "flows.agent.budget-suspended.v1"

/**
 * The journal event that closes a run's open {@link budgetSuspendedEvent}.
 *
 * @category records
 * @since 1.0.0-rc.1
 */
export const budgetResumedEvent = "flows.agent.budget-resumed.v1"

/**
 * The payload {@link budgetSuspendedEvent} and {@link budgetResumedEvent}
 * carry: the wall-clock instant of the transition.
 *
 * @category records
 * @since 1.0.0-rc.1
 */
export const BudgetClockRecord = Schema.Struct({
  at: Schema.Finite
})

/**
 * The durable skip-remaining decision, encoded as {@link BudgetExceeded}.
 * Recovery keeps the first decision even if its peer reservations were released
 * without usage. An undecodable record fails accounting closed.
 *
 * @category records
 * @since 1.0.0-rc.0
 */
export const budgetLatchedEvent = "flows.agent.budget-latched.v1"

/** The journal source every record this module writes is attributed to. */
const recordSource = JournalEvent.SourceId.make("/agent/budget")

/**
 * Whether a call's usage carries a usable token count: a total, or both input
 * and output. Every supplied counter must be a safe nonnegative integer. {@link tokensOf} reads a missing counter as zero, so a provider that
 * reports nothing would otherwise look like a free call; the budget records
 * such a call as `unreported` and {@link Usage} counts them.
 *
 * @category accounting
 * @since 1.0.0-rc.2
 */
export const reportsTokens = (usage: ModelEvent.Usage): boolean => {
  const counters = [
    usage.totalTokens,
    usage.inputTokens,
    usage.outputTokens,
    usage.reasoningTokens,
    usage.cachedInputTokens,
    usage.cacheWriteTokens
  ]
  if (counters.some((value) => value !== undefined && (!Number.isSafeInteger(value) || value < 0))) return false
  return usage.totalTokens !== undefined ||
    (usage.inputTokens !== undefined && usage.outputTokens !== undefined &&
      Number.isSafeInteger(usage.inputTokens + usage.outputTokens))
}

/**
 * The tokens one model call cost.
 *
 * Providers report either a total or the parts, and some report both. The total
 * wins when it is there, because a provider that publishes one has already
 * decided what counts.
 * Every supplied counter must nevertheless be finite and non-negative. An
 * invalid component yields NaN so neither total precedence nor aggregation
 * can conceal malformed usage; record rejects it and blocks fresh admission.
 *
 * @category accounting
 * @since 0.1.0
 */
export const tokensOf = (usage: ModelEvent.Usage, weights?: typeof TokenWeights.Type): number => {
  const counters = [
    usage.totalTokens,
    usage.inputTokens,
    usage.outputTokens,
    usage.reasoningTokens,
    usage.cachedInputTokens,
    usage.cacheWriteTokens
  ]
  if (counters.some((value) => value !== undefined && (!Number.isFinite(value) || value < 0))) return Number.NaN
  if (weights !== undefined) {
    // Normalized input/output counters already include cache reads, cache
    // writes and reasoning. Missing parts cannot be inferred from a total.
    return Pricing.weigh(usage, weights)
  }
  return usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
}

interface State {
  readonly tokens: number
  readonly largestCall: number
  /** USD of the priced steps, and the largest one: the next call's USD forecast. */
  readonly usd: number
  readonly largestUsd: number
  /** The first counted step with no price, which leaves a USD ceiling's spend unknown. */
  readonly unpriced: string | undefined
  readonly counted: ReadonlyMap<string, Counted>
  readonly latched: BudgetExceeded | undefined
}

/**
 * A charge this account counted. A step this process recorded keeps the
 * fingerprint of the usage it was priced from; a charge recovered from a
 * durable record has none, because the record keeps the price, not the usage.
 */
interface Counted extends Charge {
  readonly fingerprint?: string | undefined
}

/**
 * What a replay of one step must repeat exactly: the model and its raw usage,
 * before any host weight or price is applied to them.
 */
const fingerprintOf = (usage: ModelEvent.Usage, modelId: string | undefined): string =>
  [
    modelId,
    usage.inputTokens,
    usage.outputTokens,
    usage.reasoningTokens,
    usage.cachedInputTokens,
    usage.cacheWriteTokens,
    usage.totalTokens,
    usage.costUsd
  ].map(String).join(",")

/** Dollars to the micro-dollar, without a float's tail. */
const dollars = (value: number): string => `$${Number(value.toFixed(6))}`

const exceeded = (
  scope: BudgetExceeded["scope"],
  onExceeded: OnExceeded,
  used: number,
  max: number,
  next: number,
  reserved = 0
): BudgetExceeded =>
  new BudgetExceeded({
    scope,
    onExceeded,
    used,
    reserved,
    max,
    next,
    message: scope === "daily"
      ? `This machine has spent ${used} of its ${max} tokens for the UTC day across all runs, has ${reserved} reserved by calls in flight, and the next call is projected at ${next}`
      : scope === "tokens"
      ? `The run has spent ${used} of its ${max} approved tokens, has ${reserved} reserved, and the next call is projected at ${next}`
      : scope === "usd"
      ? `The run has spent ${dollars(used)} of its ${dollars(max)} approved, has ${
        dollars(reserved)
      } reserved, and the next call is projected at ${dollars(next)}`
      : `The run has been running for ${used} ms of its ${max} ms budget`
  })

const skippedFor = (failure: BudgetExceeded): Skipped =>
  new Skipped({
    budget: failure,
    message: `The run stopped making model calls after it exceeded its ${failure.scope} budget`
  })

const verdictFor = (failure: BudgetExceeded): Verdict =>
  failure.onExceeded === "warn"
    ? { _tag: "warn", exceeded: failure }
    : {
      _tag: "refuse",
      exceeded: failure,
      failure: failure.onExceeded === "skip-remaining" ? skippedFor(failure) : failure
    }

/**
 * Writes one record for the current run, when the composition has a journal
 * and is inside a run.
 *
 * Both lookups are optional because a budget is as valid on the reference
 * memory engine as on the durable one, and neither absence changes what the
 * budget decides.
 */
const emit = (
  write: (journal: Journal.Service, input: JournalEvent.Input) => Effect.Effect<unknown, unknown>,
  eventType: string,
  payload: unknown
): Effect.Effect<void, unknown> =>
  Effect.gen(function*() {
    const journal = yield* Effect.serviceOption(Journal.Journal)
    const instance = yield* Effect.serviceOption(FlowRuntime.FlowInstance)
    if (Option.isNone(journal) || Option.isNone(instance)) return
    yield* write(
      journal.value,
      new JournalEvent.Input({
        runId: JournalEvent.RunId.make(instance.value.executionId),
        sourceId: recordSource,
        eventType,
        payload
      })
    )
  })

/**
 * The failure a broken half of the ledger reports.
 *
 * One sentence per phase rather than a shared one, because the two are
 * different operational facts: a write that failed leaves spend this process
 * knows about and no successor will, and a read that failed leaves a run whose
 * spend nobody knows.
 */
const unavailable = (
  phase: "record" | "recover",
  runId: string,
  detail: string,
  cause?: unknown
): AccountingUnavailable =>
  new AccountingUnavailable({
    phase,
    runId,
    message: phase === "record"
      ? `The budget could not durably record run ${runId}'s ledger, so a resumed run could be given that allowance again: ${detail}`
      : `The budget could not read run ${runId}'s ledger, so it cannot say what allowance is left: ${detail}`,
    // The package's one failure serializer, so a live `JournalError` keeps its
    // tag, code, and fields through the accounting error's encoder, a nested
    // native `Error` keeps its message, and a cyclic or BigInt-bearing cause
    // falls back to text rather than throwing "the error could not be printed"
    // over "the ledger could not be written".
    ...(cause === undefined ? {} : { cause: failureJson(cause) })
  })

/**
 * Writes one warning record on the journal's lossy channel, when the
 * composition has a journal and is inside a run.
 *
 * Both lookups are optional because a budget is as valid on the reference
 * memory engine as on the durable one, and neither absence changes what the
 * budget decides. The channel is the lossy one because a warning IS telemetry:
 * nothing reads it back, and a dropped one costs a line in an operator view.
 */
const journalWarning = (payload: Record<string, unknown>): Effect.Effect<void> =>
  emit((journal, input) => journal.emitLossy(input), budgetWarningEvent, payload).pipe(Effect.ignore)

/**
 * Writes one usage record on the journal's DURABLE channel.
 *
 * See {@link usageEvent} for why this record cannot travel on the lossy
 * channel and why the durable write is unfenced.
 */
const journalUsage = (
  runId: string,
  payload: typeof UsageRecord.Encoded,
  committed: Effect.Effect<void>
): Effect.Effect<void, AccountingUnavailable> =>
  Effect.gen(function*() {
    const journal = yield* Effect.serviceOption(Journal.Journal)
    if (runId === looseRunId || Option.isNone(journal)) return yield* committed
    yield* journal.value.emitDurableUnfenced(
      new JournalEvent.Input({
        runId: JournalEvent.RunId.make(runId),
        // One durable identity per model step, including commit-then-interrupt
        // retries. Hash the JSON string encoding so identifiers stay bounded
        // and distinct even for long keys or unpaired UTF-16 surrogates.
        sourceId: JournalEvent.SourceId.make(`${recordSource}/usage/${digest(JSON.stringify(payload.stepKey))}`),
        sourceSeq: JournalEvent.SourceSeq.make(0),
        eventType: usageEvent,
        payload
      })
    )
    const observable = yield* journal.value.whenCommitted(committed)
    if (!observable) {
      return yield* Effect.fail(new Error("usage was written inside an unmanaged transaction"))
    }
  }).pipe(
    Effect.mapError((cause) => unavailable("record", runId, String(cause), cause))
  )

/**
 * Writes one latency clock zero on the journal's DURABLE channel.
 *
 * See {@link budgetStartedEvent} for why a fresh process must recover this
 * value instead of starting the whole latency allowance again.
 */
const journalBudgetStarted = (
  runId: string,
  payload: typeof BudgetStartedRecord.Encoded
): Effect.Effect<void, AccountingUnavailable> =>
  emit((journal, input) => journal.emitDurableUnfenced(input), budgetStartedEvent, payload).pipe(
    Effect.mapError((cause) => unavailable("record", runId, String(cause), cause))
  )

/** How many journal entries one recovery read asks for at a time. */
const recoveryPageSize = 500

/**
 * How many journal entries one recovery reads before it gives up.
 *
 * A recovery pages to the END of the run's journal; this is not a stopping
 * point, it is the point at which the budget declares the ledger unreadable
 * and fails. The difference matters: a bound that stopped early would return a
 * PARTIAL ledger indistinguishable from a complete one, and hand a long run
 * back the allowance the entries past the bound describe. A million entries is
 * far past any run a budget guards, so reaching it is a broken journal rather
 * than a busy one.
 *
 * @category constructors
 * @since 0.1.0
 */
export const defaultRecoveryEntries = 1_000_000

interface RecoveredLedger {
  readonly usage: ReadonlyMap<string, Charge>
  readonly startedAt: number | undefined
  readonly latched: BudgetExceeded | undefined
  /** Closed suspension spans, summed. */
  readonly suspendedMillis: number
  /** The start of a suspension no resume has closed. */
  readonly suspendedSince: number | undefined
}

/**
 * Reads back the usage, latency zero, and skip-remaining decision one run recorded.
 *
 * Returns calls keyed by step, so the caller folds them through the same
 * accumulator a live call goes through and the dedupe applies to both. The
 * earliest clock zero wins, making a duplicate write harmless without letting
 * a later incarnation move the allowance forward.
 *
 * A composition with no journal recovers nothing, because it never recorded
 * anything and there is nothing to be wrong about. Every OTHER absence fails:
 * a journal that cannot be flushed or read, and a journal longer than
 * `entryLimit`, are runs whose spend or clock zero is unknown rather than zero.
 */
const recoverUsage = (
  runId: string,
  entryLimit: number
): Effect.Effect<RecoveredLedger, AccountingUnavailable> =>
  Effect.gen(function*() {
    const recovered = new Map<string, Charge>()
    let startedAt = Number.POSITIVE_INFINITY
    let latched: BudgetExceeded | undefined
    let suspendedMillis = 0
    let suspendedSince: number | undefined
    const journal = yield* Effect.serviceOption(Journal.Journal)
    if (Option.isNone(journal)) {
      return { usage: recovered, startedAt: undefined, latched: undefined, suspendedMillis, suspendedSince }
    }
    // Recovery flushes and reads committed history. Running it while holding
    // a write transaction can deadlock its lossy writer or recover a clock
    // zero that is later rolled back. Refuse before either operation.
    let outsideTransaction = false
    yield* journal.value.whenCommitted(Effect.sync(() => {
      outsideTransaction = true
    }))
    if (!outsideTransaction) {
      return yield* Effect.fail(unavailable("recover", runId, "budget recovery must run outside a journal transaction"))
    }
    const id = JournalEvent.RunId.make(runId)
    const unreadable = (cause: unknown) => unavailable("recover", runId, String(cause), cause)
    const undecodable = (entry: JournalEvent.Entry, record: string) =>
      unavailable(
        "recover",
        runId,
        `its ${record} record at seq ${entry.seq} from ${entry.sourceId} does not decode`
      )
    // Flushed first, and the flush failure is the read's failure: entries the
    // journal is still holding are entries this run spent.
    yield* journal.value.flush.pipe(Effect.mapError(unreadable))
    let after: JournalEvent.Seq | undefined
    let scanned = 0
    for (;;) {
      const read = yield* journal.value.entries(
        after === undefined
          ? { runId: id, limit: recoveryPageSize }
          : { runId: id, after, limit: recoveryPageSize }
      ).pipe(Effect.mapError(unreadable))
      for (const entry of read.entries) {
        if (entry.eventType === usageEvent) {
          const payload = yield* Schema.decodeUnknownEffect(UsageRecord)(entry.payload).pipe(
            Effect.mapError(() => undecodable(entry, "usage"))
          )
          const previous = recovered.get(payload.stepKey)
          if (previous !== undefined && (previous.spent !== payload.spent || previous.costUsd !== payload.costUsd)) {
            return yield* Effect.fail(unavailable("recover", runId, "its usage records disagree about one model step"))
          }
          if (previous === undefined) {
            recovered.set(payload.stepKey, {
              spent: payload.spent,
              ...(payload.costUsd === undefined ? {} : { costUsd: payload.costUsd }),
              ...(payload.unreported === true ? { unreported: true as const } : {})
            })
          }
        } else if (entry.eventType === budgetStartedEvent) {
          const payload = yield* Schema.decodeUnknownEffect(BudgetStartedRecord)(entry.payload).pipe(
            Effect.mapError(() => undecodable(entry, "budget-started"))
          )
          // Spans closed before the zero are outside the allowance, as they
          // are on the live path that wrote it.
          if (startedAt === Number.POSITIVE_INFINITY) suspendedMillis = 0
          startedAt = Math.min(startedAt, payload.startedAt)
        } else if (entry.eventType === budgetLatchedEvent) {
          const payload = yield* Schema.decodeUnknownEffect(BudgetExceeded)(entry.payload).pipe(
            Effect.mapError(() => undecodable(entry, "budget-latched"))
          )
          if (payload.onExceeded !== "skip-remaining") {
            return yield* Effect.fail(undecodable(entry, "budget-latched"))
          }
          latched ??= payload
        } else if (entry.eventType === budgetSuspendedEvent || entry.eventType === budgetResumedEvent) {
          const { at } = yield* Schema.decodeUnknownEffect(BudgetClockRecord)(entry.payload).pipe(
            Effect.mapError(() => undecodable(entry, entry.eventType))
          )
          // The same fold the live account applies, in journal order.
          if (entry.eventType === budgetSuspendedEvent) suspendedSince ??= at
          else if (suspendedSince !== undefined) {
            suspendedMillis += Math.max(0, at - suspendedSince)
            suspendedSince = undefined
          }
        }
      }
      scanned += read.entries.length
      const last = read.entries.at(-1)
      if (read.hasMore && last === undefined) {
        return yield* Effect.fail(unavailable("recover", runId, "its journal returned an empty page with more entries"))
      }
      if (scanned > entryLimit || (scanned === entryLimit && read.hasMore)) {
        return yield* Effect.fail(
          unavailable("recover", runId, `its journal holds more than the ${entryLimit} entries one recovery reads`)
        )
      }
      if (!read.hasMore) {
        return {
          usage: recovered,
          startedAt: startedAt === Number.POSITIVE_INFINITY ? undefined : startedAt,
          latched,
          suspendedMillis,
          suspendedSince
        }
      }
      after = last!.seq
    }
  })

/**
 * One run's accounting.
 *
 * The budget holds one of these per execution id rather than one per instance.
 * A composition provides `Budget` where it provides its engine — above every
 * run, not inside one — so a single accumulator would spend run A's tokens out
 * of run B's allowance, and `startedAt` captured at layer build would put a
 * latency budget's clock at process start.
 */
interface RunAccount {
  /** The latency zero, replaced once when recovery finds its earlier durable value. */
  startedAt: number
  /**
   * Whether `startedAt` is the run's zero: recovered, or written by its first
   * decision. A resume or suspend that reaches a run before any decision does
   * not start its clock.
   */
  zeroed: boolean
  /** Closed suspension spans, summed; subtracted from the latency clock. */
  suspendedMillis: number
  /** The start of the open suspension, if the run is suspended. */
  suspendedSince: number | undefined
  readonly state: Ref.Ref<State>
  /** Actual spend whose journal write has not yet been confirmed committed. */
  readonly pending: Map<string, AccountingUnavailable>
  /** Paid calls not yet acknowledged by the shared daily ledger. */
  readonly unsettled: Map<string, { readonly day: string; readonly spent: number }>
  /** Operations holding this account cannot race its eviction/replacement. */
  users: number
  /** Memory-only accounts cannot be reconstructed after eviction. */
  evictable: boolean
  readonly admission: Semaphore.Semaphore
  readonly reservations: Map<string, { holders: number }>
  /**
   * Serializes the one-time recovery.
   *
   * A semaphore rather than a flag: a run whose first two model calls are
   * concurrent must not have one of them decide against an accumulator the
   * other is still filling.
   */
  readonly recovery: Semaphore.Semaphore
  recovered: boolean
}

/**
 * The run id {@link Service.usageOf} answers about calls recorded outside any
 * run under.
 *
 * A budget accounts by execution id, and a caller with no run — a unit test, a
 * composition measuring before it executes anything — still has to account
 * somewhere. Its tally is held apart from the run map, so no bound evicts it.
 *
 * @category accounting
 * @since 0.1.0
 */
export const looseRunId = ""

/**
 * How many runs' tallies one budget keeps in memory by default.
 *
 * The accumulator has to be held between one run's model calls, and a run
 * publishes no "I am finished" the budget could listen for: `FlowInstance`'s
 * scope closes at the end of every NODE dispatch, not at the end of the run,
 * so it cannot be the lifetime. A host that knows when a run ends says so with
 * {@link Service.release}, normally through {@link releaseOnClose}. The bound
 * is what keeps a control plane that drives runs for weeks, and says nothing,
 * from holding one tally per run it ever drove. It is
 * an upper bound, not permission to forget spend: active operations,
 * uncommitted usage, and memory-only accounts cannot be evicted. If all slots
 * are pinned, admission fails with AccountingUnavailable. An evicted durable
 * account recovers its spend, original latency zero, and latch from the journal.
 *
 * @category constructors
 * @since 0.1.0
 */
export const defaultMaxRuns = 256

/**
 * What a composition can tune about one budget instance.
 *
 * @category models
 * @since 0.1.0
 */
export interface Options {
  /** Positive safe integer; defaults to {@link defaultMaxRuns}. */
  readonly maxRuns?: number | undefined
  /**
   * How many journal entries one recovery reads before it fails closed.
   * Positive safe integer; defaults to {@link defaultRecoveryEntries}.
   */
  readonly recoveryEntries?: number | undefined
  /** Required by `policy.daily`; also where a run without a journal recovers its spend. */
  readonly ledger?: Ledger | undefined
}

const NonNegativeInteger = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const PositiveInteger = Schema.Int.check(Schema.isGreaterThan(0))
const Configuration = Schema.Struct({
  policy: Schema.Struct({
    weights: Schema.optional(Schema.Record(Schema.String, TokenWeights)),
    prices: Schema.optional(Schema.Record(Schema.String, Pricing.Rates)),
    tokens: Schema.optional(Schema.Struct({
      max: NonNegativeInteger,
      onExceeded: Schema.optional(OnExceeded)
    })),
    usd: Schema.optional(Schema.Struct({
      max: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      onExceeded: Schema.optional(OnExceeded)
    })),
    latency: Schema.optional(Schema.Struct({
      maxMillis: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      onExceeded: Schema.optional(OnExceeded)
    })),
    daily: Schema.optional(Schema.Struct({ max: PositiveInteger }))
  }),
  options: Schema.Struct({
    maxRuns: Schema.optional(PositiveInteger),
    recoveryEntries: Schema.optional(PositiveInteger),
    ledger: Schema.optional(Schema.Any)
  })
})

/**
 * Builds a budget over one policy.
 *
 * One instance serves a whole composition: the accumulator is keyed by
 * execution id, so a layer built once above an engine accounts every run it
 * drives separately. Validates and snapshots the configuration at acquisition;
 * subsequent mutations of the caller's objects cannot change enforcement.
 *
 * @category constructors
 * @since 0.1.0
 */
export const make = (
  declaredPolicy: Policy,
  declaredOptions: Options = {}
): Effect.Effect<Service, ConfigurationError> =>
  Effect.gen(function*() {
    const { options, policy } = yield* Schema.decodeUnknownEffect(Configuration, { onExcessProperty: "error" })({
      policy: declaredPolicy,
      options: declaredOptions
    }).pipe(
      Effect.mapError((cause) => new ConfigurationError({ message: `Invalid budget configuration: ${cause.message}` }))
    )
    const spendLedger = declaredOptions.ledger
    if (policy.daily !== undefined && spendLedger === undefined) {
      return yield* Effect.fail(
        new ConfigurationError({ message: "Invalid budget configuration: a daily cap needs a ledger" })
      )
    }
    const prices: Pricing.Table = policy.prices === undefined ? Pricing.table : { ...Pricing.table, ...policy.prices }
    const maxRuns = options.maxRuns ?? defaultMaxRuns
    const recoveryEntries = options.recoveryEntries ?? defaultRecoveryEntries
    const accounts = new Map<string, RunAccount>()
    const registry = yield* Semaphore.make(1)
    // A daily cap is one allowance shared by every run, so its admissions are
    // decided one at a time across runs: two fresh runs must not both read the
    // ledger before either holds its reservation.
    let ledgerRevision = 0
    const dailyAdmission = yield* Semaphore.make(1)
    const acrossRuns = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      policy.daily === undefined ? effect : dailyAdmission.withPermits(1)(effect)

    const newAccount = Effect.gen(function*() {
      const startedAt = yield* Clock.currentTimeMillis
      const state = yield* Ref.make<State>({
        tokens: 0,
        largestCall: 0,
        usd: 0,
        largestUsd: 0,
        unpriced: undefined,
        counted: new Map<string, Counted>(),
        latched: undefined
      })
      const recovery = yield* Semaphore.make(1)
      const admission = yield* Semaphore.make(1)
      return {
        startedAt,
        zeroed: false,
        suspendedMillis: 0,
        suspendedSince: undefined,
        state,
        recovery,
        admission,
        reservations: new Map(),
        recovered: false,
        pending: new Map(),
        unsettled: new Map(),
        users: 0,
        evictable: false
      } satisfies RunAccount
    })

    // The loose account exists from construction so a caller outside a run —
    // a unit test, a composition that accounts before it executes anything —
    // starts its latency clock where the budget was built. It is held apart
    // from the run map so it is never the entry a bound evicts.
    const loose: RunAccount = yield* newAccount
    loose.zeroed = true

    /**
     * This run's accounting, created on the run's first question.
     *
     * Creation runs under a permit so two concurrent first calls of one run
     * cannot build two accumulators and each decide against half the spend.
     * A `Map` iterates in insertion order, so re-inserting on every touch
     * makes the first key the least recently used one.
     */
    const accountFor = (runId: string): Effect.Effect<RunAccount, AccountingUnavailable> =>
      registry.withPermits(1)(Effect.suspend(() => {
        const existing = accounts.get(runId)
        if (existing !== undefined) {
          accounts.delete(runId)
          accounts.set(runId, existing)
          existing.users++
          return Effect.succeed(existing)
        }
        return Effect.flatMap(newAccount, (created) => {
          // Evicted before the insert, so the map never exceeds the bound.
          for (const [oldest, account] of accounts) {
            if (accounts.size < maxRuns) break
            if (account.users > 0 || account.pending.size > 0 || !account.evictable) continue
            accounts.delete(oldest)
          }
          if (accounts.size >= maxRuns) {
            return Effect.fail(
              unavailable(
                "recover",
                runId,
                "all cached accounts are active, uncommitted, or memory-only; none can be evicted safely"
              )
            )
          }
          accounts.set(runId, created)
          created.users++
          return Effect.succeed(created)
        })
      }))

    /**
     * Folds one call into a run's accumulator, at most once per step key.
     *
     * Answers whether this call was new, so a caller that also has to write the
     * call down does so exactly when the accumulator took it. Recovery holds
     * the recovery permit. Live writes normally hold admission; an existing
     * transaction can account synchronously without waiting on another writer.
     *
     * A step is priced once, when it is first counted. A replay with the same
     * usage fingerprint keeps that charge even when the rate card, a dated
     * successor or the host's weights now price it differently, and a replay
     * of a step recovered from a durable record keeps the recorded charge.
     * Only different usage, or two durable records that disagree, conflicts.
     */
    const account = (
      run: RunAccount,
      runId: string,
      stepKey: string,
      charge: Counted,
      pending?: AccountingUnavailable,
      day?: string
    ): Effect.Effect<boolean, AccountingUnavailable> =>
      Ref.modify(run.state, (current): readonly [Result.Result<boolean, AccountingUnavailable>, State] => {
        const { spent, costUsd } = charge
        const previous = current.counted.get(stepKey)
        if (previous !== undefined) {
          const agrees = charge.fingerprint === undefined
            ? previous.spent === spent && previous.costUsd === costUsd
            : previous.fingerprint === undefined || previous.fingerprint === charge.fingerprint
          const conflict = agrees
            ? undefined
            : unavailable("record", runId, "a model step was recorded with conflicting usage")
          if (pending !== undefined && conflict !== undefined) run.pending.set(stepKey, conflict)
          return [
            conflict === undefined
              ? Result.succeed(false)
              : Result.fail(conflict),
            current
          ]
        }
        const counted = new Map(current.counted)
        counted.set(stepKey, charge)
        // Publish the actual cost and its pending durability in the same
        // synchronous transition. A concurrent check cannot see only one.
        if (pending !== undefined) run.pending.set(stepKey, pending)
        if (day !== undefined && policy.daily !== undefined) {
          run.unsettled.set(stepKey, { day, spent })
          ledgerRevision++
        }
        return [
          Result.succeed(true),
          {
            ...current,
            tokens: current.tokens + spent,
            largestCall: Math.max(current.largestCall, spent),
            usd: current.usd + (costUsd ?? 0),
            largestUsd: Math.max(current.largestUsd, costUsd ?? 0),
            unpriced: current.unpriced ?? (costUsd === undefined ? stepKey : undefined),
            counted
          }
        ] as const
      }).pipe(Effect.flatMap(Effect.fromResult))

    /** Recovers one run's earlier spend, latency zero, and latch before its first decision. */
    const ensureRecovered = (run: RunAccount, runId: string): Effect.Effect<void, AccountingUnavailable> =>
      run.recovery.withPermits(1)(
        Effect.suspend(() => {
          if (run.recovered) return Effect.void
          return recoverUsage(runId, recoveryEntries).pipe(
            Effect.flatMap((ledger) =>
              Effect.gen(function*() {
                // A run with no recorded zero gets one at its first decision
                // (`checkAccount`), not here: a resume recovers the account
                // when the port is built, before the run has decided anything.
                if (ledger.startedAt !== undefined) {
                  run.startedAt = ledger.startedAt
                  run.zeroed = true
                }
                run.suspendedMillis = ledger.suspendedMillis
                run.suspendedSince = ledger.suspendedSince
                yield* Effect.forEach(
                  ledger.usage,
                  ([stepKey, charge]) => account(run, runId, stepKey, charge),
                  { discard: true }
                )
                if (spendLedger !== undefined) {
                  const held = yield* spendLedger.run(runId).pipe(
                    Effect.mapError((cause) => unavailable("recover", runId, String(cause), cause))
                  )
                  yield* Effect.forEach(held, ([stepKey, charge]) => account(run, runId, stepKey, charge), {
                    discard: true
                  })
                }
                yield* Ref.update(run.state, (current) => ({ ...current, latched: ledger.latched }))
                // A spend ledger cannot restore clocks, suspension spans or the skip latch.
                run.evictable = Option.isSome(yield* Effect.serviceOption(Journal.Journal))
              })
            ),
            Effect.andThen(Effect.sync(() => {
              run.recovered = true
            }))
          )
        })
      )

    /**
     * This run's accumulator, with everything it recorded before folded in,
     * and the id it is accounted under.
     *
     * The id travels with the account because the write side needs it: a
     * record that cannot be written names the run whose ledger is now short.
     */
    const acquireAccount = Effect.gen(function*() {
      const instance = yield* Effect.serviceOption(FlowRuntime.FlowInstance)
      if (Option.isNone(instance)) return { run: loose, runId: looseRunId }
      const runId = instance.value.executionId
      const run = yield* accountFor(runId)
      return { run, runId }
    })

    const withRecovered = <A, E, R>(
      use: (run: RunAccount, runId: string) => Effect.Effect<A, E, R>,
      pendingStepKey?: string
    ): Effect.Effect<A, E | AccountingUnavailable, R> =>
      Effect.acquireUseRelease(
        acquireAccount,
        ({ run, runId }) =>
          (runId === looseRunId ? Effect.void : ensureRecovered(run, runId)).pipe(
            Effect.onError(() =>
              Effect.sync(() => {
                if (pendingStepKey !== undefined) {
                  run.pending.set(
                    pendingStepKey,
                    unavailable("record", runId, "a paid step's initial recovery did not complete")
                  )
                }
              })
            ),
            Effect.andThen(use(run, runId))
          ),
        ({ run, runId }) =>
          Effect.sync(() => {
            if (runId !== looseRunId) run.users--
          })
      )

    /** Applies one exceeded budget: latch, journal, or simply report. */
    const settle = (
      run: RunAccount,
      runId: string,
      failure: BudgetExceeded
    ): Effect.Effect<Verdict, AccountingUnavailable> =>
      Effect.gen(function*() {
        if (failure.onExceeded === "skip-remaining") {
          // The refusal can outlive the reservation that triggered it. Commit
          // its ledger record before publishing the latch or returning a verdict.
          yield* Effect.gen(function*() {
            const journal = yield* Effect.serviceOption(Journal.Journal)
            if (runId !== looseRunId && Option.isSome(journal)) {
              let outsideTransaction = false
              yield* journal.value.whenCommitted(Effect.sync(() => {
                outsideTransaction = true
              }))
              if (!outsideTransaction) {
                return yield* Effect.fail(
                  unavailable("record", runId, "a budget latch must be recorded outside a journal transaction")
                )
              }
              const payload = Schema.encodeSync(BudgetExceeded)(failure)
              yield* emit(
                (journal, input) => journal.emitDurableUnfenced(input),
                budgetLatchedEvent,
                payload
              ).pipe(Effect.mapError((cause) => unavailable("record", runId, String(cause), cause)))
            }
            yield* Ref.update(run.state, (current) => ({ ...current, latched: failure }))
          }).pipe(Effect.uninterruptible)
        }
        if (failure.onExceeded === "warn") {
          yield* journalWarning({
            scope: failure.scope,
            used: failure.used,
            reserved: failure.reserved,
            max: failure.max,
            next: failure.next
          })
        }
        return verdictFor(failure)
      })

    /**
     * Opens or closes one run's suspension span, durably before in memory, so
     * a recovered ledger never holds less suspension than the live one used.
     * Redundant transitions write nothing.
     */
    const transition = (
      run: RunAccount,
      runId: string,
      to: "suspend" | "resume",
      at: number
    ): Effect.Effect<void, AccountingUnavailable> =>
      Effect.gen(function*() {
        const open = run.suspendedSince
        if ((to === "suspend") === (open !== undefined)) return
        if (runId !== looseRunId) {
          const journal = yield* Effect.serviceOption(Journal.Journal)
          if (Option.isSome(journal)) {
            let outsideTransaction = false
            yield* journal.value.whenCommitted(Effect.sync(() => {
              outsideTransaction = true
            }))
            if (!outsideTransaction) {
              return yield* Effect.fail(
                unavailable("record", runId, "a suspension transition must be recorded outside a journal transaction")
              )
            }
          }
          const payload = yield* Schema.encodeEffect(BudgetClockRecord)({ at }).pipe(
            Effect.mapError((cause) => unavailable("record", runId, "its suspension record does not encode", cause))
          )
          yield* emit(
            (journal, input) => journal.emitDurableUnfenced(input),
            to === "suspend" ? budgetSuspendedEvent : budgetResumedEvent,
            payload
          ).pipe(Effect.mapError((cause) => unavailable("record", runId, String(cause), cause)))
        }
        // Past the guard, a suspend finds no open span and a resume finds one.
        if (open === undefined) {
          run.suspendedSince = at
        } else {
          run.suspendedMillis += Math.max(0, at - open)
          run.suspendedSince = undefined
        }
      }).pipe(Effect.uninterruptible)

    /**
     * The forecast held by every reservation this budget has in flight, on any
     * run, except the asking step's own. A run with no cost to project holds
     * its token allowance, and one token without that: no call in flight is
     * free. A reservation whose step is already counted is settled spend.
     */
    const inFlight = (asking: RunAccount, stepKey: string | undefined): Effect.Effect<number> =>
      Effect.gen(function*() {
        let held = 0
        for (const account of [loose, ...accounts.values()]) {
          const state = yield* Ref.get(account.state)
          const forecast = state.largestCall || policy.tokens?.max || 1
          for (const key of account.reservations.keys()) {
            if (!state.counted.has(key) && !(account === asking && key === stepKey)) held += forecast
          }
        }
        return held
      })

    const checkAccount = (
      run: RunAccount,
      runId: string,
      stepKey: string | undefined,
      // `reading` projects nothing: it refuses only a ceiling already spent.
      mode: "check" | "reserve" | "reading"
    ): Effect.Effect<Verdict, AccountingUnavailable> =>
      Effect.gen(function*() {
        const current = yield* Ref.get(run.state)
        // A step the ledger already holds is a step this run already paid for,
        // so the call about to be made is its replay and costs nothing. Every
        // ceiling below projects the NEXT call's cost onto the ledger, and
        // projecting it onto a ledger that already counts this step refuses a
        // call for spend the refusal is itself double-counting. It is checked
        // ahead of the latch for the same reason: `skip-remaining` stops the
        // calls a run has not made, not the ones it is replaying.
        if (stepKey !== undefined && (current.counted.has(stepKey) || run.pending.has(stepKey))) {
          return { _tag: "proceed" }
        }
        const pending = run.pending.values().next().value
        if (pending !== undefined) return yield* Effect.fail(pending)
        // A step that already holds a reservation is not admitted on that
        // alone. One reservation spans every engine attempt of its step, and
        // an attempt that failed unsealed has spent since it was taken: the
        // latch and each ceiling below are asked again, counting every
        // reservation but the step's own.
        const now = yield* Clock.currentTimeMillis
        if (current.latched !== undefined) return verdictFor(current.latched)
        // A run asking to call a model is executing, whatever it recorded.
        yield* transition(run, runId, "resume", now)
        if (!run.zeroed) {
          // The run's first decision is its latency clock zero. Time before
          // it, parked or not, is outside the allowance.
          const payload = yield* Schema.encodeEffect(BudgetStartedRecord)({ startedAt: now }).pipe(
            Effect.mapError((cause) => unavailable("record", runId, "its latency clock zero does not encode", cause))
          )
          // Written and applied together, like a transition: an interrupt
          // between the two would leave a durable zero this account ignores.
          yield* Effect.uninterruptible(Effect.andThen(
            journalBudgetStarted(runId, payload),
            Effect.sync(() => {
              run.startedAt = now
              run.suspendedMillis = 0
              run.zeroed = true
            })
          ))
        }
        // Warnings never bypass a stricter ceiling later in the policy.
        let warned: Verdict | undefined
        const latency = policy.latency
        const active = now - run.startedAt - run.suspendedMillis
        if (latency !== undefined && (latency.maxMillis === 0 || active > latency.maxMillis)) {
          const verdict = yield* settle(
            run,
            runId,
            exceeded(
              "latency",
              latency.onExceeded ?? "fail",
              active,
              latency.maxMillis,
              0
            )
          )
          if (verdict._tag !== "warn") return verdict
          warned = verdict
        }
        const tokens = policy.tokens
        const daily = policy.daily
        if (daily !== undefined && spendLedger !== undefined) {
          const day = utcDay(now)
          const projected = mode === "reading" ? 0 : current.largestCall || tokens?.max || 0
          let used: number, held: number, revision: number
          // Ledger I/O can suspend while another account moves from a
          // reservation to a paid call or finishes writing it. Retry the
          // read across either boundary, without locking out the writer.
          do {
            revision = ledgerRevision
            used = yield* spendLedger.total(day).pipe(
              Effect.mapError((cause) => unavailable("recover", runId, String(cause), cause))
            )
            held = mode === "reading" ? 0 : yield* inFlight(run, stepKey)
            for (const other of [loose, ...accounts.values()]) {
              for (const charge of other.unsettled.values()) {
                if (charge.day === day) held += charge.spent
              }
            }
          } while (revision !== ledgerRevision)
          if (used + held + projected > daily.max || used + held >= daily.max) {
            return yield* settle(run, runId, exceeded("daily", "fail", used, daily.max, projected, held))
          }
        }
        // Before any positive cost is known, hold the whole token allowance
        // for one call. A zero-cost forecast must not admit unbounded fanout.
        const forecast = current.largestCall || tokens?.max || 0
        let reserved = 0
        if (mode !== "reading") {
          for (const key of run.reservations.keys()) {
            if (key !== stepKey && !current.counted.has(key)) reserved += forecast
          }
        }
        const next = mode === "reading"
          ? 0
          : mode === "reserve" || run.reservations.size > 0
          ? forecast
          : current.largestCall
        // A `warn` ceiling still lets a stricter one refuse the same call.
        if (
          tokens !== undefined &&
          (tokens.max === 0 ||
            (mode === "reading" ? current.tokens >= tokens.max : current.tokens + reserved + next > tokens.max))
        ) {
          const verdict = yield* settle(
            run,
            runId,
            exceeded(
              "tokens",
              tokens.onExceeded ?? "fail",
              current.tokens,
              tokens.max,
              next,
              reserved
            )
          )
          if (verdict._tag !== "warn") return verdict
          warned ??= verdict
        }
        const usd = policy.usd
        if (usd !== undefined) {
          // An unpriced step's dollars are unknown, not zero.
          if (current.unpriced !== undefined) {
            return yield* Effect.fail(
              unavailable(
                "recover",
                runId,
                `its model step ${
                  JSON.stringify(current.unpriced)
                } has no USD price, so its USD ceiling cannot say what allowance is left`
              )
            )
          }
          // The same forecast as tokens, in dollars.
          const forecastUsd = current.largestUsd || usd.max
          let reservedUsd = 0
          if (mode !== "reading") {
            for (const key of run.reservations.keys()) {
              if (key !== stepKey && !current.counted.has(key)) reservedUsd += forecastUsd
            }
          }
          const nextUsd = mode === "reading"
            ? 0
            : mode === "reserve" || run.reservations.size > 0
            ? forecastUsd
            : current.largestUsd
          if (
            usd.max === 0 ||
            (mode === "reading" ? current.usd >= usd.max : current.usd + reservedUsd + nextUsd > usd.max)
          ) {
            const verdict = yield* settle(
              run,
              runId,
              exceeded("usd", usd.onExceeded ?? "fail", current.usd, usd.max, nextUsd, reservedUsd)
            )
            if (verdict._tag !== "warn") return verdict
            warned ??= verdict
          }
        }
        return warned ?? { _tag: "proceed" }
      })

    const check = (stepKey: string | undefined): Effect.Effect<Verdict, AccountingUnavailable> =>
      withRecovered((run, runId) => run.admission.withPermits(1)(checkAccount(run, runId, stepKey, "check")))

    const reserve = (stepKey: string): Effect.Effect<Verdict, AccountingUnavailable, Scope.Scope> =>
      withRecovered((run, runId) =>
        run.admission.withPermits(1)(acrossRuns(Effect.uninterruptibleMask((restore) =>
          Effect.gen(function*() {
            const verdict = yield* restore(checkAccount(run, runId, stepKey, "reserve"))
            if (verdict._tag === "refuse") return verdict
            const current = yield* Ref.get(run.state)
            if (current.counted.has(stepKey)) return verdict
            // Each scope owns a holder, not a captured predecessor. Closing one
            // duplicate's scope cannot release another still-live duplicate.
            const scope = yield* Scope.Scope
            const reservation = run.reservations.get(stepKey) ?? { holders: 0 }
            reservation.holders++
            run.reservations.set(stepKey, reservation)
            run.users++
            yield* Scope.addFinalizer(
              scope,
              Effect.sync(() => {
                reservation.holders--
                if (reservation.holders === 0) run.reservations.delete(stepKey)
                run.users--
              })
            )
            return verdict
          })
        )))
      )

    const summarize = (current: State): Usage => {
      let unreported = 0
      for (const charge of current.counted.values()) if (charge.unreported === true) unreported++
      return {
        tokens: current.tokens,
        calls: current.counted.size,
        largestCall: current.largestCall,
        ...(unreported === 0 ? {} : { unreported })
      }
    }

    return Budget.of({
      check,
      reserve,
      admitReading: (stepKey) =>
        withRecovered((run, runId) => run.admission.withPermits(1)(checkAccount(run, runId, stepKey, "reading"))),
      record: (stepKey, usage, modelId, quality) =>
        withRecovered((run, runId) =>
          Effect.gen(function*() {
            const weights = modelId === undefined ? undefined : policy.weights?.[modelId]
            const at = yield* Clock.currentTimeMillis
            const charged = (paid: ModelEvent.Usage): Charge => {
              const cost = Pricing.cost(paid, modelId, { table: prices, at })
              return { spent: tokensOf(paid, weights), ...(cost === undefined ? {} : { costUsd: cost.costUsd }) }
            }
            // A weighted charge needs the input and output counts. Well-formed
            // usage that lacks one, as a call cut off before the provider said
            // anything reports, cannot be weighed: it is charged nothing and
            // marked unreported. A malformed counter still yields NaN below
            // and keeps the ledger unavailable.
            const unweighable = weights !== undefined &&
              (usage.inputTokens === undefined || usage.outputTokens === undefined) &&
              !Number.isNaN(tokensOf(usage))
            const spent = unweighable ? 0 : tokensOf(usage, weights)
            const priced = Pricing.cost(usage, modelId, { table: prices, at })
            const unreported = quality?.unreported !== true && !unweighable && reportsTokens(usage)
              ? {}
              : { unreported: true as const }
            const charge: Counted = {
              spent,
              ...(priced === undefined ? {} : { costUsd: priced.costUsd }),
              ...unreported,
              fingerprint: fingerprintOf(usage, modelId)
            }
            // What the controller said this call was for, read where the call
            // is made. It labels the record and decides nothing.
            const labelled = attributed(yield* EngineLike.Spend, usage, modelId, charged, charge)
            // A malformed cost must not poison the numeric accumulator. Keep the
            // ledger unavailable until that step supplies a valid record.
            const payload = yield* Schema.encodeEffect(UsageRecord)({
              stepKey,
              spent,
              ...priced,
              ...labelled,
              ...unreported
            }).pipe(
              Effect.mapError((cause) => unavailable("record", runId, "its usage record does not encode", cause)),
              Effect.tapError((failure) =>
                Effect.sync(() => {
                  run.pending.set(stepKey, failure)
                })
              )
            )
            const day = utcDay(yield* Clock.currentTimeMillis)
            let entered = false
            const write = Effect.uninterruptibleMask((restore) =>
              Effect.gen(function*() {
                entered = true
                const pending = run.pending.get(stepKey) ??
                  unavailable("record", runId, "a paid model step has uncommitted usage")
                const counted = yield* account(run, runId, stepKey, charge, pending, day)
                if (!counted && !run.pending.has(stepKey)) return
                if (spendLedger !== undefined) {
                  yield* restore(
                    spendLedger.record({
                      day: run.unsettled.get(stepKey)?.day ?? day,
                      runId,
                      stepKey,
                      spent,
                      ...priced,
                      ...unreported
                    })
                  ).pipe(
                    Effect.mapError((cause) => unavailable("record", runId, String(cause), cause))
                  )
                  if (run.unsettled.delete(stepKey)) ledgerRevision++
                }
                yield* restore(journalUsage(
                  runId,
                  payload,
                  Effect.sync(() => {
                    if (run.pending.get(stepKey) === pending) run.pending.delete(stepKey)
                  })
                ))
              })
            )
            return yield* Effect.gen(function*() {
              const journal = yield* Effect.serviceOption(Journal.Journal)
              let outsideTransaction = true
              if (runId !== looseRunId && Option.isSome(journal)) {
                outsideTransaction = false
                yield* journal.value.whenCommitted(Effect.sync(() => {
                  outsideTransaction = true
                }))
              }
              // A transaction already owns its writer. Waiting for admission
              // could invert that lock against another record waiting to write.
              // Its usage remains pending until the existing commit callback.
              if (!outsideTransaction) return yield* write
              // Keep admission behind a live write, but allow a queued paid
              // record to be cancelled before it gets the permit.
              return yield* run.admission.withPermits(1)(write)
            }).pipe(Effect.onError(() =>
              Effect.gen(function*() {
                if (entered) return
                const pending = run.pending.get(stepKey) ??
                  unavailable("record", runId, "a paid model step could not enter usage accounting")
                // Cancellation must retain the known cost as well as its key.
                // This synchronous transition also detects conflicting retries.
                yield* account(run, runId, stepKey, charge, pending, day).pipe(Effect.ignore)
              })
            ))
          }), stepKey),
      usage: withRecovered((run) => Effect.map(Ref.get(run.state), summarize)),
      suspend: withRecovered((run, runId) =>
        run.admission.withPermits(1)(
          Effect.flatMap(Clock.currentTimeMillis, (now) => transition(run, runId, "suspend", now))
        )
      ),
      resume: (at) =>
        withRecovered((run, runId) =>
          run.admission.withPermits(1)(
            Effect.flatMap(Clock.currentTimeMillis, (now) => transition(run, runId, "resume", at ?? now))
          )
        ),
      release: (runId) =>
        registry.withPermits(1)(Effect.sync(() => {
          const ended = accounts.get(runId)
          // An account still in use, or holding spend no durable record has,
          // is not the caller's to forget.
          if (ended !== undefined && ended.users === 0 && ended.pending.size === 0) accounts.delete(runId)
        })),
      usageOf: (runId) =>
        Effect.suspend(() => {
          const live = runId === looseRunId ? loose : accounts.get(runId)
          // A run this process is driving answers from the accumulator its own
          // calls are folded into. Reading its records instead would report a
          // call the journal has not flushed yet as unspent.
          if (live !== undefined) {
            return Effect.acquireUseRelease(
              Effect.sync(() => {
                live.users++
              }),
              () =>
                (runId === looseRunId ? Effect.void : ensureRecovered(live, runId)).pipe(
                  Effect.andThen(Ref.get(live.state)),
                  Effect.map(summarize)
                ),
              () =>
                Effect.sync(() => {
                  live.users--
                })
            )
          }
          // No accumulator, so no caching either: answering about an arbitrary
          // run must not leave one tally per run the process was ever asked
          // about.
          return Effect.gen(function*() {
            const snapshot = yield* newAccount
            yield* ensureRecovered(snapshot, runId)
            return summarize(yield* Ref.get(snapshot.state))
          })
        })
    })
  })

/**
 * A budget that accounts nothing and refuses nothing.
 *
 * This is an explicit decision to give up plan-envelope spending enforcement,
 * never a production default.
 *
 * @category constructors
 * @since 0.1.0
 * @throws {never} It only builds the service.
 */
export const makeUnbounded = (): Service =>
  Budget.of({
    check: () => Effect.succeed<Verdict>({ _tag: "proceed" }),
    reserve: () => Effect.succeed<Verdict>({ _tag: "proceed" }),
    admitReading: () => Effect.succeed<Verdict>({ _tag: "proceed" }),
    record: () => Effect.void,
    usage: Effect.succeed({ tokens: 0, calls: 0, largestCall: 0 }),
    usageOf: () => Effect.succeed({ tokens: 0, calls: 0, largestCall: 0 }),
    suspend: Effect.void,
    resume: () => Effect.void
  })

/**
 * Provides one budget for the composition it is built in.
 *
 * @category layers
 * @since 0.1.0
 */
export const layer = (policy: Policy, options: Options = {}): Layer.Layer<Budget, ConfigurationError> =>
  Layer.effect(Budget, make(policy, options))

/**
 * Explicitly provides {@link makeUnbounded}.
 *
 * This gives up token, call, and latency ceilings for the composed run.
 *
 * @category layers
 * @since 0.1.0
 */
export const layerUnbounded = (): Layer.Layer<Budget> => Layer.succeed(Budget)(makeUnbounded())

/**
 * Releases `runId`'s account when the current scope closes.
 *
 * Call it in the scope that lives exactly as long as the run: a budget keeps
 * one account per run it has answered about, and a host with no journal can
 * never evict one, so without this its {@link Options.maxRuns}th run is its
 * last. Do not call it in a scope that closes at a park (see
 * {@link Service.release}).
 *
 * @example
 * ```ts
 * import * as Budget from "@smthrs/agent/Budget"
 * import * as Effect from "effect/Effect"
 *
 * const driven = (runId: string, run: Effect.Effect<void, never, Budget.Budget>) =>
 *   Effect.scoped(Effect.andThen(Budget.releaseOnClose(runId), run))
 * ```
 *
 * @category accounting
 * @since 1.0.0-rc.18
 */
export const releaseOnClose = (runId: string): Effect.Effect<void, never, Budget | Scope.Scope> =>
  Effect.flatMap(Budget, (budget) => Effect.addFinalizer(() => budget.release?.(runId) ?? Effect.void))

/**
 * Reads the budget a composition explicitly provided.
 *
 * There is deliberately no fallback. Every production composition must bind a
 * policy, normally with {@link layerFromEnvelope}, or explicitly opt into
 * {@link layerUnbounded}.
 *
 * @category accessors
 * @since 0.1.0
 */
export const current: Effect.Effect<Service, never, Budget> = Budget

/**
 * Turns an approved plan envelope into a policy.
 *
 * This is the point of the whole module: `Envelope.budget` is what a control
 * plane approved, and until it becomes a {@link Policy} it is a number in a
 * record that nothing reads. A missing field is not a zero budget — it is no
 * budget at all — so an envelope that approves neither produces an empty policy
 * rather than a run that can spend nothing.
 *
 * The envelope's own `onExceeded` is what was approved, so it wins over
 * `options.onExceeded`, which is the composition's default.
 *
 * @category conversions
 * @since 0.1.0
 */
export const policyFromEnvelope = (
  envelope: ControlSchema.Envelope,
  options: { readonly onExceeded?: OnExceeded | undefined; readonly weights?: Weights | undefined } = {}
): Policy => {
  const onExceeded = envelope.budget.onExceeded ?? options.onExceeded ?? "fail"
  return {
    ...(options.weights === undefined ? {} : { weights: options.weights }),
    ...(envelope.budget.tokens === undefined
      ? {}
      : { tokens: { max: envelope.budget.tokens, onExceeded } }),
    ...(envelope.budget.usd === undefined
      ? {}
      : { usd: { max: envelope.budget.usd, onExceeded } }),
    ...(envelope.budget.milliseconds === undefined
      ? {}
      : { latency: { maxMillis: envelope.budget.milliseconds, onExceeded } })
  }
}

/**
 * Provides a budget built from an approved plan envelope.
 *
 * @category layers
 * @since 0.1.0
 */
export const layerFromEnvelope = (
  envelope: ControlSchema.Envelope,
  options: { readonly onExceeded?: OnExceeded | undefined; readonly weights?: Weights | undefined } = {}
): Layer.Layer<Budget, ConfigurationError> => layer(policyFromEnvelope(envelope, options))

/** The envelope field that holds one parkable scope's ceiling. */
const ceilingKey = (scope: BudgetExceeded["scope"]): "tokens" | "usd" | "milliseconds" =>
  scope === "tokens" || scope === "usd" ? scope : "milliseconds"

/** Whole tokens and milliseconds; dollars rounded up to the cent. */
const roundedUp = (scope: BudgetExceeded["scope"], value: number): number =>
  scope === "usd" ? Math.ceil(Number((value * 100).toFixed(6))) / 100 : Math.ceil(value)

/**
 * The budget a parked run asks an operator to approve: the exceeded ceiling
 * raised to cover what the run has spent and holds, the refused call, and one
 * more of its original allowance. Tokens and milliseconds round up to whole
 * units and dollars to the cent.
 *
 * The ceiling is proposed rather than chosen at approval because an approval
 * must match the envelope it was requested with; approving this budget is the
 * operator's decision to let the run spend it.
 *
 * @category conversions
 * @since 1.0.0-rc.1
 */
export const raise = (
  budget: ControlSchema.Envelope["budget"],
  exceeded: BudgetExceeded
): ControlSchema.Envelope["budget"] => ({
  ...budget,
  [ceilingKey(exceeded.scope)]: roundedUp(
    exceeded.scope,
    Math.max(
      exceeded.scope === "usd" ? 0.01 : 1,
      exceeded.used + (exceeded.reserved ?? 0) + exceeded.next + exceeded.max
    )
  )
})

/**
 * An approved envelope with every approved raise applied: each ceiling is the
 * largest one approved, so a raise never lowers what was already granted.
 *
 * @category conversions
 * @since 1.0.0-rc.1
 */
export const raisedBy = (
  envelope: ControlSchema.Envelope,
  raises: ReadonlyArray<ControlSchema.Envelope["budget"]>
): ControlSchema.Envelope => {
  const largest = (key: "tokens" | "usd" | "milliseconds"): number | undefined =>
    raises.reduce<number | undefined>(
      (ceiling, raised) =>
        ceiling === undefined || raised[key] === undefined ? ceiling : Math.max(ceiling, raised[key]),
      envelope.budget[key]
    )
  const tokens = largest("tokens")
  const usd = largest("usd")
  const milliseconds = largest("milliseconds")
  return {
    ...envelope,
    budget: {
      ...envelope.budget,
      ...(tokens === undefined ? {} : { tokens }),
      ...(usd === undefined ? {} : { usd }),
      ...(milliseconds === undefined ? {} : { milliseconds })
    }
  }
}
