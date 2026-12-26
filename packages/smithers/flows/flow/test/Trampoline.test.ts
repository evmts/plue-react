/**
 * The three settlements a bodied round can produce, at the authoring package's
 * own boundary: the `Handoff` result beside `Complete` and `Suspended`, the
 * guard that recognizes an outcome value, and what the interpreter does with
 * each of `done` / `to` / `park`.
 *
 * Following a handoff to the next round is the ENGINE's job, so the port
 * fixture here settles a handed-off round as itself; `@smthrs/engine` and
 * `@smthrs/engine-store` own the lineage tests.
 */
import { describe, expect, it } from "@effect/vitest"
import { Action, Flow, FlowRuntime, Graph, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Exit, Layer, Option, Schema } from "effect"
import { existsSync, readFileSync } from "node:fs"
import { withCrypto } from "./Crypto.ts"
import { layerWired, makeInstance } from "./MemoryFlowRuntime.ts"

const Increment = Action.make("trampoline/increment", {
  payload: { value: Schema.Number },
  success: Schema.Number
})

const increments = Increment.toLayer(({ value }) => Effect.succeed(value + 1))

/** The declaration shape the recursive body names itself under. */
type CounterFlow = Flow.Flow<
  "trampoline/counter",
  Schema.Struct<{ value: typeof Schema.Number; target: typeof Schema.Number }>,
  typeof Schema.Number,
  typeof Schema.Never,
  // The self-handoff drops its requirements, so the lineage names only the
  // action its own round calls and the type stays finite.
  Action.Requirement<"trampoline/increment">
>

const Counter: CounterFlow = Flow.make("trampoline/counter", {
  payload: { value: Schema.Number, target: Schema.Number },
  success: Schema.Number,
  body: ({ target, value }: { readonly value: number; readonly target: number }) =>
    Increment.call({ value }).pipe(
      Node.branch({
        if: (next) => next >= target,
        then: (next) => Flow.done(next),
        else: (next) => Counter.to({ value: next, target })
      })
    )
})

const Parking = Flow.make("trampoline/parking", {
  payload: { token: Schema.String },
  success: Schema.Number,
  body: ({ token }) => Flow.park({ reason: "approval", token })
})

const EncodedTarget = Flow.make("trampoline/encoded-target", {
  payload: { count: Schema.NumberFromString },
  success: Schema.Number,
  body: () => Node.succeed(0)
})

const TaggedTarget = Flow.make("trampoline/tagged-target", {
  payload: { tags: Schema.ReadonlySet(Schema.String) },
  success: Schema.Number,
  body: () => Node.succeed(0)
})

const TaggedSource = Flow.make("trampoline/tagged-source", {
  payload: {},
  success: Schema.Number,
  body: () => TaggedTarget.to({ tags: new Set(["c", "a", "b"]) })
})

const EncodedSource = Flow.make("trampoline/encoded-source", {
  payload: {},
  success: Schema.Number,
  body: () => EncodedTarget.to({ count: 2 })
})

const wired = (
  registration: Layer.Layer<never, never, FlowRuntime.FlowRuntime | Action.Implementations>
) => layerWired(Layer.merge(increments, registration))

describe("Flow.Handoff", () => {
  it.effect("is a Result beside Complete and Suspended, and survives the result codec", () =>
    Effect.gen(function*() {
      const handoff = new Flow.Handoff({ flow: "trampoline/counter", payload: { value: 1 } })

      expect(Flow.isResult(handoff)).toBe(true)
      expect(handoff._tag).toBe("Handoff")

      const codec = Schema.toCodecJson(
        Flow.Result({ success: Schema.Number, error: Schema.Never })
      )
      const encoded = yield* withCrypto(Schema.encodeEffect(codec)(handoff))
      expect(encoded).toEqual({
        _tag: "Handoff",
        flow: "trampoline/counter",
        payload: { value: 1 }
      })
      const decoded = yield* withCrypto(Schema.decodeUnknownEffect(codec)(encoded))
      expect(decoded._tag).toBe("Handoff")
      expect(decoded._tag === "Handoff" && decoded.flow).toBe("trampoline/counter")
    }))

  it.effect("records itself on the instance, so intoResult answers with it", () =>
    Effect.gen(function*() {
      const instance = makeInstance(Parking, "handoff-instance")

      const result = yield* withCrypto(
        Effect.succeed("ignored").pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              instance.handoff = new Flow.Handoff({ flow: "next", payload: { n: 2 } })
            })
          ),
          Flow.intoResult,
          Effect.provideService(FlowRuntime.FlowInstance, instance)
        )
      )

      // The value the handler returned is discarded: a round that handed off
      // produced no answer of its own.
      expect(result._tag).toBe("Handoff")
      expect(result._tag === "Handoff" && result.payload).toEqual({ n: 2 })
    }))
})

