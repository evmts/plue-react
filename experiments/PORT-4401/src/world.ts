/**
 * One caller, one holder and the network between them, for each design under
 * test. The flows, engines, databases, server and proxy are the same objects
 * in every run; only the caller's binding changes.
 */
import { FlowProxy, FlowProxyServer, Hosts, PlacedAction } from "@smthrs/engine"
import { Action, DurableDeferred, Flow, FlowRuntime, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import * as Placement from "@smthrs/plan/Placement"
import { Cause, Context, Effect, Exit, Fiber, Layer, Schema, Scope } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import * as http from "node:http"
import * as Caller from "./Caller.ts"
import * as Holder from "./Holder.ts"
import * as Lab from "./lab.ts"
import * as Patient from "./Patient.ts"
import { Rpcs } from "./Protocol.ts"

export type Design = "proxy" | "patient" | "courier"
export const designs: ReadonlyArray<Design> = ["proxy", "patient", "courier"]

const text = { payload: { id: Schema.String }, success: Schema.String }

/** Completes a run parked on work or an approval. */
export const Gate = DurableDeferred.make("lab/gate", { success: Schema.String })
export class Refused extends Schema.TaggedError<Refused>()("lab/Refused", { why: Schema.String }) {}

/** `ok:` answers, `slow:` takes a second, `gate:` parks until released, `fail:` fails as declared, `die:` dies. */
export const Work = Action.make("lab/Work", { ...text, error: Refused })
export const Approve = Action.make("lab/Approve", text)

export const Remote = Flow.make("lab/Remote", { ...text, error: Refused, body: (payload) => Work.call(payload) })
  .annotate(Flow.Placement, Placement.remote({ target: "holder" }))
/** The same child, unplaced: what a placed child should be indistinguishable from. */
export const Local = Flow.make("lab/Local", { ...text, error: Refused, body: (payload) => Work.call(payload) })

type Payload = { readonly id: string }
const sees = Node.capture({}, (value: string) => `parent saw ${value}`)
export const Parent = Flow.make("lab/Parent", {
  ...text,
  error: Refused,
  body: Node.capture({}, (payload: Payload) => Remote.child(payload).pipe(Node.map(sees)))
})
export const LocalParent = Flow.make("lab/LocalParent", {
  ...text,
  error: Refused,
  body: Node.capture({}, (payload: Payload) => Local.child(payload).pipe(Node.map(sees)))
})
/** Runs its child, then waits for a person: the parent replays after the child is long done. */
export const Gated = Flow.make("lab/Gated", {
  ...text,
  error: Refused,
  body: Node.capture({}, (payload: Payload) => Remote.child(payload).pipe(Node.andThen(Approve.call(payload))))
})
/** Two placed children at once, one of which may be held. */
export const Pair = Flow.make("lab/Pair", {
  payload: { a: Schema.String, b: Schema.String },
  success: Schema.Struct({ a: Schema.String, b: Schema.String }),
  error: Refused,
  body: Node.capture({}, (payload: { readonly a: string; readonly b: string }) =>
    Node.all({ a: Remote.child({ id: payload.a }), b: Remote.child({ id: payload.b }) }))
})
/** An action whose body runs on the holder, called by a flow that runs here. */
export const Sign = Action.make("lab/Sign", { ...text, error: Refused })
export const Signs = Flow.make("lab/Signs", { ...text, error: Refused, body: (payload) => Sign.call(payload) })
export const parents = [Parent, LocalParent, Gated, Pair, Signs] as const

export interface Side {
  readonly context: Context.Context<any>
  readonly close: Effect.Effect<void>
}

export interface Holding extends Side {
  readonly port: number
  /** Bodies run, by payload id. */
  readonly ran: Map<string, number>
}

const body = (ran: Map<string, number>, where: string) => ({ id }: Payload): Effect.Effect<string, Refused> =>
  id.startsWith("gate:")
    ? DurableDeferred.await(Gate) as never
    : Effect.suspend(() => {
      ran.set(id, (ran.get(id) ?? 0) + 1)
      if (id.startsWith("fail:")) return Effect.fail(new Refused({ why: id }))
      if (id.startsWith("die:")) return Effect.die(new Error(id))
      return Effect.delay(Effect.succeed(`${id} on ${where}`), id.startsWith("slow:") ? 1_000 : 0)
    })

const built = <E>(layer: Layer.Layer<any, E, any>) =>
  Effect.gen(function*() {
    const scope = yield* Scope.make()
    const context = yield* Layer.buildWithScope(layer.pipe(Layer.provideMerge(Lab.quiet)) as Layer.Layer<any, E>, scope)
    return { context, close: Scope.close(scope, Exit.void) }
  }).pipe(Effect.orDie)

/** A holder serving `Remote` on one route, to a direct caller and to couriers alike. */
export const holder = (file: string, options: { readonly port?: number; readonly ran?: Map<string, number> } = {}) =>
  Effect.gen(function*() {
    const ran = options.ran ?? new Map<string, number>()
    const server = http.createServer()
    const served = [Remote, PlacedAction.served(Sign)] as const
    const routes = Lab.serve(
      FlowProxy.toRpcGroup(served).merge(Rpcs),
      Layer.merge(FlowProxyServer.layerRpcHandlers(served) as Layer.Layer<any>, Holder.layer(served))
    )
    const engine = Layer.mergeAll(
      Work.toLayer(body(ran, "holder")),
      Sign.toLayer(body(ran, "holder")),
      Interpreter.layer(Remote),
      Interpreter.layer(served[1])
    ).pipe(
      Layer.provideMerge(Action.layerImplementations),
      Layer.provideMerge(Lab.durable(file, "holder"))
    )
    const side = yield* built(
      Lab.listen(routes, server, options.port).pipe(Layer.provideMerge(engine))
    )
    return { ...side, ran, port: Lab.portOf(server) } satisfies Holding
  })

const over = (file: string, hosts: Layer.Layer<any, never, any>, engine = Lab.durable) =>
  built(
    Layer.mergeAll(
      ...parents.map((flow) => Interpreter.layer(flow as never)) as [Layer.Layer<never>],
      Interpreter.layer(Local),
      Approve.toLayer(() => DurableDeferred.await(Gate) as never),
      Work.toLayer(body(new Map(), "holder")),
      PlacedAction.layer(Sign, Placement.remote({ target: "holder" }), () => Effect.die(new Error("ran on the caller")))
    ).pipe(
      Layer.provideMerge(Action.layerImplementations),
      Layer.provideMerge(hosts),
      Layer.provideMerge(engine(file, "caller"))
    )
  )

/** A caller on the courier, over any way of reaching its holders. */
export const callerOver = (
  file: string,
  targets: Parameters<typeof Caller.layer>[0],
  options?: Caller.CallerOptions,
  engine?: typeof Lab.durable
) => over(file, Caller.layer(targets, options) as Layer.Layer<any, never, any>, engine)

/** A caller under one design. Only its `Hosts` table differs between them. */
export const caller = (
  file: string,
  design: Design,
  url: string,
  options?: Caller.CallerOptions,
  engine?: typeof Lab.durable
) => {
  const connect = Lab.connectTo(url)
  return design === "courier"
    ? callerOver(file, { holder: connect }, options, engine)
    : over(
      file,
      Hosts.layer({ holder: design === "patient" ? Patient.binding(connect) : { _tag: "Proxy", connect } }) as never,
      engine
    )
}

export const on = (side: Side) => <A, E>(effect: Effect.Effect<A, E, any>): Effect.Effect<A, E> =>
  Effect.provide(effect, side.context) as Effect.Effect<A, E>

export const runtime = (side: Side) =>
  Context.get(side.context as Context.Context<FlowRuntime.FlowRuntime>, FlowRuntime.FlowRuntime)

/** Starts a run and keeps its exit. */
export const start = (side: Side, flow: { readonly execute: any }, payload: object, executionId: string) =>
  Effect.forkDetach(Effect.exit(on(side)(flow.execute(payload, { executionId }) as Effect.Effect<any, any, any>)))

export const release = (side: Side, flow: Flow.Any, executionId: string, value = "released") =>
  runtime(side).deferredDone(Gate, {
    flowName: flow._tag,
    executionId,
    deferredName: Gate.name,
    exit: Exit.succeed(value)
  })

export interface Row {
  readonly id: string
  readonly flow: string
  readonly status: string
  readonly waiting: string | null
}
export const rows = (side: Side): Effect.Effect<ReadonlyArray<Row>> =>
  on(side)(Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    return yield* sql<Row>`SELECT run_id AS "id", execution_flow AS "flow", status, waiting_reason AS "waiting"
      FROM flows_runs ORDER BY created_at_ms, run_id`
  }).pipe(Effect.orDie))

