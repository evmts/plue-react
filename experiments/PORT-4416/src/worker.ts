/**
 * One Worker with every host under comparison, each a real Durable Object
 * class. The flows, the steps and the way a caller starts and awaits a root
 * are the same for all of them.
 *
 * - `Shared`: today's documented host. One object per execution over one
 *   Postgres (`ExecutionObject` + `CloudflareRuntime` + `PostgresDatabase`).
 * - `Isolated`: today's zero-database host given a tree it does not support.
 *   One object per execution, each over its own SQLite, with today's router.
 *   A negative control.
 * - `Tree`: candidate B, a whole tree in one object (`tree.ts`).
 * - `Federated`: candidate C, one object and one store per execution, joined by
 *   messages (`federation.ts`).
 *
 * `faults` and `ledger` are test instruments, shared by every object because
 * local workerd runs one isolate.
 */
import * as Pg from "@effect/sql-pg"
import { PostgresDatabase } from "@smthrs/database"
import type { Flow } from "@smthrs/flow"
import { OwnerIdentity } from "@smthrs/engine-store"
import { CloudflareHost, CloudflareRuntime, ExecutionObject, ObjectDatabase } from "@smthrs/platform-cloudflare"
import { DurableObject } from "cloudflare:workers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as SqlClient from "effect/sql/SqlClient"
import * as Federation from "./federation.ts"
import * as Workload from "./flows.ts"
import { type RawStorage, rows, storageOf } from "./storage.ts"
import * as Tree from "./tree.ts"

export interface Env {
  readonly DATABASE_URL: string
  readonly SCHEMA: string
  readonly SHARED: Namespace
  readonly ISOLATED: Namespace
  readonly TREE: Namespace
  readonly FEDERATED: Namespace
}

/** What every host object answers. */
export interface Host {
  begin(intent: ExecutionObject.Intent): Promise<void>
  finished(): Promise<ExecutionObject.Outcome>
  result(executionId: string): Promise<Result | undefined>
  size(): Promise<Size>
}

interface Stub extends Host {
  start(intent: ExecutionObject.Intent): Promise<void>
  wake(executionId: string): Promise<void>
  cancel(executionId: string): Promise<void>
  ask(message: Federation.Ask): Promise<void>
  answer(message: Federation.Answer): Promise<void>
  walk(): Promise<Branch>
}

interface Namespace {
  idFromName(name: string): unknown
  get(id: unknown): Stub
}

/** How a run's last round stands in the store its host reads. */
export interface Result {
  readonly status: string
  /** The answer of a completed run. */
  readonly value?: unknown
  /** The tag of a failed run's error. */
  readonly failure?: string
}

/** What an object's own SQLite holds, and what writing it cost. */
export interface Size {
  readonly bytes: number
  readonly rowsWritten: number
  readonly rowsRead: number
  readonly alarms: number
  /** Why alarms were retried, in order. */
  readonly retried: ReadonlyArray<string>
}

/** One execution as a walk of its tree shows it. */
export interface Branch {
  readonly id: string
  readonly flow: string
  readonly status: string
  readonly children: ReadonlyArray<Branch>
}

/** Each step body that ran, in order. */
export const ledger: Array<{ readonly id: string; readonly object: string; readonly at: number }> = []

/** What the harness asked to go wrong, and how far apart objects are. */
export const faults: {
  /** Resets the object that runs this step, the first time it does. */
  abortStep: string | undefined
  /** One way of an object-to-object call, in milliseconds. */
  hopMs: number
  /** Chance that a call never arrives. */
  loseCall: number
  /** Chance that a call arrives and its acknowledgement does not. */
  loseAck: number
  /** Chance that a call arrives twice. */
  repeat: number
  /** State of the seeded generator the chances draw from. */
  seed: number
  /** Breaks candidate C on purpose: accept answers and never apply them. */
  ignoreAnswers: boolean
} = { abortStep: undefined, hopMs: 0, loseCall: 0, loseAck: 0, repeat: 0, seed: 1, ignoreAnswers: false }

/** A small seeded generator, so a faulty run can be repeated. */
const chance = (probability: number): boolean => {
  if (probability <= 0) return false
  faults.seed = (Math.imul(faults.seed, 1_103_515_245) + 12_345) >>> 0
  return (faults.seed >>> 8) / 0x1000000 < probability
}

