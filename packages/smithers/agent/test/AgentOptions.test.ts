import type * as SecureRandom from "effect/crypto/SecureRandom"
/**
 * `Agent.Options` in combination, not one flag at a time.
 *
 * `Agent.test.ts` proves each declaration reaches the boundary. What it does
 * not do is cross them, and the crossings are where the meaning of one option
 * depends on another: memory only occupies a segment when its text is
 * non-empty, an envelope decides per flow rather than per run, a markdown flow
 * is callable only when a prompt runner exists, a discovered flow is callable
 * only when an implementation is bound, and a resolved context window of zero
 * turns compaction off however crowded the window gets.
 *
 * Every case here runs the production composition inside one real durable flow
 * execution, with a scripted provider and an in-memory registry.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as Capability from "@smthrs/capability/Capability"
import * as Permission from "@smthrs/capability/Permission"
import { FlowEngine } from "@smthrs/engine"
import { Flow, FlowRuntime } from "@smthrs/flow"
import * as AgentEvent from "@smthrs/harness/AgentEvent"
import * as Cell from "@smthrs/harness/Cell"
import type * as CellCalls from "@smthrs/harness/CellCalls"
import * as CellTurn from "@smthrs/harness/CellTurn"
import * as ContextWindow from "@smthrs/harness/ContextWindow"
import { HarnessError } from "@smthrs/harness/HarnessError"
import * as Monitor from "@smthrs/harness/Monitor"
import type * as Relevance from "@smthrs/harness/Relevance"
import * as Steering from "@smthrs/harness/Steering"
import type * as SnapshotRecorder from "@smthrs/memory/SnapshotRecorder"
import * as MemorySource from "@smthrs/memory/Source"
import * as Evaluator from "@smthrs/model/Evaluator"
import * as Model from "@smthrs/model/Model"
import * as ModelError from "@smthrs/model/ModelError"
import * as ModelEvent from "@smthrs/model/ModelEvent"
import * as ModelRequest from "@smthrs/model/ModelRequest"
import type * as Route from "@smthrs/model/Route"
import { Node } from "@smthrs/plan"
import * as Descriptor from "@smthrs/registry/Descriptor"
import * as Registry from "@smthrs/registry/Registry"
import { RegistryError } from "@smthrs/registry/RegistryError"
import { Cause, Deferred, Effect, Exit, Layer, Option, Schema, Scope, Stream } from "effect"
import type * as EffectDigest from "effect/crypto/Digest"
import { describe, expect, expectTypeOf, it } from "vitest"
import * as Agent from "../src/Agent.ts"
import type * as AgentAction from "../src/AgentAction.ts"
import type * as AgentSession from "../src/AgentSession.ts"
import * as Budget from "../src/Budget.ts"
import * as Checkpointed from "../src/Checkpointed.ts"
import type * as FlowEngineLike from "../src/FlowEngineLike.ts"
import { callId } from "../src/internal/CallIdentity.ts"
import { layer as scriptedCompletionJudge } from "../src/ScriptedJudge.ts"
import * as Seat from "../src/Seat.ts"
import * as SeatResolver from "../src/SeatResolver.ts"
import * as Safety from "./Safety.ts"

const prepared: Route.PreparedRequest = {
  routeId: "route-a",
  protocolId: "test-protocol",
  method: "POST",
  url: "https://example.invalid/v1/messages",
  publicHeaders: { "content-type": "application/json" },
  body: new TextEncoder().encode("{}"),
  bodyText: "{}"
}

const route: FlowEngineLike.RouteResolver = { prepare: () => Effect.succeed(prepared) }

/** A model that replies with one scripted cell per call and records requests. */
const scripted = (
  cells: ReadonlyArray<string>,
  requests: Array<ModelRequest.ModelRequest>
): Model.Model => {
  let index = 0
  return Model.make({
    stream: (request) =>
      Stream.suspend(() => {
        requests.push(request)
        const source = cells[index] ?? cells.at(-1) ?? "ctx.done(\"done\")"
        index++
        return Stream.fromIterable([
          ModelEvent.ModelEvent.TextStart({ type: "text-start", id: `cell-${index}` }),
          ModelEvent.ModelEvent.TextDelta({
            type: "text-delta",
            id: `cell-${index}`,
            text: "```cell\n" + source + "\n```"
          }),
          ModelEvent.ModelEvent.TextEnd({ type: "text-end", id: `cell-${index}` }),
          ModelEvent.ModelEvent.Settle({ type: "settle", stopReason: "stop" })
        ])
      })
  })
}

interface DescriptorOptions {
  readonly capabilities?: ReadonlyArray<string> | undefined
  readonly markdown?: boolean | undefined
  readonly modelInvocable?: boolean | undefined
}

const descriptor = (name: string, options: DescriptorOptions = {}): Descriptor.FlowDescriptor =>
  new Descriptor.FlowDescriptor({
    name,
    description: `The ${name} flow.`,
    body: options.markdown === true
      ? new Descriptor.BodyRefMarkdown({ path: `/flows/${name}/flow.md`, baseDirectory: `/flows/${name}` })
      : new Descriptor.BodyRefModule({ path: `/flows/${name}/flow.ts` }),
    input: new Descriptor.SchemaRefNone(),
    output: new Descriptor.SchemaRefNone(),
    model: Option.none(),
    flows: [],
    capabilities: options.capabilities ?? [],
    effects: { reads: [], writes: [], mode: "hermetic", onConflict: "serialize", tier: "sealed" },
    placement: Option.none(),
    modelInvocable: options.modelInvocable ?? true,
    path: `/flows/${name}`,
    frontmatter: {},
    provenance: new Descriptor.Provenance({ source: "test", root: "/flows" })
  })

/**
 * One in-memory registry answering both `visible` — what the model is shown —
 * and `getOption` — what the boundary resolves against, so the fixture cannot
 * fake the two apart.
 */
const registryOf = (
  entries: ReadonlyArray<Descriptor.FlowDescriptor>,
  prompts: Record<string, string> = {}
): Registry.Registry => {
  const byName = new Map(entries.map((entry) => [entry.name, entry]))
  return Registry.makeNoop({
    list: () => Effect.succeed(entries),
    visible: () => Effect.succeed(entries),
    getOption: (name) => Effect.succeed(Option.fromNullishOr(byName.get(name))),
    runPrompt: (name) =>
      name in prompts
        ? Effect.succeed(prompts[name]!)
        : Effect.fail(new RegistryError({ code: "not_prompt_flow", message: `${name} has no prompt body` }))
  })
}

type Outcome =
  | { readonly _tag: "completed"; readonly value: unknown }
  | { readonly _tag: "failed"; readonly error: unknown }
  | { readonly _tag: "suspended" }

const classify = (exit: Exit.Exit<unknown, unknown>): Outcome =>
  Exit.isSuccess(exit)
    ? { _tag: "completed", value: exit.value }
    : Cause.hasInterruptsOnly(exit.cause)
    ? { _tag: "suspended" }
    : { _tag: "failed", error: Cause.squash(exit.cause) }

