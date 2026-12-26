/**
 * One agent run, on one of three arms, with everything but the harness faked.
 *
 * - `original`: the checkout's `CellTurn.run` and zembed realm, unchanged.
 * - `overlap`: the same with `current-stack/overlap.patch` and its host hook.
 * - `runahead`: the unchanged controller with the four runahead wrappers.
 *
 * The engine is a small durable one: every model step, call and recorded
 * boundary settles into a journal under the controller's own key, and a run
 * started again on that journal replays instead of repeating.
 */
import * as Capability from "@smthrs/capability/Capability"
import type * as AgentEvent from "@smthrs/harness/AgentEvent"
import type * as Cell from "@smthrs/harness/Cell"
import type * as FlowBinding from "@smthrs/harness/FlowBinding"
import type * as Steering from "@smthrs/harness/Steering"
import * as Evaluator from "@smthrs/model/Evaluator"
import type * as ModelEvent from "@smthrs/model/ModelEvent"
import * as ModelRequest from "@smthrs/model/ModelRequest"
import { Cause, Effect, Exit, Option, Schema, Stream } from "effect"
import * as Overlap from "../current-stack/overlap.ts"
import type * as Effects from "../src/effects.ts"
import * as Runahead from "../src/runahead.ts"
import * as Harness from "./harness.ts"
import * as Machine from "./machine.ts"
import type * as Time from "./time.ts"
import * as Writer from "./writer.ts"

/** The three things compared. */
export type Arm = "original" | "overlap" | "runahead"

/** What survives a crash. */
export type Journal = Map<string, unknown>

/** One run to drive. */
export interface Plan {
  readonly arm: Arm
  readonly replies: ReadonlyArray<string>
  readonly machine: Machine.Machine
  /** Real flow bindings to run in place of the fake machine's flows, behind its waits. */
  readonly bindings?: ReadonlyArray<FlowBinding.Binding>
  readonly pace: Writer.Pace
  readonly time: Time.Time
  /** A tree the host cannot measure, whose reads are declared `irreversible`. */
  readonly remoteTree?: boolean
  /** Declares commands as reads: what isolated commands would be worth. Not a real host. */
  readonly pureCommands?: boolean
  readonly policy?: Partial<Omit<Effects.Policy, "flows">>
  readonly runahead?: Partial<Omit<Runahead.Options, "policy">>
  readonly journal?: Journal
  /** Interrupts the run once this many flow calls have settled. */
  readonly crashAfter?: number
  /** Called with each event as the controller emits it. */
  readonly onEvent?: (event: AgentEvent.AgentEvent) => void
  readonly stopReasons?: ReadonlyArray<"stop" | "length">
  readonly beforeEnd?: () => Promise<void>
  /** Messages for the run; whoever holds this may add to it while the run goes on. */
  readonly inbox?: { queue: Steering.Queue }
  readonly maxFrames?: number
  readonly approvalChannel?: boolean
  readonly limits?: { readonly timeMs?: number; readonly totalMs?: number; readonly callMs?: number }
}

/** What a run did, in the terms the arms are compared on. */
export interface Outcome {
  /** Full-scale milliseconds on the lab's clock. */
  readonly wallMs: number
  /** The part of it between a cell's arrival and its settlement: waiting for tools. */
  readonly toolMs: number
  /** Milliseconds this process worked for the run, realms and wrappers included. */
  readonly hostMs: number
  readonly events: ReadonlyArray<AgentEvent.AgentEvent>
  /** Every call the controller settled: identity, input and answer. */
  readonly calls: ReadonlyArray<string>
  /** The body of every request the model was sent. */
  readonly requests: ReadonlyArray<string>
  readonly failure: unknown
  readonly interrupted: boolean
  readonly journal: Journal
  readonly report: Partial<Runahead.Report>
}

const anything = new Capability.CapabilityPattern({ action: "*", resource: "**" } as never)

const agreeable = Evaluator.layerScripted(() => ({
  complete: { probability: 0.99 },
  overclaims: { probability: 0.01 },
  invented: { probability: 0.01 }
}))

