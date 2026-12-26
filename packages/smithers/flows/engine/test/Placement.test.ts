/**
 * A `.child()` whose placement the `Hosts` table binds to another engine runs
 * there, under the id the parent derived, and the parent keeps one leaf.
 *
 * Engine B serves `Release` through `FlowProxyServer`; engine A drives
 * `Parent` and reaches B through an RPC client the table's `Proxy` binding
 * opens. Nothing registers `Release` on A.
 */
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import { describe, expect, it } from "@effect/vitest"
import * as CapabilitySet from "@smthrs/capability/CapabilitySet"
import { Action, Flow, FlowRuntime, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import * as Placement from "@smthrs/plan/Placement"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Logger, Option, References, Schema, Scope } from "effect"
import { FetchHttpClient, HttpClient, HttpRouter } from "effect/http"
import { HttpClientErrorSchema } from "effect/http/HttpClientError"
import { RpcClient, RpcSerialization, RpcServer } from "effect/rpc"
import { RpcClientDefect, RpcClientError } from "effect/rpc/RpcClientError"
import { TestClock } from "effect/testing"
import { callRemote } from "../src/FlowEngine/Placed.ts"
import { FlowEngine, FlowProxy, FlowProxyServer, Hosts } from "../src/index.ts"
import { withCrypto } from "./Crypto.ts"

const Step = Action.make("placement/step", {
  payload: { version: Schema.String },
  success: Schema.String
})

const Release = Flow.make("placement/release", {
  payload: { version: Schema.String },
  success: Schema.String,
  body: (payload) => Step.call(payload)
}).annotate(Flow.Placement, Placement.remote({ target: "b" }))

const Parent = Flow.make("placement/parent", {
  payload: { version: Schema.String },
  success: Schema.String,
  body: (payload) => Release.child(payload).pipe(Node.map((released) => `parent saw ${released}`))
})

/** Engine B: serves `Release` over a real HTTP listener; its step runs `step`. */
const engineB = (step: (version: string) => Effect.Effect<string>) =>
  Layer.build(
    HttpRouter.serve(
      RpcServer.layerHttp({ group: FlowProxy.toRpcGroup([Release]), path: "/", protocol: "http" }).pipe(
        Layer.provide(FlowProxyServer.layerRpcHandlers([Release])),
        Layer.provide(RpcSerialization.layerJson)
      )
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(Step.toLayer(({ version }) => step(version)), Interpreter.layer(Release)).pipe(
          Layer.provideMerge(Action.layerImplementations),
          Layer.provideMerge(FlowEngine.layerMemory)
        )
      ),
      Layer.provideMerge(NodeHttpServer.layerTest)
    )
  )

/**
 * Engine A: drives `Parent`, with `b` bound to engine B's served group through
 * `client`. `sent` records the tag of every RPC that leaves A.
 */
const engineA = (
  client: Context.Context<HttpClient.HttpClient>,
  sent: Array<string> = [],
  wrap: (binding: Hosts.Binding) => Hosts.Binding = (binding) => binding
) =>
  Layer.build(
    Interpreter.layer(Parent).pipe(
      Layer.provideMerge(Action.layerImplementations),
      Layer.provideMerge(FlowEngine.layerMemory),
      Layer.provideMerge(Hosts.layer({
        b: wrap({
          _tag: "Proxy",
          connect: (group) =>
            RpcClient.make(group as never).pipe(
              Effect.provide(
                // The test client already prefixes the listener address.
                RpcClient.layerProtocolHttp({
                  url: "",
                  transformClient: (http) =>
                    HttpClient.tapRequest(http, (request) =>
                      Effect.sync(() => {
                        const body = request.body as { readonly body?: Uint8Array }
                        const message = JSON.parse(new TextDecoder().decode(body.body)) as {
                          _tag: string
                          tag?: string
                        }
                        // Only requests; the client's own Interrupt messages name no operation.
                        if (message._tag === "Request") sent.push(message.tag!)
                      }))
                }).pipe(
                  Layer.provide(RpcSerialization.layerJson),
                  Layer.provide(Layer.succeedContext(client))
                )
              )
            )
        })
      }))
    )
  )

