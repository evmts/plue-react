/**
 * Runs an agent program against a copy of the outside world.
 *
 * The program, the bindings and the connector catalog are the package's own and
 * unchanged. Only the `Host` underneath differs: reads go out for real, writes
 * are written down and answered with made-up values. Where a made-up value ends
 * up tells us which write needs which, and what each later message will say.
 *
 * A program may also compute with a made-up value, and then its plan would be
 * wrong. So the program is run again with values that look real, and every
 * request must match what the plan predicts. If one differs, the program is
 * refused here, before anyone is asked to approve anything.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Action } from "@smthrs/flow"
import { FlowBinding } from "@smthrs/harness"
import * as Connectors from "@smthrs/integrations/Connectors"
import { Effect, Layer } from "effect"
import { createHash } from "node:crypto"
import { runCell } from "./Cells.ts"
import { canonical, type ChangeSet, digest, type Effect as Change, type Fact, fill, fillFrom, needs, type Stand } from "./ChangeSet.ts"
import { type Draw, type Json, type Outside, type Reply, type Request, services, type Values } from "./Services.ts"

export class CannotRehearse extends Error {
  override readonly name = "CannotRehearse"
}

export interface Connection {
  readonly id: string
  readonly provider: string
}

const kinds = new Map(Connectors.operations.map((operation) => [operation.service, operation.kind]))

/** Deterministic draws, so the same program and seed give the same plan. */
const drawing = (seed: string, digits: (n: number) => number): Draw => {
  let n = 0
  const hex = () => createHash("sha256").update(`${seed}\n${n++}`).digest("hex")
  return {
    digits: () => {
      const length = digits(n)
      const all = BigInt(`0x${hex()}`).toString().slice(2, 2 + length)
      return `${1 + Number(all[0]) % 9}${all.slice(1)}`
    },
    word: (length) => hex().slice(0, length)
  }
}

export type Answer = (write: { readonly service: string; readonly connection: string; readonly request: Request; readonly index: number }) => Effect.Effect<Reply, Connectors.Failure>
export type Read = (read: { readonly service: string; readonly connection: string; readonly request: Request }) => Effect.Effect<Reply, Connectors.Failure>

/** One run of the program with every request handed to `read` or `answer`. */
const run = (
  program: string,
  connections: ReadonlyArray<Connection>,
  connect: Layer.Layer<Connectors.Connections>,
  read: Read,
  answer: Answer
) => {
  let index = 0
  const host = Layer.succeed(Connectors.Host, {
    exchange: (service, request, connection) =>
      kinds.get(service) === "write"
        ? answer({ service, connection, request: request as Request, index: index++ })
        : read({ service, connection, request: request as Request })
  })
  const bindings = Connectors.toBindings(connections).map((binding) => FlowBinding.make(binding))
  const registrations = Connectors.workflows
    .filter((entry) => connections.some((connection) => connection.provider === entry.service))
    .map((entry) => entry.registration)
  const [first, ...others] = registrations
  const runtime = Layer.mergeAll(first!, ...others).pipe(
    Layer.provideMerge(Connectors.layer.pipe(Layer.provide(host))),
    Layer.provideMerge(connect),
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(Action.layerImplementations),
    Layer.provideMerge(NodeCrypto.layer)
  )
  return runCell(bindings, program, "rehearsal").pipe(Effect.provide(runtime))
}

const failure = (message: string) => Effect.fail(new CannotRehearse(message))

/**
 * Runs the program again with `values` in place of the made-up ones and compares every request with the plan.
 * Returns the first difference, or nothing. The same check runs before approval, with values that look real,
 * and once more after the reversible changes, with the values that are real.
 */
export const compare = (
  set: ChangeSet,
  connect: Layer.Layer<Connectors.Connections>,
  values: (effect: Change) => Values
): Effect.Effect<string | undefined, unknown> =>
  Effect.gen(function*() {
    const known = new Map<number, Values>()
    let difference: string | undefined
    let writes = 0
    const differs = (what: string) => {
      difference ??= what
      return Effect.fail(new Connectors.Failure("rejected"))
    }
    const facts = [...set.facts]
    const ended = yield* run(set.program, set.connections, connect, ({ request, service }) => {
      const at = facts.findIndex((fact) => fact.service === service && canonical(fact.request) === canonical(request))
      if (at < 0) return differs(`it read something else from ${service}`)
      return Effect.succeed(facts.splice(at, 1)[0]!.output as unknown as Reply)
    }, ({ index, request, service }) => {
      writes++
      const effect = set.effects[index]
      if (effect === undefined || effect.service !== service) return differs(`change ${index + 1} was a different one`)
      const planned = fill(effect.request, set.stands, fillFrom(known))
      if (canonical(planned) !== canonical(request)) return differs(`change ${index + 1} (${service}) had different content`)
      const chosen = values(effect)
      known.set(index, chosen)
      return Effect.succeed(services.get(service)!.reply(request, chosen, effect.before))
    })
    if (difference === undefined && writes !== set.effects.length) difference = `it made ${writes} changes, not ${set.effects.length}`
    if (difference === undefined && "stopped" in ended.ended) difference = `it stopped: ${ended.ended.stopped}`
    return difference
  })

/**
 * Sends go as late as the program's own data allows, and one at a time: if the process dies, at most one message
 * is in doubt. Writes to one target keep their order.
 */