/** A source module: TypeScript, or the same module migrated to VibeLang. */
const sourceExtensions = [".ts", ".vibe"] as const

/** The one file that holds the source module `stem`, among the paths `exists` accepts. */
const sourceFile = (exists: (path: string) => boolean, stem: string): string => {
  const files = sourceExtensions.map((extension) => `${stem}${extension}`).filter(exists)
  if (files.length !== 1) {
    throw new Error(`${stem} needs one source module, found ${files.length === 0 ? "none" : files.join(" and ")}`)
  }
  return files[0]!
}

const packageFile = (path: string): URL => new URL(`../${path}`, import.meta.url)

describe("round scope contract", () => {
  // Documents are named by file; source modules by module, whichever source
  // file holds it.
  for (
    const [name, path] of [
      ...[
        "docs/concepts/suspension-and-replay.md",
        "docs/concepts/trampoline-rounds.md",
        "docs/guides/cancel-and-roll-back.md"
      ].map((path) => [path, () => path] as const),
      ...["src/Flow/Flow", "src/Flow/Runtime"].map((stem) =>
        [stem, () => sourceFile((file) => existsSync(packageFile(file)), stem)] as const
      )
    ]
  ) {
    it(`${name} documents the rollback boundary at handoff`, () => {
      const text = readFileSync(packageFile(path()), "utf8")
        .replace(/\s*\*\s?/g, " ")
        .replace(/\s+/g, " ")
      expect(text).not.toContain("not when a round ends")
      expect(text).toContain(
        "A handoff completes the round successfully and discards its `withRollback` registrations."
      )
    })
  }

  it.each([
    ["a .ts module", ["src/M.ts"], "src/M.ts"],
    ["a .vibe module", ["src/M.vibe"], "src/M.vibe"]
  ])("reads the source of %s", (_case, files, expected) => {
    expect(sourceFile((file) => files.includes(file), "src/M")).toBe(expected)
  })

  it.each([
    ["a missing module", ["src/Other.ts"], "none"],
    ["a module in both languages", ["src/M.ts", "src/M.vibe"], "src/M.ts and src/M.vibe"],
    ["a declaration sidecar only", ["src/M.d.vibe.ts"], "none"],
    ["a module in another language", ["src/M.js"], "none"]
  ])("refuses the source of %s", (_case, files, found) => {
    expect(() => sourceFile((file) => files.includes(file), "src/M")).toThrow(
      `src/M needs one source module, found ${found}`
    )
  })

  it.effect("discards round 1 rollback before round 2 in the same lineage fails", () =>
    Effect.gen(function*() {
      const first = makeInstance(Parking, "rollback-round-1")
      const second = { ...makeInstance(Parking, "rollback-round-2"), lineageId: first.lineageId }
      const rollbacks: Array<string> = []
      const finalizerExits: Array<Exit.Exit<unknown, unknown>> = []
      const register = (value: string) =>
        Flow.withRollback(
          Effect.succeed(value),
          (reserved) =>
            Effect.sync(() => {
              rollbacks.push(reserved)
            })
        )

      const handoff = yield* Effect.gen(function*() {
        yield* register("round-1")
        yield* Flow.addFinalizer((exit) =>
          Effect.sync(() => {
            finalizerExits.push(exit)
          })
        )
        first.handoff = new Flow.Handoff({ flow: Parking._tag, payload: { token: "next" } })
      }).pipe(
        Flow.provideScope,
        Flow.intoResult,
        Effect.provideService(FlowRuntime.FlowInstance, first)
      )
      expect(handoff._tag).toBe("Handoff")
      expect(finalizerExits).toEqual([Exit.void])
      expect(rollbacks).toEqual([])

      // The package's port fixture does not follow handoffs. Drive the next
      // instance explicitly, as the engine does with a fresh round scope.
      const failure = yield* Effect.gen(function*() {
        yield* register("round-2")
        return yield* Effect.fail("round-2 failed")
      }).pipe(
        Flow.provideScope,
        Flow.intoResult,
        Effect.provideService(FlowRuntime.FlowInstance, second)
      )
      expect(failure).toEqual(new Flow.Complete({ exit: Exit.fail("round-2 failed") }))
      expect(rollbacks).toEqual(["round-2"])
      expect(finalizerExits).toEqual([Exit.void])
    }))
})

