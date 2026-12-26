/**
 * What an edited plan means for a run that already did some of the work.
 *
 * The planner walks the new plan with the package's own interpreter, over the
 * results the run recorded, and executes nothing. A step that is the same
 * effect as a recorded one settles from the record. A step that will run
 * settles with an unknown, and the walk carries on to whatever does not need
 * to know it. So a conflict ten steps after the edit is found before the run
 * moves, while nothing has happened yet.
 */

import { Action, Flow, FlowRuntime, Graph, Interpreter, StepIdentity } from "@smthrs/flow"
import { Node, Planned } from "@smthrs/plan"
import type * as Cause from "effect/Cause"
import type * as EffectDigest from "effect/crypto/Digest"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Scheduler from "effect/Scheduler"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as History from "./History.ts"

/**
 * An author's answer about an effect the new plan leaves unexplained, by
 * action tag: `keep` takes the recorded effect as the new step's, `run` lets
 * the new step run although one was recorded, and `drop` abandons it.
 */
export type Decision = "keep" | "run" | "drop"

/** A race's recorded decision, read as the plan that asks for it declares it. */
export const decisionOf = (
  deferred: { readonly name: string; readonly exitSchema: Schema.Top },
  joins: ReadonlyMap<string, unknown>
): Option.Option<Exit.Exit<any, any>> =>
  joins.has(deferred.name)
    ? Schema.decodeUnknownOption(Schema.toCodecJson(deferred.exitSchema) as never)(joins.get(deferred.name)) as never
    : Option.none()

/** What hashing an identity needs. */
export type Crypto = EffectDigest.Digest | SecureRandom.SecureRandom

export interface Policy {
  /** Orders builds. A run only ever moves to a higher release, so raise it to roll back too. */
  readonly release: number
  readonly decide?: Readonly<Record<string, Decision>> | undefined
}

export interface Hold {
  readonly code:
    /** The step's input changed and it already had an effect that cannot be undone. */
    | "would_repeat"
    /** An effect was started, never settled, and the new plan does not resume it as it was. */
    | "in_doubt"
    /** The recorded result no longer decodes, and the step cannot be run again. */
    | "unreadable_result"
    /** A race moved, so its recorded decision names another plan's members. */
    | "join_moved"
    /** The run is on a release at least as new as this build. */
    | "stale_release"
    /** The run was never journaled by `Upgrade`, so its inputs are unknown. */
    | "no_history"
  readonly action: string
  readonly node: string
  readonly message: string
}

/** One step of the new plan. */
export interface StepPlan {
  readonly node: string
  readonly action: string
  readonly tier: History.Tier
  /** `kept` is served from its record, `resumes` continues an open one, `later` depends on a step that runs. */
  readonly outcome: "kept" | "resumes" | "runs" | "later"
  readonly why: string
}

export interface Report {
  readonly runId: string
  readonly digest: string
  readonly steps: ReadonlyArray<StepPlan>
  readonly holds: ReadonlyArray<Hold>
  /** Steps that repeat an effect or not depending on what a step before them returns. */
  readonly mayHold: ReadonlyArray<Hold>
  /** Effects no step of the new plan reads. */
  readonly retired: ReadonlyArray<{ readonly action: string; readonly state: History.State }>
  /** The bindings an adoption journals. */
  readonly bindings: ReadonlyArray<Assignment>
  readonly released: ReadonlyArray<string>
  /** The digest of every race, by address. */
  readonly joins: Readonly<Record<string, string>>
  /** A plan the interpreter refuses on its own, before any step. */
  readonly refusal: Interpreter.InterpreterError | undefined
}

/** One dispatch to decide on. */
export interface Dispatch {
  readonly node: string
  readonly action: string
  readonly tier: History.Tier
  readonly version: string | undefined
  readonly identity: string
  /** The scope the engine derives for this dispatch at an address; a child has none. */
  readonly scopeAt: ((site: string) => Effect.Effect<string, never, Crypto>) | undefined
  readonly reads: (effect: History.Effected) => boolean
}

