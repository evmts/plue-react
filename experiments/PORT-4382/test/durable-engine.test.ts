/**
 * The wrappers on the published durable engine port, `FlowEngineLike`, rather
 * than the lab's: every call is its own keyed activity there, and a run that
 * parks is resumed by running it again against what was recorded.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as Budget from "@smthrs/agent/Budget"
import * as FlowEngineLike from "@smthrs/agent/FlowEngineLike"
import * as QuotaPolicy from "@smthrs/agent/QuotaPolicy"
import * as ScriptedJudge from "@smthrs/agent/ScriptedJudge"
import * as Capability from "@smthrs/capability/Capability"
import * as Permission from "@smthrs/capability/Permission"
import { FlowEngine } from "@smthrs/engine"
import { Flow, FlowRuntime } from "@smthrs/flow"
import * as AgentEvent from "@smthrs/harness/AgentEvent"
import * as Cell from "@smthrs/harness/Cell"
import * as CellTurn from "@smthrs/harness/CellTurn"
import * as ContextWindow from "@smthrs/harness/ContextWindow"
import * as EngineLike from "@smthrs/harness/EngineLike"
import { HarnessError } from "@smthrs/harness/HarnessError"
import * as Sandbox from "@smthrs/harness/Sandbox"
import * as Steering from "@smthrs/harness/Steering"
import * as ZembedSandbox from "@smthrs/harness/ZembedSandbox"
import * as ModelRequest from "@smthrs/model/ModelRequest"
import { Node } from "@smthrs/plan"
import { Cause, Deferred, Effect, Exit, Layer, Option, Schema, Scope, Stream } from "effect"
import assert from "node:assert/strict"
import { test } from "node:test"
import * as Machine from "../lab/machine.ts"
import { reply } from "../lab/run.ts"
import * as Time from "../lab/time.ts"
import * as Writer from "../lab/writer.ts"
import * as Runahead from "../src/runahead.ts"

const cells = [
  `const a = await ctx.call("read", { path: "src/a.py" })
const b = await ctx.call("read", { path: "src/b.py" })
const wrote = await ctx.call("edit", { path: "src/a.py" })
const c = await ctx.call("read", { path: "src/a.py" })
console.log(a.version, b.version, c.version)`,
  `const d = await ctx.call("read", { path: "src/c.py" })
ctx.done([a, b, c, d].map((file) => file.version).join(" "))`
]
const tail = "Then I will compare what each of these says. ".repeat(6)

const inert = Flow.make("port-4382/durable", {
  payload: {},
  success: Schema.Unknown,
  error: Schema.Unknown,
  body: () => Node.succeed(undefined)
})

const needed = Schema.encodeUnknownSync(Permission.PermissionRequired)(
  Permission.PermissionRequired.new({
    requestId: "edit-a",
    capability: Capability.make("fs:write", "**"),
    tier: "irreversible",
    meta: {}
  })
)

/** Runs the two cells as one durable execution that parks once, at the edit. */
const drive = (ahead: boolean) =>
  Effect.gen(function*() {
    const time = Time.real(1 / 100)
    const machine = Machine.make({ latency: Machine.remote, time })
    const writer = Writer.make({
      replies: cells.map((cell) => reply(cell, undefined, tail)),
      pace: { thinkMs: 300, tokensPerSecond: 60 },
      time,
      beforeEnd: Machine.idle(machine)
    })
    const flows = Machine.flows(true)
    let granted = false
    const passes: Array<{ readonly calls: ReadonlyArray<string>; readonly output: string }> = []
    const report: Array<Runahead.Report> = []

    const body = Effect.gen(function*() {
      const wrap = ahead
        ? yield* Runahead.make({ Cell, Sandbox, AgentEvent }, {
          policy: {
            flows,
            exclusiveTree: true,
            remoteReads: ["read", "grep", "glob", "ls"],
            permitted: (flow) => flow !== "edit"
          }
        })
        : undefined
      const raw = (call: Cell.Call) =>
        Effect.map(
          machine.serve(call.flowName, call.input, call.identity.session !== "durable"),
          (value) => Cell.CallResult.new({ outcome: "success", value: value as Schema.Json })
        )
      const port = yield* FlowEngineLike.make({
        model: wrap?.model(writer.model) ?? writer.model,
        route: {
          prepare: () =>
            Effect.succeed({
              routeId: "lab",
              protocolId: "lab",
              method: "POST",
              url: "https://example.invalid/",
              publicHeaders: {},
              body: new Uint8Array(),
              bodyText: "{}"
            })
        },
        calls: {
          authorize: (call) =>
            Effect.suspend(() => {
              if (call.flowName !== "edit" || granted) return Effect.void
              granted = true
              return Effect.fail(
                new HarnessError({ code: "engine_failed", message: "permission required", cause: needed })
              )
            }),
          run: wrap?.runner(raw) ?? raw
        }
      })
      const inner = yield* ZembedSandbox.make
      const events: Array<AgentEvent.AgentEvent> = []
      yield* CellTurn.run({
        state: CellTurn.make({
          session: "durable",
          seat: "lab:fake",
          modelParams: ModelRequest.GenerationParams.make(),
          layers: ["lab"],
          capabilityEnvelope: [],
          placement: Option.none(),
          contextWindow: ContextWindow.make({
            modelId: "fake",
            segments: [
              { kind: "system", zone: "prefix", content: [ModelRequest.SystemPart.make({ text: "cell contract" })] },
              { kind: "transcript", zone: "tail", content: [ModelRequest.Message.user("start")] }
            ]
          }),
          maxFrames: 4
        }),
        flows
      }).pipe(
        Stream.runForEach((event) => Effect.sync(() => events.push(event))),
        Effect.provideService(EngineLike.EngineLike, {
          ...port,
          observe: wrap?.observe(port.observe) ?? port.observe
        }),
        Effect.provideService(Sandbox.Sandbox, wrap?.sandbox(inner) ?? inner),
        Effect.provideService(Steering.Source, Steering.makeNoop()),
        Effect.provide(ScriptedJudge.layerAll),
        Effect.ensuring(Effect.sync(() => {
          passes.push({
            calls: events.flatMap((event) =>
              event._tag === "cell-call-settled" ? [JSON.stringify([event.flowName, event.identity, event.result])] : []
            ),
            output: events.flatMap((event) => event._tag === "cell-printed" ? [event.text] : []).join("\n")
          })
          if (wrap !== undefined) report.push(wrap.report())
        }))
      )
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(Budget.layerUnbounded(), QuotaPolicy.layerUnclassified())))

    const engine = yield* FlowRuntime.FlowRuntime
    const scope = yield* Effect.scope
    let done = Deferred.makeUnsafe<Exit.Exit<unknown, unknown>>()
    yield* engine.register(inert, () => Effect.onExit(body, (exit) => Effect.asVoid(Deferred.succeed(done, exit)))).pipe(
      Scope.provide(scope)
    )
    yield* engine.execute(inert, { executionId: "one", payload: {}, discard: true })
    const parked = yield* Deferred.await(done)
    assert.ok(Exit.isFailure(parked) && Cause.hasInterruptsOnly(parked.cause), "the edit parks the run")
    for (let tries = 0; tries < 500; tries++) {
      const polled = yield* engine.poll(inert, "one")
      if (Option.isSome(polled) && polled.value._tag === "Suspended") break
      yield* Effect.sleep(2)
    }
    done = Deferred.makeUnsafe()
    yield* engine.resume(inert, "one")
    const finished = yield* Deferred.await(done)
    assert.ok(Exit.isSuccess(finished), String(Exit.isFailure(finished) ? Cause.squash(finished.cause) : ""))
    return { passes, report, served: machine.served, requests: writer.requests.length }
  }).pipe(
    Effect.provide(Layer.mergeAll(FlowEngine.layerMemory, NodeCrypto.layer)),
    Effect.scoped,
    Effect.runPromise
  )

test("the published engine journals the same run through a park and a resume", async () => {
  const plain = await drive(false)
  const ahead = await drive(true)
  assert.deepEqual(ahead.passes, plain.passes)
  assert.equal(ahead.requests, 2, "no reply is asked for twice")
  assert.equal(plain.served.length, 5)
  assert.equal(ahead.served.length, 5, "nothing recorded is read again")
  assert.ok(ahead.report.reduce((sum, report) => sum + report.claimed, 0) >= 3, JSON.stringify(ahead.report))
  assert.equal(ahead.report.reduce((sum, report) => sum + report.diverged, 0), 0)
})