/** Runs `effect` on engine A. A placed flow's requirements are met on B, which the types cannot see. */
const onA = (a: Context.Context<any>) => <X, E>(effect: Effect.Effect<X, E, any>): Effect.Effect<X, E> =>
  Effect.provide(effect, a) as Effect.Effect<X, E>

/** A connection the transport lost, as a reset tunnel reports it. */
const transportLost = new RpcClientError({
  reason: new HttpClientErrorSchema({ _tag: "HttpError", kind: "TransportError", cause: undefined })
})

const runtimeOf = (context: Context.Context<never>) =>
  Context.get(context as Context.Context<FlowRuntime.FlowRuntime>, FlowRuntime.FlowRuntime)

const childId = (parent: string, version: string) =>
  Interpreter.childExecutionId(parent, "root.flow.map", Release._tag, { version })

describe("a placed .child()", () => {
  it.effect("runs on the engine its placement names, under the id the parent derived", () =>
    withCrypto(
      Effect.gen(function*() {
        const steps: Array<string> = []
        const b = yield* engineB((version) => Effect.sync(() => (steps.push(version), `released ${version}`)))
        const a = yield* engineA(b)
        const result = yield* Parent.execute({ version: "1.0" }, { executionId: "parent-1" }).pipe(onA(a))

        expect(result).toBe("parent saw released 1.0")
        expect(steps).toEqual(["1.0"])
        const id = yield* childId("parent-1", "1.0")
        const remote = yield* runtimeOf(b as never).poll(Release, id)
        expect(Option.map(remote, (settled) => settled._tag)).toEqual(Option.some("Complete"))
        const local = yield* Effect.flip(runtimeOf(a as never).poll(Release, id))
        expect(local._tag).toBe("@smthrs/flow/FlowExecutionNotFound")
      }).pipe(Effect.scoped)
    ))

  it.effect("joins the remote run when the parent asks again under the same id", () =>
    withCrypto(
      Effect.gen(function*() {
        const steps: Array<string> = []
        const b = yield* engineB((version) => Effect.sync(() => (steps.push(version), `released ${version}`)))
        const a = yield* engineA(b)
        const first = yield* Parent.execute({ version: "2.0" }, { executionId: "parent-2" }).pipe(onA(a))
        const again = yield* Release.execute({ version: "2.0" }, { executionId: yield* childId("parent-2", "2.0") })
          .pipe(onA(a))
        expect(first).toBe("parent saw released 2.0")
        expect(again).toBe("released 2.0")
        expect(steps).toEqual(["2.0"])
      }).pipe(Effect.scoped)
    ))

  it.effect("forwards the parent's cancellation to the remote run", () =>
    withCrypto(
      Effect.gen(function*() {
        const started = yield* Deferred.make<void>()
        let interrupted = false
        const b = yield* engineB(() =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Effect.sync(() => (interrupted = true)))
          )
        )
        const sent: Array<string> = []
        const a = yield* engineA(b, sent)
        const running = yield* Effect.forkChild(
          Parent.execute({ version: "3.0" }, { executionId: "parent-3" }).pipe(onA(a))
        )
        yield* Deferred.await(started)
        yield* runtimeOf(a as never).interrupt(Parent, "parent-3")
        const exit = yield* Fiber.await(running)
        expect(Exit.isFailure(exit)).toBe(true)
        expect(interrupted).toBe(true)
        expect(sent).toEqual(["placement/release", "placement/releaseInterrupt"])
      }).pipe(Effect.scoped)
    ))

  it.effect("reaches the remote engine to interrupt a placed execution", () =>
    withCrypto(
      Effect.gen(function*() {
        const started = yield* Deferred.make<void>()
        let interrupted = false
        const b = yield* engineB(() =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Effect.sync(() => (interrupted = true)))
          )
        )
        const a = yield* engineA(b)
        const running = yield* Effect.forkChild(
          Release.execute({ version: "4.0" }, { executionId: "release-4" }).pipe(onA(a))
        )
        yield* Deferred.await(started)
        // A has no run named release-4, so only the forwarded request can reach B's step.
        yield* runtimeOf(a as never).interrupt(Release, "release-4").pipe(onA(a))
        yield* Fiber.await(running)
        expect(interrupted).toBe(true)
      }).pipe(Effect.scoped)
    ))

  it.effect("refuses another payload under an id the remote engine already holds", () =>
    withCrypto(
      Effect.gen(function*() {
        const steps: Array<string> = []
        const b = yield* engineB((version) => Effect.sync(() => (steps.push(version), `released ${version}`)))
        const a = yield* engineA(b)
        yield* Release.execute({ version: "5.0" }, { executionId: "release-5" }).pipe(onA(a))
        const exit = yield* Effect.exit(
          Release.execute({ version: "5.1" }, { executionId: "release-5" }).pipe(onA(a))
        )
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.hasDies(exit.cause)).toBe(false)
          const conflict = exit.cause.reasons.find(Cause.isFailReason)?.error
          expect(conflict).toBeInstanceOf(FlowEngine.ExecutionIdentityConflict)
          expect(conflict).toMatchObject({ executionId: "release-5", field: "payload", status: "completed" })
        }
        expect(steps).toEqual(["5.0"])
      }).pipe(Effect.scoped)
    ))

  it.effect("dies with the transport's error once the remote engine stays unreachable", () =>
    withCrypto(
      Effect.gen(function*() {
        let asks = 0
        let settled = 0
        const a = yield* Layer.build(
          Interpreter.layer(Parent).pipe(
            Layer.provideMerge(Action.layerImplementations),
            Layer.provideMerge(FlowEngine.layerMemory),
            Layer.provideMerge(Hosts.layer({
              b: {
                _tag: "Proxy",
                connect: (group) =>
                  RpcClient.make(group as never).pipe(
                    Effect.provide(
                      // Port 1 answers nothing.
                      RpcClient.layerProtocolHttp({
                        url: "http://127.0.0.1:1/",
                        transformClient: (http) =>
                          HttpClient.tapError(
                            HttpClient.tapRequest(http, () => Effect.sync(() => asks++)),
                            () => Effect.sync(() => settled++)
                          )
                      }).pipe(
                        Layer.provide(RpcSerialization.layerJson),
                        Layer.provide(FetchHttpClient.layer)
                      )
                    )
                  )
              }
            }))
          )
        )
        // The caller keeps asking for about six minutes before it gives up.
        const asking = yield* Effect.forkChild(
          Parent.execute({ version: "6.0" }, { executionId: "parent-6" }).pipe(onA(a))
        )
        // Each retry's sleep registers only after the refused fetch settles on
        // real I/O. Node settles it within one macrotask; Bun can take dozens.
        // So wait out every ask in flight, and move the clock only between asks.
        // An ask that neither fails nor settles within `inFlightTurns` turns
        // is a transport that swallowed it, not a slow refusal.
        const inFlightTurns = 10_000
        let adjustments = 0
        let waited = 0
        while (asking.pollUnsafe() === undefined && adjustments < 60) {
          yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)))
          if (settled < asks) {
            if (++waited >= inFlightTurns) {
              return yield* Effect.die(
                new Error(`ask ${asks} stayed in flight for ${inFlightTurns} event-loop turns without settling`)
              )
            }
            continue
          }
          waited = 0
          yield* TestClock.adjust("1 minute")
          adjustments++
        }
        expect(asking.pollUnsafe()).toBeDefined()
        const exit = yield* Fiber.await(asking)
        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({ _tag: "RpcClientError" })
        // The first ask and twelve more.
        expect(asks).toBe(13)
      }).pipe(Effect.scoped)
    ))

  it.live(
    "asks again under the same id when the transport drops mid-child, and the remote run answers once",
    () =>
      withCrypto(
        Effect.gen(function*() {
          const release = yield* Deferred.make<void>()
          const started = yield* Deferred.make<void>()
          const steps: Array<string> = []
          const b = yield* engineB((version) =>
            Effect.sync(() => steps.push(version)).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Deferred.await(release)),
              Effect.as(`released ${version}`)
            )
          )
          const sent: Array<string> = []
          // The first ask loses its connection once B's run is going, as a reset tunnel does.
          let dropped = false
          const flaky = (proxy: Hosts.Binding): Hosts.Binding => ({
            _tag: "Proxy",
            connect: (group) =>
              Effect.map((proxy as Extract<Hosts.Binding, { _tag: "Proxy" }>).connect(group), (client) =>
                new Proxy(client as Record<string, (request: object) => Effect.Effect<unknown, unknown>>, {
                  get: (target, operation: string) =>
                  (request: object) =>
                    // Decided per attempt: the caller's retry runs this effect again.
                    Effect.suspend(() =>
                      dropped || operation !== "placement/release"
                        ? target[operation]!(request)
                        : Effect.raceFirst(
                          target[operation]!(request),
                          Effect.andThen(
                            Deferred.await(started),
                            Effect.suspend(() => {
                              dropped = true
                              return Effect.fail(transportLost)
                            })
                          )
                        )
                    )
                }))
          })
          const a = yield* engineA(b, sent, flaky)
          const shipping = yield* Effect.forkChild(
            Parent.execute({ version: "9.0" }, { executionId: "parent-9" }).pipe(onA(a))
          )
          yield* Effect.sleep("1500 millis")
          yield* Deferred.succeed(release, undefined)
          expect(yield* Fiber.join(shipping)).toBe("parent saw released 9.0")
          expect(dropped).toBe(true)
          expect(steps).toEqual(["9.0"])
          expect(sent).toEqual(["placement/release", "placement/release"])
        }).pipe(Effect.scoped)
      ),
    30_000
  )

  it.effect("fails with the remote flow's declared error, asked once", () =>
    withCrypto(
      Effect.gen(function*() {
        const Refuse = Action.make("placement/refuse-step", {
          payload: {},
          success: Schema.Void,
          error: Schema.Literal("refused")
        })
        const Refused = Flow.make("placement/refused", {
          payload: {},
          success: Schema.Void,
          error: Schema.Literal("refused"),
          body: () => Refuse.call({})
        }).annotate(Flow.Placement, Placement.remote({ target: "b" }))
        const served = yield* Layer.build(
          HttpRouter.serve(
            RpcServer.layerHttp({ group: FlowProxy.toRpcGroup([Refused]), path: "/", protocol: "http" }).pipe(
              Layer.provide(FlowProxyServer.layerRpcHandlers([Refused])),
              Layer.provide(RpcSerialization.layerJson)
            )
          ).pipe(
            Layer.provideMerge(
              Layer.mergeAll(Refuse.toLayer(() => Effect.fail("refused" as const)), Interpreter.layer(Refused)).pipe(
                Layer.provideMerge(Action.layerImplementations),
                Layer.provideMerge(FlowEngine.layerMemory)
              )
            ),
            Layer.provideMerge(NodeHttpServer.layerTest)
          )
        )
        const sent: Array<string> = []
        const a = yield* engineA(served, sent)
        const failure = yield* Effect.flip(Refused.execute({}, { executionId: "refused-1" }).pipe(onA(a)))
        expect(failure).toBe("refused")
        expect(sent).toEqual(["placement/refused"])
      }).pipe(Effect.scoped)
    ))

  it.live("does not ask again when the client cannot read the remote engine's answer", () =>
    withCrypto(
      Effect.gen(function*() {
        const b = yield* engineB((version) => Effect.succeed(`released ${version}`))
        const sent: Array<string> = []
        let asks = 0
        const unreadable = (proxy: Hosts.Binding): Hosts.Binding => ({
          _tag: "Proxy",
          connect: (group) =>
            Effect.map((proxy as Extract<Hosts.Binding, { _tag: "Proxy" }>).connect(group), () => ({
              "placement/release": () =>
                Effect.suspend(() => {
                  asks++
                  return Effect.fail(
                    new RpcClientError({
                      reason: new RpcClientDefect({ message: "not an RPC body", cause: undefined })
                    })
                  )
                })
            }))
        })
        const a = yield* engineA(b, sent, unreadable)
        const exit = yield* Effect.exit(
          Release.execute({ version: "11.0" }, { executionId: "release-11" }).pipe(onA(a))
        )
        // A defect, not a failure the flow declared.
        expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
          _tag: "RpcClientError",
          reason: { _tag: "RpcClientDefect" }
        })
        expect(asks).toBe(1)
      }).pipe(Effect.scoped)
    ), 30_000)

  it.live("joins the remote run when a parent that died mid-child is driven again", () =>
    withCrypto(
      Effect.gen(function*() {
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const steps: Array<string> = []
        const b = yield* engineB((version) =>
          Effect.sync(() => steps.push(version)).pipe(
            Effect.andThen(Deferred.succeed(started, undefined)),
            Effect.andThen(Deferred.await(release)),
            Effect.as(`released ${version}`)
          )
        )
        // The first caller dies with its engine while the remote child runs.
        const firstScope = yield* Scope.make()
        const first = yield* engineA(b).pipe(Scope.provide(firstScope))
        yield* Effect.forkIn(
          Parent.execute({ version: "10.0" }, { executionId: "parent-10" }).pipe(onA(first)),
          firstScope
        )
        yield* Deferred.await(started)
        yield* Scope.close(firstScope, Exit.void)
        // A fresh caller re-derives the same child id and joins the remote run.
        const again = yield* engineA(b)
        const driven = yield* Effect.forkChild(
          Parent.execute({ version: "10.0" }, { executionId: "parent-10" }).pipe(onA(again))
        )
        yield* Effect.sleep("300 millis")
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(driven)).toBe("parent saw released 10.0")
        expect(steps).toEqual(["10.0"])
      }).pipe(Effect.scoped)
    ), 30_000)

  it.effect("starts a discarded placed execution on the remote engine and answers its id", () =>
    withCrypto(
      Effect.gen(function*() {
        const sent: Array<string> = []
        const released = yield* Deferred.make<string>()
        const b = yield* engineB((version) => Effect.as(Deferred.succeed(released, version), `released ${version}`))
        const a = yield* engineA(b, sent)
        const id = yield* Release.execute({ version: "8.0" }, { executionId: "release-8", discard: true }).pipe(onA(a))
        expect(id).toBe("release-8")
        expect(yield* Deferred.await(released)).toBe("8.0")
        expect(sent).toEqual(["placement/releaseDiscard"])
      }).pipe(Effect.scoped)
    ))

  it.effect("sends resume for a placed execution to the remote engine", () =>
    withCrypto(
      Effect.gen(function*() {
        const sent: Array<string> = []
        const b = yield* engineB((version) => Effect.succeed(`released ${version}`))
        const a = yield* engineA(b, sent)
        yield* Release.execute({ version: "7.0" }, { executionId: "release-7" }).pipe(onA(a))
        yield* runtimeOf(a as never).resume(Release, "release-7").pipe(onA(a))
        expect(sent).toEqual(["placement/release", "placement/releaseResume"])
      }).pipe(Effect.scoped)
    ))
})

