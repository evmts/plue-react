import type * as SecureRandom from "effect/crypto/SecureRandom"
/**
 * The system human-task action: what it puts in a plan, how it parks for an
 * answer, what it does with an answer it cannot accept, and how it settles when
 * the human runs out of attempts or the deadline passes.
 *
 * A restart between the park and the answer is proved twice. Here, by dropping
 * the runtime that parked and building another over the same durable record, so
 * the second process replays the refusal the first one recorded and parks on the
 * attempt the first one left open. And on
 * the real durable engine in `packages/smithers/flows/examples/34-human-task.ts`, which parks a
 * confirm on one SQLite-backed engine, drops it, and answers it from a second.
 *
 * Every deadline here is a step the case takes on the `TestClock`, so what the
 * timeout does is asserted rather than waited out.
 */
import { describe, expect, it } from "@effect/vitest"
import { FlowEngine } from "@smthrs/engine"
import { Action, DurableDeferred, Flow, FlowRuntime, Graph, HumanTask, Interpreter, Sleep } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Cause, Effect, Exit, Layer, Option, Schema } from "effect"
import type * as EffectDigest from "effect/crypto/Digest"
import { TestClock } from "effect/testing"
import { Buffer } from "node:buffer"
import * as BoundedJson from "../src/internal/BoundedJson.ts"
import { withCrypto } from "./Crypto.ts"
import { effect, pollUntil } from "./Harness.ts"
import { layerWired, makeInstance, makeMemoryState, type MemoryState } from "./MemoryFlowRuntime.ts"

/**
 * A case whose waits are steps it takes on the `TestClock`, so a deadline is
 * asserted rather than waited out.
 */
const timed = (
  name: string,
  body: () => Effect.Effect<void, unknown, (EffectDigest.Digest | SecureRandom.SecureRandom)>
) => it.effect(name, () => withCrypto(body().pipe(Effect.provide(TestClock.layer()))))

/**
 * The result an execution reaches once its forked fiber has got there, WITHOUT
 * moving the clock: every wait in these cases is a step the case takes itself,
 * so a helper that nudged the clock would blur the deadline it asserts.
 */
const reaches = <A, E, R>(
  poll: Effect.Effect<Option.Option<Flow.Result<A, E>>, FlowRuntime.FlowExecutionNotFound, R>,
  tag: Flow.Result<A, E>["_tag"]
): Effect.Effect<Flow.Result<A, E>, FlowRuntime.FlowExecutionNotFound, R> =>
  Effect.gen(function*() {
    const polled = yield* pollUntil(poll, (result) => result._tag === tag, { turns: 200 })
    if (Option.isSome(polled) && polled.value._tag === tag) return polled.value
    return yield* Effect.die(`the execution never reached ${tag}`)
  })

const wiredOver = (
  state: MemoryState,
  registration: Layer.Layer<never, never, FlowRuntime.FlowRuntime | Action.Implementations> = Layer.empty
): Layer.Layer<
  FlowRuntime.FlowRuntime | Action.Implementations,
  never,
  (EffectDigest.Digest | SecureRandom.SecureRandom)
> => layerWired(Layer.mergeAll(HumanTask.layer, registration), state)

const wired = (
  registration: Layer.Layer<never, never, FlowRuntime.FlowRuntime | Action.Implementations> = Layer.empty
): Layer.Layer<
  FlowRuntime.FlowRuntime | Action.Implementations,
  never,
  (EffectDigest.Digest | SecureRandom.SecureRandom)
> => wiredOver(makeMemoryState(), registration)

/**
 * The refusals a runtime RECORDED, in the order it recorded them: what a reader
 * of the durable record finds beside the answers those refusals judged.
 *
 * The fixture keys a recorded step by its dispatch, and a dispatch by the
 * action's name, so a rejection step is found by the name it carries.
 */
const rejectionsRecorded = (state: MemoryState): Array<unknown> =>
  Array.from(state.actions.entries()).flatMap(([id, recorded]) => {
    const [dispatch] = JSON.parse(id) as [string, number]
    const [, scope] = JSON.parse(dispatch) as [string, string, number]
    if (!scope.startsWith("HumanTask/") || !scope.includes("/rejected/")) return []
    if (!Exit.isSuccess(recorded)) return []
    const result = recorded.value
    return result._tag === "Complete" && Exit.isSuccess(result.exit) ? [result.exit.value] : []
  })

/**
 * Gives the runtime's forked fibers turns, WITHOUT moving the clock, until the
 * durable record holds `count` refusals.
 *
 * A case that steps a deadline after a refusal has to know the refusal has been
 * judged and the next attempt re-declared; the recorded refusal is the durable
 * evidence of exactly that, so it is what the case waits on.
 */
const refusalsReach = (state: MemoryState, count: number): Effect.Effect<void> =>
  Effect.gen(function*() {
    for (let turn = 0; turn < 200; turn++) {
      yield* Effect.yieldNow
      if (rejectionsRecorded(state).length >= count) return
    }
    return yield* Effect.die(`the record never held ${count} refusals`)
  })

/** A host flow for interpretations driven outside a registered execution. */
const Host = Flow.make("humanTask/host", { payload: {}, body: () => Node.succeed(undefined) })

const drive = <A, E>(
  body: Effect.Effect<
    A,
    E,
    | (EffectDigest.Digest | SecureRandom.SecureRandom)
    | FlowRuntime.FlowInstance
    | FlowRuntime.FlowRuntime
    | Action.Implementations
  >,
  instance: FlowRuntime.FlowInstance["Service"]
) =>
  withCrypto(
    body.pipe(
      Effect.provideService(FlowRuntime.FlowInstance, instance),
      Effect.provide(wired())
    )
  )

/** Records the answer a wait point of `Host`'s execution settles with. */
const record = (executionId: string, name: string, attempt: number, value: unknown) =>
  Effect.suspend(() => {
    const point = HumanTask.deferred(name, attempt)
    return HumanTask.answer({
      token: DurableDeferred.tokenFromExecutionId(point, { flow: Host, executionId }),
      value: value as typeof Schema.Json.Type
    })
  })

/** Parks each attempt before submitting its answer through the active-token CAS. */
const submitAnswers = (
  executionId: string,
  payload: typeof HumanTask.action.payloadSchema.Type,
  answers: ReadonlyArray<unknown>
) =>
  Effect.gen(function*() {
    for (const [index, answer] of answers.entries()) {
      const parked = yield* Flow.intoResult(
        Interpreter.interpret(HumanTask.action.call(payload))
      )
      if (parked._tag !== "Suspended") {
        return yield* Effect.die(`attempt ${index + 1} did not park before its answer`)
      }
      yield* record(executionId, payload.name, index + 1, answer)
    }
  })

describe("bounded durable JSON", () => {
  const limits: BoundedJson.Limits = {
    maxNodes: 16,
    maxDepth: 4,
    maxBytes: 256,
    maxStringBytes: 64,
    maxKeyBytes: 32,
    maxMembers: 8
  }
  const refused = (value: unknown, overrides: Partial<BoundedJson.Limits> = {}) =>
    !BoundedJson.admit(value, { ...limits, ...overrides }).ok

  it("counts every JSON string encoding branch exactly", () => {
    expect(BoundedJson.encodedStringBytes("", 2)).toBe(2)
    expect(BoundedJson.encodedStringBytes("a", 3)).toBe(3)
    expect(BoundedJson.encodedStringBytes("\"", 4)).toBe(4)
    expect(BoundedJson.encodedStringBytes("\\", 4)).toBe(4)
    expect(BoundedJson.encodedStringBytes("\u0000", 8)).toBe(8)
    expect(BoundedJson.encodedStringBytes("é", 4)).toBe(4)
    expect(BoundedJson.encodedStringBytes("€", 5)).toBe(5)
    expect(BoundedJson.encodedStringBytes("😀", 6)).toBe(6)
    expect(BoundedJson.encodedStringBytes("a", 2)).toBeUndefined()
    expect(BoundedJson.encodedStringBytes("\ud800", 100)).toBeUndefined()
    expect(BoundedJson.encodedStringBytes("\udc00", 100)).toBeUndefined()

    const everyControl = String.fromCharCode(...Array.from({ length: 0x20 }, (_, unit) => unit))
    const value = `${everyControl}"\\😀é€`
    expect(BoundedJson.encodedStringBytes(value, 1_000)).toBe(
      Buffer.byteLength(JSON.stringify(value))
    )
  })

  it("refuses every primitive resource overflow at the value's path", () => {
    expect(refused(null, { maxBytes: 3 })).toBe(true)
    expect(refused(true, { maxBytes: 3 })).toBe(true)
    expect(refused(123, { maxBytes: 2 })).toBe(true)
    expect(refused("a", { maxBytes: 2 })).toBe(true)
    expect(refused("aa", { maxStringBytes: 3 })).toBe(true)
    expect(refused([null], { maxDepth: 0 })).toBe(true)
    expect(refused([null], { maxNodes: 1 })).toBe(true)
    expect(refused(Number.POSITIVE_INFINITY)).toBe(true)
    expect(refused(undefined)).toBe(true)
  })

  it("admits only dense inert arrays with ordinary indexed members", () => {
    const invalidLength = new Proxy([], {
      getOwnPropertyDescriptor(target, key) {
        return key === "length"
          ? { configurable: false, enumerable: false, writable: true, value: "bad" }
          : Reflect.getOwnPropertyDescriptor(target, key)
      }
    })
    const accessor: Array<unknown> = []
    Object.defineProperty(accessor, "0", { enumerable: true, get: () => "no" })
    const hiddenExtra: Array<unknown> = [1]
    Object.defineProperty(hiddenExtra, "note", { value: true })
    const enumerableExtra: Array<unknown> = []
    Object.defineProperty(enumerableExtra, "note", { value: true, enumerable: true })
    const numericLookalike: Array<unknown> = []
    Object.defineProperty(numericLookalike, "4294967295", { value: true, enumerable: true })
    const symbolExtra: Array<unknown> = []
    Object.defineProperty(symbolExtra, Symbol("extra"), { value: true, enumerable: true })

    expect(refused(invalidLength)).toBe(true)
    expect(refused([1], { maxMembers: 0 })).toBe(true)
    expect(refused([], { maxBytes: 1 })).toBe(true)
    expect(refused(new Array(1))).toBe(true)
    expect(refused(accessor)).toBe(true)
    expect(refused([1n])).toBe(true)
    expect(BoundedJson.admit(hiddenExtra, limits)).toMatchObject({ ok: true, value: [1] })
    expect(refused(enumerableExtra)).toBe(true)
    expect(refused(numericLookalike)).toBe(true)
    expect(refused(symbolExtra)).toBe(true)
  })

  it("admits only plain descriptor-backed objects within member and byte limits", () => {
    const accessor = Object.defineProperty({}, "value", { enumerable: true, get: () => "no" })
    const symbol = Object.defineProperty({}, Symbol("value"), { enumerable: true, value: 1 })
    const invisible = Object.defineProperty({ visible: 1 }, "hidden", { value: 2 })
    const absentDescriptor = new Proxy({}, {
      ownKeys: () => ["ghost"],
      getOwnPropertyDescriptor: () => undefined
    })
    const hostilePrototype = new Proxy({}, {
      getPrototypeOf() {
        throw new Error("no")
      }
    })
    const nullPrototype = Object.assign(Object.create(null), { value: 1 })

    expect(refused(new Date())).toBe(true)
    expect(refused(hostilePrototype)).toBe(true)
    expect(BoundedJson.admit(absentDescriptor, limits)).toEqual({ ok: true, value: {} })
    expect(BoundedJson.admit(invisible, limits)).toMatchObject({ ok: true, value: { visible: 1 } })
    expect(refused(symbol)).toBe(true)
    expect(refused(accessor)).toBe(true)
    expect(refused({ a: 1, b: 2 }, { maxMembers: 1 })).toBe(true)
    expect(refused({}, { maxBytes: 1 })).toBe(true)
    expect(refused({ "\ud800": 1 })).toBe(true)
    expect(refused({ long: 1 }, { maxKeyBytes: 3 })).toBe(true)
    expect(refused({ a: 1 }, { maxBytes: 4 })).toBe(true)
    expect(refused({ a: 1n })).toBe(true)
    expect(BoundedJson.admit(nullPrototype, limits)).toMatchObject({ ok: true, value: { value: 1 } })
  })

  it("renders hostile and truncated diagnostics without malformed Unicode", () => {
    const cyclic: Record<string, unknown> = {}
    cyclic["self"] = cyclic
    expect(BoundedJson.scalarPrefix("😀x", 2)).toBe("😀")
    expect(BoundedJson.scalarPrefix("\ud800x", 2)).toBe("�x")
    expect(BoundedJson.scalarPrefix("\udc00x", 2)).toBe("�x")
    expect(BoundedJson.render(1n, 20)).toBe("1n")
    expect(BoundedJson.render(Symbol("x"), 20)).toBe("[symbol]")
    expect(BoundedJson.render(() => undefined, 20)).toBe("[function]")
    expect(BoundedJson.render(undefined, 20)).toBe("[undefined]")
    expect(BoundedJson.render(cyclic, 40)).toContain("cycle")
    expect(BoundedJson.render({ value: "long" }, 4)).toContain("dropped")
    expect(BoundedJson.render({ value: 1 }, 100)).toBe("{\"value\":1}")
  })
})

