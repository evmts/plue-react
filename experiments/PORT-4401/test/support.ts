import { Effect } from "effect"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Lab from "../src/lab.ts"
import * as World from "../src/world.ts"

/** One caller, one holder and a proxy between them, on fresh files, closed however the body ends. */
export interface Site {
  readonly dir: string
  readonly net: Lab.Front
  caller: World.Side
  holder: World.Holding
  /** Replaces a side with a new process image over the same files (or, for the holder, over none). */
  readonly restartCaller: (between?: Effect.Effect<unknown>) => Effect.Effect<void>
  readonly restartHolder: (options?: { readonly wiped?: boolean }) => Effect.Effect<void>
}

export const fast = { holdMs: 2_000, sweepMs: 100, maxBackoffMs: 200, silenceMs: 1_000 }

export const site = <A>(
  design: World.Design,
  use: (site: Site) => Effect.Effect<A, unknown>,
  options: { readonly idleMs?: number; readonly engine?: typeof Lab.durable } = {}
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpdir(), `courier-${design}-`))
      const callerFile = join(dir, "caller.sqlite")
      let holderFile = join(dir, "holder.sqlite")
      const holder = yield* World.holder(holderFile)
      const net = yield* Effect.promise(() => Lab.front(holder.port, options.idleMs ?? 5_000))
      const open = World.caller(callerFile, design, net.url, fast, options.engine)
      const it: Site = {
        dir,
        net,
        holder,
        caller: yield* open,
        restartCaller: (between = Effect.void) =>
          Effect.gen(function*() {
            yield* it.caller.close
            yield* between
            it.caller = yield* open
          }),
        restartHolder: ({ wiped } = {}) =>
          Effect.gen(function*() {
            yield* it.holder.close
            if (wiped) holderFile = join(dir, "holder-2.sqlite")
            it.holder = yield* World.holder(holderFile, { ran: it.holder.ran })
            net.target = it.holder.port
          })
      }
      return yield* use(it).pipe(
        Effect.ensuring(Effect.suspend(() => it.caller.close)),
        Effect.ensuring(Effect.suspend(() => it.holder.close)),
        Effect.ensuring(Effect.promise(() => net.close()))
      )
    }).pipe(Effect.provide(Lab.quiet)) as Effect.Effect<A>
  )

export type Started = Effect.Success<ReturnType<typeof World.start>>

/** The run's exit once it has one, or `undefined` if it is still waiting after `withinMs`. */
export const outcome = (started: Started, withinMs = 10_000) =>
  World.until("an exit", Effect.sync(() => World.peek(started)), withinMs).pipe(
    Effect.catchCause(() => Effect.succeed(undefined)),
    Effect.map(World.say)
  )

/** The holder's one run that is parked at its gate. */
export const parked = (site: Site, count = 1) =>
  World.until(
    `${count} parked on the holder`,
    Effect.map(World.rows(site.holder), (rows) => {
      const waiting = rows.filter((row) => row.status === "suspended" && row.waiting === "event")
      return waiting.length >= count ? waiting : undefined
    })
  )
export const releaseAll = (site: Site, value?: string) =>
  Effect.flatMap(parked(site), (rows) =>
    Effect.forEach(rows, (row) => World.release(site.holder, World.Remote, row.id, value), { discard: true }))
export const row = (side: World.Side, id: string) =>
  Effect.map(World.rows(side), (rows) => rows.find((row) => row.id === id))