/**
 * Wraps `proxy` so the first request for `operation` loses its connection
 * before it leaves, as a reset tunnel reports it. `asks` counts every attempt.
 */
const dropFirst = (operation: string, asks: Array<string>) => (proxy: Hosts.Binding): Hosts.Binding => ({
  _tag: "Proxy",
  connect: (group) =>
    Effect.map(
      (proxy as Extract<Hosts.Binding, { _tag: "Proxy" }>).connect(group),
      (client) =>
        new Proxy(client as Record<string, (request: object) => Effect.Effect<unknown, unknown>>, {
          get: (target, name: string) => (request: object) =>
            // Decided per attempt: the caller's retry runs this effect again.
            Effect.suspend(() => {
              if (name !== operation) return target[name]!(request)
              asks.push(name)
              return asks.length === 1 ? Effect.fail(transportLost) : target[name]!(request)
            })
        })
    )
})

describe("a placed execution's own requests", () => {
  it.live("asks the remote engine to interrupt again when the transport drops the first ask", () =>
    withCrypto(
      Effect.gen(function*() {
        const started = yield* Deferred.make<void>()
        let interrupted = false
        const b = yield* engineB(() =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Effect.sync(() => (interrupted = true)))
          )
        )
        const asks: Array<string> = []
        const a = yield* engineA(b, [], dropFirst("placement/releaseInterrupt", asks))
        const running = yield* Effect.forkChild(
          Release.execute({ version: "12.0" }, { executionId: "release-12" }).pipe(onA(a))
        )
        yield* Deferred.await(started)
        const exit = yield* Effect.exit(runtimeOf(a as never).interrupt(Release, "release-12").pipe(onA(a)))
        expect(exit).toEqual(Exit.void)
        yield* Fiber.await(running)
        expect(interrupted).toBe(true)
        expect(asks).toEqual(["placement/releaseInterrupt", "placement/releaseInterrupt"])
      }).pipe(Effect.scoped)
    ), 30_000)

  it.live("asks the remote engine to resume again when the transport drops the first ask", () =>
    withCrypto(
      Effect.gen(function*() {
        const b = yield* engineB((version) => Effect.succeed(`released ${version}`))
        const asks: Array<string> = []
        const a = yield* engineA(b, [], dropFirst("placement/releaseResume", asks))
        yield* Release.execute({ version: "13.0" }, { executionId: "release-13" }).pipe(onA(a))
        const exit = yield* Effect.exit(runtimeOf(a as never).resume(Release, "release-13").pipe(onA(a)))
        expect(exit).toEqual(Exit.void)
        expect(asks).toEqual(["placement/releaseResume", "placement/releaseResume"])
      }).pipe(Effect.scoped)
    ), 30_000)
})