const stage = (changes: ReadonlyArray<Omit<Change, "stage" | "needs"> & { readonly needs: Set<number>; readonly target: string | undefined }>): ReadonlyArray<Change> => {
  for (const change of changes) {
    for (const earlier of changes.slice(0, change.index)) {
      if (change.target !== undefined && earlier.target === change.target && earlier.service === change.service) change.needs.add(earlier.index)
    }
  }
  const afterSend = (index: number): boolean =>
    [...changes[index]!.needs].some((need) => !changes[need]!.recall || afterSend(need))
  const settled = changes.filter((change) => change.recall && !afterSend(change.index)).map((change) => change.index)
  for (const change of changes) if (!change.recall) for (const index of settled) change.needs.add(index)
  const stages = new Map<number, number>()
  const stageOf = (index: number): number => {
    const known = stages.get(index)
    if (known !== undefined) return known
    const change = changes[index]!
    const lastSend = change.recall ? [] : changes.slice(0, index).filter((earlier) => !earlier.recall).map((earlier) => earlier.index).slice(-1)
    const value = Math.max(-1, ...[...change.needs, ...lastSend].map(stageOf)) + 1
    stages.set(index, value)
    return value
  }
  return changes.map(({ target: _, ...change }) => ({
    ...change,
    needs: [...change.needs].sort((a, b) => a - b),
    stage: stageOf(change.index)
  }))
}

export interface Options {
  readonly program: string
  readonly connections: ReadonlyArray<Connection>
  /** The package's own admission: who may use which connection. A rehearsal needs the same permission as the real thing. */
  readonly connect: Layer.Layer<Connectors.Connections>
  readonly outside: Outside
  readonly read: Read
  /** Names this job. The same job gives every write the same name tag; another job never does. */
  readonly job: string
  readonly ifItFails?: "take back" | "stop"
  /** How many sets of real-looking values the program is run with before anyone is asked. */
  readonly looks?: number
}

export const rehearse = (options: Options): Effect.Effect<ChangeSet, unknown> =>
  Effect.gen(function*() {
    const draw = drawing(`${options.job}\nlong`, () => 15)
    const facts: Array<Fact> = []
    const stands: Array<Stand> = []
    const changes: Array<Omit<Change, "stage" | "needs"> & { readonly needs: Set<number>; readonly target: string | undefined }> = []
    let stop: string | undefined
    const refuse = (message: string) => {
      stop ??= message
      return Effect.fail(new Connectors.Failure("rejected"))
    }
    const ran = yield* run(options.program, options.connections, options.connect, (read) =>
      Effect.tap(options.read(read), (reply) => {
        if (stands.some((stand) => canonical(read.request).includes(stand.text))) {
          return refuse(`it looks up something in ${read.service} that does not exist until a change is made`)
        }
        facts.push({ ...read, output: { status: reply.status, body: reply.body as Json, headers: {} } })
        return Effect.void
      }), ({ connection, index, request, service: name }) => {
      const service = services.get(name)
      if (service === undefined) return refuse(`changes in ${name} cannot be rehearsed yet`)
      const needed = needs(request, stands)
      const path = needs({ ...request, body: null }, stands)
      if (path.length > 0) return refuse(`change ${index + 1} is made to something another change creates`)
      return Effect.gen(function*() {
        const current = yield* Effect.tryPromise({
          try: () => service.before(options.outside, request),
          catch: () => new Connectors.Failure("unavailable")
        })
        const earlier = changes.filter((change) => change.service === name && change.target !== undefined && change.target === service.target(request))
        const before = earlier.reduce<Json>((now, change) => service.reply(change.request, {}, now).body as Json, current)
        const values = service.invent(request, draw)
        for (const [slot, text] of Object.entries(values)) stands.push({ text, effect: index, slot })
        changes.push({
          index,
          service: name,
          connection,
          key: digest({ job: options.job, index }),
          request,
          before,
          recall: service.recall,
          needs: new Set(needed),
          target: service.target(request)
        })
        return service.reply(request, values, before)
      })
    })
    if (stop !== undefined) return yield* failure(stop)
    if ("stopped" in ran.ended) return yield* failure(`the program stopped: ${ran.ended.stopped}`)
    const source = options.program + canonical(facts)
    const clash = stands.find((stand) => source.includes(stand.text))
    if (clash !== undefined) return yield* failure("a made-up value also occurs in the job's own text")
    // Through JSON once, so what is hashed is exactly what is stored.
    const set: ChangeSet = JSON.parse(JSON.stringify({
      program: options.program,
      connections: options.connections,
      facts,
      effects: stage(changes),
      stands,
      ifItFails: options.ifItFails ?? "take back"
    }))
    // Values that look real: short ones as in a new project, longer ones as in an old project.
    for (let look = 0; look < (options.looks ?? 4); look++) {
      const real = drawing(`${options.job}
look ${look}`, (n) => look % 2 === 0 ? 1 + n % 2 : 3 + n % 4)
      const difference = yield* compare(set, options.connect, (effect) => services.get(effect.service)!.invent(effect.request, real))
      if (difference !== undefined) {
        return yield* failure(`what it does depends on a value only the service can choose: with other values, ${difference}`)
      }
    }
    return set
  })
