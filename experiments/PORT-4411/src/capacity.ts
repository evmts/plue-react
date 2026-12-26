/**
 * Width as data, admitted at dispatch.
 *
 * `within` puts one ordinary action node, `capacity/open`, in front of a
 * subtree. The node's payload is the bound. The subtree keeps only its real
 * data dependencies: no batches, no lanes, no gates.
 *
 * `layer` stands where `Interpreter.layer` stands today. It reads the graph a
 * run is about to walk, finds the calls each `capacity/open` governs, and
 * holds every one of them at its dispatch boundary until
 * `Scheduling.make(...).admit`, the policy `@smthrs/plan` already ships, lets
 * it through. The call itself is still the member's own durable action, under
 * its own key, so what the journal records does not change.
 *
 * A run whose layer is missing never starts: nothing implements
 * `capacity/open`, and the interpreter refuses the whole graph for that.
 */
import { Action, FlowRuntime, Graph, Interpreter } from "@smthrs/flow"
import type { Flow } from "@smthrs/flow"
import { DispatchSite } from "@smthrs/flow/StepIdentity"
import { Node, Scheduling } from "@smthrs/plan"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

/** At most `calls` calls run at once, and at most `agents` of them are one of `agentActions`. */
export interface Limits {
  readonly calls: number
  readonly agents?: number | undefined
  readonly agentActions?: ReadonlyArray<string> | undefined
}

const Limits = Schema.Struct({
  calls: Schema.Number,
  agents: Schema.optional(Schema.Number),
  agentActions: Schema.optional(Schema.Array(Schema.String))
})

/** The node a reviewer reads the bound from. */
export const Open = Action.make("capacity/open", { payload: Limits.fields, success: Schema.Null })

/** A region this experiment does not admit. Raised before any call starts. */
export class CapacityError extends Data.TaggedError("CapacityError")<{ readonly message: string }> {}

/** Runs every action call inside `node` under one bound. */
export const within = <A, E, R>(limits: Limits, node: Node.Node<A, E, R>) => {
  // Validates here, where the author can see the mistake.
  Scheduling.make({ steps: limits.calls, agents: limits.agents })
  return Node.andThen(Open.call({ ...limits }), node)
}

/** One governed call: its place in the plan and the pool it draws from. */
export interface Seat {
  readonly site: string
  readonly pool: number
  readonly order: number
  readonly priority: number
  readonly kind: "step" | "agent"
}

export interface Regions {
  readonly limits: ReadonlyArray<Limits>
  readonly seats: ReadonlyMap<string, Seat>
}

/** Reads the pools and their calls off a built graph. Shared with the forecast. */
export const regions = (graph: Graph.Graph): Regions => {
  const nodes = Graph.nodes(graph)
  const limits: Array<Limits> = []
  const pools = new Map<string, number>()
  for (const node of nodes) {
    if (node.ast._tag !== "ActionCall" || node.ast.action !== Open.name) continue
    pools.set(node.id, limits.length)
    limits.push(Schema.decodeUnknownSync(Limits)(node.payload))
  }
  // A node may start once the nearest sequence around it lets it, so everything
  // under a bound is reached from its `capacity/open` by continuation edges.
  // The bound's own result leaves by a value edge, which is where it ends.
  const next = new Map<string, Array<string>>()
  for (const { from, reason, to } of Graph.edges(graph)) {
    if (reason !== "continuation") continue
    const targets = next.get(from)
    if (targets === undefined) next.set(from, [to])
    else targets.push(to)
  }
  const governed = new Map<string, number>()
  for (const [open, pool] of pools) {
    const reached = [...next.get(open) ?? []]
    while (reached.length > 0) {
      const id = reached.pop()!
      const holder = governed.get(id)
      if (holder === pool) continue
      if (holder !== undefined) {
        throw new CapacityError({ message: `"${id}" sits under two bounds. Nested bounds are not supported here.` })
      }
      governed.set(id, pool)
      reached.push(...next.get(id) ?? [])
    }
  }
  const seats = new Map<string, Seat>()
  for (const [order, node] of nodes.entries()) {
    const pool = governed.get(node.id)
    if (pool === undefined) continue
    const ast = node.ast
    if (ast._tag === "FlowCall" && ast.mode !== undefined && ast.mode !== "inline") {
      // A child run dispatches outside this table, so it would escape the bound.
      throw new CapacityError({ message: `"${node.id}" opens a separate run, which this bound cannot count.` })
    }
    if (ast._tag !== "ActionCall" || ast.action === Open.name) continue
    seats.set(node.id, {
      site: node.id,
      pool,
      order,
      priority: node.draft.priority ?? 0,
      kind: limits[pool]!.agentActions?.includes(ast.action) === true ? "agent" : "step"
    })
  }
  return { limits, seats }
}

/** The part of the pool a simulator can drive without a runtime. */
export class Pool {
  readonly policy: Scheduling.Policy
  steps = 0
  agents = 0
  waiting: Array<Scheduling.Candidate<{ id: string; kind: "step" | "agent"; priority: number }>> = []

  constructor(limits: Limits) {
    this.policy = Scheduling.make({ steps: limits.calls, agents: limits.agents })
  }