/** Object-to-object calls made, by name. */
export const calls: Record<string, number> = {}
const count = (name: string) => {
  calls[name] = (calls[name] ?? 0) + 1
}

/** Waits `ms`. A timer is input, so the object's clock has moved on when it returns. */
export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Makes one object-to-object call across the modelled distance and its faults. */
export const hop = <A>(name: string, call: () => Promise<A>): Effect.Effect<A, Error> =>
  Effect.tryPromise({
    try: async () => {
      count(name)
      if (faults.hopMs > 0) await pause(faults.hopMs)
      if (chance(faults.loseCall)) {
        count("lost")
        throw new Error("call lost")
      }
      const answer = await call()
      if (chance(faults.repeat)) {
        count("repeated")
        await call()
      }
      if (faults.hopMs > 0) await pause(faults.hopMs)
      if (chance(faults.loseAck)) {
        count("unacknowledged")
        throw new Error("acknowledgement lost")
      }
      return answer
    },
    catch: (cause) => new Error(`${name} failed`, { cause })
  })

const quiet = Effect.provide(Logger.layer([]))

/** Runs an Effect at the handler's boundary, its logs dropped. */
export const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect.pipe(quiet))

/** What each object did, by id. Kept outside the objects: workerd evicts an idle one, and its fields with it. */
const totalsOf = new Map<string, { rowsRead: number; rowsWritten: number; alarms: number; readonly retried: Array<string> }>()

/** Counts the rows every statement of an object's store reads and writes. */
const metered = (raw: RawStorage, totals: { rowsRead: number; rowsWritten: number }) => {
  const cursors: Array<{ readonly rowsRead: number; readonly rowsWritten: number }> = []
  const drain = () => {
    for (const cursor of cursors.splice(0)) {
      totals.rowsRead += cursor.rowsRead
      totals.rowsWritten += cursor.rowsWritten
    }
  }
  const sql = new Proxy(raw.sql, {
    get: (target, key) => {
      if (key !== "exec") {
        const value = Reflect.get(target, key)
        return typeof value === "function" ? value.bind(target) : value
      }
      return (query: string, ...bindings: Array<never>) => {
        const cursor = target.exec(query, ...bindings)
        // A cursor's counts are final once it is read, which is always before the current turn ends.
        if (cursors.push(cursor) === 1) queueMicrotask(drain)
        return cursor
      }
    }
  })
  const storage = new Proxy(raw, {
    get: (target, key) => {
      if (key === "sql") return sql
      const value = Reflect.get(target, key)
      return typeof value === "function" ? value.bind(target) : value
    }
  })
  return storage
}

/** What each host shares: the step bodies, awaiting a settlement and reading a result. */
export abstract class HostObject extends DurableObject<Env> implements Host {
  readonly raw: RawStorage
  readonly hostId: string
  protected readonly totals: { rowsRead: number; rowsWritten: number; alarms: number; readonly retried: Array<string> }
  private outcome: ExecutionObject.Outcome | undefined
  private waiting: Array<(outcome: ExecutionObject.Outcome) => void> = []

  constructor(ctx: ConstructorParameters<typeof DurableObject<Env>>[0], env: Env) {
    super(ctx, env)
    this.hostId = ctx.id.toString()
    this.totals = totalsOf.get(this.hostId) ?? { rowsRead: 0, rowsWritten: 0, alarms: 0, retried: [] }
    totalsOf.set(this.hostId, this.totals)
    this.raw = metered(ctx.storage as unknown as RawStorage, this.totals)
  }

  /** The store this host's engine reads and writes. */
  abstract readonly database: Layer.Layer<SqlClient.SqlClient>

  readonly perform: Workload.Perform = ({ id, ms }) =>
    Effect.promise(async () => {
      await pause(0)
      ledger.push({ id, object: this.hostId, at: Date.now() })
      if (faults.abortStep === id) {
        faults.abortStep = undefined
        await this.raw.sync()
        this.ctx.abort("reset inside a step")
      }
      await pause(ms)
    })

  record(outcome: ExecutionObject.Outcome): void {
    if (outcome._tag === "Retrying") this.totals.retried.push(outcome.failure)
    if (outcome._tag !== "Settled") return
    this.outcome = outcome
    for (const resolve of this.waiting.splice(0)) resolve(outcome)
  }

  async finished(): Promise<ExecutionObject.Outcome> {
    if (this.outcome !== undefined) return this.outcome
    const settled = await this.raw.get(ExecutionObject.settledKey)
    if (settled !== undefined) return { _tag: "Settled", forgetAtMs: 0 }
    return new Promise((resolve) => this.waiting.push(resolve))
  }