/** Polls until `read` answers something, or dies saying what never happened. */
export const until = <A>(
  what: string,
  read: Effect.Effect<A | undefined | false>,
  withinMs = 10_000
): Effect.Effect<A> =>
  Effect.gen(function*() {
    const deadline = Date.now() + withinMs
    while (true) {
      const value = yield* read
      if (value !== undefined && value !== false) return value
      if (Date.now() > deadline) return yield* Effect.die(new Error(`never saw: ${what}`))
      yield* Effect.sleep(20)
    }
  })
export const settledRow = (side: Side, id: string, withinMs?: number) =>
  until(`${id} settled`, Effect.map(rows(side), (all) =>
    all.find((row) => row.id === id && ["completed", "failed", "cancelled"].includes(row.status))), withinMs)

/** An exit in one line: how it ended and what a caller can read of it. */
export const say = (exit: Exit.Exit<unknown, unknown> | undefined): string => {
  if (exit === undefined) return "still waiting"
  if (Exit.isSuccess(exit)) return `ok ${JSON.stringify(exit.value)}`
  return exit.cause.reasons.map((reason) =>
    Cause.isFailReason(reason)
      ? `failed ${JSON.stringify(reason.error)}`
      : Cause.isDieReason(reason)
      ? `died ${(reason.defect as { readonly _tag?: string })._tag ?? (reason.defect as Error).name}`
      : "interrupted"
  ).join(", ")
}
/** What a started run has come to by now. */
export const peek = (fiber: Fiber.Fiber<Exit.Exit<any, any>>): Exit.Exit<any, any> | undefined => {
  const exit = fiber.pollUnsafe()
  return exit === undefined ? undefined : Exit.isSuccess(exit) ? exit.value : exit
}
