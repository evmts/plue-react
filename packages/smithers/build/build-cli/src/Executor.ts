/**
 * Bounded-parallel execution of planned targets.
 *
 * Targets execute in dependency order with keep-going semantics by default: a
 * failure fails the run but skips only its dependent cone, every other target
 * still runs, and every result is collected. Fail-fast execution instead stops
 * at the first blocking failure and cancels the targets still running. Each
 * target's Flow runs through the same in-memory flows runtime the install
 * command uses, with the shared exec action implemented by `ExecLive`, the
 * generated-file actions implemented by `WriteFileLive` and `CheckFileLive`,
 * the documentation-parity action implemented by `CheckDocsLive`, the
 * file-group expansion implemented by `ExpandFilegroupLive`, and cacheable
 * green results stored in the workspace cache.
 *
 * @since 0.1.0
 */

import type { TargetStatus } from "@smthrs/targets/Execution"
import * as Target from "@smthrs/targets/Target"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Queue from "effect/Queue"
import * as SchemaIssue from "effect/SchemaIssue"
import type * as Scope from "effect/Scope"
import * as Os from "node:os"
import { performance } from "node:perf_hooks"
import * as NodeUtil from "node:util/types"
import type * as BenchReport from "./BenchReport.ts"
import { entryLimit, outputDepthLimit, outputMemberLimit } from "./Cache.ts"
import * as Diagnostic from "./Diagnostic.ts"
import { remainingChainDurations, selectOrdinaryIndex } from "./internal/ScheduleOrder.ts"
import { byCodeUnit } from "./internal/Text.ts"
import type * as Planner from "./Planner.ts"

/**
 * One target's reported execution outcome.
 *
 * `hit` answered from the cache, `ran` executed green, `failed` executed and
 * failed, `skipped` never ran because a dependency did not succeed, and
 * `cancelled` was interrupted or never started because a fail-fast run had
 * already stopped.
 *
 * @category models
 * @since 0.1.0
 * @slop
 */
export interface TargetReport {
  /** Explicit advisory failures retain status and only a digest of diagnostics. */
  readonly blocking?: boolean | undefined
  readonly failureDigest?: string | undefined
  readonly label: string
  readonly target: string
  readonly status: TargetStatus
  readonly durationMs: number
  readonly key: string
  readonly error?: string | undefined
  /** The dependency whose red outcome kept a `skipped` target from running. */
  readonly blockedBy?: string | undefined
  /**
   * Why this run could not store the green result of a target whose results
   * are reusable: an installed tree changed under it, for one. Absent when
   * the result was stored, and for a target whose rule or declaration reuses
   * no result; the summary counts those.
   */
  readonly notStored?: string | undefined
  /** SHA-256 of the first recognized Vitest failure path in the run that returned a failed verdict. */
  readonly failedTestKey?: string | undefined
  /** SHA-256 of the first recognized test path in a failed confined attempt before a passing fallback. */
  readonly discardedTestKey?: string | undefined
  /** Database and one-based case position in the discarded file, when reported by the storage matrix. */
  readonly discardedCase?: {
    readonly backend: "sqlite" | "postgres"
    /** Category and rounded case time only. The entire failed attempt has its own timer. */
    readonly reason?: "assertion" | "timeout" | "failure"
    readonly ms?: number
    readonly index: number
    readonly total: number
  } | undefined
  /** Longest reported Vitest file of at least one second on the final attempt. */
  readonly slowestTest?: { readonly key: string; readonly ms: number } | undefined
  /**
   * The programs this target's run started whose file asks for rights
   * (set-user-id, set-group-id, file capabilities) that its jail and its
   * recorder take away. Its verdict is then the one of a run with neither.
   */
  readonly rights?: ReadonlyArray<string> | undefined
  /**
   * Why a stored result of this target was not reused: the first thing its
   * run read that no longer holds what the run left there, such as
   * `src/a.ts changed`. Present for a target reused from what its run read
   * that had a stored result and ran again.
   */
  readonly notReused?: string | undefined
  /**
   * What the target's run spent its time on, part by part, where the run
   * timed any: making its machine (`machine`), putting back what earlier
   * steps left (`putBack`), holding stored records against the checkout
   * (`check`), waiting for a whole-tree permit after dispatch (`admission`),
   * the command (`step`), reading what the command read
   * (`reads`), keeping what it left (`keep`) and storing its record
   * (`store`). The rest of `durationMs` is in none of them.
   */
  readonly parts?: Parts | undefined
  /** Benchmark rows parsed from a `VitestBench` or `NodeBench` target's output. */
  readonly benchmarks?: ReadonlyArray<BenchReport.BenchmarkRow> | undefined
}

/**
 * Wall time by part, in milliseconds, and CPU time by part where the host's
 * processes can be read. The CPU time is the build's own and that of every
 * process it waited for; it is exact while one target runs at a time.
 *
 * @category models
 * @since 1.0.0
 */
export interface Parts {
  readonly ms: Readonly<Record<string, number>>
  readonly cpuMs?: Readonly<Record<string, number>> | undefined
}

/**
 * How many green results one execution did not store, for one reason.
 *
 * @category models
 * @since 1.0.0
 */
export interface NotStoredCount {
  readonly reason: string
  readonly count: number
}

/**
 * Counts the results an execution did not store, by reason: the most common
 * reason first, equal counts in reason order. `reasons` holds one entry for
 * each green result that was not stored.
 *
 * @category reporting
 * @since 1.0.0
 */
export const notStoredCounts = (reasons: Iterable<string>): ReadonlyArray<NotStoredCount> => {
  const counts = new Map<string, number>()
  for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1)
  return [...counts]
    .map(([reason, count]) => ({ reason, count }))
    .sort((left, right) => right.count - left.count || byCodeUnit(left.reason, right.reason))
}

