/**
 * Ship a change to a flow while its runs are in flight.
 *
 * `Upgrade.layer` takes the place of `Interpreter.layerWithImplementations`.
 * A run that wakes under a build whose plan is not the one it recorded adopts
 * the new plan and keeps its execution id. Steps that are the same effect
 * replay under the key they were recorded with, so an approval link that was
 * already sent, a timer that is half spent and an attempt count all carry
 * over. Steps that changed run. A step that would repeat something that cannot
 * be undone parks the run for the author instead of running or failing.
 *
 * It decorates two ports `@smthrs/flow` owns, `FlowRuntime` and
 * `Action.Implementations`, and the engine underneath is the published one.
 */

import { Action, Flow, FlowRuntime, Graph, Interpreter, StepIdentity } from "@smthrs/flow"
import { Journal, JournalEvent } from "@smthrs/journal"
import { RunStore } from "@smthrs/run-store"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as History from "./History.ts"
import * as Planner from "./Planner.ts"

export type { Decision, Hold, Policy, StepPlan } from "./Planner.ts"

/** The waiting reason a held run parks under. */
export const heldReason = "upgrade"

/** One drive of one run. */
interface Drive {
  readonly flow: Flow.Any
  readonly payload: unknown
  readonly runId: string
  readonly policy: Planner.Policy
  readonly inner: FlowRuntime.FlowRuntime["Service"]
  readonly emit: (type: string, sourceId: string, payload: unknown) => Effect.Effect<void>
  readonly history: Effect.Effect<History.History>
  epoch: number
  digest: string
  survey: ReturnType<typeof Planner.surveyed>
  ledger: Planner.Ledger
  /** The nodes of the current plan already bound. */
  readonly bound: Map<string, History.Step>
  /** The id a child was opened under, by the id the interpreter derives for it now. */
  readonly children: Map<string, string>
  /** Child flows and actions record nothing through this drive, so it decides nothing for them. */
  admitted: boolean
}

class CurrentDrive extends Context.Service<CurrentDrive, Drive>()("experiments/PORT-4403/Upgrade/CurrentDrive") {}

const park = Effect.fnUntraced(function*(drive: Drive, holds: ReadonlyArray<Planner.Hold>) {
  const request = { task: "upgrade", release: drive.policy.release, holds }
  // Named after what it says, so waking a held run again adds nothing.
  const name = yield* History.sha256(JSON.stringify([drive.digest, request]))
  yield* drive.emit(History.EventTypes.held, `upgrade:held:${name}`, request)
  yield* Effect.logWarning("flow.upgrade.held").pipe(
    Effect.annotateLogs({
      runId: drive.runId,
      release: drive.policy.release,
      codes: holds.map((hold) => hold.code).join(",")
    })
  )
  yield* FlowRuntime.annotateWaiting({ reason: heldReason, request: JSON.stringify(request) })
  return yield* Effect.flatMap(FlowRuntime.FlowInstance, Flow.suspend)
})

/** `first` is the id a child gets from the interpreter, which the first plan leaves as it is. */
const bind = Effect.fnUntraced(function*(drive: Drive, { choice, dispatch }: Planner.Assignment, first?: string) {
  const { action, identity, node, tier, version } = dispatch
  const kept = choice._tag === "Keep" ? choice.effect : undefined
  const copies = choice._tag === "Keep" && choice.served === "copy"
  const fresh = History.freshSite(drive.epoch, node)
  const site = kept !== undefined && !copies
    ? kept.site
    : drive.epoch === 1 && !copies && first !== undefined
    ? first
    : dispatch.scopeAt === undefined && !copies
    // A child's id is its address, and an earlier plan's child may hold this one.
    ? yield* Interpreter.childExecutionId(drive.runId, fresh, action, identity)
    : fresh
  const step: History.Step = {
    epoch: drive.epoch,
    plan: drive.digest,
    node,
    action,
    tier,
    ...(version === undefined ? {} : { version }),
    identity,
    site,
    scope: copies
      ? yield* History.scopeOf(action, undefined, site, undefined)
      : dispatch.scopeAt === undefined
      ? ""
      : yield* dispatch.scopeAt(site),
    served: copies ? "copy" : "engine",
    ...(copies ? { from: kept!.site } : {})
  }
  drive.bound.set(node, step)
  // An address grows with the plan, and the journal bounds the name of a record.
  const name = yield* History.sha256(JSON.stringify([drive.digest, node]))
  yield* drive.emit(History.EventTypes.step, `upgrade:step:${drive.epoch}:${name}`, step)
  return step
})

