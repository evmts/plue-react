/**
 * Carries out an approved change set on the package's own durable engine.
 *
 * Every write is one step with its own record, so a process that dies picks up
 * where it stopped. The steps are drawn from the change set: check that nothing
 * moved, make the changes that can be taken back, run the program once more
 * with the real values, and only then send what cannot be taken back.
 */
import { Action, Flow, FlowRuntime, Interpreter } from "@smthrs/flow"
import * as Connectors from "@smthrs/integrations/Connectors"
import { Node } from "@smthrs/plan"
import { Context, Effect, Layer, Schema } from "effect"
import { canonical, type ChangeSet, digest, type Effect as Change, fill, fillFrom, type Stand } from "./ChangeSet.ts"
import { attempts, retry, Trouble, TryAgain, type Waits, write } from "./Once.ts"
import { compare, type Read } from "./Rehearsal.ts"
import { type Outside, services, type Values } from "./Services.ts"

export const Outcome = Schema.Struct({
  status: Schema.Literals(["done", "refused", "unproven", "changed", "not started", "taken back", "left in place"]),
  values: Schema.Record(Schema.String, Schema.String),
  note: Schema.String
})
export type Outcome = typeof Outcome.Type

export const Report = Schema.Struct({
  verdict: Schema.Literals(["complete", "complete, not all proven", "nothing changed", "taken back", "partly done"]),
  outcomes: Schema.Array(Outcome),
  note: Schema.String
})
export type Report = typeof Report.Type

/** What settling needs from the host. */
export class Outer extends Context.Service<Outer, {
  readonly outside: Outside
  readonly read: Read
  readonly waits: Waits
  readonly connect: Layer.Layer<Connectors.Connections>
  /** The digests a person said yes to. */
  readonly approved: (digest: string) => boolean
}>()("changes/Outer") {}

const Prior = Schema.Record(Schema.String, Schema.Record(Schema.String, Outcome))
type Prior = typeof Prior.Type
const Go = Schema.Struct({ go: Schema.Boolean, note: Schema.String })
const Set = Schema.Struct({ digest: Schema.String, set: Schema.Json })
const asSet = (value: Schema.Json) => value as unknown as ChangeSet

const outcomesOf = (prior: Prior): Map<number, Outcome> =>
  new Map(Object.values(prior).flatMap((stage) => Object.entries(stage).map(([name, outcome]): [number, Outcome] => [Number(name.slice(1)), outcome])))
const valuesOf = (outcomes: ReadonlyMap<number, Outcome>): Map<number, Values> =>
  new Map([...outcomes].filter(([, outcome]) => outcome.status === "done").map(([index, outcome]) => [index, outcome.values]))

// Every step may be run again after a crash, so every step has a key: the change set's digest and the step's own number.
const PreFlight = Action.make("changes/pre-flight", {
  payload: Set,
  success: Go,
  error: Trouble,
  implementationVersion: "1",
  tier: "irreversible",
  idempotencyKey: ({ digest }) => `pre-flight/${digest}`,
  retryPolicy: retry
})
const Make = Action.make("changes/make", {
  // Only this write and the stand-ins in it. Carrying the whole set in every step would grow with its square.
  payload: Schema.Struct({ digest: Schema.String, index: Schema.Number, effect: Schema.Json, stands: Schema.Json, prior: Prior, gate: Go }),
  success: Outcome,
  error: Trouble,
  implementationVersion: "1",
  tier: "irreversible",
  idempotencyKey: ({ digest, index }) => `make/${digest}/${index}`,
  retryPolicy: retry
})
const FinalCheck = Action.make("changes/final-check", {
  payload: Schema.Struct({ ...Set.fields, prior: Prior, gate: Go }),
  success: Go,
  error: Trouble,
  implementationVersion: "1",
  tier: "irreversible",
  idempotencyKey: ({ digest }) => `final-check/${digest}`,
  retryPolicy: retry
})
const Finish = Action.make("changes/finish", {
  payload: Schema.Struct({ ...Set.fields, prior: Prior, gate: Go, final: Go }),
  success: Report,
  error: Trouble,
  implementationVersion: "1",
  tier: "irreversible",
  idempotencyKey: ({ digest }) => `finish/${digest}`,
  retryPolicy: retry
})