describe("HumanTask as a declaration", () => {
  it("is an ordinary declared action", () => {
    expect(HumanTask.tag).toBe("system/human-task")
    expect(HumanTask.action.name).toBe("system/human-task")
    expect(HumanTask.action.tier).toBe("sealed")
  })

  it("names one wait point per attempt, in the wait-for namespace", () => {
    expect(HumanTask.deferred("release", 1).name).toBe("WaitFor/release#1")
    expect(HumanTask.deferred("release", 2).name).toBe("WaitFor/release#2")
  })

  it("appears in a built graph as a keyed action-call node", () => {
    const Gated = Flow.make("humanTask/plan", {
      payload: { prompt: Schema.String },
      success: Schema.Json,
      error: HumanTask.HumanTaskFailed,
      body: ({ prompt }) => HumanTask.action.call({ name: "release", kind: "confirm", prompt })
    })
    const graph = Graph.build(Gated, { prompt: "Ship it?" })
    const node = Graph.nodes(graph).find((observed) => observed.kind === "ActionCall")

    expect(graph.diagnostics).toEqual([])
    expect(node?.ast).toEqual({
      _tag: "ActionCall",
      action: "system/human-task",
      payload: { name: "release", kind: "confirm", prompt: "Ship it?" }
    })
  })

  it("bounds persisted request text and option lists in the payload schema", () => {
    const decode = Schema.decodeUnknownSync(HumanTask.action.payloadSchema)
    expect(() =>
      decode({
        name: "release",
        kind: "ask",
        prompt: "x".repeat(HumanTask.maxPromptBytes)
      })
    ).toThrow(/prompt/)
    expect(() =>
      decode({
        name: "release",
        kind: "select",
        prompt: "Which?",
        options: Array.from({ length: HumanTask.maxOptions + 1 }, () => "x")
      })
    ).toThrow(/length/)
    expect(() =>
      decode({
        name: "release",
        kind: "json",
        prompt: "Choose.",
        schema: { enum: ["x".repeat(HumanTask.maxJsonStringBytes)] }
      })
    ).toThrow(/well-formed text/)
  })

  it("bounds the allow-list and each principal in the payload schema", () => {
    const decode = Schema.decodeUnknownSync(HumanTask.action.payloadSchema)
    const question = { name: "release", kind: "confirm", prompt: "Ship it?" }
    const atLimit = Array.from({ length: HumanTask.maxAllowedPrincipals }, (_, index) => `team/${index}`)
    expect(HumanTask.maxAllowedPrincipals).toBe(64)
    expect(decode({ ...question, allowedPrincipals: atLimit }).allowedPrincipals).toEqual(atLimit)
    expect(decode(question).allowedPrincipals).toBeUndefined()
    expect(() => decode({ ...question, allowedPrincipals: [...atLimit, "team/extra"] })).toThrow(/length/)
    expect(() => decode({ ...question, allowedPrincipals: [""] })).toThrow(/length/)
    expect(() => decode({ ...question, allowedPrincipals: ["x".repeat(HumanTask.maxOptionBytes)] }))
      .toThrow(/principal/)
    expect(() => decode({ ...question, allowedPrincipals: [7] })).toThrow(/string/)
    expect(() => decode({ ...question, allowedPrincipals: "local/operator" })).toThrow(/array/)
  })
})

describe("HumanTask.isPrincipalAllowed", () => {
  it("lets anyone through a question that names no allow-list", () => {
    expect(HumanTask.isPrincipalAllowed("local/operator")).toBe(true)
    expect(HumanTask.isPrincipalAllowed("", undefined)).toBe(true)
  })

  it("admits only exact members of the allow-list", () => {
    const allowed = ["local/operator", "team/release"]
    expect(HumanTask.isPrincipalAllowed("local/operator", allowed)).toBe(true)
    expect(HumanTask.isPrincipalAllowed("team/release", allowed)).toBe(true)
    expect(HumanTask.isPrincipalAllowed("local/intern", allowed)).toBe(false)
    // Exact string membership: no trimming, case folding, prefixes, or patterns.
    expect(HumanTask.isPrincipalAllowed("Local/Operator", allowed)).toBe(false)
    expect(HumanTask.isPrincipalAllowed("local/operator ", allowed)).toBe(false)
    expect(HumanTask.isPrincipalAllowed("local", allowed)).toBe(false)
    expect(HumanTask.isPrincipalAllowed("local/operator", ["*"])).toBe(false)
    expect(HumanTask.isPrincipalAllowed("local/operator", [])).toBe(false)
  })

  it("only narrows the host's own decision, never widens it", () => {
    const hostAllows = (principal: string) => principal === "local/operator" || principal === "local/intern"
    const mayAnswer = (principal: string, allowed?: ReadonlyArray<string>) =>
      hostAllows(principal) && HumanTask.isPrincipalAllowed(principal, allowed)
    // Naming a principal the host refuses grants that principal nothing.
    expect(mayAnswer("outside/attacker", ["outside/attacker"])).toBe(false)
    expect(mayAnswer("outside/attacker")).toBe(false)
    // Naming one of the host's principals shuts the others out.
    expect(mayAnswer("local/operator", ["local/operator"])).toBe(true)
    expect(mayAnswer("local/intern", ["local/operator"])).toBe(false)
    expect(mayAnswer("local/intern")).toBe(true)
  })
})

const rankingAtLimit = (extra: number) => {
  const options = Array.from({ length: 64 }, (_, index) => String(index).padEnd(4093, "x"))
  // Array brackets, 63 commas and 64 pairs of quotes cost 193 bytes.
  options[0] = options[0]!.slice(0, 4092 + extra)
  return options
}