export type Choice =
  | {
    readonly _tag: "Keep"
    readonly effect: History.Effected
    readonly served: "engine" | "copy"
    readonly why: string
  }
  | { readonly _tag: "Run"; readonly why: string }
  | { readonly _tag: "Hold"; readonly hold: Hold }

export interface Assignment {
  readonly dispatch: Dispatch
  readonly choice: Exclude<Choice, { readonly _tag: "Hold" }>
}

/** The effects a run may still account for. */
export interface Ledger {
  readonly effects: ReadonlyArray<History.Effected>
  /** By site. */
  readonly claimed: Set<string>
  /** Siblings decide concurrently, and one record must not stand for both. */
  readonly gate: Semaphore.Semaphore
  readonly runId: string
  readonly decide: Readonly<Record<string, Decision>>
}

export const emptyLedger = (runId: string): Ledger => ({
  runId,
  effects: [],
  claimed: new Set(),
  gate: Semaphore.makeUnsafe(1),
  decide: {}
})

const settled = (effect: History.Effected) => effect.state === "succeeded" || effect.state === "failed"

/** How a recorded effect can stand for a dispatch: replayed under its own key, copied, or not at all. */
const serving = Effect.fnUntraced(function*(ledger: Ledger, dispatch: Dispatch, effect: History.Effected) {
  // The engine replays a step only under the exact key of its row, and running
  // it again is what a wrong guess costs. So the row itself has to agree, and
  // where it does not, for a changed version or a content key, copying is exact.
  const replays = effect.served === "engine" && (dispatch.scopeAt === undefined ||
    effect.digest !== undefined &&
      effect.digest ===
        (yield* History.attemptDigest(ledger.runId, dispatch.tier, yield* dispatch.scopeAt(effect.site))))
  return replays ? "engine" as const : settled(effect) ? "copy" as const : undefined
})

const describe = (action: string) =>
  action.startsWith("child/") ? `The child run of "${action.slice(6)}"` : `"${action}"`

/**
 * Decides one dispatch against the effects not yet accounted for.
 *
 * Sealed work is repeatable by its author's own declaration, so it is kept
 * only when the action, version and input are the recorded ones and runs
 * otherwise. Anything else happened to the world: it is kept while it is the
 * same effect, and never runs while an effect of the same action is
 * unaccounted for, unless the author said so.
 *
 * `undefined` asks the caller to settle every exact match first: a step that
 * looks new may only be reached before the one the record belongs to.
 */
export const choose = (ledger: Ledger, dispatch: Dispatch, final: boolean) =>
  ledger.gate.withPermit(chooseUnguarded(ledger, dispatch, final))