/** Compares each target with what the person was shown. Runs before anything is written. */
const preFlight = PreFlight.toLayer(({ digest: approved, set: raw }) =>
  Effect.gen(function*() {
    const set = asSet(raw)
    const { approved: said, outside, read } = yield* Outer
    if (digest(set) !== approved || !said(approved)) return { go: false, note: "This is not the change that was approved." }
    const facts = Effect.forEach(set.facts, (fact) =>
      read(fact).pipe(
        Effect.mapError(() => TryAgain.make({ message: `${fact.service} could not be read.` })),
        Effect.map((reply) => {
          const seen = fact.output as { readonly status: number; readonly body: unknown }
          return canonical({ status: reply.status, body: reply.body }) === canonical({ status: seen.status, body: seen.body })
            ? undefined
            : `What the job read from ${fact.service} has changed since you approved it.`
        })
      ), { concurrency: "unbounded" })
    // Later writes to one target start from what earlier ones leave, so only the first is compared with the service.
    const first = new Map(set.effects.filter((effect) => services.get(effect.service)!.proof === "state").reverse()
      .map((effect) => [`${effect.service} ${services.get(effect.service)!.target(effect.request)}`, effect]))
    const targets = Effect.forEach([...first.values()], (effect) => {
      const service = services.get(effect.service)!
      return Effect.tryPromise({
        try: () => service.before(outside, effect.request),
        catch: () => TryAgain.make({ message: `${effect.service} could not be read.` })
      }).pipe(Effect.map((now) =>
        canonical(service.replaces(effect.request, now)) === canonical(service.replaces(effect.request, effect.before))
          ? undefined
          : `Someone changed ${service.explain(effect.request, now).title.replace(/^(Move|Update) /, "")} after you approved this.`
      ))
    }, { concurrency: "unbounded" })
    const moved = (yield* Effect.all([facts, targets], { concurrency: "unbounded" })).flat().find((note) => note !== undefined)
    if (moved !== undefined) return { go: false, note: moved }
    return { go: true, note: "" }
  }), { implementationVersion: "1" })

const skipped = (note: string): Outcome => ({ status: "not started", values: {}, note })

const make = Make.toLayer(({ effect: rawEffect, gate, prior, stands: rawStands }) =>
  Effect.gen(function*() {
    const effect = rawEffect as unknown as Change
    const stands = rawStands as unknown as ReadonlyArray<Stand>
    const outcomes = outcomesOf(prior)
    if (!gate.go) return skipped(gate.note)
    // A message whose predecessor could not be proven still goes out. Anything else waits for all it needs.
    const missing = effect.needs.find((need) => {
      const status = outcomes.get(need)?.status
      return status !== "done" && !(status === "unproven" && !stands.some((stand) => stand.effect === need))
    })
    if (missing !== undefined) return skipped(`Change ${missing + 1} did not happen.`)
    const { outside, waits } = yield* Outer
    const { before, request } = fill({ before: effect.before, request: effect.request }, stands, fillFrom(valuesOf(outcomes)))
    const attempt = yield* Action.CurrentAttempt
    return yield* write({ service: effect.service, connection: effect.connection, request, before }, outside, waits, { key: effect.key }).pipe(
      Effect.map((values): Outcome => ({ status: "done", values, note: "" })),
      Effect.catch((error) =>
        error._tag === "changes/TryAgain" && attempt < attempts
          ? Effect.fail(error)
          : Effect.succeed<Outcome>({ status: error._tag === "changes/Stopped" ? error.because : "refused", values: {}, note: error.message })
      )
    )
  }), { implementationVersion: "1" })