/** The one flow every `drive` execution registers; its body is inert. */
const driveFlow = Flow.make("agent/test/agent-options", {
  payload: {},
  success: Schema.Unknown,
  error: Schema.Unknown,
  body: () => Node.succeed(undefined)
})

/** Runs one body as the whole of one real durable flow execution. */
const drive = <A, E>(
  body: Effect.Effect<
    A,
    E,
    (EffectDigest.Digest | SecureRandom.SecureRandom) | FlowRuntime.FlowRuntime | FlowRuntime.FlowInstance
  >
): Promise<Outcome> =>
  Effect.gen(function*() {
    const engine = yield* FlowRuntime.FlowRuntime
    const scope = yield* Effect.scope
    const settled = Deferred.makeUnsafe<Outcome>()
    yield* engine.register(driveFlow, () =>
      Effect.onExit(body, (exit) => Effect.asVoid(Deferred.succeed(settled, classify(exit))))).pipe(
        Scope.provide(scope)
      )
    yield* engine.execute(driveFlow, { executionId: "exec-1", payload: {}, discard: true })
    return yield* Deferred.await(settled)
  }).pipe(Effect.provide(Layer.merge(FlowEngine.layerMemory, NodeCrypto.layer)), Effect.scoped, Effect.runPromise)

type RunOptions = Omit<Agent.Options, "session" | "seat" | "prompt" | "registry"> & {
  readonly session?: string | undefined
  readonly prompt?: string | undefined
  readonly registry: Registry.Registry
  readonly model: Model.Model
  readonly contextWindowTokens?: number | undefined
  /** The judge; the offline completion judge when omitted. */
  readonly evaluator?: Layer.Layer<Evaluator.Evaluator> | undefined
  /** Run services a host provides around the run, beside the defaults. */
  readonly ambient?: {
    readonly steering: Steering.Source
    readonly observer: (event: AgentEvent.AgentEvent) => Effect.Effect<void>
    readonly parking: Budget.Parking["Service"]
  } | undefined
}

/** Runs the production agent with exactly the options a case declares. */
const collect = ({ ambient, evaluator, ...options }: RunOptions) =>
  Effect.gen(function*() {
    const agent = yield* Agent.Agent
    const events: Array<AgentEvent.AgentEvent> = []
    yield* agent.run({
      ...options,
      session: options.session ?? "session-1",
      prompt: options.prompt ?? "do the task",
      seat: Seat.make({
        id: "anthropic:test-model",
        modelId: "test-model",
        model: options.model,
        route,
        contextWindowTokens: options.contextWindowTokens ?? 0
      })
    }).pipe(
      Stream.runForEach((event) => Effect.sync(() => events.push(event))),
      (run) =>
        ambient === undefined ? run : run.pipe(
          Effect.provideService(Steering.Source, ambient.steering),
          Effect.provideService(AgentEvent.Observer, ambient.observer),
          Effect.provideService(Budget.Parking, ambient.parking)
        ),
      Effect.provide(Layer.merge(Agent.layerDefaults, evaluator ?? scriptedCompletionJudge))
    )
    return events
  }).pipe(Effect.provide(Agent.layer), Effect.provide(Safety.layer))

const events = (outcome: Outcome): ReadonlyArray<AgentEvent.AgentEvent> => {
  expect(outcome._tag).toBe("completed")
  return outcome._tag === "completed" ? outcome.value as ReadonlyArray<AgentEvent.AgentEvent> : []
}

/** Every call refusal the cell was handed back, in order. */
const refusals = (settled: ReadonlyArray<AgentEvent.AgentEvent>): ReadonlyArray<string> =>
  settled.flatMap((event) =>
    event._tag === "cell-call-settled" && event.result.outcome === "failure" ? [event.result.message ?? ""] : []
  )

/** The output of the last `complete` transition the run applied. */
const completedOutput = (settled: ReadonlyArray<AgentEvent.AgentEvent>): string | undefined => {
  for (let index = settled.length - 1; index >= 0; index--) {
    const event = settled[index]!
    if (event._tag === "transition-applied" && event.transition._tag === "complete") return event.transition.output
  }
  return undefined
}

const systemTexts = (request: ModelRequest.ModelRequest): ReadonlyArray<string> =>
  request.system.map((part) => part.text)

const complete = "ctx.done(\"done\")"

/**
 * A cell that never completes and never repeats its context.
 *
 * The counter is not decoration. A sealed model step is keyed on the context
 * digest, so a cell that projects a byte-identical window every frame replays
 * one recorded provider call instead of making another, and a frame-budget
 * assertion counting provider calls would count the cache instead of the
 * budget.
 */
const keepGoing = `var seen = (typeof seen === "number" ? seen : 0) + 1
console.log("again " + seen)`

const memoryText = "<flows_memory_context>\n[bank/fact] remembered\n</flows_memory_context>"
const memory: MemorySource.Declared = {
  rows: [{ origin: "recall", bank: "bank", key: "fact", text: "remembered" }],
  digest: "memory-digest"
}
const emptyMemory: MemorySource.Declared = { rows: [], digest: "empty-digest" }

describe("system teaching crossed with memory", () => {
  const run = (declared: {
    readonly system?: ReadonlyArray<string> | undefined
    readonly memory?: MemorySource.Declared | undefined
  }) => {
    const requests: Array<ModelRequest.ModelRequest> = []
    return drive(
      collect({
        registry: registryOf([]),
        model: scripted([complete], requests),
        maxFrames: 2,
        ...declared
      })
    ).then((outcome) => {
      events(outcome)
      return systemTexts(requests[0]!)
    })
  }

  it("injects neither when neither is declared, and still teaches the cell contract", async () => {
    const texts = await run({})
    expect(texts.some((text) => text.includes(memoryText))).toBe(false)
    // The task is always a prefix segment, whatever else is declared.
    expect(texts.some((text) => text.includes("do the task"))).toBe(true)
  })

  it("injects system teaching alone, ahead of the task", async () => {
    const texts = await run({ system: ["first teaching", "second teaching"] })
    expect(texts.indexOf("first teaching")).toBeGreaterThanOrEqual(0)
    // Declaration order is preserved, and both land before the task.
    expect(texts.indexOf("first teaching")).toBeLessThan(texts.indexOf("second teaching"))
    expect(texts.indexOf("second teaching")).toBeLessThan(
      texts.findIndex((text) => text.includes("do the task"))
    )
    expect(texts.some((text) => text.includes(memoryText))).toBe(false)
  })

  it("injects a memory snapshot alone", async () => {
    const texts = await run({ memory })
    expect(texts.some((text) => text.includes(memoryText))).toBe(true)
  })

  it("orders system teaching ahead of memory when both are declared", async () => {
    const texts = await run({ system: ["first teaching"], memory })
    const teaching = texts.indexOf("first teaching")
    const remembered = texts.findIndex((text) => text.includes(memoryText))
    const task = texts.findIndex((text) => text.includes("do the task"))
    expect(teaching).toBeGreaterThanOrEqual(0)
    expect(teaching).toBeLessThan(remembered)
    expect(remembered).toBeLessThan(task)
  })

  it("injects nothing for a present-but-empty memory snapshot, declared beside system teaching", async () => {
    // An empty snapshot is not the same as an absent one to the caller, and
    // must be the same to the window: a zero-length segment would still cost
    // a declared digest and a boundary in every request.
    const withEmpty = await run({ system: ["first teaching"], memory: emptyMemory })
    const withNone = await run({ system: ["first teaching"] })
    expect(withEmpty).toEqual(withNone)
  })

  it("injects nothing for an empty memory snapshot declared with no system teaching", async () => {
    expect(await run({ memory: emptyMemory })).toEqual(await run({}))
  })
})