const chooseUnguarded = Effect.fnUntraced(function*(ledger: Ledger, dispatch: Dispatch, final: boolean) {
  const open = ledger.effects.filter((effect) =>
    effect.action === dispatch.action && effect.state !== "absent" && !ledger.claimed.has(effect.site)
  )
  const keep = (effect: History.Effected, served: "engine" | "copy", why: string): Choice => {
    ledger.claimed.add(effect.site)
    return { _tag: "Keep", effect, served, why }
  }
  const hold = (code: Hold["code"], message: string): Choice => ({
    _tag: "Hold",
    hold: { code, action: dispatch.action, node: dispatch.node, message }
  })
  const decision = ledger.decide[dispatch.action]
  const nearest = (effects: ReadonlyArray<History.Effected>) =>
    [...effects].sort((a, b) => Number(b.node === dispatch.node) - Number(a.node === dispatch.node))
  const exact = nearest(open.filter((effect) => effect.identities.has(dispatch.identity)))

  if (dispatch.tier === "sealed") {
    if (decision === "run") return { _tag: "Run", why: "decided" } as Choice
    for (const effect of exact) {
      const sameVersion = effect.version === dispatch.version
      if (!sameVersion && decision !== "keep") continue
      if (!dispatch.reads(effect)) continue
      const served = yield* serving(ledger, dispatch, effect)
      if (served !== undefined) return keep(effect, served, sameVersion ? "same input" : "decided")
    }
    return {
      _tag: "Run",
      why: exact.length > 0 ? "its version or result schema changed" : open.length > 0 ? "its input changed" : "new"
    } as Choice
  }

  for (const effect of exact) {
    if (!dispatch.reads(effect)) {
      if (decision === "run") return { _tag: "Run", why: "decided" } as Choice
      return hold(
        "unreadable_result",
        `${describe(dispatch.action)} happened, and its result does not decode as the new schema.`
      )
    }
    const served = yield* serving(ledger, dispatch, effect)
    // An effect that settled stands whatever its version was: it happened.
    if (served !== undefined && (settled(effect) || effect.version === dispatch.version || decision === "keep")) {
      return keep(effect, served, "same input")
    }
    if (decision === "run") return { _tag: "Run", why: "decided" } as Choice
    return hold(
      "in_doubt",
      `${describe(dispatch.action)} was started and never settled, and the new build would not resume it as it was.`
    )
  }
  if (open.length === 0) return { _tag: "Run", why: "new" } as Choice
  if (!final) return undefined
  if (decision === "run") return { _tag: "Run", why: "decided" } as Choice
  if (decision === "keep") {
    for (const effect of nearest(open)) {
      const served = dispatch.reads(effect) ? yield* serving(ledger, dispatch, effect) : undefined
      if (served !== undefined) return keep(effect, served, "decided")
    }
  }
  return hold(
    "would_repeat",
    `${describe(dispatch.action)} already happened with another input, and running it again would repeat it.`
  )
})

/** Decodes what an effect settled with, as the declaration that reads it now sees it. */
export const resultOf = (
  effect: History.Effected,
  schemas: { readonly successSchema: Schema.Top; readonly errorSchema: Schema.Top },
  child: boolean
): Option.Option<Exit.Exit<unknown, unknown>> => {
  const decode = (schema: Schema.Top, value: unknown) =>
    Schema.decodeUnknownOption(Schema.toCodecJson(schema) as unknown as Schema.Codec<unknown, unknown>)(value)
  if (child) {
    return decode(Schema.Exit(schemas.successSchema, schemas.errorSchema, Schema.Defect()), effect.result) as never
  }
  if (effect.state === "succeeded") {
    return Option.map(decode(schemas.successSchema, effect.result ?? null), Exit.succeed)
  }
  const reasons = (effect.result as { readonly reasons?: ReadonlyArray<unknown> } | undefined)?.reasons
  const cause = decode(Schema.Cause(schemas.errorSchema, Schema.Defect()), reasons) as Option.Option<
    Cause.Cause<unknown>
  >
  return Option.map(cause, (cause) => Exit.failCause(cause))
}