/** Runs the program with the real tickets and records in place. Its messages must be the ones that were approved. */
const finalCheck = FinalCheck.toLayer(({ gate, prior, set: raw }) =>
  Effect.gen(function*() {
    const set = asSet(raw)
    const outcomes = outcomesOf(prior)
    if (!gate.go) return gate
    const failed = [...outcomes].find(([, outcome]) => outcome.status !== "done")
    if (failed !== undefined) return { go: false, note: `Change ${failed[0] + 1} did not happen: ${failed[1].note}` }
    const { connect } = yield* Outer
    const real = valuesOf(outcomes)
    const difference = yield* compare(set, connect, (effect) =>
      real.get(effect.index) ?? Object.fromEntries(set.stands.filter((stand) => stand.effect === effect.index).map((stand) => [stand.slot, stand.text]))).pipe(
        Effect.catchCause(() => Effect.succeed("it could not be run"))
      )
    return difference === undefined
      ? { go: true, note: "" }
      : { go: false, note: `With the real values the job would do something you did not approve: ${difference}.` }
  }), { implementationVersion: "1" })

/** Puts back what this job changed, last change first. What someone else has changed since is left alone. */
const takeBack = (set: ChangeSet, all: Array<Outcome>, outside: Outside) =>
  Effect.gen(function*() {
    const real = valuesOf(new Map(all.map((outcome, index) => [index, outcome])))
    for (const effect of [...set.effects].reverse()) {
      const outcome = all[effect.index]!
      const undo = services.get(effect.service)!.undo
      if (outcome.status !== "done" || undo === undefined) continue
      const { before, request } = fill({ before: effect.before, request: effect.request }, set.stands, fillFrom(real))
      const undone = yield* Effect.tryPromise({
        try: () => undo(outside, { key: effect.key, request, before, values: outcome.values }),
        catch: () => TryAgain.make({ message: `${effect.service} could not be put back yet.` })
      })
      all[effect.index] = undone === "undone"
        ? { ...outcome, status: "taken back" }
        : { ...outcome, status: "left in place", note: "Someone changed it after the job made it." }
    }
  })

const finish = Finish.toLayer(({ final, gate, prior, set: raw }) =>
  Effect.gen(function*() {
    const set = asSet(raw)
    const outcomes = outcomesOf(prior)
    const all = set.effects.map((effect) => outcomes.get(effect.index) ?? skipped(""))
    const report = (verdict: Report["verdict"], note = ""): Report => ({ verdict, outcomes: all, note })
    if (!gate.go) return report("nothing changed", gate.note)
    const sent = set.effects.some((effect) => !effect.recall && ["done", "unproven"].includes(all[effect.index]!.status))
    if (final.go || sent) {
      if (all.every((outcome) => outcome.status === "done")) return report("complete")
      if (all.every((outcome) => outcome.status === "done" || outcome.status === "unproven")) return report("complete, not all proven")
      return report("partly done")
    }
    if (set.ifItFails === "stop") return report("partly done", final.note)
    const { outside } = yield* Outer
    yield* takeBack(set, all, outside)
    const left = all.some((outcome) => outcome.status === "left in place" || outcome.status === "unproven")
    return report(left ? "partly done" : "taken back", final.note)
  }), { implementationVersion: "1" })

const used = (set: ChangeSet, effect: Change): ReadonlyArray<Stand> => {
  const text = canonical([effect.request, effect.before])
  return set.stands.filter((stand) => text.includes(stand.text))
}

const ready = { go: true, note: "" }