/**
 * What recorded the files a run's observed steps read: `smthrs-observe`,
 * `strace`, or `none` when nothing on the host can record. `why` says why
 * when it is not `smthrs-observe` on a machine `smthrs-observe` is built for
 * (Linux on x86_64 and aarch64): `SMTHRS_OBSERVE_WITH=strace` asked for
 * strace, the installation holds no `smthrs-observe` for the machine, or
 * `smthrs-observe` refused to run, in the first line it printed. With
 * `none` it is the reason nothing records.
 *
 * @category models
 * @since 1.0.0
 */
export interface Recorder {
  readonly name: "smthrs-observe" | "strace" | "none"
  readonly why?: string | undefined
}

/**
 * Per-status result counts for one execution.
 *
 * `cancelled` is present only when a fail-fast run cancelled a target.
 *
 * @category models
 * @since 0.1.0
 * @slop
 */
export interface StatusCounts {
  readonly hit: number
  readonly ran: number
  readonly failed: number
  readonly skipped: number
  readonly cancelled?: number | undefined
}

/**
 * What one execution reports: every target's outcome in plan order plus the
 * verdict `ok`, false when any target failed.
 *
 * @category models
 * @since 0.1.0
 * @slop
 */
export interface Summary {
  /** Execution cache operations, measured before target-level evidence checks. */
  readonly peerCache?: {
    readonly unavailable: boolean
    readonly retries: number
    readonly localHits: number
    readonly remoteHits: number
    readonly published: number
    readonly misses: number
    readonly downloaded: number
    readonly uploaded: number
    readonly remoteMs: number
  } | undefined
  readonly verb: string
  readonly pattern: string
  readonly jobs: number
  readonly durationMs: number
  readonly counts: StatusCounts
  readonly ok: boolean
  readonly results: ReadonlyArray<TargetReport>
  /**
   * Green results this execution did not store, by reason: what a run found,
   * what a plan decided, or a rule whose results are not reused. Absent when
   * every green result was stored.
   */
  readonly notStored?: ReadonlyArray<NotStoredCount> | undefined
  /**
   * What the run itself spent outside its targets: the start of the program
   * up to its command (`start`), loading the workspace and deciding what to
   * run (`plan`), finding the targets answered without running (`answer`)
   * and removing the machines it made (`machinesRemoved`). `start` and
   * `plan` are present for the first run of a `smthrs` process.
   */
  readonly parts?: Parts | undefined
  /**
   * What recorded the files the run's observed steps read. Present when the
   * run had a step that asks to be observed and asked the host for a recorder.
   */
  readonly recorder?: Recorder | undefined
}

/**
 * Options accepted by {@link execute}.
 *
 * `jobs` bounds concurrent targets, must be a positive integer, and defaults
 * to the host parallelism.
 * `readCache` false bypasses cache reads while green results are still
 * written. `remoteCache` is resolved host state and never key material. `signal`
 * interrupts every running target. `reporter` receives every execution event;
 * without one, `log` receives one plain status line per settled target and
 * the end summary, and defaults to standard error.
 *
 * @category models
 * @since 0.1.0
 * @slop
 */
/**
 * Several verb plans over one pattern merged into a single execution set.
 *
 * @category models
 * @since 0.1.0
 * @slop
 */
export interface MergedPlan {
  readonly roots: ReadonlyArray<string>
  readonly targets: ReadonlyArray<Planner.PlannedTarget>
  readonly edges: ReadonlyArray<Planner.Edge>
  readonly warnings: ReadonlyArray<string>
}

/**
 * Merges verb plans into the closure of the selected per-label views.
 *
 * Equal-key duplicate views collapse. When lint and a writing verb disagree,
 * lint wins so CI checks drift without mutating it. Two different non-lint
 * views are ambiguous and fail instead of silently dropping one action. The
 * dependency closure and edges are rebuilt from the winning views; otherwise
 * a dependency that belonged only to a discarded build view would still run.
 *
 * @category planning
 * @since 0.1.0
 * @slop
 */
export const mergePlans = (plans: ReadonlyArray<Planner.Plan>): MergedPlan => {
  const roots: Array<string> = []
  const warnings: Array<string> = []
  const seenRoots = new Set<string>()
  const selectedTargets = new Map<
    string,
    { readonly target: Planner.PlannedTarget; readonly verb: Planner.Plan["verb"] }
  >()
  const seenWarnings = new Set<string>()
  for (const plan of plans) {
    for (const root of plan.roots) {
      if (seenRoots.has(root)) continue
      seenRoots.add(root)
      roots.push(root)
    }
    for (const target of plan.targets) {
      const selected = selectedTargets.get(target.label)
      if (selected === undefined) {
        selectedTargets.set(target.label, { target, verb: plan.verb })
        continue
      }
      if (selected.target.keyPreview === target.keyPreview) continue
      if (plan.verb === "lint" && selected.verb !== "lint") {
        selectedTargets.set(target.label, { target, verb: plan.verb })
        continue
      }
      if (selected.verb === "lint" && plan.verb !== "lint") continue
      throw new Error(
        `cannot merge ${selected.verb} and ${plan.verb} plans: ${target.label} has incompatible execution views`
      )
    }
    for (const warning of plan.warnings) {
      if (seenWarnings.has(warning)) continue
      seenWarnings.add(warning)
      warnings.push(warning)
    }
  }
  const targets: Array<Planner.PlannedTarget> = []
  const edges: Array<Planner.Edge> = []
  const complete = new Set<string>()
  const visiting = new Set<string>()
  const visit = (label: string): void => {
    if (complete.has(label)) return
    if (visiting.has(label)) throw new Error(`merged dependency cycle reaches ${label}`)
    const selected = selectedTargets.get(label)
    if (selected === undefined) throw new Error(`merged plan depends on missing target ${label}`)
    visiting.add(label)
    for (const dependency of selected.target.dependencies) {
      visit(dependency)
      edges.push({ from: dependency, to: label })
    }
    visiting.delete(label)
    complete.add(label)
    targets.push(selected.target)
  }
  for (const root of roots) visit(root)
  return { roots, targets, edges, warnings }
}