describe("HumanTask.validate", () => {
  it("accepts a string for ask and refuses anything else", () => {
    expect(HumanTask.validate("looks good", { kind: "ask" })).toBeUndefined()
    const multilineAnswer = "\n".repeat((HumanTask.maxJsonStringBytes - 2) / 2)
    expect(Buffer.byteLength(JSON.stringify(multilineAnswer))).toBe(HumanTask.maxJsonStringBytes)
    expect(HumanTask.validate(multilineAnswer, { kind: "ask" })).toBeUndefined()
    expect(HumanTask.validate(3, { kind: "ask" })).toContain("string")
    expect(HumanTask.validate("x".repeat(HumanTask.maxJsonStringBytes), { kind: "ask" }))
      .toContain("encoded bytes")
  })

  it("accepts a boolean for confirm and refuses anything else", () => {
    expect(HumanTask.validate(true, { kind: "confirm" })).toBeUndefined()
    expect(HumanTask.validate("yes", { kind: "confirm" })).toContain("boolean")
  })

  it("accepts only a declared option for select", () => {
    expect(HumanTask.validate("ship", { kind: "select", options: ["ship", "hold"] })).toBeUndefined()
    expect(HumanTask.validate("burn", { kind: "select", options: ["ship", "hold"] })).toContain("burn")
    expect(HumanTask.validate("ship", { kind: "select" })).toContain("options")
    expect(HumanTask.validate("ship", {
      kind: "select",
      options: Array.from({ length: HumanTask.maxOptions + 1 }, () => "ship")
    })).toContain("limits")
    expect(HumanTask.validate("ship", {
      kind: "select",
      options: ["x".repeat(HumanTask.maxOptionBytes)]
    })).toContain("limits")
    expect(HumanTask.validate("ship", { kind: "select", options: [1 as never] })).toContain("limits")
  })

  it("requires the encoded permutation to fit the answer limit", () => {
    for (const extra of [0, 1]) {
      const options = rankingAtLimit(extra)
      expect(Buffer.byteLength(JSON.stringify(options))).toBe(HumanTask.maxAnswerBytes + extra)
      const complaint = HumanTask.validate([...options].reverse(), { kind: "rank", options })
      expect(complaint === undefined).toBe(extra === 0)
    }
  })

  it("accepts every permutation of the options for rank", () => {
    const request = { kind: "rank", options: ["speed", "cost", "safety"] } as const
    for (
      const ranking of [
        ["speed", "cost", "safety"],
        ["speed", "safety", "cost"],
        ["cost", "speed", "safety"],
        ["cost", "safety", "speed"],
        ["safety", "speed", "cost"],
        ["safety", "cost", "speed"]
      ]
    ) {
      expect(HumanTask.validate(ranking, request)).toBeUndefined()
    }
    expect(HumanTask.validate(["only"], { kind: "rank", options: ["only"] })).toBeUndefined()
    const widest = Array.from({ length: HumanTask.maxOptions }, (_, index) => `option-${index}`)
    expect(HumanTask.validate([...widest].reverse(), { kind: "rank", options: widest })).toBeUndefined()
  })

  it("refuses a rank answer that is not an array", () => {
    const request = { kind: "rank", options: ["speed", "cost"] } as const
    for (const value of ["speed", 2, true, null, undefined, { 0: "speed", 1: "cost", length: 2 }]) {
      expect(HumanTask.validate(value, request)).toBe("The answer must be an array that ranks every option.")
    }
  })

  it("refuses a ranking of the wrong length before reading its entries", () => {
    const request = { kind: "rank", options: ["speed", "cost", "safety"] } as const
    expect(HumanTask.validate([], request))
      .toBe("The ranking must list each of the 3 options exactly once, and it lists 0.")
    expect(HumanTask.validate(["speed", "cost"], request))
      .toBe("The ranking must list each of the 3 options exactly once, and it lists 2.")
    expect(HumanTask.validate(["speed", "cost", "safety", "speed"], request))
      .toBe("The ranking must list each of the 3 options exactly once, and it lists 4.")
    // An oversized answer is refused on its length alone: no entry is read.
    const oversized = new Proxy(new Array<string>(1_000_000), {
      get: (target, key, receiver) => {
        if (key === "length") return Reflect.get(target, key, receiver)
        throw new Error(`read entry ${String(key)}`)
      }
    })
    expect(HumanTask.validate(oversized, request)).toContain("it lists 1000000")
  })

  it("refuses a ranking that repeats an option, which also leaves one missing", () => {
    const request = { kind: "rank", options: ["speed", "cost", "safety"] } as const
    expect(HumanTask.validate(["speed", "cost", "speed"], request))
      .toBe("The ranking lists \"speed\" more than once.")
    expect(HumanTask.validate(["cost", "cost", "cost"], request))
      .toBe("The ranking lists \"cost\" more than once.")
  })

  it("refuses a ranking entry the question never offered", () => {
    const request = { kind: "rank", options: ["speed", "cost"] } as const
    expect(HumanTask.validate(["speed", "price"], request))
      .toBe("The ranking entry \"price\" is not one of speed, cost.")
    expect(HumanTask.validate(["speed", 2], request)).toBe("The ranking entry 2 is not one of speed, cost.")
    expect(HumanTask.validate([["speed"], "cost"], request)).toContain("is not one of speed, cost.")
    expect(HumanTask.validate(["Speed", "cost"], request)).toContain("\"Speed\"")
  })

  it("keeps rank diagnostics within the exported bound", () => {
    const options = Array.from({ length: HumanTask.maxOptions }, (_, index) => `${index}-${"o".repeat(64)}`)
    const ranking = [...options]
    ranking[0] = "x".repeat(HumanTask.maxOptionBytes)
    const unknown = HumanTask.validate(ranking, { kind: "rank", options })!
    expect(unknown).toContain("is not one of 0-ooo")
    expect(unknown.length).toBeLessThan(2 * HumanTask.maxDiagnosticChars + 128)

    const long = "y".repeat(HumanTask.maxOptionBytes - 2)
    const repeated = HumanTask.validate([long, long], { kind: "rank", options: [long, "short"] })!
    expect(repeated).toContain("more than once")
    expect(repeated.length).toBeLessThan(HumanTask.maxDiagnosticChars + 128)
    const duplicated = HumanTask.validate([long, long], { kind: "rank", options: [long, long] })!
    expect(duplicated).toContain("so no ranking can place it")
    expect(duplicated.length).toBeLessThan(HumanTask.maxDiagnosticChars + 128)
  })

  it("refuses a rank question whose options cannot be ranked", () => {
    expect(HumanTask.validate([], { kind: "rank" })).toBe("The question declares no options to choose from.")
    expect(HumanTask.validate([], { kind: "rank", options: [] }))
      .toBe("The question declares no options to choose from.")
    expect(HumanTask.validate(["speed", "cost", "speed"], { kind: "rank", options: ["speed", "cost", "speed"] }))
      .toBe("The question lists the option \"speed\" more than once, so no ranking can place it.")
    expect(HumanTask.validate([], {
      kind: "rank",
      options: Array.from({ length: HumanTask.maxOptions + 1 }, (_, index) => `option-${index}`)
    })).toContain("limits")
    expect(HumanTask.validate(["x"], { kind: "rank", options: ["x".repeat(HumanTask.maxOptionBytes)] }))
      .toContain("limits")
    expect(HumanTask.validate([1], { kind: "rank", options: [1 as never] })).toContain("limits")
  })

  it("accepts any JSON when a json task names no schema", () => {
    expect(HumanTask.validate({ any: [1, 2] }, { kind: "json" })).toBeUndefined()
  })

  it("checks a json answer against the bounded JSON Schema subset", () => {
    const schema = {
      type: "object",
      required: ["decision", "score"],
      properties: {
        decision: { enum: ["ship", "hold"] },
        score: { type: "integer" },
        notes: { type: "array", items: { type: "string" } },
        reviewer: { type: "string", nullable: true }
      }
    }
    expect(
      HumanTask.validate(
        { decision: "ship", score: 4, notes: ["fine"], reviewer: null },
        { kind: "json", schema }
      )
    ).toBeUndefined()
    expect(HumanTask.validate({ decision: "ship" }, { kind: "json", schema })).toContain("score")
    expect(HumanTask.validate({ decision: "burn", score: 4 }, { kind: "json", schema }))
      .toContain("decision")
    expect(HumanTask.validate({ decision: "ship", score: 1.5 }, { kind: "json", schema }))
      .toContain("integer")
    expect(HumanTask.validate({ decision: "ship", score: 4, notes: [7] }, { kind: "json", schema }))
      .toContain("notes")
    expect(HumanTask.validate("a string", { kind: "json", schema })).toContain("object")
  })

  it("matches object-valued enum members structurally", () => {
    const schema = { enum: [{ id: 1, details: { ready: false } }, "other"] }
    expect(
      HumanTask.validate({ details: { ready: false }, id: 1 }, { kind: "json", schema })
    ).toBeUndefined()
    expect(HumanTask.validate({ id: 2, details: { ready: false } }, { kind: "json", schema }))
      .toContain("must be one of")
    expect(HumanTask.validate({ id: 1 }, { kind: "json", schema })).toContain("must be one of")
    expect(HumanTask.validate({ ix: 1, details: { ready: false } }, { kind: "json", schema }))
      .toContain("must be one of")
  })

  it("matches array-valued enum members structurally", () => {
    const schema = { enum: [[1, { id: 2 }]] }
    expect(HumanTask.validate([1, { id: 2 }], { kind: "json", schema })).toBeUndefined()
    expect(HumanTask.validate([1, { id: 3 }], { kind: "json", schema })).toContain("must be one of")
    expect(HumanTask.validate([1], { kind: "json", schema })).toContain("must be one of")
    expect(HumanTask.validate({ 0: 1 }, { kind: "json", schema })).toContain("must be one of")
  })

  it("matches nested, null-valued, and false-valued enum members", () => {
    const nested = {
      type: "object",
      properties: { choice: { enum: [{ id: 1 }, "b"] } }
    }
    expect(HumanTask.validate({ choice: { id: 1 } }, { kind: "json", schema: nested })).toBeUndefined()
    expect(HumanTask.validate({ choice: { id: 2 } }, { kind: "json", schema: nested })).toContain("choice")
    expect(HumanTask.validate(null, { kind: "json", schema: { enum: [null, "none"] } })).toBeUndefined()
    expect(HumanTask.validate(false, { kind: "json", schema: { enum: [false, true] } })).toBeUndefined()
  })

  it("applies every sibling JSON Schema keyword conjunctively", () => {
    expect(HumanTask.validate(1, { kind: "json", schema: { type: "string", enum: [1] } }))
      .toContain("string")
    expect(HumanTask.validate({}, { kind: "json", schema: { required: ["x"] } }))
      .toContain("x")
    expect(HumanTask.validate({ x: 1 }, {
      kind: "json",
      schema: { properties: { x: { type: "string" } } }
    })).toContain("string")
    expect(HumanTask.validate([1], { kind: "json", schema: { items: { type: "string" } } }))
      .toContain("string")
    expect(HumanTask.validate(null, {
      kind: "json",
      schema: { type: "string", nullable: true, enum: ["x"] }
    })).toContain("one of")
  })

  it("checks every scalar type the subset covers, both ways", () => {
    const cases: ReadonlyArray<readonly [unknown, unknown, boolean]> = [
      [1.5, { type: "number" }, true],
      ["x", { type: "number" }, false],
      [Number.NaN, { type: "number" }, false],
      ["x", { type: "string" }, true],
      [1, { type: "string" }, false],
      [false, { type: "boolean" }, true],
      [0, { type: "boolean" }, false],
      [null, { type: "null" }, true],
      [0, { type: "null" }, false]
    ]
    for (const [value, schema, accepted] of cases) {
      const rejection = HumanTask.validate(value, { kind: "json", schema })
      expect([value, schema, rejection === undefined]).toEqual([value, schema, accepted])
    }
  })

  it("walks arrays and skips properties an answer leaves out", () => {
    const schema = {
      type: "object",
      properties: { notes: { type: "array", items: { type: "string" } }, extra: { type: "string" } }
    }
    // `extra` is absent and not required, so it is not checked at all.
    expect(HumanTask.validate({ notes: ["a"] }, { kind: "json", schema })).toBeUndefined()
    // An object schema that describes no properties accepts any object.
    expect(HumanTask.validate({ whatever: 1 }, { kind: "json", schema: { type: "object" } })).toBeUndefined()
    expect(HumanTask.validate({ notes: "a" }, { kind: "json", schema })).toContain("array")
    // An array with no declared items accepts whatever it holds.
    expect(HumanTask.validate({ mixed: [1, "a"] }, { kind: "json", schema: { type: "array" } }))
      .toContain("array")
    expect(HumanTask.validate([1, "a"], { kind: "json", schema: { type: "array" } })).toBeUndefined()
  })

  it("accepts a schema that describes nothing", () => {
    expect(HumanTask.validate({ anything: true }, { kind: "json", schema: { description: "free form" } }))
      .toBeUndefined()
  })

  it("refuses a schema the subset does not cover", () => {
    expect(HumanTask.validate({}, { kind: "json", schema: { type: "tuple" } })).toContain("tuple")
    expect(HumanTask.validate({}, { kind: "json", schema: { type: "object", minProperties: 1 } }))
      .toContain("minProperties")
    expect(HumanTask.validate({}, { kind: "json", schema: { enum: "ship" } })).toContain("enum")
    expect(HumanTask.validate({}, { kind: "json", schema: "a string" })).toContain("JSON Schema object")
    const cyclic: Record<string, unknown> = {}
    cyclic["items"] = cyclic
    expect(HumanTask.validate({}, { kind: "json", schema: cyclic })).toContain("cycle")
  })

  it("reads an answer's own properties, never the ones every object inherits", () => {
    // `"toString" in {}` is true, so a presence check written with `in` would
    // accept an answer that names none of what was required and would check a
    // property nobody answered.
    const required = { type: "object", required: ["constructor"] }
    const inherited = { type: "object", properties: { toString: { type: "string" } } }

    expect(HumanTask.validate({}, { kind: "json", schema: required })).toContain("constructor")
    expect(HumanTask.validate({ constructor: "mine" }, { kind: "json", schema: required })).toBeUndefined()
    expect(HumanTask.validate({}, { kind: "json", schema: inherited })).toBeUndefined()
    expect(HumanTask.validate({ toString: 1 }, { kind: "json", schema: inherited })).toContain("string")
  })

  it("bounds answer nodes at the exported limit", () => {
    const exact = Array.from({ length: HumanTask.maxAnswerNodes - 1 }, () => null)
    const over = [...exact, null]
    expect(HumanTask.validate(exact, { kind: "json", schema: { type: "array" } })).toBeUndefined()
    const rejection = HumanTask.validate(over, { kind: "json", schema: { type: "array" } })
    expect(rejection).toContain("too large to check")
    expect(rejection).toContain(String(over.length - 1))
  })

  it("truncates rendered diagnostics only after the exported limit", () => {
    const exact = HumanTask.validate("x".repeat(HumanTask.maxDiagnosticChars - 2), {
      kind: "select",
      options: ["ok"]
    })
    const over = HumanTask.validate("x".repeat(HumanTask.maxDiagnosticChars - 1), {
      kind: "select",
      options: ["ok"]
    })
    expect(exact).not.toContain("characters dropped")
    expect(over).toContain("1 characters dropped")
    expect(
      HumanTask.validate("no", { kind: "select", options: ["x".repeat(HumanTask.maxDiagnosticChars + 1)] })
    ).toContain("characters dropped")
    expect(
      HumanTask.validate("no", {
        kind: "json",
        schema: { enum: ["x".repeat(HumanTask.maxDiagnosticChars + 1)] }
      })
    ).toContain("characters dropped")
  })

  it("refuses unbounded and non-JSON answers without executing object code", () => {
    let calls = 0
    const accessor = Object.defineProperty({}, "answer", {
      enumerable: true,
      get() {
        calls++
        return "secret"
      }
    })
    const withToJson = {
      toJSON() {
        calls++
        return "secret"
      }
    }
    const cyclic: Record<string, unknown> = {}
    cyclic["self"] = cyclic
    const hostile = new Proxy({}, {
      ownKeys() {
        throw new Error("trap")
      }
    })
    const arrayWithNumericLookalike: Array<unknown> = []
    Object.defineProperty(arrayWithNumericLookalike, "4294967295", {
      value: "not an array index",
      enumerable: true
    })

    for (const value of [accessor, withToJson, cyclic, hostile, arrayWithNumericLookalike, 1n]) {
      expect(HumanTask.validate(value, { kind: "json" })).toBeDefined()
    }
    expect(calls).toBe(0)
    expect(
      HumanTask.validate("x".repeat(HumanTask.maxJsonStringBytes), { kind: "json" })
    ).toContain("encoded bytes")
    expect(
      HumanTask.validate({ ["x".repeat(HumanTask.maxJsonKeyBytes)]: true }, { kind: "json" })
    ).toContain("key")
  })

  it("keeps astral Unicode diagnostics well formed when truncating", () => {
    const rejection = HumanTask.validate("😀".repeat(HumanTask.maxDiagnosticChars), {
      kind: "select",
      options: ["ok"]
    })
    expect(rejection).toBeDefined()
    expect(new TextDecoder().decode(new TextEncoder().encode(rejection))).toBe(rejection)
  })
})