describe("opening memory in the run-start relevance reading", () => {
  const rows: ReadonlyArray<SnapshotRecorder.Row> = [
    { origin: "primer", bank: "bank", key: "note-1", text: "use pnpm" },
    { origin: "recall", bank: "bank", key: "deploy", text: "deploy from the release branch" },
    { origin: "recall", bank: "bank", key: "parser", text: "the parser lives in src/parse" }
  ]
  const declared: MemorySource.Declared = { rows, digest: "memory-digest" }
  const completion = {
    complete: { probability: 0.99 },
    overclaims: { probability: 0.01 },
    invented: { probability: 0.01 }
  }
  const run = (relevance: (items: ReadonlyArray<Relevance.Item>) => ReturnType<Evaluator.Script>) => {
    const asked: Array<ReadonlyArray<Relevance.Item>> = []
    const requests: Array<ModelRequest.ModelRequest> = []
    const evaluator = Evaluator.layerScripted((request) => {
      if (!Object.keys(request.questions).some((id) => id.startsWith("unnecessary_"))) return completion
      const items = (request.state as { readonly items: ReadonlyArray<Relevance.Item> }).items
      asked.push(items)
      return relevance(items)
    })
    return drive(
      collect({
        registry: registryOf([descriptor("lookup")]),
        model: scripted([complete], requests),
        maxFrames: 2,
        judged: true,
        instructions: [{ path: "AGENTS.md", text: "- Use pnpm.\n" }],
        memory: declared,
        evaluator
      })
    ).then((outcome) => ({ events: events(outcome), asked, texts: systemTexts(requests[0]!) }))
  }

  it("renders only the rows Jev keeps, judged in the one reading beside flows and instructions", async () => {
    const { asked, events: settled, texts } = await run((items) =>
      Object.fromEntries(
        items.map((item, index) => [`unnecessary_${index}`, { probability: item.id === "deploy" ? 0.95 : 0.1 }])
      )
    )
    expect(asked).toHaveLength(1)
    expect(asked[0]!.map((item) => [item.kind, item.id])).toEqual([
      ["flow", "lookup"],
      ["instruction", "AGENTS.md#0"],
      ["memory", "note-1"],
      ["memory", "deploy"],
      ["memory", "parser"]
    ])
    const kept = MemorySource.render([rows[0]!, rows[2]!])
    expect(texts).toContain(kept)
    expect(kept).toMatch(
      /^<flows_memory_context>\n\[primer:bank\] use pnpm\n\[bank\/parser\] .*\n<\/flows_memory_context>$/
    )
    expect(texts.join("\n")).not.toContain("deploy from the release branch")
    expect(texts.findIndex((text) => text === kept)).toBeLessThan(
      texts.findIndex((text) => text.includes("do the task"))
    )
    const relevance = settled.find((event) => event._tag === "relevance-settled")
    expect(relevance?._tag === "relevance-settled" ? relevance.withheld : []).toEqual([
      expect.objectContaining({ kind: "memory", id: "deploy" })
    ])
  })

  it("drops the memory segment when every row is withheld", async () => {
    const { texts } = await run((items) =>
      Object.fromEntries(
        items.map((item, index) => [`unnecessary_${index}`, { probability: item.kind === "memory" ? 0.99 : 0 }])
      )
    )
    expect(texts.some((text) => text.includes("<flows_memory_context>"))).toBe(false)
    expect(texts.some((text) => text.includes("- Use pnpm."))).toBe(true)
  })

  it("keeps every row and journals decision-unjudged when Jev cannot answer", async () => {
    const { events: settled, texts } = await run(() =>
      Effect.fail(new Evaluator.EvaluatorError({ code: "unreachable", message: "down" }))
    )
    expect(texts).toContain(MemorySource.render(rows))
    expect(settled.filter((event) => event._tag === "decision-unjudged")).toEqual([
      expect.objectContaining({ classifier: "relevance/unnecessary", frame: 0, items: 5 })
    ])
    expect(settled.some((event) => event._tag === "relevance-settled")).toBe(false)
  })
})

describe("the static stance", () => {
  const run = (declared: Pick<RunOptions, "judged" | "supervisor">) => {
    const requests: Array<ModelRequest.ModelRequest> = []
    return drive(
      collect({ registry: registryOf([]), model: scripted([keepGoing, complete], requests), maxFrames: 3, ...declared })
    ).then((outcome) => {
      const armed = events(outcome).find((event) => event._tag === "discipline-armed")
      return {
        stance: armed?._tag === "discipline-armed" ? armed.stance : undefined,
        taught: requests.map((request) => systemTexts(request).filter((text) => text.startsWith("Stance: ")))
      }
    })
  }

  it("teaches a judged run careful by default, every frame, and journals it", async () => {
    const { stance, taught } = await run({ judged: true })
    expect(stance).toBe("careful")
    expect(taught.length).toBeGreaterThanOrEqual(2)
    for (const texts of taught) expect(texts).toEqual([Monitor.carefulText])
  })

  it("teaches the stance a judged run selects", async () => {
    const { stance, taught } = await run({ judged: true, supervisor: { stance: "paranoid" } })
    expect(stance).toBe("paranoid")
    expect(taught[0]).toEqual([Monitor.paranoidText])
  })

  it("teaches an unjudged run no stance, whatever it selects", async () => {
    const { stance, taught } = await run({ supervisor: { stance: "paranoid" } })
    expect(stance).toBeUndefined()
    for (const texts of taught) expect(texts).toEqual([])
  })
})

