/**
 * Readings started before the cell asked for them, held until it does.
 *
 * The buffer sits in front of the raw flow runner, inside the engine's durable
 * boundary. The controller still issues every call, one at a time and in
 * order, and still journals every answer under the same identity; the only
 * thing that changes is whether the answer is already here. Nothing in the
 * buffer is ever recorded, so losing it, at a crash or on purpose, costs time
 * and nothing else.
 *
 * A reading is addressed by what it asks and by its `position`: how many calls
 * that may write stand before it in program order. It answers a call only at
 * that same position, and only if no such call finished after it started,
 * unless that call measured its own tree and found it still.
 */
import type * as AgentEvent from "@smthrs/harness/AgentEvent"
import type * as Cell from "@smthrs/harness/Cell"
import { Effect, Exit, Fiber } from "effect"

/** The raw runner of one flow call, as the host's engine invokes it. */
export type Runner<E = unknown> = (call: Cell.Call) => Effect.Effect<Cell.CallResult, E>

/** One early reading. */
export interface Entry {
  readonly flow: string
  readonly json: string
  readonly position: number
  /** Started while a call that may write was still ahead of it. */
  readonly past: boolean
  /** Started before the controller had the whole reply. */
  readonly streamed: boolean
  startedAt: number
  settledAt: number
  fiber: Fiber.Fiber<Cell.CallResult, unknown> | undefined
  state: "running" | "settled" | "failed"
  result: Cell.CallResult | undefined
  /** What the handler reported while it ran, replayed to the real call. */
  readonly reported: Array<Cell.FailureKind>
  readonly journaled: Array<AgentEvent.AgentEvent>
  claimed: boolean
  dropped: "changed" | "unused" | undefined
}

/** What the speculation did over a run. */
export interface Counts {
  started: number
  streamed: number
  claimed: number
  /** Answers thrown away because the tree may have moved. */
  invalidated: number
  /** Answers no call asked for. */
  unused: number
  /** Milliseconds of flow time the controller did not wait for. */
  hiddenMs: number
}

/** The harness references a flow handler reports through. */
export interface References {
  readonly Failures: typeof Cell.Failures
  readonly Journal: typeof AgentEvent.Journal
}