describe("HumanTask.validateSchema", () => {
  it("accepts a schema the subset can enforce, at every depth", () => {
    expect(
      HumanTask.validateSchema({
        type: "object",
        title: "Review",
        required: ["decision"],
        properties: {
          decision: { enum: ["ship", "hold"] },
          notes: { type: "array", items: { type: "string", nullable: true } }
        }
      })
    ).toBeUndefined()
  })

  it("names the path of the first keyword it cannot enforce", () => {
    expect(
      HumanTask.validateSchema({
        type: "object",
        properties: { score: { type: "integer", multipleOf: 2 } }
      })
    ).toContain("score")
    expect(
      HumanTask.validateSchema({ type: "array", items: { type: "string", pattern: "^a" } })
    ).toContain("items")
    expect(HumanTask.validateSchema({ type: "object", properties: ["decision"] })).toContain("properties")
    expect(HumanTask.validateSchema({ type: "tuple" })).toContain("tuple")
    expect(HumanTask.validateSchema({ enum: "ship" })).toContain("enum")
    expect(HumanTask.validateSchema(null)).toContain("JSON Schema object")
  })

  it("refuses malformed required and nullable declarations at their paths", () => {
    expect(HumanTask.validateSchema({ type: "object", required: "name" })).toContain("required")
    expect(HumanTask.validateSchema({ type: "object", required: [1] })).toContain("required.0")
    expect(HumanTask.validateSchema({ type: "object", required: ["name", "name"] })).toContain("duplicate")
    expect(HumanTask.validateSchema({ type: "object", nullable: "yes" })).toContain("nullable")
    expect(HumanTask.validateSchema({ enum: [] })).toContain("empty")
    expect(HumanTask.validateSchema({ title: 1 })).toContain("title")
    expect(HumanTask.validateSchema({ description: false })).toContain("description")
  })

  it("bounds schema depth at the exported limit", () => {
    const nested = (depth: number): unknown => {
      let schema: unknown = { type: "string" }
      for (let index = 0; index < depth; index++) schema = { type: "array", items: schema }
      return schema
    }

    expect(HumanTask.validateSchema(nested(HumanTask.maxSchemaDepth))).toBeUndefined()
    const complaint = HumanTask.validateSchema(nested(HumanTask.maxSchemaDepth + 1))
    expect(complaint).toContain(`depth of ${HumanTask.maxSchemaDepth}`)
    expect(complaint).toContain("items")
  })

  it("bounds schema nodes at the exported limit", () => {
    const schemaWithNodes = (nodes: number) => ({
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: nodes - 1 }, (_, index) => [`field${index}`, { type: "string" }])
      )
    })

    expect(HumanTask.validateSchema(schemaWithNodes(HumanTask.maxSchemaNodes))).toBeUndefined()
    const complaint = HumanTask.validateSchema(schemaWithNodes(HumanTask.maxSchemaNodes + 1))
    expect(complaint).toContain(`node count of ${HumanTask.maxSchemaNodes}`)
    expect(complaint).toContain(`field${HumanTask.maxSchemaNodes - 1}`)
  })

  it("bounds complete enum trees, not only schema objects", () => {
    expect(
      HumanTask.validateSchema({
        enum: [Array.from({ length: HumanTask.maxSchemaValueNodes }, () => null)]
      })
    ).toContain(String(HumanTask.maxSchemaValueNodes))

    let nested: unknown = "answer"
    for (let depth = 0; depth <= HumanTask.maxSchemaValueDepth; depth++) nested = [nested]
    expect(HumanTask.validateSchema({ enum: [nested] })).toContain("depth")
  })
})

describe("HumanTask parks", () => {
  effect("parks under the approval reason with the first attempt's token", () => {
    const instance = makeInstance(Host, "human-park")
    return Effect.gen(function*() {
      const result = yield* Flow.intoResult(
        Interpreter.interpret(
          HumanTask.action.call({ name: "release", kind: "confirm", prompt: "Ship it?" })
        )
      )
      expect(result._tag).toBe("Suspended")
      expect(instance.waiting).toEqual({
        reason: "approval",
        token: DurableDeferred.tokenFromExecutionId(HumanTask.deferred("release", 1), {
          flow: Host,
          executionId: "human-park"
        }),
        // The question travels with the park. A reader of the parked row can
        // render the gate without the action payload, which is the whole
        // reason a nested `HumanTask` used to be unanswerable from an inbox.
        request: JSON.stringify({
          task: "human",
          name: "release",
          kind: "confirm",
          prompt: "Ship it?",
          attempt: 1,
          maxAttempts: HumanTask.defaultMaxAttempts
        })
      })
    }).pipe(
      Effect.provideService(FlowRuntime.FlowInstance, instance),
      Effect.provide(wired())
    )
  })

  effect("re-parks on the next attempt's token when it cannot accept the answer", () => {
    const instance = makeInstance(Host, "human-reask")
    const payload = { name: "release", kind: "confirm", prompt: "Ship it?" } as const
    return drive(
      Effect.gen(function*() {
        yield* submitAnswers("human-reask", payload, ["yes please"])

        const result = yield* Flow.intoResult(
          Interpreter.interpret(HumanTask.action.call(payload))
        )

        expect(result._tag).toBe("Suspended")
        expect(instance.waiting).toEqual({
          reason: "approval",
          token: DurableDeferred.tokenFromExecutionId(HumanTask.deferred("release", 2), {
            flow: Host,
            executionId: "human-reask"
          }),
          // The re-ask declares the attempt it is on, so an inbox can say how
          // much of the budget a refused answer has already spent.
          request: JSON.stringify({
            task: "human",
            name: "release",
            kind: "confirm",
            prompt: "Ship it?",
            attempt: 2,
            maxAttempts: HumanTask.defaultMaxAttempts
          })
        })
      }),
      instance
    )
  })

  effect("publishes a rank question's options and the allow-list with the park", () => {
    const instance = makeInstance(Host, "human-rank-park")
    return Effect.gen(function*() {
      const result = yield* Flow.intoResult(
        Interpreter.interpret(
          HumanTask.action.call({
            name: "priorities",
            kind: "rank",
            prompt: "Order these.",
            options: ["speed", "cost", "safety"],
            allowedPrincipals: ["local/operator", "team/release"]
          })
        )
      )
      expect(result._tag).toBe("Suspended")
      expect(instance.waiting?.reason).toBe("approval")
      const question = JSON.parse(instance.waiting!.request!)
      expect(question).toEqual({
        task: "human",
        name: "priorities",
        kind: "rank",
        prompt: "Order these.",
        attempt: 1,
        maxAttempts: HumanTask.defaultMaxAttempts,
        options: ["speed", "cost", "safety"],
        // The question's own narrowing, for the host that authorizes answers.
        allowedPrincipals: ["local/operator", "team/release"]
      })
      expect(HumanTask.isPrincipalAllowed("team/release", question.allowedPrincipals)).toBe(true)
      expect(HumanTask.isPrincipalAllowed("local/intern", question.allowedPrincipals)).toBe(false)
    }).pipe(
      Effect.provideService(FlowRuntime.FlowInstance, instance),
      Effect.provide(wired())
    )
  })

  effect("re-asks a refused ranking, keeping the allow-list on every attempt", () => {
    const durable = makeMemoryState()
    const instance = makeInstance(Host, "human-rank-reask")
    const payload = {
      name: "priorities",
      kind: "rank",
      prompt: "Order these.",
      options: ["speed", "cost", "safety"],
      allowedPrincipals: ["local/operator"]
    } as const
    return Effect.gen(function*() {
      yield* submitAnswers("human-rank-reask", payload, [
        "speed",
        ["speed", "cost"],
        ["speed", "cost", "speed"],
        ["speed", "cost", "price"]
      ])

      const parked = yield* Flow.intoResult(Interpreter.interpret(HumanTask.action.call(payload)))
      expect(parked._tag).toBe("Suspended")
      expect(instance.waiting?.token).toBe(
        DurableDeferred.tokenFromExecutionId(HumanTask.deferred("priorities", 5), {
          flow: Host,
          executionId: "human-rank-reask"
        })
      )
      expect(JSON.parse(instance.waiting!.request!)).toMatchObject({
        kind: "rank",
        attempt: 5,
        options: ["speed", "cost", "safety"],
        allowedPrincipals: ["local/operator"]
      })
      expect(rejectionsRecorded(durable)).toEqual([
        { task: "priorities", attempt: 1, reason: "The answer must be an array that ranks every option." },
        {
          task: "priorities",
          attempt: 2,
          reason: "The ranking must list each of the 3 options exactly once, and it lists 2."
        },
        { task: "priorities", attempt: 3, reason: "The ranking lists \"speed\" more than once." },
        {
          task: "priorities",
          attempt: 4,
          reason: "The ranking entry \"price\" is not one of speed, cost, safety."
        }
      ])

      yield* record("human-rank-reask", "priorities", 5, ["safety", "speed", "cost"])
      const interpretation = yield* Interpreter.interpret(HumanTask.action.call(payload))
      expect(interpretation.value).toEqual(["safety", "speed", "cost"])
      expect(instance.suspended).toBe(false)
    }).pipe(
      Effect.provideService(FlowRuntime.FlowInstance, instance),
      Effect.provide(wiredOver(durable)),
      withCrypto
    )
  })

  effect("settles with the first answer it can accept", () =>
    drive(
      Effect.gen(function*() {
        const payload = { name: "release", kind: "confirm", prompt: "Ship it?" } as const
        yield* submitAnswers("human-accept", payload, ["yes please", true])

        const interpretation = yield* Interpreter.interpret(
          HumanTask.action.call(payload)
        )

        expect(interpretation.value).toBe(true)
      }),
      makeInstance(Host, "human-accept")
    ))

  effect("does not park again once an acceptable answer is recorded", () => {
    const instance = makeInstance(Host, "human-replay")
    const payload = { name: "release", kind: "confirm", prompt: "Ship it?" } as const
    return drive(
      Effect.gen(function*() {
        yield* submitAnswers("human-replay", payload, [true])

        const interpretation = yield* Interpreter.interpret(
          HumanTask.action.call(payload)
        )

        expect(interpretation.value).toBe(true)
        expect(instance.suspended).toBe(false)
      }),
      instance
    )
  })
})