/** Drives one run to its end, or to its crash. */
export const run = async (plan: Plan): Promise<Outcome> => {
  const harness = plan.arm === "overlap" ? Harness.overlap : Harness.original
  const { Cell: Cells, CellTurn, ContextWindow, EngineLike, HarnessError, Sandbox } = harness
  const journal: Journal = plan.journal ?? new Map()
  const flows = plan.bindings?.map((binding) => binding.descriptor) ??
    Machine.flows(plan.remoteTree === true, plan.pureCommands === true)
  const policy: Effects.Policy = {
    flows,
    permitted: () => true,
    ...(plan.remoteTree === true
      ? { remoteReads: ["read", "grep", "glob", "ls", ...(plan.pureCommands === true ? ["bash", "test"] : [])] }
      : {}),
    ...plan.policy
  }
  const writer = Writer.make(plan)
  const events: Array<AgentEvent.AgentEvent> = []
  const { inbox } = plan
  let settled = 0
  let toolMs = 0
  let arrived = 0

  const raw = (call: Cell.Call): Effect.Effect<Cell.CallResult, InstanceType<typeof HarnessError.HarnessError>> =>
    Effect.suspend(() => {
      const refused = plan.machine.refusals.get(JSON.stringify(call.input))
      if (refused !== undefined) return Effect.fail(refused as never)
      const early = call.identity.session !== "lab"
      const bound = plan.bindings?.find((binding) => binding.descriptor.name === call.flowName)
      return Effect.flatMap(plan.machine.serve(call.flowName, call.input, early), (value) =>
        bound === undefined
          ? Effect.succeed(Cells.CallResult.new({ outcome: "success", value: value as Schema.Json }))
          : Effect.map(
            bound.run(call) as Effect.Effect<Cell.CallResult, never>,
            (result) => Cells.CallResult.new({ ...result } as never)
          ))
    })

  const program = Effect.gen(function*() {
    const ahead = plan.arm === "runahead"
      ? yield* Runahead.make(harness, {
        now: plan.time.now,
        // Real host time must not decide what a lab run shows: a busy machine
        // would start fewer readings. What looking costs is reported instead.
        budgetMs: Infinity,
        ...plan.runahead,
        policy
      })
      : undefined
    const overlap = plan.arm === "overlap" ? Overlap.make(harness, policy, plan.time.now) : undefined
    const model = ahead?.model(writer.model) ?? writer.model
    const runner = ahead?.runner(raw) ?? overlap?.runner(raw) ?? raw
    const measure = Effect.sync(() =>
      plan.remoteTree === true
        ? Option.none()
        : Option.some(new EngineLike.Observation({ digest: plan.machine.digest(), paths: 1 }))
    )
    let step = 0
    const settle = (call: Cell.Call) =>
      Effect.suspend(() => {
        const key = `call:${JSON.stringify(call.identity)}:${JSON.stringify(call.epoch ?? null)}`
        const held = journal.get(key)
        if (held !== undefined) return Effect.succeed(Cells.CallResult.new(held as never))
        return Effect.tap(runner(call), (result) =>
          Effect.suspend(() => {
            journal.set(key, { ...result })
            return ++settled === plan.crashAfter ? Effect.interrupt : Effect.void
          }))
      })
    const engine = EngineLike.make({
      sealStep: () =>
        Stream.unwrap(Effect.sync(() => {
          const key = `model:${step++}`
          const held = journal.get(key) as ReadonlyArray<ModelEvent.ModelEvent> | undefined
          if (held !== undefined) {
            // Keeps the fake model's own place in its replies.
            writer.requests.push(undefined as never)
            return Stream.fromIterable(held)
          }
          const kept: Array<ModelEvent.ModelEvent> = []
          return Stream.suspend(() => model.stream(sent.at(-1)!)).pipe(
            Stream.tap((event) =>
              Effect.sync(() => {
                kept.push(event)
                if (event.type === "settle") journal.set(key, kept)
              })
            )
          )
        })),
      resolve: (request) =>
        Effect.sync(() => {
          sent.push(request)
          return Option.some({ request, binding: Option.none() })
        }),
      splice: () => Stream.empty,
      call: settle,
      // The run died between a call's answer and the controller's record of it.
      recoverCall: settle,
      record: (boundary) =>
        Effect.suspend(() => {
          const key = `record:${boundary.name}:${JSON.stringify(boundary.identity)}`
          const held = journal.get(key)
          if (held !== undefined) return Effect.orDie(Schema.decodeUnknownEffect(boundary.success)(held))
          return Effect.tap(boundary.execute, (value) =>
            Effect.sync(() => journal.set(key, Schema.encodeUnknownSync(boundary.success as never)(value))))
        }),
      observe: ahead?.observe(measure) ?? measure,
      capture: ({ id }) => Effect.succeed(Option.some(new EngineLike.Snapshot({ id, ref: id }))),
      suspend: (reason) =>
        Effect.fail(new HarnessError.HarnessError({ code: "suspended", message: reason.message, cause: reason }))
    })
    const inner = yield* harness.ZembedSandbox.make
    const sandbox = ahead?.sandbox(inner) ?? overlap?.sandbox(inner) ?? inner
    const state = CellTurn.make({
      session: "lab",
      seat: "lab:fake",
      modelParams: ModelRequest.GenerationParams.make(),
      layers: ["lab"],
      capabilityEnvelope: [anything],
      placement: Option.none(),
      contextWindow: ContextWindow.make({
        modelId: "fake",
        segments: [
          { kind: "system", zone: "prefix", content: [ModelRequest.SystemPart.make({ text: "cell contract" })] },
          { kind: "transcript", zone: "tail", content: [ModelRequest.Message.user("start")] }
        ]
      }),
      maxFrames: plan.maxFrames ?? plan.replies.length + 1,
      readOnlyCap: 0,
      repeatCap: 0,
      narrowingCap: 0,
      unmovedCap: 0,
      unresolvedCap: 0,
      approvalChannel: plan.approvalChannel ?? false
    })
    // Loading either realm's runtime is a cost per process, not per run.
    startedAt = plan.time.now()
    const cpu = process.cpuUsage()
    const outcome = yield* CellTurn.run({ state, flows, ...(plan.limits === undefined ? {} : { limits: plan.limits }) })
      .pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            events.push(event)
            if (event._tag === "cell-produced") arrived = plan.time.now()
            if (event._tag === "cell-settled") toolMs += plan.time.now() - arrived
            plan.onEvent?.(event)
          })
        ),
        Effect.provide(EngineLike.layer(engine)),
        Effect.provide(Sandbox.layer(sandbox)),
        Effect.provide(
          inbox === undefined ? harness.Steering.layerNoop() : harness.Steering.layer({
            read: () => Effect.sync(() => inbox.queue),
            drain: () =>
              Effect.sync(() => {
                const drained = harness.Steering.drainAtClose(inbox.queue, Infinity)
                inbox.queue = drained.remaining
                return drained
              })
          })
        ),
        Effect.provide(agreeable),
        (effect) =>
          overlap === undefined
            ? effect
            : Effect.provideService(effect, Sandbox.Overlap!, overlap.overlap as never),
        Effect.result,
        Effect.exit
      )
    const wallMs = plan.time.now() - startedAt
    const used = process.cpuUsage(cpu)
    const hostMs = (used.user + used.system) / 1000
    if (Exit.isFailure(outcome) && !Cause.hasInterruptsOnly(outcome.cause)) {
      return yield* Effect.die(Cause.squash(outcome.cause))
    }
    return {
      wallMs,
      toolMs,
      hostMs,
      events,
      calls: events.flatMap((event) =>
        event._tag === "cell-call-settled"
          ? [JSON.stringify([event.flowName, event.identity, event.result])]
          : []
      ),
      requests: sent.map((request) => JSON.stringify(request)),
      failure: Exit.isSuccess(outcome) && outcome.value._tag === "Failure" ? outcome.value.failure : undefined,
      interrupted: Exit.isFailure(outcome),
      journal,
      report: ahead?.report() ?? overlap?.counts ?? {}
    }
  })
  const sent: Array<ModelRequest.ModelRequest> = []
  let startedAt = 0
  return Effect.runPromise(Effect.scoped(program))
}

/** A reply holding one cell, with prose in front of it and, when asked, after it. */
export const reply = (cell: string, before = "Next step.", after = ""): string =>
  `${before}\n\n\`\`\`cell\n${cell}\n\`\`\`\n${after}`