describe("Hosts.layer", () => {
  it.effect("binds a named target and runs every other placement here", () =>
    Effect.gen(function*() {
      const box = { _tag: "Proxy" as const, connect: () => Effect.die("unused") }
      const hosts = yield* Hosts.Hosts.pipe(Effect.provide(Hosts.layer({ box })))
      expect(hosts.resolve(Placement.sandbox({ target: "box" }))).toBe(box)
      for (
        const placement of [
          undefined,
          Placement.local(),
          Placement.client(),
          Placement.remote({}),
          Placement.remote({ target: "elsewhere" }),
          Placement.remote({ target: "toString" })
        ]
      ) expect(hosts.resolve(placement)).toEqual({ _tag: "Here" })
      expect((yield* Hosts.Hosts).resolve(Placement.sandbox({ target: "box" }))).toEqual({ _tag: "Here" })
    }))
})

/**
 * Wraps `proxy` so every request for `operation` answers `answer` instead of
 * reaching the remote engine.
 */
const answerWith =
  (operation: string, answer: () => Effect.Effect<unknown, unknown>) => (proxy: Hosts.Binding): Hosts.Binding => ({
    _tag: "Proxy",
    connect: (group) =>
      Effect.map(
        (proxy as Extract<Hosts.Binding, { _tag: "Proxy" }>).connect(group),
        (client) =>
          new Proxy(client as Record<string, (request: object) => Effect.Effect<unknown, unknown>>, {
            get: (target, name: string) => (request: object) =>
              name === operation ? Effect.suspend(answer) : target[name]!(request)
          })
      )
  })