/** Serves a recorded result as this step's own: one attempt that runs none of the author's code. */
const copied = Effect.fnUntraced(function*(
  drive: Drive,
  step: History.Step,
  schemas: { readonly successSchema: Schema.Top; readonly errorSchema: Schema.Top }
) {
  const copy = Action.make({
    name: step.action,
    success: schemas.successSchema as Schema.Constraint,
    error: schemas.errorSchema as Schema.Constraint,
    tier: "sealed",
    execute: Effect.flatMap(drive.history, (history) =>
      Option.getOrThrow(
        Planner.resultOf(history.effects.get(step.from!)!, schemas, step.action.startsWith("child/"))
      ) as unknown as Effect.Effect<never>)
  })
  return yield* Effect.provideService(copy, StepIdentity.DispatchSite, step.site)
})

/** Binds a dispatch the plan reached for the first time, or parks the run on it. */
const decide = Effect.fnUntraced(function*(drive: Drive, dispatch: Planner.Dispatch, first?: string) {
  const choice = (yield* Planner.choose(drive.ledger, dispatch, true))!
  if (choice._tag === "Hold") return yield* park(drive, [choice.hold])
  return yield* bind(drive, { dispatch, choice }, first)
})

const survey = (drive: Drive) =>
  Effect.sync(() => {
    drive.survey = Planner.surveyed(Graph.build(drive.flow as never, drive.payload, Planner.buildOptions))
  })

const dispatchStep = (implementation: Action.Implementation, payload: unknown) =>
  Effect.gen(function*() {
    const current = yield* Effect.serviceOption(CurrentDrive)
    const node = yield* Effect.serviceOption(StepIdentity.DispatchSite)
    if (Option.isNone(current) || Option.isNone(node) || !current.value.admitted) {
      return yield* implementation.action(payload)
    }
    const drive = current.value
    const declared = drive.survey.actions.get(node.value)!
    const step = drive.bound.get(node.value) ??
      (yield* decide(drive, yield* Planner.dispatchOf(declared, node.value, payload)))
    if (step.served === "copy") return yield* copied(drive, step, declared)
    return yield* Effect.provideService(implementation.action(payload), StepIdentity.DispatchSite, step.site)
  })

/**
 * Decides, before any step of this drive, which plan the run is on. The
 * interpreter records its plan first of all, so this runs where that record
 * would be written.
 */
const admit = Effect.fnUntraced(
  function*(
    drive: Drive,
    digest: string,
    record: Effect.Effect<void, Interpreter.InterpreterError, FlowRuntime.FlowInstance>
  ) {
    const history = yield* drive.history
    const last = history.plans.at(-1)
    yield* survey(drive)
    drive.digest = digest
    drive.ledger = Planner.ledgerOf(drive.policy, history)
    const adopt = Effect.fnUntraced(function*(epoch: number, report: Planner.Report | undefined, late = false) {
      drive.epoch = epoch
      // A step that runs is bound when it is dispatched. One that stands is claimed now, before another can take it.
      for (const binding of report?.bindings ?? []) if (binding.choice._tag === "Keep") yield* bind(drive, binding)
      yield* drive.emit(History.EventTypes.plan, `upgrade:plan:${epoch}:${digest}`, {
        epoch,
        release: drive.policy.release,
        digest,
        flow: drive.flow._tag,
        joins: yield* Planner.joinsOf(drive.survey),
        late,
        released: report?.released ?? []
      })
    })

    if (last?.digest === digest) {
      drive.epoch = last.epoch
      for (const step of history.steps) {
        if (step.epoch !== last.epoch || step.plan !== digest) continue
        drive.bound.set(step.node, step)
        drive.ledger.claimed.add(step.site)
        if (step.from !== undefined) drive.ledger.claimed.add(step.from)
      }
      drive.admitted = true
      return yield* record
    }
    if (last === undefined) {
      const moved = history.recordedDigests.size > 0 && !history.recordedDigests.has(digest)
      if (moved && history.started) return yield* park(drive, [noHistory(drive.flow)])
      // A run that recorded a plan and did nothing yet simply takes the new one,
      // and says so first. Otherwise the engine's own check stands in front of ours.
      if (moved) yield* adopt(2, undefined)
      yield* record
      if (!moved) yield* adopt(1, undefined, history.started)
      drive.admitted = true
      return
    }
    if (drive.policy.release <= last.release) {
      return yield* park(drive, [staleRelease(drive.flow, drive.policy, last)])
    }
    if (!history.complete) return yield* park(drive, [noHistory(drive.flow)])
    const report = yield* Planner.plan(drive.flow, drive.payload, history, drive.ledger)
    if (report.refusal === undefined && report.holds.length > 0) return yield* park(drive, report.holds)
    yield* adopt(last.epoch + 1, report)
    drive.admitted = true
    yield* record
    yield* Effect.logInfo("flow.upgrade.adopted").pipe(
      Effect.annotateLogs({
        runId: drive.runId,
        release: drive.policy.release,
        epoch: drive.epoch,
        steps: report.bindings.length
      })
    )
  }
)