describe("the contract profile", () => {
  /** The contract text `CellTurn.teach` renders for a profile. */
  const contractOf = (profile: CellTurn.Profile) =>
    ContextWindow.render(CellTurn.teach(ContextWindow.empty("test-model"), [], undefined, undefined, profile))
      .system[0]!.text

  const run = (declared: Pick<RunOptions, "profile" | "repeatCap" | "narrowingCap" | "environment">) => {
    const requests: Array<ModelRequest.ModelRequest> = []
    return drive(
      collect({
        registry: registryOf([descriptor("app/theme/set")]),
        model: scripted([keepGoing, "ctx.done(\"Dark mode is on.\")"], requests),
        maxFrames: 3,
        ...declared
      })
    ).then((outcome) => {
      const settled = events(outcome)
      const armed = settled.find((event) => event._tag === "discipline-armed")
      return {
        armed: armed?._tag === "discipline-armed" ? armed : undefined,
        output: completedOutput(settled),
        systems: requests.map(systemTexts)
      }
    })
  }

  it("teaches a conversation run the conversation contract every frame, with no tree or history facts", async () => {
    const { output, systems } = await run({ profile: "conversation" })
    expect(output).toBe("Dark mode is on.")
    expect(systems).toHaveLength(2)
    for (const system of systems) {
      expect(system.filter((text) => text.startsWith("JavaScript REPL"))).toEqual([contractOf("conversation")])
      expect(system).not.toContain(Checkpointed.unpinnedFact)
      expect(system.join("\n")).not.toContain("- History:")
      expect(system.join("\n")).toContain("app/theme/set")
    }
  })

  it("teaches a run that names no profile the workspace contract, as before profiles existed", async () => {
    for (const profile of [undefined, "workspace"] as const) {
      const { systems } = await run(profile === undefined ? {} : { profile })
      for (const system of systems) {
        expect(system.filter((text) => text.startsWith("JavaScript REPL"))).toEqual([contractOf("workspace")])
        expect(system).toContain(Checkpointed.unpinnedFact)
        expect(system.join("\n")).toContain("- History:")
      }
    }
  })

  it("states what the host declares about the checkout every frame, and nothing it did not", async () => {
    const silent = await run({})
    for (const system of silent.systems) {
      expect(system.join("\n")).not.toContain("holds a later fix")
      expect(system.join("\n")).not.toContain("- Locale:")
    }
    const declared = await run({ environment: { noLaterCommits: true, locale: "C.UTF-8" } })
    expect(declared.systems).toHaveLength(2)
    for (const system of declared.systems) {
      expect(system.join("\n")).toContain("no branch, tag, stash or reflog here holds a later fix")
      expect(system.join("\n")).toContain("- Locale: C.UTF-8")
    }
  })

  it("leaves a conversation run's code-evidence caps off unless it sets them", async () => {
    const conversation = await run({ profile: "conversation" })
    expect(conversation.armed).toMatchObject({ readOnlyCap: 0, repeatCap: 0, narrowingCap: 0 })
    const workspace = await run({})
    expect(workspace.armed).toMatchObject({
      readOnlyCap: 0,
      repeatCap: CellTurn.defaultRepeatFrames,
      narrowingCap: CellTurn.defaultNarrowingDemands
    })
    const explicit = await run({ profile: "conversation", repeatCap: 2, narrowingCap: 1 })
    expect(explicit.armed).toMatchObject({ repeatCap: 2, narrowingCap: 1 })
  })
})

describe("the capability envelope decides per flow", () => {
  // A refused call resolves with the failure envelope rather than throwing, so
  // both calls are observable in one frame — which is what the mixing case
  // needs.
  const both = `const results = []
for (const flow of ["fs/read", "fs/write"]) {
  const result = await ctx.call(flow, {})
  results.push(flow + ": " + (result.ok === false ? result.error.message : result))
}
ctx.done(results.join("\\n"))`

  const flows = [
    descriptor("fs/read", { capabilities: ["fs:read:**"] }),
    descriptor("fs/write", { capabilities: ["fs:write:**"] })
  ]

  const implementations = (executed: Array<string>): ReadonlyMap<string, CellCalls.Implementation> =>
    new Map<string, CellCalls.Implementation>(
      flows.map((flow) => [
        flow.name,
        (call) =>
          Effect.sync(() => {
            executed.push(call.flowName)
            return Cell.CallResult.new({ outcome: "success", value: "ran" })
          })
      ])
    )

  const run = (envelope: ReadonlyArray<Capability.CapabilityPattern> | undefined) => {
    const executed: Array<string> = []
    const requests: Array<ModelRequest.ModelRequest> = []
    return drive(
      collect({
        registry: registryOf(flows),
        model: scripted([both], requests),
        implementations: implementations(executed),
        capabilityEnvelope: envelope,
        // One frame only, so the completion is accepted as declared and each
        // flow is attempted exactly once.
        maxFrames: 1
      })
    ).then((outcome) => ({ executed, reported: completedOutput(events(outcome))?.split("\n") ?? [] }))
  }

  const pattern = (action: string, resource: string): Capability.CapabilityPattern =>
    Schema.decodeUnknownSync(Capability.CapabilityPattern)({ action, resource })

  it("grants nothing when the envelope is empty, which is the documented default", async () => {
    const result = await run([])
    expect(result.executed).toEqual([])
    expect(result.reported).toHaveLength(2)
    expect(result.reported.every((line) => line.includes("outside this run's capability envelope"))).toBe(true)
  })

  it("grants nothing when the envelope is absent, exactly as an empty one does", async () => {
    const absent = await run(undefined)
    const empty = await run([])
    expect(absent.executed).toEqual([])
    expect(absent.reported).toEqual(empty.reported)
  })

  it("admits both under a wildcard envelope", async () => {
    const result = await run([pattern("*", "**")])
    expect(result.executed).toEqual(["fs/read", "fs/write"])
    expect(result.reported).toEqual(["fs/read: ran", "fs/write: ran"])
  })

  it("admits one and refuses the other under a specific envelope", async () => {
    const result = await run([pattern("fs:read", "**")])
    expect(result.executed).toEqual(["fs/read"])
    expect(result.reported[0]).toBe("fs/read: ran")
    expect(result.reported[1]).toContain("fs:write:**")
    expect(result.reported[1]).toContain("outside this run's capability envelope")
  })
})

describe("the frame budget", () => {
  const run = (maxFrames: number | undefined, cells: ReadonlyArray<string> = [keepGoing]) => {
    const requests: Array<ModelRequest.ModelRequest> = []
    return drive(
      collect({ registry: registryOf([]), model: scripted(cells, requests), maxFrames })
    ).then((outcome) => {
      const settled = events(outcome)
      return {
        tags: settled.map((event) => event._tag),
        calls: requests.length,
        output: completedOutput(settled)
      }
    })
  }

  it("disarms a zero budget and keeps a positive budget bounded", async () => {
    const unlimited = await run(0, [keepGoing, complete])
    expect(unlimited.calls).toBe(2)
    expect(unlimited.output).toBe("done")
    const bounded = await run(1, [keepGoing, complete])
    expect(bounded.calls).toBe(1)
    expect(bounded.output).toBeUndefined()
  })

  it("spends the whole budget on a cell that never completes", async () => {
    expect((await run(4)).calls).toBe(4)
  })

  it("does not behave like the smallest budget when no budget is declared", async () => {
    // An undeclared budget is `CellTurn.defaultMaxFrames`, not zero: a run
    // that needs three frames to reach its answer gets them.
    const script = [keepGoing, keepGoing, complete]
    expect((await run(undefined, script)).output).toBe("done")
    expect((await run(1, script)).output).toBeUndefined()
  })
})