/**
 * Resolves the concurrency bound one execution runs under.
 *
 * The CLI validates its own flag, so this guards the programmatic call. A
 * non-integer bound is rejected instead of clamped: `NaN` silently scheduled
 * zero targets and reported a green summary for a run that never happened.
 *
 * @category execution
 * @since 0.1.0
 * @slop
 */
export const resolveJobs = (jobs?: number | undefined): number => {
  if (jobs === undefined) return Math.max(1, Os.availableParallelism())
  if (!Number.isInteger(jobs) || jobs < 1) {
    throw new TypeError(
      `jobs must be a positive integer, received ${typeof jobs === "number" ? String(jobs) : typeof jobs}`
    )
  }
  return jobs
}

type ValidatedWorkList =
  | { readonly ok: false; readonly reason: string }
  | {
    readonly ok: true
    readonly order: ReadonlyArray<string>
    readonly dependents: ReadonlyMap<string, ReadonlyArray<string>>
  }

/**
 * Validates a work list before anything is dispatched, returning its
 * topological order and dependency-to-dependents adjacency map when valid.
 *
 * Every one of these was previously either accepted silently or discovered
 * only by the scheduler running out of ready work. A duplicate label makes two
 * targets share one completion slot, so one of them is dropped and the other's
 * dependents are released early. An unknown dependency used to be filtered out,
 * which released a dependent whose dependency was never in the graph. A
 * self-dependency and a cycle are both unsatisfiable and used to be reported
 * only after every acyclic target had already executed. Reporting them here
 * means an unschedulable graph never runs half of itself first.
 *
 * Diagnostics are deterministic: offenders are listed in code-unit order.
 */
const validateWorkList = (targets: ReadonlyArray<Planner.PlannedTarget>): ValidatedWorkList => {
  const labels = new Set<string>()
  const duplicates = new Set<string>()
  for (const target of targets) {
    if (labels.has(target.label)) duplicates.add(target.label)
    labels.add(target.label)
  }
  if (duplicates.size > 0) {
    return { ok: false, reason: `the work list names ${[...duplicates].sort(byCodeUnit).join(", ")} more than once` }
  }
  for (const target of targets) {
    const seen = new Set<string>()
    for (const dependency of target.dependencies) {
      if (dependency === target.label) return { ok: false, reason: `${target.label} depends on itself` }
      if (seen.has(dependency)) {
        return { ok: false, reason: `${target.label} lists the dependency ${dependency} more than once` }
      }
      seen.add(dependency)
      if (!labels.has(dependency)) {
        return { ok: false, reason: `${target.label} depends on ${dependency}, which is not in the work list` }
      }
    }
  }
  // Kahn's algorithm over the validated graph. Whatever it cannot reach lies on
  // or below a cycle.
  const remaining = new Map(targets.map((target) => [target.label, target.dependencies.length]))
  const dependents = new Map<string, Array<string>>()
  for (const target of targets) {
    for (const dependency of target.dependencies) {
      const entry = dependents.get(dependency)
      if (entry === undefined) dependents.set(dependency, [target.label])
      else entry.push(target.label)
    }
  }
  const queue = targets.filter((target) => target.dependencies.length === 0).map((target) => target.label)
  let settled = 0
  for (let index = 0; index < queue.length; index += 1) {
    settled += 1
    for (const dependent of dependents.get(queue[index]!) ?? []) {
      const left = remaining.get(dependent)! - 1
      remaining.set(dependent, left)
      if (left === 0) queue.push(dependent)
    }
  }
  if (settled !== targets.length) {
    const stalled = targets
      .filter((target) => remaining.get(target.label)! > 0)
      .map((target) => target.label)
      .sort(byCodeUnit)
    return {
      ok: false,
      reason: `${targets.length - settled} of ${targets.length} targets never became ready ` +
        `(dependency graph is not satisfiable): ${stalled.join(", ")}`
    }
  }
  return { ok: true, order: queue, dependents }
}

/**
 * Options accepted by {@link scheduleEffect}.
 *
 * `priority` ranks runnable ordinary targets explicitly (higher numbers start
 * first; omitted labels and non-finite scores default to `0`). `durations`
 * maps target labels to expected execution durations in milliseconds; runnable
 * ordinary targets that tie on `priority` are ordered by longest
 * remaining-duration dependency chain (own duration plus the longest chain
 * among dependents), with stable ready-queue order breaking any remaining tie.
 * Non-finite or non-positive durations contribute `0`, and when no target in
 * the work list has finite positive timing data the default ready-queue order
 * is kept unchanged. Dependencies and exclusive barriers always remain
 * authoritative.
 *
 * `stop` is read after each target settles. Once it returns true, nothing
 * new is dispatched, every target still running is interrupted and awaited,
 * and the schedule resolves with the rest never started: Bazel's behavior
 * without `--keep_going`.
 *
 * @category models
 * @since 1.0.0
 */
export interface ScheduleOptions {
  /**
   * Extra targets that must run alone, for example checks that snapshot
   * the workspace. These add to the barriers declared by the targets.
   * A label outside this work list has no effect on selection.
   */
  readonly exclusiveLabels?: ReadonlySet<string> | undefined
  readonly priority?: ReadonlyMap<string, number> | undefined
  readonly durations?: ReadonlyMap<string, number> | undefined
  readonly stop?: (() => boolean) | undefined
}