export const SettleFlow = Flow.make("changes/settle", {
  payload: Set,
  success: Report,
  error: Trouble,
  body: ({ digest, set: raw }) => {
    const set = asSet(raw)
    const stages = Object.values(Object.groupBy(set.effects, (effect) => effect.stage)) as Array<Array<Change>>
    const firstSend = stages.findIndex((stage) => stage.some((effect) => !effect.recall))
    const last = firstSend < 0 ? stages.length : firstSend
    const step = (at: number, prior: any, gate: any, final: any): Node.Any => {
      if (at === last && final === undefined) {
        return Node.bindPlanned(FinalCheck.call({ digest, set: raw, prior, gate }), (checked) => step(at, prior, gate, checked))
      }
      if (at === stages.length) return Finish.call({ digest, set: raw, prior, gate, final: final ?? ready })
      const changes = Object.fromEntries(stages[at]!.map((effect) => [
        `e${effect.index}`,
        Make.call({
          digest,
          index: effect.index,
          effect: effect as unknown as Schema.Json,
          stands: used(set, effect) as unknown as Schema.Json,
          prior,
          gate: final ?? gate
        })
      ]))
      return Node.bindPlanned(Node.all(changes), (outcomes) => step(at + 1, { ...prior, [`s${at}`]: outcomes }, gate, final))
    }
    return Node.bindPlanned(PreFlight.call({ digest, set: raw }), (gate) => step(0, {}, gate, undefined)) as Node.Node<Report, any, any>
  }
})

const TakeBack = Action.make("changes/take-back", {
  payload: Schema.Struct({ ...Set.fields, outcomes: Schema.Array(Outcome) }),
  success: Report,
  error: Trouble,
  implementationVersion: "1",
  tier: "irreversible",
  idempotencyKey: ({ digest }) => `take-back/${digest}`,
  retryPolicy: retry
})
const takingBack = TakeBack.toLayer(({ outcomes, set: raw }) =>
  Effect.gen(function*() {
    const all = [...outcomes]
    yield* takeBack(asSet(raw), all, (yield* Outer).outside)
    const stays = all.filter((outcome) => ["done", "unproven", "left in place"].includes(outcome.status)).length
    return { verdict: stays === 0 ? "taken back" as const : "partly done" as const, outcomes: all, note: stays === 0 ? "" : `${stays} could not be taken back.` }
  }), { implementationVersion: "1" })

const TakeBackFlow = Flow.make("changes/take-back-later", {
  payload: Schema.Struct({ ...Set.fields, outcomes: Schema.Array(Outcome) }),
  success: Report,
  error: Trouble,
  body: (payload) => TakeBack.call(payload)
})

export const registration = Layer.merge(Interpreter.layer(SettleFlow), Interpreter.layer(TakeBackFlow)).pipe(
  Layer.provideMerge(Layer.mergeAll(preFlight, make, finalCheck, finish, takingBack))
)

/** Undoes a settled change set when the person asks for it later. */
export const undo = (set: ChangeSet, report: Report) => {
  const approved = digest(set)
  return FlowRuntime.FlowRuntime.pipe(
    Effect.flatMap((engine) =>
      engine.execute(TakeBackFlow, {
        executionId: `undo-${approved}`,
        payload: { digest: approved, set: set as unknown as Schema.Json, outcomes: report.outcomes }
      })
    )
  )
}

/** Looks again at what could not be proven. A delivery report may have come in since. It never sends anything. */
export const recheck = async (set: ChangeSet, report: Report, outside: Outside): Promise<Report> => {
  const outcomes = [...report.outcomes]
  for (const effect of set.effects) {
    if (outcomes[effect.index]?.status !== "unproven") continue
    const [found] = await services.get(effect.service)!.find(outside, effect)
    if (found !== undefined) outcomes[effect.index] = { status: "done", values: found, note: "" }
  }
  const complete = report.verdict === "complete, not all proven" && outcomes.every((outcome) => outcome.status === "done")
  return { ...report, outcomes, verdict: complete ? "complete" : report.verdict }
}

/** Settling the same change set again, from any process, is the same run. */
export const settle = (set: ChangeSet) => {
  const approved = digest(set)
  return FlowRuntime.FlowRuntime.pipe(
    Effect.flatMap((engine) => engine.execute(SettleFlow, { executionId: `settle-${approved}`, payload: { digest: approved, set: set as unknown as Schema.Json } }))
  )
}