describe("authorize decides per call, and only when supplied", () => {
  const two = `await ctx.call("fs/read", {})
await ctx.call("fs/write", {})
ctx.done("done")`

  const flows = [descriptor("fs/read"), descriptor("fs/write")]

  const implementations = (executed: Array<string>): ReadonlyMap<string, CellCalls.Implementation> =>
    new Map<string, CellCalls.Implementation>(
      flows.map((flow) => [
        flow.name,
        (call) =>
          Effect.sync(() => {
            executed.push(call.flowName)
            return Cell.CallResult.new({ outcome: "success", value: "ran" })
          })
      ])
    )

  const run = (authorize: Agent.Options["authorize"]) => {
    const executed: Array<string> = []
    const requests: Array<ModelRequest.ModelRequest> = []
    return drive(
      collect({
        registry: registryOf(flows),
        model: scripted([two], requests),
        implementations: implementations(executed),
        capabilityEnvelope: [],
        authorize,
        maxFrames: 2
      })
    ).then((outcome) => ({ executed, outcome }))
  }

  it("runs both calls when no hook is supplied", async () => {
    const result = await run(undefined)
    expect(result.outcome._tag).toBe("completed")
    expect(result.executed).toEqual(["fs/read", "fs/write"])
  })

  it("stops at the one call the hook refuses, after the one it admitted", async () => {
    const result = await run((call) =>
      call.flowName === "fs/write"
        ? Effect.fail(new HarnessError({ code: "engine_failed", message: "fs/write is not permitted here" }))
        : Effect.void
    )

    // The admitted call ran and its effect stands; the refused one never
    // opened a boundary, and the refusal is the run's, not a value the cell
    // could catch and route around.
    expect(result.executed).toEqual(["fs/read"])
    expect(result.outcome._tag).toBe("failed")
    expect(JSON.stringify(result.outcome)).toContain("fs/write is not permitted here")
  })

  it("resolves a call the host denies in the cell as capability_refused with the host's message", async () => {
    const denied = `await ctx.call("fs/read", {})
const result = await ctx.call("fs/write", {})
ctx.done(result.ok === false ? result.error.code + " " + result.error.message : "not denied")`
    const executed: Array<string> = []
    const outcome = await drive(
      collect({
        registry: registryOf(flows),
        model: scripted([denied], []),
        implementations: implementations(executed),
        capabilityEnvelope: [],
        authorize: (call) =>
          call.flowName === "fs/write"
            ? Effect.fail(
              new HarnessError({
                code: "engine_failed",
                message: "Denied",
                cause: Permission.permissionDenied(Capability.make("fs:write", "x"), "permission request denied")
              })
            )
            : Effect.void,
        maxFrames: 1
      })
    )

    // A person said no. The cell reads that as a value and finishes; the run
    // does not die, and the refused flow never ran.
    expect(executed).toEqual(["fs/read"])
    expect(completedOutput(events(outcome))).toBe("capability_refused Denied")
  })

  it("does not charge the time authorization waits to the call ceiling", async () => {
    const one = `const result = await ctx.call("fs/write", {})
ctx.done(typeof result === "string" ? result : result.error.code)`
    const executed: Array<string> = []
    const outcome = await drive(
      collect({
        registry: registryOf(flows),
        model: scripted([one], []),
        implementations: implementations(executed),
        capabilityEnvelope: [],
        limits: { callMs: 100 },
        authorize: () => Effect.sleep("300 millis"),
        maxFrames: 1
      })
    )

    expect(executed).toEqual(["fs/write"])
    expect(completedOutput(events(outcome))).toBe("ran")
  })

  it("authorizes an admitted call once", async () => {
    const one = `await ctx.call("fs/write", {})
ctx.done("done")`
    let asked = 0
    const outcome = await drive(
      collect({
        registry: registryOf(flows),
        model: scripted([one], []),
        implementations: implementations([]),
        capabilityEnvelope: [],
        authorize: () => Effect.sync(() => void asked++),
        maxFrames: 1
      })
    )

    expect(completedOutput(events(outcome))).toBe("done")
    expect(asked).toBe(1)
  })
})

describe("a markdown flow needs a prompt runner", () => {
  const call = `const answer = await ctx.call("docs/summarise", { args: "the release notes" })
ctx.done(String(answer))`

  const flows = [descriptor("docs/summarise", { markdown: true })]

  const run = (
    promptRunner: CellCalls.PromptRunner | undefined,
    requests: Array<ModelRequest.ModelRequest> = []
  ) => {
    return drive(
      collect({
        registry: registryOf(flows, { "docs/summarise": "Summarise it." }),
        model: scripted([call], requests),
        promptRunner,
        capabilityEnvelope: [],
        // One frame only: a refused call raises inside the cell, and a second
        // frame would re-issue the same call and double every count.
        maxFrames: 1
      })
    ).then((outcome) => events(outcome))
  }

  it("never shows a markdown flow, nor runs one, when the host runs none", async () => {
    const requests: Array<ModelRequest.ModelRequest> = []
    const settled = await run(undefined, requests)
    // The catalog the model reads never names it, and no call reaches the host.
    expect(requests.length).toBeGreaterThan(0)
    expect(JSON.stringify(requests)).not.toContain("docs/summarise")
    expect(settled.some((event) => event._tag === "cell-call-settled")).toBe(false)
  })

  it("hands the rendered body to the runner the host did supply", async () => {
    const rendered: Array<string> = []
    const requests: Array<ModelRequest.ModelRequest> = []
    const settled = await run(({ text }) =>
      Effect.sync(() => {
        rendered.push(text)
        return Cell.CallResult.new({ outcome: "success", value: "summarised" })
      }), requests)

    expect(JSON.stringify(requests)).toContain("docs/summarise")
    expect(rendered).toEqual(["Summarise it."])
    expect(refusals(settled)).toEqual([])
  })
})