describe("HumanTask gives up", () => {
  effect("fails once the attempt budget is spent, listing what it refused", () => {
    const instance = makeInstance(Host, "human-exhausted")
    const payload = {
      name: "release",
      kind: "confirm",
      prompt: "Ship it?",
      maxAttempts: 2
    } as const
    return drive(
      Effect.gen(function*() {
        yield* submitAnswers("human-exhausted", payload, ["yes", 1])

        const exit = yield* Effect.exit(
          Interpreter.interpret(HumanTask.action.call(payload))
        )

        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(exit.cause.reasons[0]).toMatchObject({
            error: {
              _tag: "@smthrs/flow/HumanTaskFailed",
              code: "rejected",
              task: "release",
              attempts: 2
            }
          })
        }
        expect(instance.suspended).toBe(false)
      }),
      instance
    )
  })

  effect("retains rejection diagnostics exactly to the cap and omits the tail", () => {
    const request = { kind: "select", options: ["ok"] } as const
    const maxValueChars = HumanTask.maxDiagnosticChars - 2
    const valuesAtLimit = (): Array<string> => {
      for (let count = 1; count <= 100; count++) {
        const base = Array.from({ length: count }, (_, index) => {
          const reason = HumanTask.validate("", request)!
          return `attempt ${index + 1}: ${reason}`.length
        }).reduce((sum, length) => sum + length, 0)
        if (base > HumanTask.maxRetainedRejectionChars) break
        if (base + count * maxValueChars < HumanTask.maxRetainedRejectionChars) continue
        let remaining = HumanTask.maxRetainedRejectionChars - base
        return Array.from({ length: count }, () => {
          const length = Math.min(maxValueChars, remaining)
          remaining -= length
          return "x".repeat(length)
        })
      }
      throw new Error("could not construct an exact retained-rejection boundary")
    }
    const values = valuesAtLimit()
    const run = (executionId: string, extra: ReadonlyArray<string>) => {
      const instance = makeInstance(Host, executionId)
      return drive(
        Effect.gen(function*() {
          const answers = [...values, ...extra]
          const payload = {
            name: "bounded",
            kind: "select",
            prompt: "Choose.",
            options: ["ok"],
            maxAttempts: answers.length
          } as const
          yield* submitAnswers(executionId, payload, answers)
          const exit = yield* Effect.exit(
            Interpreter.interpret(HumanTask.action.call(payload))
          )
          expect(Exit.isFailure(exit)).toBe(true)
          if (!Exit.isFailure(exit)) return []
          const failure = exit.cause.reasons.find(Cause.isFailReason)?.error
          expect(failure).toBeInstanceOf(HumanTask.HumanTaskFailed)
          return failure instanceof HumanTask.HumanTaskFailed ? failure.rejections : []
        }),
        instance
      )
    }

    return Effect.gen(function*() {
      const exact = yield* run("human-retained-exact", [])
      expect(exact.reduce((sum, entry) => sum + entry.length, 0)).toBe(HumanTask.maxRetainedRejectionChars)
      expect(exact.some((entry) => entry.includes("were omitted"))).toBe(false)

      const over = yield* run("human-retained-over", ["one more", "and another"])
      expect(over.reduce((sum, entry) => sum + entry.length, 0)).toBeLessThanOrEqual(
        HumanTask.maxRetainedRejectionChars
      )
      expect(over.at(-1)).toMatch(/\d+ further rejections were omitted\./)
    })
  })

  effect("refuses an attempt budget below one attempt before it parks", () => {
    const instance = makeInstance(Host, "human-no-budget")
    return drive(
      Effect.gen(function*() {
        const exit = yield* Effect.exit(
          Interpreter.interpret(
            HumanTask.action.call({ name: "release", kind: "confirm", prompt: "Ship it?", maxAttempts: 0 })
          )
        )

        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(exit.cause.reasons[0]).toMatchObject({
            error: { _tag: "@smthrs/flow/HumanTaskFailed", code: "request_invalid", attempts: 0 }
          })
        }
        expect(instance.suspended).toBe(false)
      }),
      instance
    )
  })

  effect("accepts the maximum attempt budget and refuses one more", () => {
    const acceptedInstance = makeInstance(Host, "human-max-budget")
    const refusedInstance = makeInstance(Host, "human-over-budget")
    return Effect.all([
      drive(
        Effect.gen(function*() {
          const result = yield* Flow.intoResult(
            Interpreter.interpret(
              HumanTask.action.call({
                name: "accepted",
                kind: "ask",
                prompt: "Answer.",
                maxAttempts: HumanTask.maxAttemptBudget
              })
            )
          )
          expect(result._tag).toBe("Suspended")
        }),
        acceptedInstance
      ),
      drive(
        Effect.gen(function*() {
          const result = yield* Flow.intoResult(
            Interpreter.interpret(
              HumanTask.action.call({
                name: "refused",
                kind: "ask",
                prompt: "Answer.",
                maxAttempts: HumanTask.maxAttemptBudget + 1
              })
            )
          )
          expect(result._tag).toBe("Complete")
          if (result._tag === "Complete" && Exit.isFailure(result.exit)) {
            expect(result.exit.cause.reasons[0]).toMatchObject({
              error: {
                _tag: "@smthrs/flow/HumanTaskFailed",
                code: "request_invalid",
                message: expect.stringContaining("stuck question")
              }
            })
          }
        }),
        refusedInstance
      )
    ], { discard: true })
  })

  effect("refuses a deadline no clock can keep before it parks", () => {
    // Each of these would reach `Duration.millis` unread, and each would fail
    // a different way: a negative length is a deadline that has ALREADY
    // passed, so the question would time out on the first park without anyone
    // being asked, and a due time past the safe-integer range is one no
    // durable clock records. Both are refused where the other unanswerable
    // questions are, as `request_invalid`. A NaN or infinite length is not a
    // payload the declaration admits at all: a recorded plan is canonical JSON,
    // which has no such number, so the payload schema refuses it, naming the
    // field, before the plan is written.
    const refused = (timeoutMs: number, executionId: string, sequenced = false) => {
      const instance = makeInstance(Host, executionId)
      const question = HumanTask.action.call({ name: "release", kind: "confirm", prompt: "Ship it?", timeoutMs })
      return drive(
        Effect.gen(function*() {
          yield* TestClock.adjust(1)
          const result = yield* Flow.intoResult(
            Interpreter.interpret(
              sequenced ? Node.succeed("ready").pipe(Node.bindPlanned(() => question)) : question
            )
          )

          expect(result._tag).toBe("Complete")
          if (result._tag === "Complete") {
            expect(Exit.isFailure(result.exit)).toBe(true)
            if (Exit.isFailure(result.exit)) {
              expect(result.exit.cause.reasons[0]).toMatchObject(
                Number.isFinite(timeoutMs) ?
                  {
                    _tag: "Fail",
                    error: {
                      _tag: "@smthrs/flow/HumanTaskFailed",
                      code: "request_invalid",
                      task: "release",
                      attempts: 0,
                      message: expect.stringContaining(`timeoutMs ${timeoutMs}`)
                    }
                  } :
                  {
                    _tag: "Die",
                    defect: { _tag: "SchemaError", message: expect.stringContaining("timeoutMs") }
                  }
              )
            }
          }
          expect(instance.suspended).toBe(false)
        }),
        instance
      )
    }

    return Effect.all([
      refused(Number.NaN, "human-deadline-nan"),
      refused(Number.NaN, "human-deadline-nan-sequenced", true),
      refused(Number.POSITIVE_INFINITY, "human-deadline-infinite-sequenced", true),
      refused(Number.POSITIVE_INFINITY, "human-deadline-infinite"),
      refused(Number.NEGATIVE_INFINITY, "human-deadline-negative-infinite"),
      refused(-5, "human-deadline-negative"),
      // A durable store records the timeout clock's due time as a safe integer.
      refused(2 ** 53, "human-deadline-past-safe"),
      refused(Number.MAX_SAFE_INTEGER, "human-deadline-due-overflow"),
      refused(Number.MAX_VALUE, "human-deadline-max-value")
    ], { discard: true })
  })

  effect("refuses an invalid attempt budget before it parks", () => {
    // `maxAttempts` is declared finite for the same reason `timeoutMs` is: a
    // plan cannot record NaN or Infinity, so the declaration refuses them,
    // naming the field. A fractional budget is a number the plan records, and
    // the task refuses it as an attempt count, where it refuses zero.
    const refused = (maxAttempts: number, executionId: string, sequenced = false) => {
      const instance = makeInstance(Host, executionId)
      const question = HumanTask.action.call({ name: "release", kind: "confirm", prompt: "Ship it?", maxAttempts })
      return drive(
        Effect.gen(function*() {
          const result = yield* Flow.intoResult(
            Interpreter.interpret(
              sequenced ? Node.succeed("ready").pipe(Node.bindPlanned(() => question)) : question
            )
          )

          expect(result._tag).toBe("Complete")
          if (result._tag === "Complete") {
            expect(Exit.isFailure(result.exit)).toBe(true)
            if (Exit.isFailure(result.exit)) {
              expect(result.exit.cause.reasons[0]).toMatchObject(
                Number.isFinite(maxAttempts) ?
                  {
                    _tag: "Fail",
                    error: {
                      _tag: "@smthrs/flow/HumanTaskFailed",
                      code: "request_invalid",
                      task: "release",
                      attempts: 0,
                      message: expect.stringContaining(`maxAttempts ${maxAttempts}`)
                    }
                  } :
                  {
                    _tag: "Die",
                    defect: { _tag: "SchemaError", message: expect.stringContaining("maxAttempts") }
                  }
              )
            }
          }
          expect(instance.suspended).toBe(false)
        }),
        instance
      )
    }

    return Effect.all([
      refused(Number.NaN, "human-budget-nan"),
      refused(Number.NaN, "human-budget-nan-sequenced", true),
      refused(Number.POSITIVE_INFINITY, "human-budget-infinite-sequenced", true),
      refused(Number.POSITIVE_INFINITY, "human-budget-infinite"),
      refused(Number.NEGATIVE_INFINITY, "human-budget-negative-infinite"),
      refused(1.5, "human-budget-fractional")
    ], { discard: true })
  })

  effect("keeps the plan's own refusal when no declaration explains it", () => {
    // The plan cannot be recorded because of a literal no declaration admitted:
    // a `succeed` is not a call, the task that reads another node's result
    // holds a placeholder rather than a literal, the task with a sound payload
    // is recordable even if it fails its schema, the sleep admits its
    // non-finite payload, and the task whose declaration did not survive
    // serialization has no schema to consult. None explains the plan failure
    // with a schema refusal, so the plan's own refusal stands.
    const instance = makeInstance(Host, "human-plan-unexplained")
    const asked = { name: "release", kind: "confirm", prompt: "Ship it?" } as const
    const detached = <A, E, R>(built: Node.Node<A, E, R>): Node.Node<A, E, R> =>
      Object.assign(Object.create(Object.getPrototypeOf(built) as object) as Node.Node<A, E, R>, {
        ast: JSON.parse(JSON.stringify(built.ast)) as Node.Ast
      })
    return drive(
      Effect.gen(function*() {
        const result = yield* Flow.intoResult(
          Interpreter.interpret(
            Node.all({
              unrecordable: Node.succeed(Number.NaN),
              sound: HumanTask.action.call(asked),
              unrelatedInvalid: HumanTask.action.call({ ...asked, name: "x".repeat(HumanTask.maxTaskNameBytes + 1) }),
              admittedNonFinite: Sleep.action.call({ millis: Number.NaN }),
              dependent: Node.succeed("Ship it?").pipe(
                Node.bindPlanned((prompt) => HumanTask.action.call({ ...asked, name: "dependent", prompt }))
              ),
              rehydrated: detached(HumanTask.action.call({ ...asked, name: "rehydrated" }))
            })
          )
        )

        expect(result._tag).toBe("Complete")
        if (result._tag === "Complete") {
          expect(Exit.isFailure(result.exit)).toBe(true)
          if (Exit.isFailure(result.exit)) {
            expect(result.exit.cause.reasons[0]).toMatchObject({
              _tag: "Fail",
              error: {
                _tag: "@smthrs/flow/InterpreterError",
                code: "uncanonical_payload",
                node: "root.all.unrecordable",
                message: expect.stringContaining("canonical JSON")
              }
            })
          }
        }
        expect(instance.suspended).toBe(false)
      }),
      instance
    )
  })

  effect("keeps a deadline of no time at all, which is a deadline that has passed", () => {
    const instance = makeInstance(Host, "human-deadline-zero")
    return drive(
      Effect.gen(function*() {
        const result = yield* Flow.intoResult(
          Interpreter.interpret(
            HumanTask.action.call({ name: "release", kind: "confirm", prompt: "Ship it?", timeoutMs: 0 })
          )
        )

        // Zero is a length, so the question is asked and its deadline is over:
        // `timeout`, not `request_invalid`.
        expect(result._tag).toBe("Complete")
        if (result._tag === "Complete" && Exit.isFailure(result.exit)) {
          expect(result.exit.cause.reasons[0]).toMatchObject({
            error: { _tag: "@smthrs/flow/HumanTaskFailed", code: "timeout", task: "release", attempts: 1 }
          })
        }
      }),
      instance
    )
  })

  effect("refuses an unrankable or unanswerable question before it parks", () => {
    const refused = (
      executionId: string,
      fields: Partial<typeof HumanTask.action.payloadSchema.Type>,
      message: string
    ) => {
      const instance = makeInstance(Host, executionId)
      return drive(
        Effect.gen(function*() {
          const exit = yield* Effect.exit(
            Interpreter.interpret(
              HumanTask.action.call({ name: "priorities", kind: "rank", prompt: "Order these.", ...fields })
            )
          )

          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) {
            expect(exit.cause.reasons[0]).toMatchObject({
              error: {
                _tag: "@smthrs/flow/HumanTaskFailed",
                code: "request_invalid",
                task: "priorities",
                attempts: 0,
                rejections: [],
                message
              }
            })
          }
          expect(instance.suspended).toBe(false)
          expect(instance.waiting).toBeUndefined()
        }),
        instance
      )
    }
    return Effect.all([
      refused(
        "human-rank-oversized",
        { options: rankingAtLimit(1) },
        HumanTask.validate(rankingAtLimit(1), { kind: "rank", options: rankingAtLimit(1) })!
      ),
      refused("human-rank-absent", {}, "system/human-task was called as a rank with no options to choose from."),
      refused(
        "human-rank-empty",
        { options: [] },
        "system/human-task was called as a rank with no options to choose from."
      ),
      refused(
        "human-rank-duplicate",
        { options: ["speed", "cost", "speed"] },
        "The question lists the option \"speed\" more than once, so no ranking can place it."
      ),
      refused(
        "human-nobody-allowed",
        { options: ["speed", "cost"], allowedPrincipals: [] },
        "system/human-task was called with an empty allowedPrincipals list, so nobody could ever answer. " +
          "Omit the field to leave the choice to the host."
      ),
      refused(
        "human-nobody-allowed-confirm",
        { kind: "confirm", allowedPrincipals: [] },
        expect.stringContaining("nobody could ever answer") as never
      )
    ], { discard: true })
  })

  effect("still offers a select whose options repeat", () => {
    const instance = makeInstance(Host, "human-select-duplicate")
    const payload = { name: "release", kind: "select", prompt: "Which?", options: ["ship", "ship"] } as const
    return drive(
      Effect.gen(function*() {
        yield* submitAnswers("human-select-duplicate", payload, ["ship"])
        const interpretation = yield* Interpreter.interpret(HumanTask.action.call(payload))
        expect(interpretation.value).toBe("ship")
      }),
      instance
    )
  })

  effect("refuses a schema outside the supported subset before it parks", () => {
    const instance = makeInstance(Host, "human-bad-schema")
    return drive(
      Effect.gen(function*() {
        const exit = yield* Effect.exit(
          Interpreter.interpret(
            HumanTask.action.call({
              name: "release",
              kind: "json",
              prompt: "Decide.",
              schema: { type: "object", properties: { score: { type: "integer", multipleOf: 2 } } }
            })
          )
        )

        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(exit.cause.reasons[0]).toMatchObject({
            error: { _tag: "@smthrs/flow/HumanTaskFailed", code: "request_invalid" }
          })
        }
        expect(instance.suspended).toBe(false)
      }),
      instance
    )
  })

  effect("refuses malformed required and nullable schemas before it parks", () => {
    const refused = (schema: typeof Schema.Json.Type, executionId: string, path: string) => {
      const instance = makeInstance(Host, executionId)
      return drive(
        Effect.gen(function*() {
          const result = yield* Flow.intoResult(
            Interpreter.interpret(
              HumanTask.action.call({ name: executionId, kind: "json", prompt: "Answer.", schema })
            )
          )
          expect(result._tag).toBe("Complete")
          if (result._tag === "Complete" && Exit.isFailure(result.exit)) {
            expect(result.exit.cause.reasons[0]).toMatchObject({
              error: {
                _tag: "@smthrs/flow/HumanTaskFailed",
                code: "request_invalid",
                message: expect.stringContaining(path)
              }
            })
          }
          expect(instance.suspended).toBe(false)
        }),
        instance
      )
    }

    return Effect.all([
      refused({ type: "object", required: "name" }, "human-required-string", "required"),
      refused({ type: "object", required: [1] }, "human-required-number", "required.0"),
      refused({ type: "object", nullable: "yes" }, "human-nullable-string", "nullable")
    ], { discard: true })
  })

  effect("refuses a schema on ask, confirm, and select questions", () => {
    const refused = (
      payload: typeof HumanTask.action.payloadSchema.Type,
      executionId: string
    ) => {
      const instance = makeInstance(Host, executionId)
      return drive(
        Effect.gen(function*() {
          const result = yield* Flow.intoResult(Interpreter.interpret(HumanTask.action.call(payload)))
          expect(result._tag).toBe("Complete")
          if (result._tag === "Complete" && Exit.isFailure(result.exit)) {
            expect(result.exit.cause.reasons[0]).toMatchObject({
              error: {
                _tag: "@smthrs/flow/HumanTaskFailed",
                code: "request_invalid",
                message: expect.stringContaining(`"${payload.kind}"`)
              }
            })
          }
        }),
        instance
      )
    }

    return Effect.all([
      refused(
        { name: "ask-schema", kind: "ask", prompt: "Ask.", schema: { type: "string" } },
        "human-ask-schema"
      ),
      refused(
        { name: "confirm-schema", kind: "confirm", prompt: "Confirm.", schema: { type: "boolean" } },
        "human-confirm-schema"
      ),
      refused(
        {
          name: "select-schema",
          kind: "select",
          prompt: "Select.",
          options: ["one"],
          schema: { type: "string" }
        },
        "human-select-schema"
      )
    ], { discard: true })
  })

  effect("keeps json schema validation and ignores a json option list", () =>
    drive(
      Effect.gen(function*() {
        const payload = {
          name: "json-schema",
          kind: "json",
          prompt: "Choose.",
          options: ["not-a-json-constraint"],
          schema: {
            type: "object",
            required: ["choice"],
            properties: { choice: { enum: [{ id: 1 }] } }
          }
        } as const
        yield* submitAnswers("human-json-schema", payload, [{ choice: { id: 1 } }])
        const checked = yield* Interpreter.interpret(
          HumanTask.action.call(payload)
        )
        expect(checked.value).toEqual({ choice: { id: 1 } })
      }),
      makeInstance(Host, "human-json-schema")
    ))

  effect("refuses a select task whose option list is empty", () => {
    const instance = makeInstance(Host, "human-empty-options")
    return drive(
      Effect.gen(function*() {
        const exit = yield* Effect.exit(
          Interpreter.interpret(
            HumanTask.action.call({ name: "pick", kind: "select", prompt: "Which?", options: [] })
          )
        )

        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(exit.cause.reasons[0]).toMatchObject({
            error: { _tag: "@smthrs/flow/HumanTaskFailed", code: "request_invalid" }
          })
        }
      }),
      instance
    )
  })

  effect("refuses a select task that declares no options before it parks", () => {
    const instance = makeInstance(Host, "human-invalid-request")
    return drive(
      Effect.gen(function*() {
        const exit = yield* Effect.exit(
          Interpreter.interpret(
            HumanTask.action.call({ name: "pick", kind: "select", prompt: "Which?" })
          )
        )

        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(exit.cause.reasons[0]).toMatchObject({
            error: { _tag: "@smthrs/flow/HumanTaskFailed", code: "request_invalid" }
          })
        }
        expect(instance.suspended).toBe(false)
      }),
      instance
    )
  })

  timed("fails with the timeout code when the deadline passes unanswered", () => {
    const Gated = Flow.make("humanTask/timeout", {
      payload: {},
      success: Schema.Json,
      error: HumanTask.HumanTaskFailed,
      body: () =>
        HumanTask.action.call({
          name: "release",
          kind: "confirm",
          prompt: "Ship it?",
          timeoutMs: 20
        })
    })
    const executionId = "human-timeout"
    return Effect.gen(function*() {
      yield* Effect.orDie(Gated.execute({}, { executionId, discard: true }))
      const parked = yield* Effect.orDie(reaches(Gated.poll(executionId), "Suspended"))
      expect(parked._tag).toBe("Suspended")

      // Nineteen of the declared twenty milliseconds: the question is still
      // open, because a deadline that had already fired would settle here.
      yield* TestClock.adjust("19 millis")
      expect((yield* Effect.orDie(reaches(Gated.poll(executionId), "Suspended")))._tag).toBe("Suspended")

      // The twentieth is the deadline.
      yield* TestClock.adjust("1 milli")
      const result = yield* Effect.orDie(reaches(Gated.poll(executionId), "Complete"))

      expect(result._tag).toBe("Complete")
      if (result._tag === "Complete") {
        expect(Exit.isFailure(result.exit)).toBe(true)
        if (Exit.isFailure(result.exit)) {
          expect(result.exit.cause.reasons[0]).toMatchObject({
            error: { _tag: "@smthrs/flow/HumanTaskFailed", code: "timeout", task: "release" }
          })
        }
      }
    }).pipe(Effect.provide(wired(Interpreter.layer(Gated))))
  })

  timed("settles with an answer that beats the deadline", () => {
    const Gated = Flow.make("humanTask/raced", {
      payload: {},
      success: Schema.Json,
      error: HumanTask.HumanTaskFailed,
      body: () =>
        HumanTask.action.call({
          name: "release",
          kind: "ask",
          prompt: "Why?",
          timeoutMs: 60_000
        })
    })
    const executionId = "human-raced"
    return Effect.gen(function*() {
      yield* Effect.orDie(Gated.execute({}, { executionId, discard: true }))
      yield* Effect.orDie(reaches(Gated.poll(executionId), "Suspended"))

      // The clock never reaches the deadline, so the only thing that can settle
      // this race is the answer.
      yield* TestClock.adjust("30 seconds")
      yield* HumanTask.answer({
        token: DurableDeferred.tokenFromExecutionId(HumanTask.deferred("release", 1), {
          flow: Gated,
          executionId
        }),
        value: "because"
      })
      const result = yield* Effect.orDie(reaches(Gated.poll(executionId), "Complete"))

      expect(result._tag === "Complete" && Exit.isSuccess(result.exit) && result.exit.value).toBe("because")
    }).pipe(Effect.provide(wired(Interpreter.layer(Gated))))
  })

  timed("keeps one deadline for the question across the attempts it re-asks on", () => {
    const Gated = Flow.make("humanTask/timeout-across-attempts", {
      payload: {},
      success: Schema.Json,
      error: HumanTask.HumanTaskFailed,
      body: () =>
        HumanTask.action.call({
          name: "release",
          kind: "confirm",
          prompt: "Ship it?",
          timeoutMs: 20,
          maxAttempts: 5
        })
    })
    const executionId = "human-timeout-across-attempts"
    const durable = makeMemoryState()
    return Effect.gen(function*() {
      yield* Effect.orDie(Gated.execute({}, { executionId, discard: true }))
      yield* Effect.orDie(reaches(Gated.poll(executionId), "Suspended"))

      // Half way through the deadline, an answer a confirm cannot accept sends
      // the question back to a second attempt.
      yield* TestClock.adjust("10 millis")
      yield* HumanTask.answer({
        token: DurableDeferred.tokenFromExecutionId(HumanTask.deferred("release", 1), {
          flow: Gated,
          executionId
        }),
        value: "yes, ship it"
      })
      yield* refusalsReach(durable, 1)

      // The second attempt did not restart the clock. At 19 of the 20 declared
      // milliseconds the question is still open; a per-attempt deadline would
      // have another 10 ms to run here and would leave the run suspended below.
      yield* TestClock.adjust("9 millis")
      expect((yield* Effect.orDie(reaches(Gated.poll(executionId), "Suspended")))._tag).toBe("Suspended")

      // Twenty milliseconds after the QUESTION was asked, it is over.
      yield* TestClock.adjust("1 milli")
      const result = yield* Effect.orDie(reaches(Gated.poll(executionId), "Complete"))

      expect(result._tag).toBe("Complete")
      if (result._tag === "Complete") {
        expect(Exit.isFailure(result.exit)).toBe(true)
        if (Exit.isFailure(result.exit)) {
          expect(result.exit.cause.reasons[0]).toMatchObject({
            error: { _tag: "@smthrs/flow/HumanTaskFailed", code: "timeout", task: "release", attempts: 2 }
          })
        }
      }
    }).pipe(Effect.provide(wiredOver(durable, Interpreter.layer(Gated))))
  })
})