interface Logged {
  readonly logLevel: string
  readonly cause: Cause.Cause<unknown>
  readonly annotations: Readonly<Record<string, unknown>>
}

const captureLogs = (logs: Array<Logged>) =>
  Logger.make((entry) => {
    logs.push({
      logLevel: entry.logLevel,
      cause: entry.cause,
      annotations: entry.fiber.getRef(References.CurrentLogAnnotations)
    })
  })

describe("a placed .child()'s forwarded cancellation", () => {
  it.effect("logs a refused forward against the child, and the parent settles as cancelled", () =>
    withCrypto(
      Effect.gen(function*() {
        const started = yield* Deferred.make<void>()
        const b = yield* engineB(() => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)))
        const refused = new Error("remote engine refused the cancellation")
        const a = yield* engineA(b, [], answerWith("placement/releaseInterrupt", () => Effect.fail(refused)))
        const logs: Array<Logged> = []
        const running = yield* Effect.forkChild(
          Parent.execute({ version: "14.0" }, { executionId: "parent-14" }).pipe(
            onA(a),
            Effect.provideService(Logger.CurrentLoggers, new Set([captureLogs(logs)]))
          )
        )
        yield* Deferred.await(started)
        yield* runtimeOf(a as never).interrupt(Parent, "parent-14")
        const exit = yield* Fiber.await(running)

        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        const warnings = logs.filter((entry) => entry.logLevel === "Warn")
        expect(warnings).toHaveLength(1)
        expect(warnings[0]!.annotations).toMatchObject({
          flow: Release._tag,
          executionId: yield* childId("parent-14", "14.0")
        })
        expect(Cause.squash(warnings[0]!.cause)).toBe(refused)
      }).pipe(Effect.scoped)
    ))

  it.effect("bounds a forward the remote engine never answers to five seconds", () =>
    withCrypto(
      Effect.gen(function*() {
        const started = yield* Deferred.make<void>()
        const entered = yield* Deferred.make<void>()
        const blocked = yield* Deferred.make<void>()
        const b = yield* engineB(() => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)))
        const a = yield* engineA(
          b,
          [],
          answerWith(
            "placement/releaseInterrupt",
            () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(blocked)))
          )
        )
        const logs: Array<Logged> = []
        const running = yield* Effect.forkChild(
          Parent.execute({ version: "15.0" }, { executionId: "parent-15" }).pipe(
            onA(a),
            Effect.provideService(Logger.CurrentLoggers, new Set([captureLogs(logs)]))
          )
        )
        yield* Deferred.await(started)
        yield* runtimeOf(a as never).interrupt(Parent, "parent-15")
        yield* Deferred.await(entered)
        yield* TestClock.adjust("4999 millis")
        expect(running.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust("1 millis")
        for (let turn = 0; turn < 100 && running.pollUnsafe() === undefined; turn++) yield* Effect.yieldNow
        const settled = running.pollUnsafe()
        // Release even when the bound failed, so a regression fails the
        // assertion below instead of hanging the test's own finalizers.
        yield* Deferred.succeed(blocked, undefined)

        expect(settled !== undefined && Exit.isFailure(settled) && Cause.hasInterruptsOnly(settled.cause)).toBe(true)
        const warnings = logs.filter((entry) => entry.logLevel === "Warn")
        expect(warnings).toHaveLength(1)
        expect(warnings[0]!.annotations).toMatchObject({
          flow: Release._tag,
          executionId: yield* childId("parent-15", "15.0")
        })
        expect(Cause.squash(warnings[0]!.cause)).toMatchObject({ _tag: "TimeoutError" })
      }).pipe(Effect.scoped)
    ))
})