describe("markdown children run as nested runs of the same loop", () => {
  const worker = descriptor("worker", { markdown: true })
  /** The worker's rendered body: the one text that tells a child's request from its caller's. */
  const childTask = "CHILD-TASK: count the files."
  const call = `const answer = await ctx.call("worker", { args: "count" })
ctx.done(typeof answer === "string" ? "child said " + answer : JSON.stringify(answer))`

  interface Observed {
    readonly child: Agent.Child
    readonly event: AgentEvent.AgentEvent
  }

  const isChild = (request: ModelRequest.ModelRequest): boolean =>
    systemTexts(request).some((text) => text.includes(childTask))

  /** A seat for each declared child model, each recording what it was asked. */
  const childSeats = (asked: Array<{ readonly seat: string; readonly request: ModelRequest.ModelRequest }>) =>
    SeatResolver.make({
      resolve: (id) =>
        Effect.succeed(Seat.make({
          id,
          modelId: id.split(":")[1]!,
          model: Model.make({
            stream: (request) => {
              asked.push({ seat: id, request })
              return scripted([`ctx.done("from ${id}")`], []).stream(request)
            }
          }),
          route,
          contextWindowTokens: 0
        }))
    })

  /**
   * Runs one caller whose cell calls `worker`, routing every request the child
   * makes to `child` and every other to the caller's script.
   */
  const nested = async (declared: {
    readonly child: ReadonlyArray<string> | Model.Model
    readonly entries?: ReadonlyArray<Descriptor.FlowDescriptor> | undefined
    readonly parent?: ReadonlyArray<string> | undefined
    readonly maxFrames?: number | undefined
    readonly modelParams?: ModelRequest.GenerationParams | undefined
    readonly self?: string | undefined
    readonly seats?: SeatResolver.Service | undefined
    readonly envelope?: ReadonlyArray<Capability.CapabilityPattern> | undefined
    readonly authorize?: Agent.Options["authorize"]
    readonly implementations?: ReadonlyMap<string, CellCalls.Implementation> | undefined
    readonly ambient?: RunOptions["ambient"]
  }) => {
    const requests = { parent: [] as Array<ModelRequest.ModelRequest>, child: [] as Array<ModelRequest.ModelRequest> }
    const observed: Array<Observed> = []
    const caller = scripted(declared.parent ?? [call], requests.parent)
    const child = Array.isArray(declared.child)
      ? scripted(declared.child, requests.child)
      : declared.child as Model.Model
    const outcome = await drive(
      collect({
        registry: registryOf(declared.entries ?? [worker], { worker: childTask }),
        model: Model.make({ stream: (request) => (isChild(request) ? child : caller).stream(request) }),
        capabilityEnvelope: declared.envelope ?? [],
        maxFrames: declared.maxFrames ?? 1,
        modelParams: declared.modelParams,
        authorize: declared.authorize,
        implementations: declared.implementations,
        ambient: declared.ambient,
        children: {
          flows: [],
          seats: declared.seats ?? SeatResolver.makeNoop(),
          self: declared.self,
          observe: (child, event) => Effect.sync(() => void observed.push({ child, event }))
        }
      })
    )
    return { settled: events(outcome), requests, observed }
  }

  it("answers the call with the child's ctx.done text, from a child that sees no markdown flow", async () => {
    const { observed, requests, settled } = await nested({ child: ["ctx.done(\"forty-two\")"] })

    expect(completedOutput(settled)).toBe("child said forty-two")
    // The caller is shown the worker; the child, one level down, is not.
    expect(JSON.stringify(requests.parent[0])).toContain("The worker flow.")
    expect(requests.child).toHaveLength(1)
    expect(JSON.stringify(requests.child[0])).not.toContain("The worker flow.")
    // The child's frames are its own: the caller's stream opened one turn.
    expect(settled.filter((event) => event._tag === "turn-opened")).toHaveLength(1)
    // Every child event names the call that started it.
    const started = settled.find((event) => event._tag === "cell-call-started")
    expect(started?._tag).toBe("cell-call-started")
    const id = started?._tag === "cell-call-started" ? callId(started.call.identity) : ""
    expect(observed.length).toBeGreaterThan(0)
    for (const { child } of observed) {
      expect(child).toEqual({ callId: id, flow: "worker", session: `session-1/child/${id}` })
    }
    expect(observed.map(({ event }) => event._tag)).toContain("model-settled")
    expect(observed.map(({ event }) => event._tag)).toContain("transition-applied")
  })

  it("runs a child on the caller's seat and effort when the flow declares neither", async () => {
    const { requests, settled } = await nested({
      child: ["ctx.done(\"forty-two\")"],
      // A call may name its own time beside `args`, as a long child needs.
      parent: [`const answer = await ctx.call("worker", { args: "count", timeoutSeconds: 60 })
ctx.done(typeof answer === "string" ? "child said " + answer : JSON.stringify(answer))`],
      modelParams: ModelRequest.GenerationParams.make({ reasoningEffort: "medium" })
    })

    expect(completedOutput(settled)).toBe("child said forty-two")
    expect(requests.child.map((request) => [request.modelId, request.params.reasoningEffort])).toEqual([
      ["test-model", "medium"]
    ])
  })

  it("runs a child on the model and effort its own frontmatter declares", async () => {
    const asked: Array<{ readonly seat: string; readonly request: ModelRequest.ModelRequest }> = []
    const declaredWorker = new Descriptor.FlowDescriptor({
      ...worker,
      model: Option.some(["anthropic:child-model", "anthropic:child-backup"]),
      frontmatter: { effort: "low" }
    })
    const { requests, settled } = await nested({
      child: ["ctx.done(\"never asked\")"],
      entries: [declaredWorker],
      modelParams: ModelRequest.GenerationParams.make({ reasoningEffort: "medium" }),
      seats: childSeats(asked)
    })

    expect(completedOutput(settled)).toBe("child said from anthropic:child-model")
    // The caller's model answered only the caller.
    expect(requests.child).toEqual([])
    expect(asked.map(({ request, seat }) => [seat, request.modelId, request.params.reasoningEffort])).toEqual([
      ["anthropic:child-model", "child-model", "low"]
    ])
  })

  it.each(
    [
      {
        name: "answers on its primary when a fallback cannot be resolved",
        refused: [],
        missing: ["anthropic:b", "anthropic:c"],
        resolved: ["anthropic:a"],
        output: "child said from anthropic:a"
      },
      {
        name: "skips a fallback that cannot be resolved for the next one",
        refused: ["anthropic:a"],
        missing: ["anthropic:b"],
        resolved: ["anthropic:a", "anthropic:b", "anthropic:c"],
        output: "child said from anthropic:c"
      },
      {
        name: "fails naming the fallbacks that could not be resolved",
        refused: ["anthropic:a"],
        missing: ["anthropic:b", "anthropic:c"],
        resolved: ["anthropic:a", "anthropic:b", "anthropic:c"],
        output: "unavailable fallback seats: anthropic:b: anthropic:b has no credential; " +
          "anthropic:c: anthropic:c has no credential"
      }
    ] as ReadonlyArray<{
      readonly name: string
      readonly refused: ReadonlyArray<string>
      readonly missing: ReadonlyArray<string>
      readonly resolved: ReadonlyArray<string>
      readonly output: string
    }>
  )("resolves a child's declared fallbacks on demand: $name", async ({ missing, output, refused, resolved }) => {
    const answering = childSeats([])
    const asked: Array<string> = []
    const { settled } = await nested({
      child: ["ctx.done(\"never asked\")"],
      entries: [
        new Descriptor.FlowDescriptor({
          ...worker,
          model: Option.some(["anthropic:a", "anthropic:b", "anthropic:c"])
        })
      ],
      seats: SeatResolver.make({
        resolve: (id, declaredRole) =>
          Effect.suspend(() => {
            asked.push(id)
            // Every seat of the list is resolved for the role the list is under.
            expect(declaredRole).toBe("anthropic:a")
            if (missing.includes(id)) {
              return Effect.fail(new Seat.SeatUnresolved({ seat: id, message: `${id} has no credential` }))
            }
            return Effect.map(answering.resolve(id), (seat) =>
              refused.includes(id)
                ? Seat.make({
                  ...seat,
                  model: Model.make({
                    stream: () =>
                      Stream.fail(
                        new ModelError.ModelError({
                          code: "out_of_credit",
                          message: "empty",
                          httpStatus: 402,
                          quotaScope: "model"
                        })
                      )
                  })
                })
                : seat)
          })
      })
    })

    expect(asked).toEqual(resolved)
    expect(completedOutput(settled)).toContain(output)
  })

  it.each(
    [
      ["ends its frames without an answer", { child: [keepGoing] }, "without calling ctx.done"],
      [
        "fails its model call",
        {
          child: Model.make({
            stream: () => Stream.fail(new ModelError.ModelError({ code: "authentication", message: "no credential" }))
          })
        },
        "no credential"
      ],
      [
        "declares a model the host cannot resolve",
        {
          child: ["ctx.done(\"never asked\")"],
          entries: [new Descriptor.FlowDescriptor({ ...worker, model: Option.some("anthropic:missing") })],
          seats: SeatResolver.make({
            resolve: (id) =>
              Effect.fail(new Seat.SeatUnresolved({ seat: id, message: `No seat is configured for ${id}` }))
          })
        },
        "No seat is configured for anthropic:missing"
      ]
    ] as const
  )("resolves { ok: false } for a child that %s, and the caller goes on", async (_, declared, reason) => {
    const { settled } = await nested(declared)

    const output = completedOutput(settled)
    expect(output).toBeDefined()
    const answer = JSON.parse(output!) as { ok: boolean; error: { code: string; message: string; hint: string } }
    expect(answer).toMatchObject({ ok: false, error: { code: "flow_failed" } })
    expect(answer.error.message).toContain("The child run of worker failed")
    expect(answer.error.message).toContain(reason)
    expect(answer.error.hint).toBe(Cell.callFailureHint.flow_failed)
  })

  it.each(
    [
      // What discovery gives a markdown flow whose frontmatter names no `capabilities:`.
      ["admits", "*", "*", "**", "child said forty-two"],
      ["refuses", "*", "fs:read", "**", "needs *, which is outside this run's capability envelope"],
      // Neither one capability nor a pattern: nothing can cover it.
      ["refuses", "bogus", "*", "**", "needs bogus, which is outside this run's capability envelope"],
      // `?` matches the one resource `/app/*.txt`, but the child would read the
      // declaration as the set it names, `/app/secret.txt` included.
      [
        "refuses",
        "fs:read:/app/*.txt",
        "fs:read",
        "/app/?.txt",
        "needs fs:read:/app/*.txt, which is outside this run's capability envelope"
      ],
      ["admits", "fs:read:/app/a.txt", "fs:read", "/app/?.txt", "child said forty-two"]
    ] as const
  )(
    "%s a child that declares %s under a %s:%s envelope",
    async (verdict, declared, action, resource, expected) => {
      const { requests, settled } = await nested({
        child: ["ctx.done(\"forty-two\")"],
        entries: [new Descriptor.FlowDescriptor({ ...worker, capabilities: [declared] })],
        envelope: [Schema.decodeUnknownSync(Capability.CapabilityPattern)({ action, resource })]
      })

      expect(completedOutput(settled)).toContain(expected)
      expect(requests.child).toHaveLength(verdict === "admits" ? 1 : 0)
    }
  )

  it("runs a child on none of its caller's steering, parking or observer", async () => {
    const drained: Array<string | undefined> = []
    const parent: Array<string> = []
    const admitted: Array<string> = []
    const { observed, settled } = await nested({
      child: ["ctx.done(\"forty-two\")"],
      // A second frame for each run, so each drains at its first boundary.
      maxFrames: 2,
      ambient: {
        steering: Steering.makeNoop({
          drain: (input) =>
            Effect.succeed({
              inserts: [],
              seatChanges: [],
              remaining: Steering.empty(),
              queued: false,
              duplicate: false
            }).pipe(Effect.tap(() => Effect.sync(() => void drained.push(input.session))))
        }),
        observer: (event) => Effect.sync(() => void parent.push(event._tag)),
        parking: Budget.Parking.of({
          guardsTimeouts: true,
          park: (exceeded) => Effect.die(exceeded),
          trip: (timeout) => Effect.die(timeout),
          admit: (subject) => Effect.sync(() => (admitted.push(subject), { _tag: "proceed", continued: 0 }))
        })
      }
    })

    expect(completedOutput(settled)).toBe("child said forty-two")
    // The caller drained its own queue; the child drained none of it.
    expect(drained.length).toBeGreaterThan(0)
    expect(drained.every((session) => session === "session-1")).toBe(true)
    // The caller's guard admitted the caller's one model step, frame and call,
    // and nothing of the child's.
    expect(admitted.filter((subject) => subject.startsWith("key1_"))).toHaveLength(1)
    expect(admitted.some((subject) => subject.includes("/child/"))).toBe(false)
    // The child's events reach the caller only through \`observe\`, which
    // journals them as \`control.child.*\`; the caller's observer saw one turn.
    expect(parent.filter((tag) => tag === "turn-opened")).toHaveLength(1)
    expect(observed.map(({ event }) => event._tag)).toContain("turn-opened")
  })

  describe("a child keeps its caller's authorize hook and never parks on it", () => {
    const write = `const result = await ctx.call("fs/write", {})
ctx.done(result.ok === false ? result.error.code + " " + result.error.message : "wrote")`
    const requested = Permission.PermissionRequired.new({
      requestId: "perm-child",
      capability: Capability.make("fs:write", "x"),
      tier: "irreversible",
      meta: {}
    })
    const failure = (cause: unknown) => Effect.fail(new HarnessError({ code: "engine_failed", message: "Ask", cause }))

    it.each(
      [
        [
          "a denial as the caller's cell would",
          failure(Permission.permissionDenied(Capability.make("fs:write", "x"), "permission request denied")),
          "child said capability_refused Ask"
        ],
        [
          "a park as a refusal",
          failure(requested),
          "child said capability_refused Flow fs/write needs a person's approval for fs:write:x, which a child run cannot ask for."
        ],
        [
          "an encoded park as a refusal",
          failure(Schema.encodeUnknownSync(Permission.PermissionRequired)(requested)),
          "child said capability_refused Flow fs/write needs a person's approval for fs:write:x, which a child run cannot ask for."
        ]
      ] as const
    )("reads %s", async (_, verdict, expected) => {
      const asked: Array<string> = []
      const executed: Array<string> = []
      const { observed, settled } = await nested({
        child: [write],
        entries: [worker, descriptor("fs/write")],
        implementations: new Map<string, CellCalls.Implementation>([[
          "fs/write",
          (call) =>
            Effect.sync(() => {
              executed.push(call.flowName)
              return Cell.CallResult.new({ outcome: "success", value: "ran" })
            })
        ]]),
        authorize: (call) =>
          Effect.suspend(() => {
            asked.push(call.flowName)
            return call.flowName === "fs/write" ? verdict : Effect.void
          })
      })

      // The caller's hook admitted the worker and decided the child's write;
      // the write never ran, and neither run parked.
      expect(asked).toEqual(["worker", "fs/write"])
      expect(executed).toEqual([])
      expect(completedOutput(settled)).toBe(expected)
      expect([...settled, ...observed.map(({ event }) => event)].map((event) => event._tag)).not.toContain(
        "permission-required"
      )
    })

    it("fails the child, not the caller, when the hook fails for any other reason", async () => {
      const { settled } = await nested({
        child: [write],
        entries: [worker, descriptor("fs/write")],
        implementations: new Map(),
        authorize: (call) => call.flowName === "fs/write" ? failure("grant store down") : Effect.void
      })

      expect(JSON.parse(completedOutput(settled)!)).toMatchObject({
        ok: false,
        error: { code: "flow_failed", message: expect.stringContaining("Ask") }
      })
    })
  })

  it("hides only the run's own markdown flow: a module flow of the same name is still offered", async () => {
    const { requests } = await nested({
      child: [complete],
      entries: [descriptor("root")],
      parent: [complete],
      self: "root"
    })

    expect(JSON.stringify(requests.parent[0])).toContain("The root flow.")
  })

  it("never offers a run itself: its catalog is unchanged when it is the only markdown flow", async () => {
    const root = descriptor("root", { markdown: true })
    const plain: Array<ModelRequest.ModelRequest> = []
    events(
      await drive(collect({
        registry: registryOf([root], { root: "Do the root task." }),
        model: scripted([complete], plain),
        capabilityEnvelope: [],
        maxFrames: 1
      }))
    )
    const { requests, settled } = await nested({
      child: [complete],
      entries: [root],
      parent: [`const self = await ctx.call("root", { args: "" })
ctx.done(JSON.stringify(self))`],
      self: "root"
    })

    // Byte for byte the request a host with no children sends.
    expect(JSON.stringify(requests.parent[0])).toEqual(JSON.stringify(plain[0]))
    // A call to itself is refused as a flow it was never shown.
    expect(JSON.parse(completedOutput(settled)!)).toMatchObject({ ok: false, error: { code: "unknown_flow" } })
    expect(requests.child).toEqual([])
  })
})