/** Creates an empty buffer over one raw runner. */
export const make = (options: {
  readonly references: References
  /** Runs one reading early, under an identity of its own. */
  readonly run: (flow: string, input: unknown, serial: number) => Effect.Effect<Cell.CallResult, unknown>
  readonly inFlight: number
  readonly perFrame: number
  /** Told whenever an early reading settles. */
  readonly settled: () => void
  /** What `hiddenMs` is counted on. */
  readonly now: () => number
}) => {
  const { now } = options
  const counts: Counts = { started: 0, streamed: 0, claimed: 0, invalidated: 0, unused: 0, hiddenMs: 0 }
  let entries: Array<Entry> = []
  const waiting: Array<Entry> = []
  let running = 0
  let thisFrame = 0
  let serial = 0
  /** Calls that may write and have settled in this frame. */
  let retired = 0

  const launch = (entry: Entry) => {
    running++
    entry.startedAt = now()
    const effect = options.run(entry.flow, JSON.parse(entry.json), serial++).pipe(
      Effect.provideService(options.references.Failures, (kind) => Effect.sync(() => void entry.reported.push(kind))),
      Effect.provideService(options.references.Journal, (event) => Effect.sync(() => void entry.journaled.push(event))),
      Effect.onExit((exit) =>
        Effect.sync(() => {
          running--
          entry.settledAt = now()
          entry.state = Exit.isSuccess(exit) ? "settled" : "failed"
          if (Exit.isSuccess(exit)) entry.result = exit.value
          const next = waiting.shift()
          if (next !== undefined) launch(next)
          options.settled()
        })
      )
    )
    entry.fiber = Effect.runFork(effect)
  }

  const drop = (entry: Entry, why: "changed" | "unused") => {
    if (entry.claimed || entry.dropped !== undefined) return
    entry.dropped = why
    if (why === "changed") counts.invalidated++
    else counts.unused++
    const queued = waiting.indexOf(entry)
    if (queued >= 0) waiting.splice(queued, 1)
    if (entry.fiber !== undefined && entry.state === "running") Effect.runFork(Fiber.interrupt(entry.fiber))
  }

  const usable = (flow: string, json: string, position: number) =>
    entries.filter((entry) =>
      entry.dropped === undefined && entry.position === position && entry.flow === flow && entry.json === json
    )

  return {
    counts,
    /** Calls that may write and have settled in this frame. */
    get retired() {
      return retired
    },
    /** The `occurrence`-th reading of this question at this position, claimed or not. */
    find: (flow: string, json: string, position: number, occurrence: number): Entry | undefined =>
      usable(flow, json, position)[occurrence],
    /** The `occurrence`-th reading of this question that no call has taken yet. */
    unclaimed: (flow: string, json: string, occurrence: number): Entry | undefined =>
      usable(flow, json, retired).filter((entry) => !entry.claimed)[occurrence],
    /** Starts one reading, or refuses when the frame has started enough. */
    start: (flow: string, json: string, position: number, flags: { past: boolean; streamed: boolean }): boolean => {
      if (thisFrame >= options.perFrame) return false
      thisFrame++
      counts.started++
      if (flags.streamed) counts.streamed++
      const entry: Entry = {
        flow,
        json,
        position,
        ...flags,
        startedAt: 0,
        settledAt: Infinity,
        fiber: undefined,
        state: "running",
        result: undefined,
        reported: [],
        journaled: [],
        claimed: false,
        dropped: undefined
      }
      entries.push(entry)
      if (running < options.inFlight) launch(entry)
      else waiting.push(entry)
      return true
    },
    /**
     * Answers one real call from the buffer, or `undefined` to run it.
     *
     * A reading that failed in the typed error channel (a permission, a
     * suspension, a lost sandbox) is never replayed: the real call meets that
     * condition itself, where the controller can act on it.
     */
    claim: (flow: string, json: string): Effect.Effect<Cell.CallResult | undefined> =>
      Effect.suspend(() => {
        const entry = usable(flow, json, retired).find((candidate) => !candidate.claimed)
        // One still waiting for a slot would only make the real call wait too.
        if (entry === undefined || entry.fiber === undefined) {
          if (entry !== undefined) drop(entry, "unused")
          return Effect.succeed(undefined)
        }
        entry.claimed = true
        const askedAt = now()
        return Fiber.await(entry.fiber).pipe(Effect.flatMap((exit) => {
          if (Exit.isFailure(exit)) {
            entry.claimed = false
            drop(entry, "unused")
            return Effect.succeed(undefined)
          }
          counts.claimed++
          counts.hiddenMs += Math.min(askedAt, entry.settledAt) - entry.startedAt
          return Effect.gen(function*() {
            const report = yield* options.references.Failures
            const journal = yield* options.references.Journal
            for (const kind of entry.reported) yield* report(kind)
            for (const event of entry.journaled) yield* journal(event)
            return exit.value
          })
        }))
      }),
    /**
     * A call that may write has settled. Everything started before now and
     * meant for after it read a tree that may be gone.
     */
    barrier: (still: boolean) => {
      retired++
      for (const entry of entries) {
        if (entry.claimed || entry.dropped !== undefined) continue
        if (entry.position < retired) drop(entry, "unused")
        else if (!still) drop(entry, "changed")
      }
    },
    /** The tree moved under the run: nothing read so far may be used. */
    invalidate: (which: (entry: Entry) => boolean = () => true) => {
      for (const entry of entries) if (which(entry)) drop(entry, "changed")
    },
    /** Ends the frame: whatever nobody asked for is interrupted and forgotten. */
    clear: () => {
      for (const entry of entries) {
        drop(entry, "unused")
        // Claimed, but whoever claimed it was interrupted.
        if (entry.claimed && entry.state === "running" && entry.fiber !== undefined) {
          Effect.runFork(Fiber.interrupt(entry.fiber))
        }
      }
      entries = []
      retired = 0
      thisFrame = 0
    }
  }
}

/** The buffer's type. */
export type Buffer = ReturnType<typeof make>