const scheduleDeferSymbol: unique symbol = Symbol.for("smithers-build/Executor/defer") as never

/**
 * Bounded deferral returned by a scheduled worker so {@link scheduleEffect}
 * releases its job slot for independent ready work and re-dispatches the
 * target after `retryAfterMs`.
 *
 * @category models
 * @since 1.0.0
 */
export interface ScheduleDefer {
  readonly [scheduleDeferSymbol]: true
  readonly _tag: "defer"
  readonly retryAfterMs: number
}

/**
 * Creates a {@link ScheduleDefer} decision for {@link scheduleEffect}.
 *
 * @category execution
 * @since 1.0.0
 */
export const defer = (retryAfterMs: number): ScheduleDefer => ({
  [scheduleDeferSymbol]: true,
  _tag: "defer",
  retryAfterMs
})

const isScheduleDefer = (value: unknown): value is ScheduleDefer =>
  typeof value === "object" && value !== null && scheduleDeferSymbol in value &&
  (value as { readonly _tag?: unknown })._tag === "defer"

/**
 * What one scheduled target invocation may return to {@link scheduleEffect}.
 *
 * @category models
 * @since 1.0.0
 */
export type ScheduleDecision = void | ScheduleDefer

type ScheduleEvent<E> =
  | { readonly _tag: "done"; readonly label: string; readonly exit: Exit.Exit<unknown, E> }
  | { readonly _tag: "wake" }

/**
 * Runs a dependency frontier with scoped workers, optionally ordering runnable
 * ordinary targets by explicit priority and longest remaining-duration
 * dependency chain. Each worker releases its resources before its completion
 * can make a dependent ready.
 * @category execution
 * @since 1.0.0
 */
export const scheduleEffect = <E, R>(
  targets: ReadonlyArray<Planner.PlannedTarget>,
  jobs: number,
  runOne: (label: string) => Effect.Effect<unknown, E, R>,
  signal?: AbortSignal | undefined,
  options?: ScheduleOptions | undefined
): Effect.Effect<void, Error, Exclude<R, Scope.Scope>> =>
  Effect.scoped(Effect.gen(function*() {
    if (!Number.isInteger(jobs) || jobs < 1) {
      return yield* Effect.fail(
        new TypeError(
          `jobs must be a positive integer, received ${typeof jobs === "number" ? String(jobs) : typeof jobs}`
        )
      )
    }
    const validated = validateWorkList(targets)
    if (!validated.ok) return yield* Effect.fail(new Error(`scheduler refused the work list: ${validated.reason}`))
    const exclusiveLabels = new Set(
      targets.filter((target) =>
        Target.requiresExclusiveExecution(target.attrs) || options?.exclusiveLabels?.has(target.label)
      ).map((target) => target.label)
    )
    const remaining = new Map<string, number>()
    const ready: Array<string> = []
    for (const target of targets) {
      remaining.set(target.label, target.dependencies.length)
      if (target.dependencies.length === 0) ready.push(target.label)
    }
    const priority = options?.priority
    const remainingChain = remainingChainDurations(validated.order, validated.dependents, options?.durations)
    const events = yield* Queue.make<ScheduleEvent<E>>()
    const running = new Map<string, Fiber.Fiber<unknown, unknown>>()
    const deferred = new Map<string, number>()
    let earliestWakeAt = Number.POSITIVE_INFINITY
    const promoteDueDeferred = (now: number): void => {
      if (now < earliestWakeAt) return
      let nextEarliest = Number.POSITIVE_INFINITY
      for (const [label, wakeAt] of deferred) {
        if (wakeAt <= now) {
          deferred.delete(label)
          ready.push(label)
        } else if (wakeAt < nextEarliest) {
          nextEarliest = wakeAt
        }
      }
      earliestWakeAt = nextEarliest
    }
    let active = 0
    let exclusiveActive = false
    let settled = 0
    let failure: Error | undefined
    while (true) {
      if (signal?.aborted) failure ??= Diagnostic.error(signal.reason, "execution aborted")
      while (failure === undefined && !exclusiveActive && active < jobs) {
        // Rejoin ready work only after the requested delay. Other work can use the slot immediately.
        if (deferred.size > 0) promoteDueDeferred(performance.now())
        if (ready.length === 0) break
        // Only reorder runnable, ordinary targets. Dependencies and exclusive barriers remain authoritative.
        const ordinary = selectOrdinaryIndex(ready, exclusiveLabels, priority, remainingChain)
        if (ordinary < 0 && active > 0) break
        const label = ready.splice(ordinary < 0 ? 0 : ordinary, 1)[0]!
        exclusiveActive = exclusiveLabels.has(label)
        active += 1
        const fiber = yield* Effect.scoped(Effect.suspend(() => runOne(label))).pipe(
          Effect.exit,
          Effect.flatMap((exit) => Queue.offer(events, { _tag: "done", label, exit })),
          Effect.forkScoped({ startImmediately: true })
        )
        running.set(label, fiber)
        if (signal?.aborted) failure ??= Diagnostic.error(signal.reason, "execution aborted")
      }
      if (active === 0) {
        if (failure !== undefined) return yield* Effect.fail(failure)
        if (deferred.size === 0) {
          if (settled !== targets.length) {
            return yield* Effect.fail(
              new Error(`scheduler stalled after dispatching ${settled} of ${targets.length} targets`)
            )
          }
          return
        }
      }
      // If all slots are taken, only a completion can dispatch more work. An overdue
      // timer would otherwise wake the scheduler in a tight loop until a slot opens.
      const nextWakeAt = failure === undefined && deferred.size > 0 && active < jobs && !exclusiveActive
        ? earliestWakeAt
        : undefined
      const event = nextWakeAt === undefined
        ? yield* Queue.take(events)
        : yield* Effect.suspend(() => {
          if (signal?.aborted) return Effect.succeed<ScheduleEvent<E>>({ _tag: "wake" })
          const wake = (): void => {
            Queue.offerUnsafe(events, { _tag: "wake" })
          }
          const remainingMs = nextWakeAt - performance.now()
          // Add 1ms cushion when positive so libuv's 1ms coarse timer does not
          // fire sub-millisecond early relative to `performance.now()` and spin
          // an extra wake iteration.
          const delay = remainingMs <= 0 ? 0 : Math.ceil(remainingMs) + 1
          // Keep the wake timer ref'd: when `active === 0 && deferred.size > 0`,
          // this timer is the only handle keeping a standalone CLI process alive
          // until the next deferred target retries. `Effect.ensuring` always clears it.
          const timer = setTimeout(wake, delay)
          const listeningAbort = signal !== undefined
          if (listeningAbort) signal.addEventListener("abort", wake, { once: true })
          return Queue.take(events).pipe(
            Effect.ensuring(Effect.sync(() => {
              clearTimeout(timer)
              if (listeningAbort) signal.removeEventListener("abort", wake)
            }))
          )
        })
      if (event._tag === "wake") {
        if (signal?.aborted) failure ??= Diagnostic.error(signal.reason, "execution aborted")
        continue
      }
      const { label, exit } = event
      if (signal?.aborted) failure ??= Diagnostic.error(signal.reason, "execution aborted")
      running.delete(label)
      active -= 1
      if (exclusiveLabels.has(label)) exclusiveActive = false
      if (Exit.isFailure(exit)) {
        failure ??= Diagnostic.error(Cause.squash(exit.cause), "scheduled target rejected")
      } else if (isScheduleDefer(exit.value)) {
        // Never due at once: a worker that keeps deferring with no delay would otherwise spin
        // the dispatch loop without letting other ready work or a timer in.
        const delay = Number.isFinite(exit.value.retryAfterMs) && exit.value.retryAfterMs >= 1
          ? exit.value.retryAfterMs
          : 1
        const wakeAt = performance.now() + delay
        deferred.set(label, wakeAt)
        if (wakeAt < earliestWakeAt) earliestWakeAt = wakeAt
      } else {
        settled += 1
        for (const dependent of validated.dependents.get(label) ?? []) {
          const left = remaining.get(dependent)! - 1
          remaining.set(dependent, left)
          if (left === 0) ready.push(dependent)
        }
        if (failure === undefined && options?.stop?.() === true) {
          // Interrupting a target releases its scope, which kills its process
          // groups; awaiting the fibers keeps that cleanup ahead of the return.
          yield* Fiber.interruptAll([...running.values()])
          return
        }
      }
    }
  }))