describe("a discovered flow needs an implementation", () => {
  const call = `await ctx.call("fs/read", {})
ctx.done("done")`

  const run = (implementations: ReadonlyMap<string, CellCalls.Implementation> | undefined) => {
    const requests: Array<ModelRequest.ModelRequest> = []
    return drive(
      collect({
        registry: registryOf([descriptor("fs/read")]),
        model: scripted([call], requests),
        implementations,
        flows: [],
        capabilityEnvelope: [],
        maxFrames: 1
      })
    ).then((outcome) => events(outcome))
  }

  it("refuses the call catchably when nothing is bound for it", async () => {
    const refused = refusals(await run(undefined))
    expect(refused).toEqual(["Flow fs/read is discovered but this host has no implementation bound for it."])
  })

  it("refuses the same way for an implementation map that has no entry for it", async () => {
    const refused = refusals(await run(new Map()))
    expect(refused).toEqual(["Flow fs/read is discovered but this host has no implementation bound for it."])
  })

  it("runs the call when the host binds one, with an explicitly empty flow source list", async () => {
    const executed: Array<string> = []
    const settled = await run(
      new Map<string, CellCalls.Implementation>([[
        "fs/read",
        (target) =>
          Effect.sync(() => {
            executed.push(target.flowName)
            return Cell.CallResult.new({ outcome: "success", value: "ran" })
          })
      ]])
    )

    expect(executed).toEqual(["fs/read"])
    expect(refusals(settled)).toEqual([])
  })
})