const observeInterrupt = (requests: Array<object>) => (proxy: Hosts.Binding): Hosts.Binding => ({
  _tag: "Proxy",
  connect: (group) =>
    Effect.map(
      (proxy as Extract<Hosts.Binding, { _tag: "Proxy" }>).connect(group),
      (client) =>
        new Proxy(client as Record<string, (request: object) => Effect.Effect<unknown, unknown>>, {
          get: (target, name: string) => (request: object) => {
            if (name === "placement/releaseInterrupt") requests.push(request)
            return target[name]!(request)
          }
        })
    )
})

it.effect("automatic cancellation forwards the admitted ceilings", () =>
  withCrypto(
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      const b = yield* engineB(() => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)))
      const requests: Array<object> = []
      const a = yield* engineA(b, [], observeInterrupt(requests))
      const running = yield* Parent.execute({ version: "ceilings" }, { executionId: "parent-ceilings" })
        .pipe(CapabilitySet.attenuate([]), onA(a), Effect.forkChild)
      yield* Deferred.await(started)
      yield* runtimeOf(a as never).interrupt(Parent, "parent-ceilings")
      yield* Fiber.await(running)
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({ capabilityCeilings: [[]] })
    }).pipe(Effect.scoped)
  ))

it.effect("completed remote calls do not forward cancellation at scope close", () =>
  withCrypto(
    Effect.gen(function*() {
      const b = yield* engineB(() => Effect.succeed("done"))
      const sent: Array<string> = []
      const a = yield* engineA(b, sent)
      const hosts = yield* Hosts.Hosts.pipe(onA(a))
      const binding = hosts.resolve(Placement.remote({ target: "b" })) as Extract<Hosts.Binding, { _tag: "Proxy" }>
      const parent = FlowEngine.makeInstance(Parent, "completed-parent")
      parent.interrupted = true
      const result = yield* callRemote(binding, Release, {
        executionId: "completed-remote",
        payload: { version: "done" }
      })
        .pipe(Effect.provideService(FlowRuntime.FlowInstance, parent))
      expect(result).toBe("done")
      yield* Scope.close(parent.scope, Exit.void)
      expect(sent).toEqual(["placement/release"])
    }).pipe(Effect.scoped)
  ))