  async result(executionId: string): Promise<Result | undefined> {
    const found = await run(
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        return yield* sql<{ readonly status: string; readonly state_json: string }>`
          SELECT status, state_json FROM flows_runs WHERE run_id = ${executionId} OR lineage_id = ${executionId}
          ORDER BY round_ordinal DESC LIMIT 1`
      }).pipe(Effect.provide(this.database))
    )
    if (found[0] === undefined) return undefined
    const { result } = JSON.parse(found[0].state_json) as {
      readonly result?: {
        readonly exit?: {
          readonly _tag: string
          readonly value?: unknown
          readonly cause?: ReadonlyArray<{ readonly error?: { readonly _tag?: string } }>
        }
      }
    }
    const failure = result?.exit?.cause?.[0]?.error?._tag
    return {
      status: found[0].status,
      ...(result?.exit?._tag === "Success" ? { value: result.exit.value } : {}),
      ...(failure === undefined ? {} : { failure })
    }
  }

  async size(): Promise<Size> {
    return { bytes: this.raw.sql.databaseSize, ...this.totals }
  }

  abstract begin(intent: ExecutionObject.Intent): Promise<void>
}

/** Today's router: another execution's object, by execution id. */
const routerOf = (namespace: Namespace): ExecutionObject.Router<Error> => {
  const object = (executionId: string) => namespace.get(namespace.idFromName(executionId))
  return {
    start: (intent) => hop("start", () => object(intent.executionId).start(intent)).pipe(Effect.asVoid),
    wake: (executionId) => hop("wake", () => object(executionId).wake(executionId))
  }
}

/** The documented host over whichever `SqlClient` `database` provides. */
abstract class Documented extends HostObject {
  abstract readonly peers: Namespace
  private made: ReturnType<typeof this.compose> | undefined

  private compose() {
    return ExecutionObject.make(storageOf(this.raw), {
      flows: Workload.flows,
      runtime: (intent) =>
        CloudflareRuntime.layer(
          { hostId: this.hostId, executionId: intent.executionId, flow: intent.flow },
          Workload.registration(this.perform)
        ).pipe(Layer.provide(this.database)),
      router: routerOf(this.peers)
    })
  }

  private get object() {
    return this.made ??= this.compose()
  }

  begin(intent: ExecutionObject.Intent): Promise<void> {
    return run(this.object.start(intent)) as Promise<void>
  }

  start(intent: ExecutionObject.Intent): Promise<void> {
    return this.begin(intent)
  }

  async wake(): Promise<void> {
    await run(this.object.wake())
  }

  async cancel(): Promise<void> {
    await run(this.object.cancel())
  }

  override async alarm(): Promise<void> {
    this.totals.alarms++
    this.record(await run(this.object.alarm()))
  }
}

export class Shared extends Documented {
  readonly database = PostgresDatabase.layer({ url: this.env.DATABASE_URL, driver: Pg, schema: this.env.SCHEMA }).pipe(
    Layer.orDie
  )
  readonly peers = this.env.SHARED
}

export class Isolated extends Documented {
  readonly database = ObjectDatabase.layer(this.raw)
  readonly peers = this.env.ISOLATED
}

/** Candidate B: the object of a tree's root holds the whole tree. */
export class TreeObject extends HostObject {
  readonly database = ObjectDatabase.layer(this.raw)
  private readonly object = Tree.make(this.raw, {
    flows: Workload.flows,
    runtime: (intent) =>
      CloudflareRuntime.layer(
        { hostId: `${this.hostId}/${intent.executionId}`, executionId: intent.executionId, flow: intent.flow },
        Workload.registration(this.perform)
      )
  })
  private root: string | undefined

  async begin(intent: ExecutionObject.Intent): Promise<void> {
    await this.raw.put("root", this.root = intent.executionId)
    await run(this.object.begin(intent))
  }

  cancel(executionId: string): Promise<void> {
    return run(this.object.cancel(executionId))
  }

  override async finished(): Promise<ExecutionObject.Outcome> {
    const root = await this.raw.get("root")
    const migrated = rows(this.raw, `SELECT name FROM sqlite_master WHERE name = 'flows_runs'`).length > 0
    const status = root === undefined || !migrated ? undefined : (await this.result(String(root)))?.status
    if (status === "completed" || status === "failed" || status === "cancelled") return { _tag: "Settled", forgetAtMs: 0 }
    return super.finished()
  }