/** Runs fibers until none can move without the outside world, which is where a walk over records ends. */
class Quiet implements Scheduler.Scheduler {
  readonly executionMode = "sync"
  readonly #scheduler = new Scheduler.MixedScheduler("sync")
  readonly #dispatchers: Array<Scheduler.SchedulerDispatcher> = []
  #scheduled = 0
  shouldYield(fiber: Fiber.Fiber<unknown, unknown>) {
    return this.#scheduler.shouldYield(fiber)
  }
  makeDispatcher() {
    const inner = this.#scheduler.makeDispatcher()
    const dispatcher: Scheduler.SchedulerDispatcher = {
      scheduleTask: (task, priority) => {
        this.#scheduled++
        inner.scheduleTask(task, priority)
      },
      flush: () => inner.flush()
    }
    this.#dispatchers.push(dispatcher)
    return dispatcher
  }
  settle() {
    for (let before = -1; before !== this.#scheduled;) {
      before = this.#scheduled
      for (const dispatcher of this.#dispatchers) dispatcher.flush()
    }
  }
}

export const buildOptions: Graph.BuildOptions = { callbackIdentity: "stable" }

/** Stands for the result of a step that has yet to run, and for any part of it. */
const unknowns = new WeakMap<object, string>()

const unknownOf = (action: string): object => {
  const unknown: object = new Proxy({}, {
    getOwnPropertyDescriptor: () => ({ value: unknown, configurable: true, enumerable: true, writable: true })
  })
  unknowns.set(unknown, action)
  return unknown
}

/** The step whose result a payload still waits for. */
const awaited = (value: unknown): string | undefined => {
  if (typeof value !== "object" || value === null) return undefined
  if (unknowns.has(value)) return unknowns.get(value)
  for (const item of Object.values(value)) {
    const found = awaited(item)
    if (found !== undefined) return found
  }
  return undefined
}

const reads = (payload: unknown, node: string): boolean => {
  const reference = Planned.reference(payload)
  if (reference !== undefined) return reference.node === node
  return typeof payload === "object" && payload !== null && Object.values(payload).some((item) => reads(item, node))
}

/**
 * Whether the walk can go on without a node's result: true until the result
 * reaches the author's own code, a race, or a call whose id is made of it.
 */
const passable = (graph: Graph.Graph) => {
  const nodes = new Map(Graph.nodes(graph).map((node) => [node.id, node]))
  const consumers = new Map<string, Array<Graph.Edge>>()
  for (const edge of Graph.edges(graph)) {
    const known = consumers.get(edge.from)
    if (known === undefined) consumers.set(edge.from, [edge])
    else known.push(edge)
  }
  const known = new Map<string, boolean>()
  const passes = (id: string): boolean => {
    const cached = known.get(id)
    if (cached !== undefined) return cached
    const result = (consumers.get(id) ?? []).every(({ reason, to }) => {
      const { ast, payload } = nodes.get(to)!
      if (ast._tag === "ActionCall") return true
      if (ast._tag === "Succeed") return !reads(payload, id) || passes(to)
      if (ast._tag === "Fail" || (ast._tag === "FlowCall" && ast.mode !== "inline")) return !reads(payload, id)
      if (reason !== "value") return true
      if (ast._tag === "Map" || ast._tag === "Race") return false
      // A sequence drops its first value, and a branch decides on it.
      if (ast._tag === "AndThen") return id !== `${to}.then` || passes(to)
      if (ast._tag === "Branch") return (id === `${to}.then` || id === `${to}.else`) && passes(to)
      return passes(to)
    })
    known.set(id, result)
    return result
  }
  return passes
}

/** The action declarations a graph calls, by node, and its boundaries and races. */
export const surveyed = (graph: Graph.Graph) => {
  const actions = new Map<string, History.Declared>()
  const children = new Map<string, Flow.AnyWithProps>()
  const races: Array<Graph.GraphNode> = []
  for (const node of Graph.nodes(graph)) {
    if (node.ast._tag === "ActionCall") actions.set(node.id, Node.declaration(node.ast) as History.Declared)
    if (node.ast._tag === "FlowCall" && node.ast.mode === "boundary") {
      children.set(node.id, Node.declaration(node.ast) as Flow.AnyWithProps)
    }
    if (node.ast._tag === "Race") races.push(node)
  }
  return { actions, children, races, passes: passable(graph) }
}

/**
 * The digest of every race, by address. A race's decision is recorded under
 * its address alone, so only the same race may read it.
 */
export const joinsOf = Effect.fnUntraced(function*(survey: Pick<ReturnType<typeof surveyed>, "races">) {
  const joins: Record<string, string> = {}
  for (const { ast, id } of survey.races) joins[id] = yield* History.sha256(JSON.stringify(ast))
  return joins
})

export const dispatchOf = Effect.fnUntraced(function*(declared: History.Declared, node: string, payload: unknown) {
  const { idempotency, identity } = yield* History.identify(declared, payload, node)
  const dispatch: Dispatch = {
    node,
    action: declared.name,
    tier: declared.tier,
    version: declared.implementationVersion,
    identity,
    scopeAt: (site) => History.scopeOf(declared.name, idempotency, site, declared.implementationVersion),
    reads: (effect) => !settled(effect) || Option.isSome(resultOf(effect, declared, false))
  }
  return dispatch
})

/** A child run is one irreversible effect here: only its own plan knows what it did. */
export const dispatchOfChild = Effect.fnUntraced(function*(flow: Flow.AnyWithProps, node: string, payload: unknown) {
  const dispatch: Dispatch = {
    node,
    action: History.childAction(flow._tag),
    tier: "irreversible",
    version: undefined,
    identity: yield* History.identifyChild(flow, payload),
    scopeAt: undefined,
    reads: (effect) => !settled(effect) || Option.isSome(resultOf(effect, flow, true))
  }
  return dispatch
})

/** The effects a run may still account for. */
export const ledgerOf = (policy: Policy, history: History.History): Ledger => {
  const effects = [...history.effects.values()]
  // A result that was copied has one owner: the copy once it settled, the original until then.
  const spent = new Set(history.plans.flatMap((plan) => plan.released))
  for (const effect of effects) if (effect.served === "copy") spent.add(settled(effect) ? effect.from! : effect.site)
  return {
    runId: history.runId,
    decide: policy.decide ?? {},
    claimed: new Set(),
    gate: Semaphore.makeUnsafe(1),
    effects: effects.filter((effect) => !spent.has(effect.site))
  }
}

const laterBecause = (on: string | undefined) =>
  on === undefined
    ? "on an arm not chosen yet, or behind a value only a run can give"
    : `reads "${on}", which settles first`

export const noSurvey: ReturnType<typeof surveyed> = {
  actions: new Map(),
  children: new Map(),
  races: [],
  passes: () => false
}

/** Plans `flow` over what `ledger` holds. */
export const plan = Effect.fn("Upgrade.plan")(function*(
  flow: Flow.Any,
  payload: unknown,
  history: History.History,
  ledger: Ledger
) {
  const context = yield* Effect.context<Crypto>()
  const assignments = new Map<string, Assignment>()
  const holds: Array<Hold> = []
  const undecided: Array<{ readonly dispatch: Dispatch; readonly resume?: (choice: Choice) => void }> = []
  /** Steps whose input is made of a result the run does not have yet, with the step it comes from. */
  const dependent = new Map<string, { readonly action: string; readonly tier: History.Tier; readonly on: string }>()
  const survey = yield* Effect.try({
    try: () => surveyed(Graph.build(flow as never, payload, buildOptions)),
    catch: () => undefined
  }).pipe(Effect.orElseSucceed(() => noSurvey))
  let digest = ""

  const record = (dispatch: Dispatch, choice: Choice) => {
    if (choice._tag === "Hold") holds.push(choice.hold)
    else assignments.set(dispatch.node, { dispatch, choice })
  }
  const defer = (node: string, action: string, tier: History.Tier, on: string) => {
    dependent.set(node, { action, tier, on })
    return survey.passes(node) ? Effect.succeed(unknownOf(action)) : Effect.never
  }
  const settle = Effect.fnUntraced(function*(
    dispatch: Dispatch,
    schemas: { readonly successSchema: Schema.Top; readonly errorSchema: Schema.Top }
  ) {
    const unknown = survey.passes(dispatch.node) ? Effect.succeed(unknownOf(dispatch.action)) : Effect.never
    let choice = yield* choose(ledger, dispatch, false)
    if (choice === undefined) {
      if (ledger.decide[dispatch.action] !== "keep" && survey.passes(dispatch.node)) {
        undecided.push({ dispatch })
        return yield* unknown
      }
      choice = yield* Effect.callback<Choice>((resume) => {
        undecided.push({ dispatch, resume: (choice) => resume(Effect.succeed(choice)) })
      })
    } else record(dispatch, choice)
    if (choice._tag === "Hold") return yield* Effect.never
    if (choice._tag === "Run" || !settled(choice.effect)) return yield* unknown
    return yield* Option.getOrThrow(resultOf(choice.effect, schemas, dispatch.scopeAt === undefined))
  })

  const runtime = {
    nodeRecordBytes: () => Effect.succeed(1),
    recordNode: (record: FlowRuntime.NodeRecord) =>
      Effect.sync(() => {
        if (record._tag === "PlanRecorded") digest = record.digest ?? digest
      }),
    execute: (callee: Flow.AnyWithProps, options: { readonly executionId: string; readonly payload: unknown }) =>
      Effect.gen(function*() {
        const node = yield* boundaryOf(history.runId, survey.children, callee, options)
        return yield* settle(yield* dispatchOfChild(callee, node ?? options.executionId, options.payload), callee)
      }),
    deferredResult: (deferred: { readonly name: string; readonly exitSchema: Schema.Top }) =>
      Effect.succeed(decisionOf(deferred, history.joins)),
    deferredDone: () => Effect.void,
    interrupt: () => Effect.void
  }
  const implementations = Action.Implementations.of({
    add: () => Effect.void,
    get: (name) =>
      Effect.sync(() => {
        const declared = [...survey.actions.values()].find((action) => action.name === name)
        if (declared === undefined) return Option.none()
        return Option.some({
          name,
          implementationVersion: declared.implementationVersion,
          action: (input: unknown) =>
            Effect.gen(function*() {
              const node = yield* StepIdentity.DispatchSite
              const called = survey.actions.get(node)!
              const on = awaited(input)
              if (on !== undefined) return yield* defer(node, name, called.tier, on)
              return yield* settle(yield* dispatchOf(called, node, input), called)
            }) as never
        })
      })
  })
  const instance = {
    executionId: history.runId,
    lineageId: history.runId,
    flow,
    scope: yield* Scope.make(),
    suspended: false,
    interrupted: false,
    waiting: undefined,
    handoff: undefined,
    cause: undefined
  }

  const scheduler = new Quiet()
  const walk = Interpreter.interpret(flow as never, payload, buildOptions).pipe(
    Effect.provideService(FlowRuntime.FlowRuntime, runtime as never),
    Effect.provideService(FlowRuntime.FlowInstance, instance as never),
    Effect.provideService(Action.Implementations, implementations)
  )
  const fiber = Effect.runForkWith(context)(walk, { scheduler })
  scheduler.settle()
  // Every exact match within reach is claimed by now, so what is left really is
  // unexplained. A step the walk could not pass goes first: more may lie behind it.
  while (undecided.length > 0) {
    const [{ dispatch, resume }] = undecided.splice(
      Math.max(0, undecided.findIndex((step) => step.resume !== undefined)),
      1
    ) as [
      typeof undecided[number]
    ]
    const choice = (yield* choose(ledger, dispatch, true))!
    record(dispatch, choice)
    resume?.(choice)
    scheduler.settle()
  }
  const exit = fiber.pollUnsafe()
  fiber.interruptUnsafe()
  scheduler.settle()
  // Past the first unknown the walk is a forecast, and only the real one can fail.
  const real = [...assignments.values()].every(({ choice }) => choice._tag === "Keep" && settled(choice.effect))
  const refused = real && exit !== undefined && Exit.isFailure(exit)
    ? exit.cause.reasons.flatMap((reason) =>
      reason._tag === "Fail" ? [reason.error] : reason._tag === "Die" ? [reason.defect] : []
    )
      .find((error) => Schema.is(Interpreter.InterpreterError)(error))
    : undefined

  const reached = [...assignments.values()]
  const later: Array<StepPlan> = [...survey.actions].flatMap(([node, declared]) =>
    assignments.has(node) || holds.some((hold) => hold.node === node)
      ? []
      : [{
        node,
        action: declared.name,
        tier: declared.tier,
        outcome: "later",
        why: laterBecause(dependent.get(node)?.on)
      }]
  )
  for (const [node, callee] of survey.children) {
    if (assignments.has(node) || holds.some((hold) => hold.node === node)) continue
    later.push({
      node,
      action: History.childAction(callee._tag),
      tier: "irreversible",
      outcome: "later",
      why: laterBecause(undefined)
    })
  }

  const released: Array<string> = []
  const retired: Array<{ readonly action: string; readonly state: History.State }> = []
  for (const effect of ledger.effects) {
    if (ledger.claimed.has(effect.site) || effect.state === "absent") continue
    retired.push({ action: effect.action, state: effect.state })
    if (effect.tier === "sealed") continue
    const decision = ledger.decide[effect.action]
    if (decision === "run" || decision === "drop") {
      released.push(effect.site)
      continue
    }
    const unsettled = !settled(effect)
    if (
      unsettled && !later.some((step) => step.action === effect.action) &&
      !holds.some((hold) => hold.action === effect.action)
    ) {
      holds.push({
        code: "in_doubt",
        action: effect.action,
        node: effect.node,
        message: `${describe(effect.action)} was started and never settled, and the new plan no longer waits for it.`
      })
    }
  }
  const mayHold = [...dependent].flatMap(([node, step]): ReadonlyArray<Hold> =>
    step.tier !== "sealed" && ledger.decide[step.action] === undefined &&
      retired.some((effect) => effect.action === step.action)
      ? [{
        code: "would_repeat",
        action: step.action,
        node,
        message:
          `${describe(step.action)} already happened, and its new input comes from "${step.on}", which runs first. ` +
          "The run parks there if the input is not the recorded one."
      }]
      : []
  )
  const joins = yield* joinsOf(survey)
  for (const [id, race] of Object.entries(history.plans.at(-1)?.joins ?? {})) {
    const started = ledger.effects.some((effect) => effect.node.startsWith(`${id}.`) && effect.state !== "absent")
    if (joins[id] === race || !started || ledger.decide[`join/${id}`] !== undefined) continue
    holds.push({
      code: "join_moved",
      action: `join/${id}`,
      node: id,
      message: `The race at "${id}" started under the old plan, and the new plan does not have the same race there.`
    })
  }

  const report: Report = {
    runId: history.runId,
    digest,
    steps: [
      ...reached.map(({ choice, dispatch }): StepPlan => ({
        node: dispatch.node,
        action: dispatch.action,
        tier: dispatch.tier,
        outcome: choice._tag === "Run" ? "runs" : settled(choice.effect) ? "kept" : "resumes",
        why: choice.why
      })),
      ...later
    ],
    holds,
    mayHold,
    retired,
    bindings: reached,
    released,
    joins,
    refusal: refused as Interpreter.InterpreterError | undefined
  }
  return report
})

/** The boundary node an `execute` came from, when the interpreter made it: only a boundary derives that id. */
export const boundaryOf = Effect.fnUntraced(function*(
  parent: string,
  children: ReadonlyMap<string, Flow.AnyWithProps>,
  callee: { readonly _tag: string; readonly payloadSchema: Schema.Top },
  options: { readonly executionId: string; readonly payload: unknown }
) {
  for (const [node, declared] of children) {
    if (declared._tag !== callee._tag) continue
    const preimage = yield* Effect.orDie(
      Flow.payloadPreimage(callee.payloadSchema, options.payload) as Effect.Effect<unknown, unknown>
    )
    if ((yield* Interpreter.childExecutionId(parent, node, callee._tag, preimage)) === options.executionId) return node
  }
  return undefined
})