/**
 * Drains a dependency-ordered work list with at most `jobs` in flight.
 *
 * Targets with `exclusive: true` or `exclusive: "execution"` run alone. Ready ordinary work drains
 * first, then each ready exclusive target gets its own window. Dependencies
 * still run first, including exclusive prerequisites of ordinary targets.
 *
 * The work list and the concurrency bound are validated before anything is
 * dispatched, and an invalid one rejects without running a target. See
 * {@link validateWorkList}: a duplicate label, a duplicate or unknown or
 * self-referential dependency edge, and any cycle are all refused up front.
 * `jobs` must be a positive integer, because a fractional or non-finite bound
 * made the dispatch loop's `active < jobs` comparison false forever and
 * resolved a summary for a run that never happened.
 *
 * `runOne` reports an ordinary target failure itself and still resolves, which
 * is what keeps the run going. A rejection, or a synchronous throw, is
 * therefore an internal fault: no further target is dispatched, the targets
 * already in flight are awaited so nothing keeps mutating the workspace or the
 * cache after the caller has resumed, and the first rejection is the one
 * reported.
 *
 * Once `signal` aborts, no new target is dispatched. Targets already in flight
 * are still drained before the abort is reported, so they cannot keep mutating
 * the workspace after the caller regains control.
 *
 * The scheduler therefore always settles: it resolves only after dispatching
 * every target, and rejects in every other case.
 *
 * @category execution
 * @since 0.1.0
 * @slop
 */
export const schedule = (
  targets: ReadonlyArray<Planner.PlannedTarget>,
  jobs: number,
  runOne: (label: string) => Promise<void>,
  signal?: AbortSignal | undefined
): Promise<void> =>
  Effect.runPromise(scheduleEffect(
    targets,
    jobs,
    // Legacy Promise callers own cancellation of their work; always join it.
    (label) => Effect.tryPromise({ try: () => runOne(label), catch: (cause) => cause }).pipe(Effect.uninterruptible),
    signal
  ))

/** Effect's own rendering of a schema issue tree, built once. */
const formatSchemaIssue = SchemaIssue.makeFormatterDefault()

/**
 * Whether the failure renderer walks this object, or leaves it to
 * {@link Diagnostic.describe}.
 *
 * Exactly the values {@link cloneJson} accepts at the top level: a plain
 * object or a plain array. Everything else — an `Error`, a class instance, a
 * `Map` — renders better as its message than as the handful of own properties
 * a walk would find, and that is the rendering `Diagnostic.describe` gives.
 */
const rendersAsJson = (value: object): boolean => {
  if (NodeUtil.isProxy(value)) return false
  const prototype = Object.getPrototypeOf(value)
  if (Array.isArray(value)) return prototype === Array.prototype
  return prototype === Object.prototype || prototype === null
}