it.effect("cancels an acknowledged discard once under its admitted ceilings when its parent stops", () =>
  withCrypto(
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      const stopped = yield* Deferred.make<void>()
      const admitted = yield* Deferred.make<void>()
      const b = yield* engineB(() =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(stopped, undefined))
        )
      )
      const requests: Array<object> = []
      const sent: Array<string> = []
      const a = yield* engineA(b, sent, observeInterrupt(requests))
      const runtime = runtimeOf(a as never)
      const parent = Flow.make("placement/submit", { payload: {}, body: () => Node.succeed(undefined) })
      yield* runtime.register(parent, () =>
        Effect.gen(function*() {
          yield* Release.execute({ version: "later" }, { executionId: "discarded", discard: true }).pipe(
            CapabilitySet.attenuate([]),
            Effect.orDie,
            onA(a)
          )
          yield* Deferred.succeed(admitted, undefined)
          return yield* Effect.never
        }))
      const running = yield* parent.execute({}, { executionId: "submit" }).pipe(onA(a), Effect.forkChild)
      yield* Deferred.await(admitted)
      yield* Deferred.await(started)
      expect(requests).toEqual([])
      yield* runtime.interrupt(parent, "submit")
      const exit = yield* Fiber.await(running)
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      yield* Deferred.await(stopped)
      expect(sent).toEqual(["placement/releaseDiscard", "placement/releaseInterrupt"])
      expect(requests).toEqual([{ executionId: "discarded", capabilityCeilings: [[]] }])
    }).pipe(Effect.scoped)
  ))