describe("HumanTask records what it refused", () => {
  effect("records the refusal as a step of its own, naming the attempt it judged", () => {
    const durable = makeMemoryState()
    const instance = makeInstance(Host, "human-rejection-record")
    const payload = {
      name: "score",
      kind: "json",
      prompt: "How did it go?",
      schema: { type: "object", properties: { score: { type: "integer" } }, required: ["score"] }
    } as const
    return Effect.gen(function*() {
      yield* submitAnswers("human-rejection-record", payload, [{ score: "high" }])

      const result = yield* Flow.intoResult(
        Interpreter.interpret(HumanTask.action.call(payload))
      )

      // The run went back to waiting, and the reason it sent the answer back is
      // in the durable record rather than in a log stream nobody replays.
      expect(result._tag).toBe("Suspended")
      expect(rejectionsRecorded(durable)).toEqual([
        { task: "score", attempt: 1, reason: expect.stringContaining("score") }
      ])
    }).pipe(
      Effect.provideService(FlowRuntime.FlowInstance, instance),
      Effect.provide(wiredOver(durable))
    )
  })

  effect("records one refusal per attempt it spent", () => {
    const durable = makeMemoryState()
    const instance = makeInstance(Host, "human-rejection-budget")
    const payload = {
      name: "release",
      kind: "confirm",
      prompt: "Ship it?",
      maxAttempts: 2
    } as const
    return Effect.gen(function*() {
      yield* submitAnswers("human-rejection-budget", payload, ["yes", 1])

      yield* Effect.exit(
        Interpreter.interpret(HumanTask.action.call(payload))
      )

      expect(rejectionsRecorded(durable)).toEqual([
        { task: "release", attempt: 1, reason: expect.stringContaining("boolean") },
        { task: "release", attempt: 2, reason: expect.stringContaining("boolean") }
      ])
    }).pipe(
      Effect.provideService(FlowRuntime.FlowInstance, instance),
      Effect.provide(wiredOver(durable))
    )
  })
})