const noHistory = (flow: Flow.Any): Planner.Hold => ({
  code: "no_history",
  action: flow._tag,
  node: "root",
  message:
    "This run started before upgrades were recorded, so the inputs of its steps are unknown. Wake it once under the build that started it."
})

const staleRelease = (flow: Flow.Any, policy: Planner.Policy, last: History.Plan): Planner.Hold => ({
  code: "stale_release",
  action: flow._tag,
  node: "root",
  message:
    `The run is on release ${last.release} and this build is release ${policy.release} with another plan. Raise the release to move it, also to roll back.`
})

/** The port one drive runs against. */
const portOf = (drive: Drive): FlowRuntime.FlowRuntime["Service"] => {
  const { inner } = drive
  const child = (id: string) => drive.children.get(id) ?? id
  return FlowRuntime.FlowRuntime.of({
    ...inner,
    recordNode: (record, options) => {
      const write = Effect.suspend(() =>
        inner.recordNode?.(
          { ...record, sourceId: `${History.recordPrefix(drive.epoch)}${record.sourceId}` },
          options
        ) ?? Effect.void
      )
      return record._tag === "PlanRecorded" && record.page === 0
        ? admit(drive, record.digest!, write) as Effect.Effect<
          void,
          Interpreter.InterpreterError,
          FlowRuntime.FlowInstance
        >
        : write
    },
    execute: ((flow: Flow.AnyWithProps, options: { readonly executionId: string; readonly payload: unknown }) =>
      Effect.gen(function*() {
        const node = drive.admitted
          ? yield* Planner.boundaryOf(drive.runId, drive.survey.children, flow, options)
          : undefined
        if (node === undefined) {
          return yield* inner.execute(flow as never, options as never)
        }
        const step = drive.bound.get(node) ??
          (yield* decide(drive, yield* Planner.dispatchOfChild(flow, node, options.payload), options.executionId))
        if (step.served === "copy") {
          return yield* copied(drive, step, flow)
        }
        drive.children.set(options.executionId, step.site)
        return yield* inner.execute(flow as never, { ...options, executionId: step.site } as never)
      })) as unknown as FlowRuntime.FlowRuntime["Service"]["execute"],
    interrupt: (flow, id) =>
      inner.interrupt(flow, child(id))
  })
}

/** The engine's port, with every run it drives given a drive of its own. */
const layerRuntime = (policy: Planner.Policy) =>
  Layer.effect(FlowRuntime.FlowRuntime)(Effect.gen(function*() {
    const inner = yield* FlowRuntime.FlowRuntime
    const services = yield* Effect.context<History.Services | Planner.Crypto>()
    const journal = Context.get(services, Journal.Journal)
    const runs = Context.get(services, RunStore.RunStore)
    return FlowRuntime.FlowRuntime.of({
      ...inner,
      register:
        ((flow: Flow.Any, execute: (payload: unknown, id: string) => Effect.Effect<unknown>, options: unknown) =>
          inner.register(
            flow as never,
            ((payload: unknown, runId: string) =>
              Effect.suspend(() => {
                const drive: Drive = {
                  flow,
                  payload,
                  runId,
                  policy,
                  inner,
                  history: Effect.provideContext(History.load(runId), services),
                  emit: Effect.fnUntraced(function*(eventType, sourceId, body) {
                    // The drive holds the run, so the row's owner is this host, and a host that lost it is fenced off.
                    const { owner } = yield* Effect.orDie(runs.get(runId))
                    if (owner === null) return yield* Effect.interrupt
                    const event = new JournalEvent.Input({
                      runId: JournalEvent.RunId.make(runId),
                      sourceId: JournalEvent.SourceId.make(sourceId),
                      sourceSeq: JournalEvent.SourceSeq.make(0),
                      eventType,
                      payload: body
                    })
                    // Queued to commit with the attempt it precedes, as the interpreter's own node records are.
                    yield* Effect.orDie(
                      journal.emitDeferred?.(event, owner) ?? Effect.asVoid(journal.emitDurable(event, owner))
                    )
                  }),
                  epoch: 1,
                  digest: "",
                  survey: Planner.noSurvey,
                  ledger: Planner.emptyLedger(runId),
                  bound: new Map(),
                  children: new Map(),
                  admitted: false
                }
                return execute(payload, runId).pipe(
                  Effect.provideService(FlowRuntime.FlowRuntime, portOf(drive)),
                  Effect.provideService(CurrentDrive, drive)
                )
              })) as never,
            options as never
          )) as unknown as FlowRuntime.FlowRuntime["Service"]["register"]
    })
  }))