/**
 * Walks a failure value into JSON that one diagnostic message carries whole.
 *
 * The walk budgets bytes, and JSON escaping then inflates them: a stream tail
 * of newlines doubles, and one of control characters sextuples. Rendering
 * once and letting {@link Diagnostic.message} cut the overflow would drop the
 * very markers that say what was cut, so an over-long render is walked again
 * under a budget scaled by its own overshoot. The bound is a backstop, not the
 * truncation.
 */
const renderFailureJson = (value: object): string | undefined => {
  let limit = Diagnostic.maximumMessageCodeUnits
  let encoded = JSON.stringify(cloneJson(value, new Set(), lossyBudget(limit), "failure", 0))
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (encoded === undefined || encoded.length <= Diagnostic.maximumMessageCodeUnits) return encoded
    limit = Math.floor(limit * Diagnostic.maximumMessageCodeUnits / encoded.length) - 64
    encoded = JSON.stringify(cloneJson(value, new Set(), lossyBudget(limit), "failure", 0))
  }
  return encoded
}

/**
 * Renders a failure value compactly for a status line.
 *
 * The walk is lossy and total: a member JSON cannot carry is replaced by a
 * marker naming what it was, and a value larger than one diagnostic may hold
 * is truncated where it overruns. Refusing instead — which is what the cache
 * encoder does, and what this shared with it — cost an operator the whole
 * reason: a unit-test target's failure carrying a 64 KiB stderr tail and a
 * 64 KiB stdout tail overran the byte budget, the clone threw, and the CI log
 * read `<label>  failed  86.1s  target failed` and nothing else.
 *
 * Members are rendered in sorted key order. An argument vector gets its own
 * smaller budget so a large file list cannot hide the exit code and output.
 *
 * @category diagnostics
 * @since 0.1.0
 */
export const describeFailure = (value: unknown): string => {
  if (typeof value === "object" && value !== null && !NodeUtil.isProxy(value)) {
    // A schema refusal reaches here as the bare issue tree as often as it
    // reaches here wrapped in a SchemaError, and the tree carries no `message`
    // of any kind. Effect's own formatter is what turns it back into the
    // sentence naming the path and the expectation.
    try {
      if (SchemaIssue.isIssue(value)) return Diagnostic.message(formatSchemaIssue(value), "target failed")
    } catch {
      // Fall through to the generic renderings.
    }
  }
  if (typeof value === "object" && value !== null && rendersAsJson(value)) {
    try {
      const encoded = renderFailureJson(value)
      if (encoded !== undefined && encoded !== "{}" && encoded !== "[]") {
        return Diagnostic.message(encoded, "target failed")
      }
    } catch {
      // Total by construction; kept so a future member type that escapes the
      // walk degrades to the generic rendering instead of losing the failure.
    }
  }
  // Every Error reaches this line: `rendersAsJson` above admits only a plain
  // prototype. `Diagnostic.describe` is what makes the reason survive that,
  // including for the Effect errors whose message is a prototype accessor.
  return Diagnostic.describe(value, "target failed")
}

/**
 * Encodes a flow result as a value that survives the JSON cache unchanged, or
 * explains why it cannot.
 *
 * The previous implementation ran `JSON.parse(JSON.stringify(value))` in a
 * `try` and cached `null` when it threw, so a result holding a cycle or a
 * bigint was stored as the JSON value `null` and every later run answered that
 * action with it. Even without a throw the round trip is lossy: `NaN` and
 * `Infinity` become `null`, an undefined object member disappears, a `Date`
 * becomes a string, and a `Map` becomes `{}`.
 *
 * Only the supported JSON domain is stored: null, booleans, finite numbers,
 * strings, plain-prototype objects, and dense arrays of the same. Anything else
 * leaves the target green and skips publication with a diagnostic, because a
 * result that cannot be recorded faithfully is not a result worth replaying.
 *
 * A top-level `undefined` is the one accepted non-JSON value: it is what a target
 * whose success schema is `Void` returns. An explicit tagged envelope records
 * it without confusing it with `null`. A nested `undefined` is refused,
 * because there `null`, an absent member, and `undefined` are distinct values.
 *
 * @category execution
 * @since 0.1.0
 */
const cacheUndefinedTag = "smithers-build/cache-output/undefined-v1"
const cacheValueTag = "smithers-build/cache-output/value-v1"
// The envelope holds the value one level down, beside its `_tag`, so the
// value gets one level and one member less than the store accepts.
const maximumCacheOutputDepth = outputDepthLimit - 1
const maximumCacheOutputMembers = outputMemberLimit - 1

/**
 * What one walk of a value may spend, and whether overspending refuses.
 *
 * `limit` is the ceiling for `bytes`: the cache stores a whole entry, a
 * diagnostic only what one message shows. `lossy` distinguishes the two
 * callers — the cache encoder must refuse anything JSON would change, while
 * the failure renderer exists to name a failure and so renders a marker and
 * keeps going. `exhausted` records that a lossy walk has spent its budget, so
 * the containing object stops and says how many members it dropped.
 */
interface OutputBudget {
  bytes: number
  members: number
  readonly limit: number
  readonly lossy: boolean
  exhausted: boolean
}

const cacheBudget = (): OutputBudget => ({
  bytes: 0,
  members: 0,
  limit: entryLimit,
  lossy: false,
  exhausted: false
})

/**
 * The budget one rendered failure walks under.
 *
 * It starts at what {@link Diagnostic.message} keeps, because rendering more
 * than that only builds a string the bound then throws away.
 */
const lossyBudget = (limit: number): OutputBudget => ({
  bytes: 0,
  members: 0,
  limit,
  lossy: true,
  exhausted: false
})