  offer(seat: Seat): void {
    const node = { id: seat.site, kind: seat.kind, priority: seat.priority }
    this.waiting.push({ node, order: seat.order, waited: 0 })
  }

  withdraw(site: string): void {
    this.waiting = this.waiting.filter((candidate) => candidate.node.id !== site)
  }

  /** Takes the seats the policy grants now. */
  admit(): ReadonlyArray<string> {
    if (this.waiting.length === 0 || this.steps >= this.policy.limits.steps) return []
    const decision = this.policy.admit(this.waiting, { steps: this.steps, agents: this.agents })
    this.waiting = [...decision.deferred]
    this.steps += decision.admitted.length
    this.agents += decision.agents
    return decision.admitted.map((candidate) => candidate.node.id)
  }

  release(seat: Seat): void {
    this.steps -= 1
    if (seat.kind === "agent") this.agents -= 1
  }
}

interface Admission {
  readonly seat: (site: string) => Seat | undefined
  readonly acquire: (seat: Seat) => Effect.Effect<void>
  readonly release: (seat: Seat) => Effect.Effect<void>
}

const Admission = Context.Reference<Admission | undefined>("PORT-4411/capacity/Admission", {
  defaultValue: () => undefined
})

const lower = (declared: Limits, atMost: Limits | undefined): Limits =>
  atMost === undefined ? declared : {
    calls: Math.min(declared.calls, atMost.calls),
    agents: Math.min(declared.agents ?? Infinity, atMost.agents ?? Infinity, Number.MAX_SAFE_INTEGER)
  }

const open = ({ limits, seats }: Regions, atMost: Limits | undefined): Admission => {
  const pools = limits.map((declared) => new Pool(lower(declared, atMost)))
  const granted = new Map<string, () => void>()
  const scheduled = new Set<number>()
  // One pass per turn, so calls that become ready together are ranked
  // together instead of being served in the order their fibers arrived.
  const pass = (index: number) => {
    if (scheduled.has(index)) return
    scheduled.add(index)
    queueMicrotask(() => {
      scheduled.delete(index)
      for (const site of pools[index]!.admit()) {
        const grant = granted.get(site)!
        granted.delete(site)
        grant()
      }
    })
  }
  return {
    seat: (site) => seats.get(site),
    acquire: (seat) =>
      Effect.callback<void>((resume) => {
        pools[seat.pool]!.offer(seat)
        granted.set(seat.site, () => resume(Effect.void))
        pass(seat.pool)
        return Effect.sync(() => {
          // Interrupted in the queue: give up the place. Interrupted after the
          // grant: the seat was already counted, so give it back.
          if (granted.delete(seat.site)) pools[seat.pool]!.withdraw(seat.site)
          else {
            pools[seat.pool]!.release(seat)
            pass(seat.pool)
          }
        })
      }),
    release: (seat) =>
      Effect.sync(() => {
        pools[seat.pool]!.release(seat)
        pass(seat.pool)
      })
  }
}

const governed = <A, E, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.gen(function*() {
    const admission = yield* Admission
    const site = yield* Effect.serviceOption(DispatchSite)
    const seat = Option.isSome(site) ? admission?.seat(site.value) : undefined
    if (admission === undefined || seat === undefined) return yield* call
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(restore(admission.acquire(seat)), () => Effect.ensuring(restore(call), admission.release(seat)))
    )
  })

/**
 * Decorates the two services the interpreter reads: the runtime it registers
 * with, so a run opens its pools from its own graph, and the implementation
 * table, so each governed call waits for a seat first.
 */
const decorated = (atMost: Limits | undefined) => Layer.unwrap(Effect.gen(function*() {
  const runtime = yield* FlowRuntime.FlowRuntime
  const table = yield* Action.Implementations
  yield* table.add({ name: Open.name, action: () => Effect.succeed(null) }, { override: true })
  const register = (flow: Flow.Any, execute: (payload: unknown, id: string) => Effect.Effect<any, any, any>, options: any) =>
    (runtime.register as any)(
      flow,
      (payload: unknown, id: string) =>
        Effect.suspend(() =>
          Effect.provideService(execute(payload, id), Admission, open(regions(Graph.build(flow, payload)), atMost))
        ),
      options
    )
  return Layer.mergeAll(
    Layer.succeed(FlowRuntime.FlowRuntime, { ...runtime, register } as FlowRuntime.FlowRuntime["Service"]),
    Layer.succeed(Action.Implementations, {
      add: table.add,
      get: (name) =>
        Effect.map(table.get(name), Option.map((entry) => ({
          ...entry,
          action: (payload: unknown) => governed(entry.action(payload))
        })))
    })
  )
}))

export interface LayerOptions extends Interpreter.ExecutionOptions {
  /**
   * Lowers every bound on this host, for a provider that is throttling now.
   * The plan keeps the bound it declared, so a run recorded under it resumes.
   * It can never raise one.
   */
  readonly atMost?: Limits | undefined
}

/** Registers `flow` with its declared bounds enforced. Use in place of `Interpreter.layer(flow)`. */
export const layer = (flow: Flow.Flow<any, any, any, any, any>, options: LayerOptions = {}) => {
  const { atMost, ...execution } = options
  return Interpreter.layer(flow, execution).pipe(Layer.provide(decorated(atMost)))
}