describe("HumanTask across a restart", () => {
  effect("resumes on the next process from the refusal and the attempt the first one recorded", () => {
    const executionId = "human-restart"
    const ask = Flow.intoResult(
      Interpreter.interpret(HumanTask.action.call({ name: "release", kind: "confirm", prompt: "Ship it?" }))
    )
    const refusal = { task: "release", attempt: 1, reason: expect.stringContaining("boolean") }
    // The record both processes read: recorded steps, and settled wait points.
    // Everything else, the execution's instance included, is the process's own.
    const durable = makeMemoryState()
    const inProcess = <A, E, R>(instance: FlowRuntime.FlowInstance["Service"], body: Effect.Effect<A, E, R>) =>
      body.pipe(
        Effect.provideService(FlowRuntime.FlowInstance, instance),
        Effect.provide(wiredOver(durable))
      )
    return Effect.gen(function*() {
      // The first process asks, refuses an answer a confirm cannot accept, and
      // parks on the second attempt. Then it is gone.
      const first = makeInstance(Host, executionId)
      const tokens = yield* inProcess(
        first,
        Effect.gen(function*() {
          expect((yield* ask)._tag).toBe("Suspended")
          const asked = first.waiting!.token!
          yield* HumanTask.answer({ token: asked, value: "yes, ship it" })
          expect((yield* ask)._tag).toBe("Suspended")
          return { asked, reasked: first.waiting!.token! }
        })
      )
      expect(tokens.reasked).not.toBe(tokens.asked)
      expect(rejectionsRecorded(durable)).toEqual([refusal])

      // The second process replays the recorded refusal rather than asking
      // attempt 1 again: it parks on the token the first process re-asked
      // with, and the first attempt's token no longer answers anything.
      const second = makeInstance(Host, executionId)
      const finished = yield* inProcess(
        second,
        Effect.gen(function*() {
          expect((yield* ask)._tag).toBe("Suspended")
          expect(second.waiting?.token).toBe(tokens.reasked)
          const stale = yield* Effect.flip(HumanTask.answer({ token: tokens.asked, value: true }))
          expect(stale).toBeInstanceOf(HumanTask.HumanAnswerInvalid)
          expect(stale instanceof HumanTask.HumanAnswerInvalid && stale.code).toBe("answer_not_open")

          yield* HumanTask.answer({ token: tokens.reasked, value: true })
          return yield* ask
        })
      )

      expect(finished._tag === "Complete" && Exit.isSuccess(finished.exit) && finished.exit.value.value).toBe(true)
      expect(rejectionsRecorded(durable)).toEqual([refusal])
    })
  })
})