describe("the resolved context window arms or disarms compaction", () => {
  /**
   * A model that answers with a cell that throws a very large message.
   *
   * That is the shape that grows a window: a raise is recorded as an
   * observation appended to the transcript, so every reply adds a segment
   * instead of replacing one, and the window crosses its budget within a few
   * frames. Prose served here until the reply a dead frame echoes back was
   * bounded; a test that grew a window that way would now be measuring a leak
   * rather than compaction.
   */
  const rambling = (requests: Array<unknown>): Model.Model =>
    Model.make({
      stream: (request) =>
        Stream.suspend(() => {
          requests.push(request)
          const cell = `throw new Error("detail ".repeat(8000))`
          return Stream.fromIterable([
            ModelEvent.ModelEvent.TextStart({ type: "text-start", id: `text-${requests.length}` }),
            ModelEvent.ModelEvent.TextDelta({
              type: "text-delta",
              id: `text-${requests.length}`,
              text: "```cell\n" + cell + "\n```"
            }),
            ModelEvent.ModelEvent.TextEnd({ type: "text-end", id: `text-${requests.length}` }),
            ModelEvent.ModelEvent.Settle({ type: "settle", stopReason: "stop" })
          ])
        })
    })

  const run = (contextWindowTokens: number) => {
    const requests: Array<unknown> = []
    return drive(
      collect({
        registry: registryOf([]),
        model: rambling(requests),
        contextWindowTokens,
        maxFrames: 5
      })
    ).then((outcome) => events(outcome).map((event) => event._tag))
  }

  it("compacts the crowded window when the seat reports a real budget", async () => {
    expect(await run(40_000)).toContain("compaction-settled")
  })

  it("disables compaction entirely when the seat reports zero", async () => {
    // Zero is `CellTurn`'s "compaction disabled", which is why
    // `SeatResolver.contextWindowTokensFor` never returns it: the same
    // crowded window goes to the provider untouched.
    expect(await run(0)).not.toContain("compaction-settled")
  })
})

describe("adapter prompt runner contracts", () => {
  it("exposes the underlying agent runner on both hosts", () => {
    expectTypeOf<AgentAction.Host["promptRunner"]>().toEqualTypeOf<Agent.Options["promptRunner"]>()
    expectTypeOf<AgentSession.Options["promptRunner"]>().toEqualTypeOf<Agent.Options["promptRunner"]>()
  })
})