const layerTable = Layer.effect(Action.Implementations)(
  Effect.map(Action.Implementations, (inner) =>
    Action.Implementations.of({
      add: inner.add,
      get: (name) =>
        Effect.map(
          inner.get(name),
          Option.map((implementation): Action.Implementation => ({
            ...implementation,
            action: (payload) => dispatchStep(implementation, payload) as ReturnType<Action.Implementation["action"]>
          }))
        )
    }))
).pipe(Layer.provide(Action.layerImplementations))

/**
 * Registers `flow` so its runs survive a change to it. It takes the arguments
 * of `Interpreter.layerWithImplementations`, and the release of this build.
 */
export const layer = <
  Tag extends string,
  Payload extends Flow.AnyStructSchema,
  Success extends Schema.Top,
  Error extends Schema.Top,
  Requires,
  Provided,
  E,
  R
>(
  flow: Flow.Flow<Tag, Payload, Success, Error, Requires>,
  implementations:
    & Layer.Layer<Provided, E, R>
    & (
      [NoInfer<Requires>] extends [Provided] ? unknown
        : { readonly missingActionImplementations: Exclude<Requires, Provided> }
    ),
  policy: Planner.Policy
) =>
  Interpreter.layer(flow, Planner.buildOptions).pipe(
    Layer.provideMerge(implementations),
    Layer.provide(layerTable),
    Layer.provide(layerRuntime(policy)),
    Layer.fresh
  )

/** What deploying this build does to one run. */
export interface Preview extends Omit<Planner.Report, "bindings" | "released" | "joins"> {
  /** `refused` is a run the engine ends itself, for a payload it cannot decode or a plan it cannot drive. */
  readonly verdict: "unchanged" | "upgrades" | "held" | "refused" | "settled"
  readonly from: number | undefined
}

/**
 * Says what `Upgrade.layer` with the same arguments would do to `runId`,
 * reading the run's store and writing nothing. It needs no implementations and
 * no engine, so a deploy can ask before it ships.
 */
export const preview = Effect.fn("Upgrade.preview")(function*(flow: Flow.Any, policy: Planner.Policy, runId: string) {
  const history = yield* History.load(runId)
  const last = history.plans.at(-1)
  const base = {
    runId,
    digest: "",
    steps: [],
    holds: [],
    mayHold: [],
    retired: [],
    refusal: undefined,
    from: last?.release
  }
  if (RunStore.isTerminalRunStatus(history.status)) return { ...base, verdict: "settled" } as Preview
  const payload = yield* Effect.option(decodePayload(flow, history.payload))
  if (Option.isNone(payload)) {
    const refusal = new Interpreter.InterpreterError({
      code: "payload_changed",
      flow: flow._tag,
      node: "root",
      message:
        "The recorded payload does not decode with this build's payload schema. Give a new field a decoding default."
    })
    return { ...base, verdict: "refused", refusal } as Preview
  }
  const report = yield* Planner.plan(flow, payload.value, history, Planner.ledgerOf(policy, history))
  const { bindings: _bindings, joins: _joins, released: _released, ...rest } = report
  const verdict = (holds: ReadonlyArray<Planner.Hold>): Preview => ({
    ...rest,
    holds,
    from: last?.release,
    verdict: report.refusal !== undefined ? "refused" : holds.length > 0 ? "held" : "upgrades"
  })
  if (last?.digest === report.digest || (last === undefined && history.recordedDigests.has(report.digest))) {
    return { ...verdict([]), verdict: "unchanged" } as Preview
  }
  if (last === undefined && !history.started) return verdict([])
  if (last === undefined || !history.complete) return verdict([noHistory(flow)])
  return verdict(policy.release <= last.release ? [staleRelease(flow, policy, last)] : report.holds)
})

const decodePayload = (flow: Flow.Any, payload: unknown) =>
  Schema.decodeUnknownEffect(
    Schema.toCodecJson((flow as Flow.AnyWithProps).payloadSchema) as unknown as Schema.Codec<unknown, unknown>
  )(payload)