const spendOutputBudget = (budget: OutputBudget, bytes: number, path: string): void => {
  budget.bytes += bytes
  budget.members += 1
  const overBytes = budget.bytes > budget.limit
  const overMembers = budget.members > maximumCacheOutputMembers
  if (!overBytes && !overMembers) return
  if (budget.lossy) {
    budget.exhausted = true
    return
  }
  if (overBytes) throw new Error(`${path} exceeds the ${budget.limit}-byte cache output limit`)
  throw new Error(`${path} exceeds the ${maximumCacheOutputMembers}-member cache output limit`)
}

/**
 * Refuses one member, or renders it as a marker naming what it was.
 *
 * The cache path must refuse: storing `<undefined>` where a value stood would
 * replay a lie. The failure path must not: the member it refused was often the
 * whole reason the target failed.
 */
const refuseMember = (budget: OutputBudget, path: string, reason: string, rendered: string): string => {
  if (!budget.lossy) throw new Error(`${path} ${reason}`)
  spendOutputBudget(budget, rendered.length + 2, path)
  return rendered
}

/** Names a function without reading a `name` any caller could have made an accessor. */
const functionMarker = (member: object): string => {
  if (NodeUtil.isProxy(member)) return "<function proxy>"
  const descriptor = Object.getOwnPropertyDescriptor(member, "name")
  const name = descriptor !== undefined && "value" in descriptor && typeof descriptor.value === "string"
    ? descriptor.value
    : ""
  return name === "" ? "<function>" : `<function ${name}>`
}

/**
 * Keeps both ends of one string that still fits, and says how much it cut.
 *
 * The member that overruns a failure budget is almost always the largest one,
 * which is the captured output of whatever failed. Replacing the whole of it
 * with a marker would drop the evidence. Keeping only its prefix also loses
 * a test runner's final failure list, since Exec already retained a stream
 * tail. The middle is omitted so both the context and summary survive.
 */
const truncateToBudget = (member: string, budget: OutputBudget): string => {
  const total = Buffer.byteLength(member, "utf8")
  const note = (cut: number): string => `...<${cut} more bytes truncated>`
  const room = Math.max(0, budget.limit - budget.bytes - 2 - note(total).length)
  let keep = Math.min(Math.floor(member.length / 2), Math.floor(room / 2))
  let head: string
  let tail: string
  let bytes: number
  do {
    // Never introduce a lone surrogate when a cut crosses a code point.
    head = member.slice(0, keep).replace(/[\ud800-\udbff]$/, "")
    tail = member.slice(member.length - keep).replace(/^[\udc00-\udfff]/, "")
    bytes = Buffer.byteLength(head, "utf8") + Buffer.byteLength(tail, "utf8")
    keep = Math.floor(keep / 2)
  } while (bytes > room)
  budget.bytes = budget.limit
  budget.members += 1
  budget.exhausted = true
  return `${head}${note(total - bytes)}${tail}`
}

/**
 * Clones exactly the JSON value the cache will serialize, without invoking
 * user code, or — under a lossy budget — the closest total rendering of it.
 */