describe("HumanTask.answer", () => {
  effect("refuses a bad token with its parse issue and a bounded excerpt", () =>
    drive(
      Effect.gen(function*() {
        const token = "*".repeat(100)
        const exit = yield* Effect.exit(
          HumanTask.answer({ token, value: true })
        )

        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(exit.cause.reasons[0]).toMatchObject({
            error: {
              _tag: "@smthrs/flow/DurableDeferred/TokenInvalid",
              code: "malformed_token",
              message: expect.stringContaining("Base64Url")
            }
          })
          const failure = exit.cause.reasons.find(Cause.isFailReason)?.error
          if (failure instanceof DurableDeferred.TokenInvalid) {
            expect(failure.message).toContain("*".repeat(64))
            expect(failure.message).toContain("36 characters dropped")
            expect(failure.message).not.toContain(token)
          }
        }
      }),
      makeInstance(Host, "human-bad-token")
    ))

  effect("refuses foreign and unopened human-task tokens without writing a durable row", () => {
    // `answer` completes a caller-supplied address under `Schema.Json`, so
    // without this check it is an oracle over every durable deferred in the
    // run: a queue item's token or a bare wait point's token, submitted to a
    // human-approval surface, would write a JSON exit into a row the awaiting
    // flow decodes under its own schemas. First-writer-wins makes that
    // permanent, so the refusal has to also leave the row untouched.
    const state = makeMemoryState()
    const executionId = "human-foreign-token"
    const foreign = [
      // A `DurableQueue` per-item address, with and without a well-formed
      // attempt suffix: the namespace alone must refuse it.
      "DurableQueue/releases/item-1",
      "DurableQueue/releases/item#1",
      // A bare wait point: HumanTask's namespace, but not its attempt suffix.
      "WaitFor/approval",
      // Attempt suffixes `HumanTask.deferred` would never have written.
      "WaitFor/release#01",
      "WaitFor/release#1e0",
      "WaitFor/release#",
      "WaitFor/release#0",
      "WaitFor/release#-1",
      // Suffixes that survive a Number()/String() round trip but are not the
      // decimal of an attempt `HumanTask.deferred` ever parks on.
      "WaitFor/release#NaN",
      "WaitFor/release#Infinity",
      "WaitFor/release#-Infinity",
      "WaitFor/release#1e+21",
      "WaitFor/release#9007199254740992",
      // An unrelated flow's deferred.
      "Some/Other/Deferred"
    ]

    return Effect.gen(function*() {
      for (const deferredName of foreign) {
        const token = new DurableDeferred.TokenParsed({
          flowName: Host._tag,
          executionId,
          deferredName
        }).asToken
        const failure = yield* Effect.flip(HumanTask.answer({ token, value: true }))

        expect(failure).toBeInstanceOf(DurableDeferred.TokenInvalid)
        expect(failure.code).toBe("deferred_mismatch")
        expect(failure.message).toContain(deferredName)
        expect(state.deferredResults.has(`${executionId}/${deferredName}`)).toBe(false)
      }

      // A syntactically valid HumanTask address is still refused until that
      // exact approval wait is active.
      const point = HumanTask.deferred("release", 1)
      const unopened = yield* HumanTask.answer({
        token: DurableDeferred.tokenFromExecutionId(point, { flow: Host, executionId }),
        value: "ship it"
      }).pipe(Effect.flip)
      expect(unopened).toBeInstanceOf(HumanTask.HumanAnswerInvalid)
      expect(unopened.code).toBe("answer_not_open")
      expect(state.deferredResults.has(`${executionId}/${point.name}`)).toBe(false)
    }).pipe(
      Effect.provideService(FlowRuntime.FlowInstance, makeInstance(Host, executionId)),
      Effect.provide(wiredOver(state))
    )
  })

  effect("rejects oversized or hostile answers before writing a durable row", () => {
    const state = makeMemoryState()
    const executionId = "human-invalid-answer"
    const instance = makeInstance(Host, executionId)
    const point = HumanTask.deferred("release", 1)
    const token = DurableDeferred.tokenFromExecutionId(point, { flow: Host, executionId })
    const cyclic: Record<string, unknown> = {}
    cyclic["self"] = cyclic

    return Effect.gen(function*() {
      const parked = yield* Flow.intoResult(
        Interpreter.interpret(
          HumanTask.action.call({ name: "release", kind: "json", prompt: "Decide." })
        )
      )
      expect(parked._tag).toBe("Suspended")

      const failure = yield* HumanTask.answer({ token, value: cyclic as never }).pipe(Effect.flip)
      expect(failure).toBeInstanceOf(HumanTask.HumanAnswerInvalid)
      expect(state.deferredResults.has(`${executionId}/${point.name}`)).toBe(false)

      const mutable = { decision: "ship" }
      yield* HumanTask.answer({ token, value: mutable })
      mutable.decision = "hold"
      const stored = state.deferredResults.get(`${executionId}/${point.name}`)
      expect(stored).toBeDefined()
      expect(Exit.isSuccess(stored!) && stored!.value).toEqual({ decision: "ship" })
    }).pipe(
      Effect.provideService(FlowRuntime.FlowInstance, instance),
      Effect.provide(wiredOver(state))
    )
  })

  effect("accepts a second answer to a still-open token and keeps the first", () => {
    // Two people can both see the run parked on one approval token: a durable
    // store keeps the waiting row until the re-driven round consumes the
    // answer. The first write wins; the second is told it succeeded (the
    // runtime answers `Existing`), not that the question was never open.
    const state = makeMemoryState()
    const executionId = "human-second-answer"
    const instance = makeInstance(Host, executionId)
    const point = HumanTask.deferred("release", 1)
    const token: string = DurableDeferred.tokenFromExecutionId(point, { flow: Host, executionId })
    const ask = Flow.intoResult(
      Interpreter.interpret(HumanTask.action.call({ name: "release", kind: "json", prompt: "Decide." }))
    )

    return Effect.gen(function*() {
      expect((yield* ask)._tag).toBe("Suspended")
      const parkedOn = instance.waiting
      expect(parkedOn).toMatchObject({ reason: "approval", token })

      yield* HumanTask.answer({ token, value: { decision: "ship" } })
      // The fixture clears the annotation as it records the answer; restoring
      // it is the waiting row a second submitter still finds before the run
      // is re-driven.
      instance.waiting = parkedOn
      yield* HumanTask.answer({ token, value: { decision: "hold" } })

      const stored = state.deferredResults.get(`${executionId}/${point.name}`)
      expect(Exit.isSuccess(stored!) && stored!.value).toEqual({ decision: "ship" })
      const settled = yield* ask
      expect(settled._tag === "Complete" && Exit.isSuccess(settled.exit) && settled.exit.value.value).toEqual({
        decision: "ship"
      })
    }).pipe(
      Effect.provideService(FlowRuntime.FlowInstance, instance),
      Effect.provide(wiredOver(state))
    )
  })
})

describe("HumanTask.decode", () => {
  const Decision = Schema.Struct({ decision: Schema.Literals(["ship", "hold"]) })

  /**
   * The annotation is the assertion: `action.call` yields `Schema.Json`, and
   * only a `decode` that narrows would typecheck against this declared node
   * type. `tsc -p tsconfig.test.json` is what checks it.
   */
  const asked: Node.Node<{ readonly decision: "ship" | "hold" }, HumanTask.HumanTaskFailed> = HumanTask.action.call({
    name: "release",
    kind: "json",
    prompt: "Decide.",
    schema: { type: "object", required: ["decision"], properties: { decision: { enum: ["ship", "hold"] } } }
  }).pipe(HumanTask.decode(Decision))

  it("keeps a rebuilt answer decoder's identity and distinguishes different schemas", () => {
    const build = (schema: typeof Decision | typeof Schema.String) => {
      const flow = Flow.make("humanTask/decode-rebuild", {
        payload: {},
        success: Schema.Json,
        error: HumanTask.HumanTaskFailed,
        body: () =>
          HumanTask.action.call({ name: "release", kind: "json", prompt: "Decide." }).pipe(
            HumanTask.decode(schema)
          )
      })
      return Graph.nodes(Graph.build(flow, {})).map((node) => node.ast)
    }
    expect(build(Decision)).toEqual(build(Decision))
    expect(build(Decision)).not.toEqual(build(Schema.String))
  })

  const asking = (decode: <E, R>(self: Node.Node<typeof Schema.Json.Type, E, R>) => Node.Node<unknown, E, R>) =>
    Flow.make("humanTask/decode-stable", {
      payload: {},
      success: Schema.Json,
      error: HumanTask.HumanTaskFailed,
      body: Node.capture(
        {},
        () =>
          HumanTask.action.call({ name: "release", kind: "json", prompt: "Decide." }).pipe(decode) as Node.Node<
            typeof Schema.Json.Type,
            HumanTask.HumanTaskFailed
          >
      )
    })
  const stable = (decode: Parameters<typeof asking>[0]) =>
    Graph.build(asking(decode), {}, { callbackIdentity: "stable" })
  const mapper = (decode: Parameters<typeof asking>[0]) => Graph.nodes(stable(decode)).map((node) => node.draft)

  it("admits the decoder under stable callback identity, keyed by the schema's document", () => {
    expect(stable(HumanTask.decode(Decision)).diagnostics).toEqual([])
    const sameShape = Schema.Struct({ decision: Schema.Literals(["ship", "hold"]) })
    expect(mapper(HumanTask.decode(sameShape))).toEqual(mapper(HumanTask.decode(Decision)))
    expect(mapper(HumanTask.decode(Schema.String))).not.toEqual(mapper(HumanTask.decode(Decision)))
  })

  it("refuses a schema with no JSON Schema form unless the author versions the decoder", () => {
    const Unidentified = Schema.TupleWithRest(Schema.Tuple([]), [Schema.String, Schema.Number, Schema.String])
    expect(() => HumanTask.decode(Unidentified)).toThrow(HumanTask.DecodeIdentityError)
    expect(() => HumanTask.decode(Unidentified)).toThrow(/Pass HumanTask.decode\(schema, \{ version \}\)/)
    const v1 = HumanTask.decode(Unidentified, { version: "answer/v1" })
    expect(stable(v1).diagnostics).toEqual([])
    expect(mapper(v1)).toEqual(mapper(HumanTask.decode(Unidentified, { version: "answer/v1" })))
    expect(mapper(v1)).not.toEqual(mapper(HumanTask.decode(Unidentified, { version: "answer/v2" })))
  })

  effect("decodes an answer inside a captured planned bind on the memory engine (#4963)", () => {
    const Use = Action.make("humanTask/use-otp", {
      payload: { otp: Schema.String },
      success: Schema.String
    })
    const Otp = Flow.make("humanTask/otp", {
      payload: {},
      success: Schema.String,
      error: HumanTask.HumanTaskFailed,
      body: Node.capture({ v: "1" }, () =>
        Node.bindPlanned(
          HumanTask.action.call({ name: "otp", kind: "ask", prompt: "OTP?", maxAttempts: 3 }).pipe(
            HumanTask.decode(Schema.String)
          ),
          Node.capture({ v: "1" }, (otp) => Use.call({ otp }))
        ))
    })
    const layer = Interpreter.layerWithImplementations(
      Otp,
      Layer.merge(HumanTask.layer, Use.toLayer(({ otp }) => Effect.succeed(`used ${otp}`)))
    ).pipe(Layer.provideMerge(FlowEngine.layerMemory))
    const executionId = "human-decode-otp"

    return Effect.gen(function*() {
      yield* Otp.execute({}, { executionId, discard: true })
      const parked = yield* pollUntil(Otp.poll(executionId), () => true, { turns: 200 })
      expect(parked).toMatchObject({ _tag: "Some", value: { _tag: "Suspended" } })
      const token = DurableDeferred.tokenFromExecutionId(HumanTask.deferred("otp", 1), { flow: Otp, executionId })
      yield* HumanTask.answer({ token, value: "123456" })
      expect(yield* Otp.execute({}, { executionId })).toBe("used 123456")
    }).pipe(Effect.provide(layer))
  })

  effect("gives the answer the caller's own type", () =>
    drive(
      Effect.gen(function*() {
        const parked = yield* Flow.intoResult(Interpreter.interpret(asked))
        expect(parked._tag).toBe("Suspended")
        yield* record("human-decode", "release", 1, { decision: "ship" })

        const interpretation = yield* Interpreter.interpret(asked)

        expect(interpretation.value).toEqual({ decision: "ship" })
      }),
      makeInstance(Host, "human-decode")
    ))
})