describe("Flow.Outcome.isOutcome", () => {
  it("recognizes explicitly authored settlements without treating lookalike data as control", () => {
    const done = Graph.nodes(Graph.build(Flow.done(1)))[0]?.payload
    const parked = Graph.nodes(Graph.build(Flow.park({ reason: "quota" })))[0]?.payload

    expect(Flow.isOutcome(done)).toBe(true)
    expect(Flow.isOutcome(parked)).toBe(true)
    expect(Flow.isOutcome({ _tag: "Done", value: 1 })).toBe(false)
    expect(Flow.isOutcome({ _tag: "To", flow: "f", payload: {} })).toBe(false)
    expect(Flow.isOutcome({ _tag: "Park", reason: { reason: "quota" } })).toBe(false)
    expect(Flow.isOutcome({ _tag: "Complete" })).toBe(false)
    expect(Flow.isOutcome({ _tag: "To" })).toBe(false)
    expect(Flow.isOutcome({ _tag: "Park", reason: {} })).toBe(false)
    expect(Flow.isOutcome({ value: 1 })).toBe(false)
    expect(Flow.isOutcome(undefined)).toBe(false)
  })
})

describe("the interpreter settles a body's root outcome", () => {
  it.effect("registers a handoff target from only the source layer", () =>
    Effect.gen(function*() {
      const Target = Flow.make("trampoline/registered-target", {
        payload: { value: Schema.Number },
        success: Schema.Number,
        body: ({ value }) => Increment.call({ value })
      })
      const Source = Flow.make("trampoline/registered-source", {
        payload: { value: Schema.Number },
        success: Schema.Number,
        body: ({ value }) => Target.to({ value })
      })

      const settled = yield* withCrypto(
        Effect.gen(function*() {
          const handoff: unknown = yield* Source.execute({ value: 4 }, { executionId: "registered-source" })
          expect(Flow.isResult(handoff) && handoff._tag).toBe("Handoff")
          // This fixture returns each round's settlement; drive the next round
          // explicitly, using the declaration registered by the handoff site.
          return yield* Target.execute({ value: 4 }, { executionId: "registered-target" })
        }).pipe(Effect.provide(wired(Interpreter.layer(Source))))
      )

      expect(settled).toBe(5)
    }))

  it.effect("returns ordinary success data whose shape resembles a park request", () =>
    Effect.gen(function*() {
      const value = { _tag: "Park" as const, reason: { reason: "ordinary data" } }
      const Ordinary = Flow.make("trampoline/ordinary-park-data", {
        payload: {},
        success: Schema.Struct({
          _tag: Schema.Literal("Park"),
          reason: Schema.Struct({ reason: Schema.String })
        }),
        body: () => Node.succeed(value)
      })
      const result = yield* withCrypto(
        Ordinary.execute({}, { executionId: "ordinary-park-data" }).pipe(
          Effect.provide(wired(Interpreter.layer(Ordinary)))
        )
      )
      expect(result).toEqual(value)
    }))

  it("records a to invocation as a handoff site in the static graph", () => {
    const graph = Graph.build(Counter, { value: 0, target: 10 })
    const handoff = Graph.nodes(graph).find(
      (node) => node.ast._tag === "FlowCall" && node.ast.mode === "handoff"
    )

    expect(handoff?.ast).toMatchObject({
      _tag: "FlowCall",
      flow: "trampoline/counter",
      mode: "handoff"
    })
  })

  it.effect("unwraps prioritized inline completions without unwrapping ordinary records", () =>
    withCrypto(Effect.gen(function*() {
      const Child = Flow.make("inline/done", {
        payload: {},
        success: Schema.Number,
        body: () => Node.priority(Node.priority(Flow.done(2), 1), 2)
      })
      const data = { _tag: "Done", value: 9 }
      const Plain = Flow.make("inline/plain", {
        payload: {},
        success: Schema.Unknown,
        body: () => Node.succeed(data)
      })
      const Parent = Flow.make("inline/combine", {
        payload: {},
        success: Schema.Unknown,
        body: () =>
          Node.all({
            mapped: Node.map(Child.call({}), (n) => n + 1),
            direct: Child.call({}),
            plain: Plain.call({})
          })
      })
      const result = yield* Parent.execute({}).pipe(Effect.provide(wired(Interpreter.layer(Parent))))
      expect(result).toEqual({ mapped: 3, direct: 2, plain: data })
    })))

  it.effect("a prioritized inline park stops the continuation", () =>
    withCrypto(Effect.gen(function*() {
      let continued = false
      const Child = Flow.make("inline/park", {
        payload: {},
        success: Schema.Number,
        body: () => Node.priority(Node.priority(Flow.park("approval", "check"), 2), 1)
      })
      const instance = makeInstance(Child, "inline-park")
      const result = yield* Interpreter.interpret(Node.map(Child.call({}), (n) => {
        continued = true
        return n + 1
      })).pipe(
        Flow.intoResult,
        Effect.provideService(FlowRuntime.FlowInstance, instance),
        Effect.provide(wired(Interpreter.layer(Child)))
      )
      expect(result._tag).toBe("Suspended")
      expect(instance.waiting).toMatchObject({ reason: "approval", token: "check" })
      expect(continued).toBe(false)
    })))

  it.effect("forwards an inline handoff through the selected branch and the end of a sequence", () =>
    withCrypto(Effect.gen(function*() {
      const Forward = Flow.make("inline/tail", {
        payload: { forward: Schema.Boolean },
        success: Schema.Number,
        body: ({ forward }) =>
          Node.andThen(
            Node.succeed("ready"),
            Node.branch(Node.succeed(forward), {
              if: (value) => value,
              then: () => EncodedSource.call({}),
              else: () => Node.succeed(7)
            })
          )
      })
      yield* Effect.gen(function*() {
        expect(yield* Forward.execute({ forward: false })).toBe(7)
        expect(yield* Forward.execute({ forward: true })).toMatchObject({
          _tag: "Handoff",
          flow: EncodedTarget._tag,
          payload: { count: "2" }
        })
      }).pipe(Effect.provide(wired(Interpreter.layer(Forward))))
    })))

  it.effect("preserves the encoded handoff from an inline recovery arm", () =>
    withCrypto(Effect.gen(function*() {
      const recovered = Node.catch(Node.fail("retry"), { onFailure: () => EncodedSource.call({}) })
      const result = yield* Interpreter.interpret(recovered).pipe(
        Effect.provideService(FlowRuntime.FlowInstance, makeInstance(EncodedSource, "inline-recovery")),
        Effect.provide(wired(Interpreter.layer(EncodedSource)))
      )
      expect(result.value).toEqual({ _tag: "To", flow: EncodedTarget._tag, payload: { count: "2" } })
      expect(result.failed.get("root.protected")).toBe("retry")
    })))

  it.effect("refuses an inline handoff used as the prerequisite of another step", () =>
    withCrypto(Effect.gen(function*() {
      const instance = makeInstance(EncodedSource, "inline-prerequisite")
      const sequence = Node.andThen(EncodedSource.call({}), Node.succeed(7))
      const exit = yield* Effect.exit(
        Interpreter.interpret(sequence).pipe(
          Effect.provideService(FlowRuntime.FlowInstance, instance),
          Effect.provide(wired(Interpreter.layer(EncodedSource)))
        )
      )
      expect(Exit.isFailure(exit) && exit.cause.reasons[0]).toMatchObject({
        error: { code: "unsupported_call", node: "root.andThen" }
      })
      expect(instance.handoff).toBeUndefined()
    })))

  it.effect("refuses a handoff under a mapper before invoking it", () =>
    withCrypto(Effect.gen(function*() {
      const instance = makeInstance(EncodedSource, "inline-handoff")
      const exit = yield* Effect.exit(
        Interpreter.interpret(Node.map(EncodedSource.call({}), () => {
          throw new Error("continuation ran")
        })).pipe(
          Effect.provideService(FlowRuntime.FlowInstance, instance),
          Effect.provide(wired(Interpreter.layer(EncodedSource)))
        )
      )
      expect(Exit.isFailure(exit) && exit.cause.reasons[0]).toMatchObject({ error: { code: "unsupported_call" } })
    })))

  it.effect("constructs omitted fields for inline, child and handoff calls alongside planned inputs", () =>
    withCrypto(Effect.gen(function*() {
      const Child = Flow.make("inline/default", {
        payload: { n: Schema.Number.pipe(Schema.withConstructorDefault(Effect.succeed(7))), id: Schema.String },
        success: Schema.Number,
        body: ({ n }) => Node.succeed(n ?? 0)
      })
      const Parent = Flow.make("inline/defaults", {
        payload: {},
        success: Schema.Unknown,
        body: () =>
          Node.all({
            omitted: Child.call({ id: "a" }),
            explicit: Child.call({ id: "b", n: 4 }),
            planned: Node.succeed("c").pipe(Node.bindPlanned((id) => Child.call({ id }))),
            child: Child.child({ id: "d" })
          })
      })
      const Next = Flow.make("inline/next", {
        payload: {},
        success: Schema.Number,
        body: () => Child.to({ id: "e" })
      })
      yield* Effect.gen(function*() {
        expect(yield* Child.execute({ id: "f" })).toBe(7)
        expect(yield* Parent.execute({})).toEqual({ omitted: 7, explicit: 4, planned: 7, child: 7 })
        expect(yield* Next.execute({})).toMatchObject({ _tag: "Handoff", payload: { id: "e", n: 7 } })
      }).pipe(Effect.provide(wired(Layer.mergeAll(
        Interpreter.layer(Child),
        Interpreter.layer(Parent),
        Interpreter.layer(Next)
      ))))
    })))

  it.effect("answers with the value a done arm carried", () =>
    Effect.gen(function*() {
      const value = yield* withCrypto(
        Counter.execute({ value: 9, target: 10 }, { executionId: "settle-done" }).pipe(
          Effect.provide(wired(Interpreter.layer(Counter)))
        )
      )

      expect(value).toBe(10)
    }))

  it.effect("hands off when the arm taken is a to invocation", () =>
    Effect.gen(function*() {
      const settled = yield* withCrypto(
        (Counter.execute({ value: 0, target: 10 }, { executionId: "settle-to" }) as Effect.Effect<
          unknown,
          never,
          FlowRuntime.FlowRuntime
        >).pipe(Effect.provide(wired(Interpreter.layer(Counter))))
      )

      expect(Flow.isResult(settled) && settled._tag).toBe("Handoff")
      expect(
        Flow.isResult(settled) && settled._tag === "Handoff" ? settled.payload : undefined
      ).toEqual({ value: 1, target: 10 })
    }))

  it.effect("encodes the target payload before settling Handoff", () =>
    Effect.gen(function*() {
      const settled = yield* withCrypto(
        (EncodedSource.execute({}, { executionId: "settle-encoded-to" }) as Effect.Effect<
          unknown,
          never,
          FlowRuntime.FlowRuntime
        >).pipe(Effect.provide(wired(Interpreter.layer(EncodedSource))))
      )

      expect(
        Flow.isResult(settled) && settled._tag === "Handoff" ? settled.payload : undefined
      ).toEqual({ count: "2" })
    }))

  // Known broken (TEST-5): `@smthrs/plan` JSON-mirrors every authored node payload and refuses a Set
  // before the handoff encodes it. VIP-44 routes handoffs through `Flow.payloadSnapshot`; plan ASTs
  // carrying collections need the callee schema and wait for the task and workflow VIPs.
  it.effect.fails("hands off a set in sorted order, so the next round's payload is its identity snapshot", () =>
    Effect.gen(function*() {
      const settled = yield* withCrypto(
        (TaggedSource.execute({}, { executionId: "settle-tagged-to" }) as Effect.Effect<
          unknown,
          never,
          FlowRuntime.FlowRuntime
        >).pipe(Effect.provide(wired(Interpreter.layer(TaggedSource))))
      )

      expect(
        Flow.isResult(settled) && settled._tag === "Handoff" ? settled.payload : undefined
      ).toEqual({ tags: ["a", "b", "c"] })
    }))

  // Real elapsed time: `it.effect`'s TestClock would stall this.
  it.live("parks under the reason the body declared", () =>
    Effect.gen(function*() {
      // The instance each round runs in, captured as the runtime hands it to
      // the registered body, so the wait the round is filed under is visible.
      const instances: Array<FlowRuntime.FlowInstance["Service"]> = []
      const capturing = Layer.effect(FlowRuntime.FlowRuntime)(
        Effect.map(FlowRuntime.FlowRuntime, (runtime) =>
          FlowRuntime.FlowRuntime.of({
            ...runtime,
            register: (flow, execute, options) =>
              runtime.register(
                flow,
                (payload, executionId) =>
                  Effect.flatMap(FlowRuntime.FlowInstance, (instance) => {
                    instances.push(instance)
                    return execute(payload, executionId)
                  }),
                options
              )
          }))
      )
      const result = yield* withCrypto(
        Effect.gen(function*() {
          const executionId = yield* Parking.execute({ token: "req-7" }, {
            executionId: "settle-park",
            discard: true
          })
          let polled = yield* Parking.poll(executionId)
          for (let index = 0; index < 300 && Option.isNone(polled); index++) {
            yield* Effect.sleep(1)
            polled = yield* Parking.poll(executionId)
          }
          return polled
        }).pipe(Effect.provide(wired(Interpreter.layer(Parking).pipe(Layer.provide(capturing)))))
      )

      expect(Option.isSome(result) && result.value._tag).toBe("Suspended")
      expect(instances).toHaveLength(1)
      expect(instances[0]!.waiting).toEqual({ reason: "approval", token: "req-7" })
    }))

  it.effect("leaves a body that settles with an ordinary value alone", () =>
    Effect.gen(function*() {
      const Plain = Flow.make("trampoline/plain", {
        payload: { value: Schema.Number },
        success: Schema.Number,
        body: ({ value }) => Increment.call({ value })
      })

      const settled = yield* withCrypto(
        Plain.execute({ value: 4 }, { executionId: "settle-plain" }).pipe(
          Effect.provide(wired(Interpreter.layer(Plain)))
        )
      )

      expect(settled).toBe(5)
    }))
})

describe("Flow.MaxRoundsExceeded", () => {
  it("carries the lineage, the budget, and the round that was refused", () => {
    const error = new Flow.MaxRoundsExceeded({
      flowName: "trampoline/counter",
      lineageId: "lineage-1",
      maxRounds: 3,
      roundOrdinal: 3,
      message: "past the budget"
    })

    expect(error._tag).toBe("@smthrs/flow/MaxRoundsExceeded")
    expect(error.code).toBe("max_rounds_exceeded")
    expect(error.roundOrdinal).toBe(3)
  })

  it("rejects a non-positive or non-integral round budget at declaration time", () => {
    const declare = (maxRounds: number) =>
      Flow.make("trampoline/invalid-budget", {
        payload: {},
        maxRounds,
        body: () => Node.succeed(undefined)
      })

    expect(() => declare(0)).toThrow(RangeError)
    expect(() => declare(1.5)).toThrow(RangeError)
  })
})