const cloneJson = (
  member: unknown,
  seen: Set<object>,
  budget: OutputBudget,
  path: string,
  depth: number
): unknown => {
  if (depth > maximumCacheOutputDepth) {
    return refuseMember(
      budget,
      path,
      `exceeds the maximum cache output depth of ${maximumCacheOutputDepth}`,
      "<depth limit>"
    )
  }
  if (member === null) {
    spendOutputBudget(budget, 4, path)
    return null
  }
  switch (typeof member) {
    case "boolean":
      spendOutputBudget(budget, member ? 4 : 5, path)
      return member
    case "string": {
      const bytes = Buffer.byteLength(member, "utf8") + 2
      if (!budget.lossy || budget.bytes + bytes <= budget.limit) {
        spendOutputBudget(budget, bytes, path)
        return member
      }
      return truncateToBudget(member, budget)
    }
    case "number":
      if (!Number.isFinite(member)) {
        return refuseMember(budget, path, `is the non-finite number ${String(member)}`, `<${String(member)}>`)
      }
      if (Object.is(member, -0)) {
        return refuseMember(budget, path, "is negative zero, which JSON would change to zero", "<-0>")
      }
      spendOutputBudget(budget, String(member).length, path)
      return member
    case "undefined":
      return refuseMember(
        budget,
        path,
        "is undefined, which JSON cannot distinguish from an absent member",
        "<undefined>"
      )
    case "bigint":
      return refuseMember(budget, path, "is a bigint", `<bigint ${String(member)}>`)
    case "symbol":
      return refuseMember(budget, path, "is a symbol", `<${String(member)}>`)
    case "function":
      return refuseMember(budget, path, "is a function", functionMarker(member))
    case "object":
      break
  }
  const object = member
  if (NodeUtil.isProxy(object)) return refuseMember(budget, path, "is a Proxy", "<proxy>")
  if (seen.has(object)) return refuseMember(budget, path, "closes a reference cycle", "<circular>")
  const prototype = Object.getPrototypeOf(object)
  seen.add(object)
  try {
    if (Array.isArray(object)) {
      if (prototype !== Array.prototype && !budget.lossy) throw new Error(`${path} is an array subclass instance`)
      const names = Object.getOwnPropertyNames(object)
      if (
        !budget.lossy && (
          names.length !== object.length + 1 ||
          names.at(-1) !== "length" ||
          Object.getOwnPropertySymbols(object).length > 0
        )
      ) {
        throw new Error(`${path} is a sparse array or carries extra own properties`)
      }
      spendOutputBudget(budget, 2, path)
      const encoded: Array<unknown> = []
      for (let index = 0; index < object.length; index += 1) {
        const childPath = `${path}[${index}]`
        const descriptor = Object.getOwnPropertyDescriptor(object, String(index))
        if (
          descriptor === undefined ||
          !("value" in descriptor) ||
          descriptor.enumerable !== true
        ) {
          if (!budget.lossy) throw new Error(`${childPath} is an accessor or non-enumerable property`)
        }
        if (descriptor === undefined) {
          // A hole reads as JSON's `null`, exactly as `JSON.stringify` renders
          // it, and spends what that `null` costs: an unspent hole let a sparse
          // array of 2 ** 32 - 1 slots walk every one of them.
          spendOutputBudget(budget, 4, childPath)
          encoded.push(null)
        } else if ("value" in descriptor) {
          encoded.push(cloneJson(descriptor.value, seen, budget, childPath, depth + 1))
        } else {
          encoded.push(refuseMember(budget, childPath, "is an accessor", "<accessor>"))
        }
        if (budget.exhausted) {
          const dropped = object.length - index - 1
          if (dropped > 0) encoded.push(`<${dropped} more items omitted>`)
          break
        }
      }
      return encoded
    }
    if (prototype !== Object.prototype && prototype !== null && !budget.lossy) {
      throw new Error(`${path} is an object whose prototype is not a plain object`)
    }
    if (Object.getOwnPropertySymbols(object).length > 0 && !budget.lossy) {
      throw new Error(`${path} carries symbol-keyed own properties`)
    }
    spendOutputBudget(budget, 2, path)
    const encoded = Object.create(null) as Record<string, unknown>
    const keys = Object.getOwnPropertyNames(object).sort()
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index]!
      const childPath = `${path}.${key}`
      // Own names come from this same non-proxy object and nothing between
      // here and there runs user code, so every name still has a descriptor.
      const descriptor = Object.getOwnPropertyDescriptor(object, key)!
      if (!("value" in descriptor) || descriptor.enumerable !== true) {
        // A lossy walk keeps a non-enumerable data property — that is where a
        // native Error holds its message — and names an accessor rather than
        // invoking one while a failure is being reported.
        if (!budget.lossy) throw new Error(`${childPath} is an accessor or non-enumerable property`)
      }
      spendOutputBudget(budget, Buffer.byteLength(key, "utf8") + 3, childPath)
      if (
        budget.lossy && key === "argv" && "value" in descriptor &&
        !NodeUtil.isProxy(descriptor.value) && Array.isArray(descriptor.value)
      ) {
        const argumentsBudget = lossyBudget(Math.max(0, Math.floor((budget.limit - budget.bytes) / 4)))
        encoded[key] = cloneJson(descriptor.value, seen, argumentsBudget, childPath, depth + 1)
        budget.bytes += argumentsBudget.bytes
        budget.members += argumentsBudget.members
        spendOutputBudget(budget, 0, childPath)
      } else {
        encoded[key] = "value" in descriptor
          ? cloneJson(descriptor.value, seen, budget, childPath, depth + 1)
          : "<accessor>"
      }
      if (budget.exhausted) {
        const dropped = keys.length - index - 1
        if (dropped > 0) encoded["<truncated>"] = `${dropped} more members omitted`
        break
      }
    }
    return encoded
  } finally {
    seen.delete(object)
  }
}

/**
 * Encodes one schema-level wire value in an unambiguous cache envelope.
 *
 * @category caching
 * @since 0.1.0
 * @slop
 */
export const encodeCacheOutput = (
  value: unknown
): { readonly output: unknown } | { readonly reason: string } => {
  if (value === undefined) return { output: { _tag: cacheUndefinedTag } }
  try {
    return {
      output: {
        _tag: cacheValueTag,
        value: cloneJson(value, new Set(), cacheBudget(), "result", 0)
      }
    }
  } catch (cause) {
    return { reason: describeFailure(cause) }
  }
}

/**
 * Decodes and revalidates the cache envelope without trusting its object shape.
 *
 * @category caching
 * @since 0.1.0
 * @slop
 */
export const decodeCacheOutput = (
  output: unknown
): { readonly value: unknown } | { readonly reason: string } => {
  try {
    if (typeof output !== "object" || output === null || NodeUtil.isProxy(output)) {
      throw new Error("cached output is not a plain envelope")
    }
    if (Object.getPrototypeOf(output) !== Object.prototype || Object.getOwnPropertySymbols(output).length > 0) {
      throw new Error("cached output is not a plain envelope")
    }
    const names = Object.getOwnPropertyNames(output).sort()
    const tagDescriptor = Object.getOwnPropertyDescriptor(output, "_tag")
    if (
      tagDescriptor === undefined ||
      !("value" in tagDescriptor) ||
      tagDescriptor.enumerable !== true ||
      typeof tagDescriptor.value !== "string"
    ) {
      throw new Error("cached output has no data tag")
    }
    if (tagDescriptor.value === cacheUndefinedTag) {
      if (names.length !== 1 || names[0] !== "_tag") throw new Error("cached undefined output has extra fields")
      return { value: undefined }
    }
    if (tagDescriptor.value !== cacheValueTag || names.length !== 2 || names[0] !== "_tag" || names[1] !== "value") {
      throw new Error("cached output has an unknown or malformed envelope")
    }
    const valueDescriptor = Object.getOwnPropertyDescriptor(output, "value")
    if (valueDescriptor === undefined || !("value" in valueDescriptor) || valueDescriptor.enumerable !== true) {
      throw new Error("cached output value is not a data property")
    }
    return {
      value: cloneJson(valueDescriptor.value, new Set(), cacheBudget(), "cached result", 0)
    }
  } catch (cause) {
    return { reason: describeFailure(cause) }
  }
}