  override async alarm(): Promise<void> {
    this.totals.alarms++
    const root = this.root ??= await this.raw.get("root") as string | undefined
    await run(this.object.alarm((execution, outcome) => {
      if (execution === root) this.record(outcome)
    }))
  }
}

/** Candidate C: this object holds one lineage, and its children's objects answer it. */
export class Federated extends HostObject {
  readonly database = ObjectDatabase.layer(this.raw)
  private readonly object = Federation.make(this.raw, {
    flows: Workload.flows,
    runtime: (intent) =>
      CloudflareRuntime.layer(
        { hostId: this.hostId, executionId: intent.executionId, flow: intent.flow },
        Workload.registration(this.perform)
      ),
    owner: Effect.flatMap(OwnerIdentity.OwnerIdentity, (identity) => identity.ownerId(this.hostId)).pipe(
      Effect.provide(CloudflareHost.layer)
    ),
    peers: {
      ask: (object, message) => hop("ask", () => this.peer(object).ask(message)),
      answer: (object, message) => hop("answer", () => this.peer(object).answer(message))
    },
    sabotage: () => faults
  })

  private peer(name: string): Stub {
    return this.env.FEDERATED.get(this.env.FEDERATED.idFromName(name))
  }

  begin(intent: ExecutionObject.Intent): Promise<void> {
    return run(this.object.begin(intent)) as Promise<void>
  }

  ask(message: Federation.Ask): Promise<void> {
    return run(this.object.ask(message)) as Promise<void>
  }

  async answer(message: Federation.Answer): Promise<void> {
    await run(this.object.answer(message))
  }

  cancel(): Promise<void> {
    return run(this.object.cancel())
  }

  async wake(): Promise<void> {
    await run(this.object.wake())
  }

  /** Reads this execution and, from their own objects, everything below it. */
  async walk(): Promise<Branch> {
    const { children, rounds } = this.object.tree()
    const last = rounds[rounds.length - 1]!
    return {
      ...last,
      id: rounds[0]!.id,
      children: await Promise.all(children.map(async (child): Promise<Branch> =>
        child.asked
          ? run(hop("walk", () => this.peer(child.id).walk())).catch(() => unread(child.id, "unreachable"))
          : unread(child.id, "pending")
      ))
    }
  }

  override async alarm(): Promise<void> {
    this.totals.alarms++
    this.record(await run(this.object.alarm()))
  }
}

const unread = (id: string, status: string): Branch => ({ id, flow: "", status, children: [] })

const flowNamed = (tag: string): Flow.Any => {
  const flow = Workload.flows.find((candidate) => candidate._tag === tag)
  if (flow === undefined) throw new Error(`no flow ${tag}`)
  return flow
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const [, verb, host, ...rest] = url.pathname.split("/")
    if (verb === "ledger") {
      const seen = ledger.slice()
      const counted = { ...calls }
      if (request.method === "DELETE") {
        ledger.length = 0
        for (const name of Object.keys(calls)) delete calls[name]
      }
      return Response.json({ steps: seen, calls: counted })
    }
    if (verb === "faults") {
      Object.assign(faults, await request.json())
      return Response.json(faults)
    }
    const namespace = env[host!.toUpperCase() as "SHARED" | "ISOLATED" | "TREE" | "FEDERATED"]
    const executionId = decodeURIComponent(rest.join("/"))
    const object = namespace.get(namespace.idFromName(executionId))
    switch (verb) {
      case "begin": {
        const { flow, payload } = await request.json() as { readonly flow: string; readonly payload: object }
        const intent = await run(ExecutionObject.intent(flowNamed(flow), { executionId, payload: payload as never }))
        await object.begin(intent)
        return new Response(null, { status: 202 })
      }
      case "finished":
        return Response.json(await object.finished())
      case "result":
        return Response.json(await object.result(url.searchParams.get("of") ?? executionId) ?? null)
      case "wake":
        await object.wake(executionId)
        return new Response(null, { status: 202 })
      case "size":
        return Response.json(await object.size())
      case "walk":
        return Response.json(await object.walk())
      case "cancel":
        await object.cancel(url.searchParams.get("of") ?? executionId)
        return new Response(null, { status: 202 })
      default:
        return new Response("unknown verb", { status: 404 })
    }
  }
}
