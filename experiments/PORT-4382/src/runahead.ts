/**
 * Runahead: the agent's reads start while the model is still writing them.
 *
 * Four wrappers, all on ports the harness already publishes, and no change to
 * its controller:
 *
 * - `model` listens to the provider stream inside the engine's sealed step,
 *   and cuts the arriving reply into the part that can already run;
 * - `sandbox` watches the run's realm: which program runs, which call it is
 *   on, and what each call answered;
 * - `observe` notices a tree that moved while the model was writing;
 * - `runner` answers a call from the buffer when its reading is already there.
 *
 * Both `model` and `runner` sit inside the durable boundaries, so a replayed
 * frame reaches neither, and starts nothing.
 */
import type * as AgentEvent from "@smthrs/harness/AgentEvent"
import type * as Cell from "@smthrs/harness/Cell"
import type * as EngineLike from "@smthrs/harness/EngineLike"
import type * as Sandbox from "@smthrs/harness/Sandbox"
import type * as Model from "@smthrs/model/Model"
import { Effect, Exit, Option, Stream } from "effect"
import * as Arriving from "./arriving.ts"
import * as Buffer from "./buffer.ts"
import * as Effects from "./effects.ts"
import * as Scan from "./scan.ts"
import * as Shadow from "./shadow.ts"

/** The harness modules the wrappers build values with. */
export interface Harness {
  readonly Cell: typeof Cell
  readonly Sandbox: typeof Sandbox
  readonly AgentEvent: typeof AgentEvent
}

/** How far ahead to look, and how. */
export interface Options {
  readonly policy: Effects.Policy
  /**
   * `realm` runs the cell ahead in a second realm; `text` only reads it, and
   * finds the calls whose input is written out. See `scan.ts`.
   */
  readonly by?: "realm" | "text" | undefined
  /** Start readings before the reply has ended. */
  readonly streaming?: boolean | undefined
  /** Milliseconds of look-ahead one frame may spend on the host's thread. */
  readonly budgetMs?: number | undefined
  readonly memoryBytes?: number | undefined
  /** Loads the shadow realm's runtime; a host that ships its own zembed image names it here. */
  readonly runtime?: (() => Promise<Shadow.Runtime>) | undefined
  /** The clock `hiddenMs` is counted on; `performance.now` unless said. */
  readonly now?: (() => number) | undefined
  /**
   * Skips every validity check. Exists so the equivalence tests can show that
   * they fail without the checks. Never set it.
   */
  readonly unsafelyTrustEverything?: boolean | undefined
}

/** What a run's speculation did and cost. */
export interface Report extends Buffer.Counts {
  passes: number
  passMs: number
  commits: number
  commitMs: number
  /** Frames where the prediction left the real program, so looking ahead stopped. */
  diverged: number
  /** Most host time one frame spent looking; compare it with `budgetMs`. */
  longestMs: number
  /** Why the run went on without a shadow realm, if it did. */
  lost: string | undefined
}

interface Settled {
  readonly flow: string
  readonly json: string
  readonly value: unknown
}

/** One frame, from the first token of its reply to its last call. */
interface Frame {
  readonly arriving: ReturnType<typeof Arriving.follow>
  program: string | undefined
  flows: unknown
  /** The run's own realm is executing `program`. */
  executing: boolean
  /** The model or a flow really ran in this frame, so it is not a replay. */
  live: boolean
  /** Ordinal of the call the controller is settling, or -1. */
  current: number
  /** Questions the controller has asked, by position. */
  readonly asked: Map<string, number>
  readonly settled: Array<Settled>
  /** Something the last pass was told is unknown may have become known. */
  waiting: boolean
  spentMs: number
  stopped: boolean
}

/** Text of a value as the run's realm would encode it. */
const encoded = (value: unknown) => JSON.stringify(value ?? null)

/** Builds the four wrappers over one run. */
export const make = (harness: Harness, options: Options) =>
  Effect.gen(function*() {
    const { policy } = options
    const kind = Effects.kinds(policy)
    const descriptors = new Map(policy.flows.map((flow) => [flow.name, flow]))
    const streaming = options.streaming !== false
    const budgetMs = options.budgetMs ?? 400
    const report = { passes: 0, passMs: 0, commits: 0, commitMs: 0, diverged: 0, longestMs: 0, lost: undefined as string | undefined }
    let raw: Buffer.Runner | undefined
    let shadow: Shadow.Shadow | undefined
    let catalog: Readonly<Record<string, unknown>> | undefined
    let digest: string | undefined
    let scheduled = false

    /**
     * Runs one piece of the speculation. Whatever goes wrong in it is the end
     * of looking ahead and never of the run: from there on every call goes
     * straight to its flow, as it would have without any of this.
     */
    const attempt = (piece: () => void) => {
      try {
        piece()
      } catch (cause) {
        shadow = undefined
        report.lost = cause instanceof Error ? cause.message : String(cause)
      }
    }
    const byText = options.by === "text"
    const runtime = byText ? undefined : yield* Effect.promise(() =>
      (options.runtime ?? Shadow.load)().catch((cause: unknown) => {
        report.lost = cause instanceof Error ? cause.message : String(cause)
        return undefined
      })
    )

    const fresh = (): Frame => ({
      arriving: Arriving.follow({ extract: harness.Cell.extract, compile: harness.Sandbox.compile }),
      program: undefined,
      flows: undefined,
      executing: false,
      live: false,
      current: -1,
      asked: new Map(),
      settled: [],
      waiting: false,
      spentMs: 0,
      stopped: false
    })
    let frame = fresh()

    const buffer = Buffer.make({
      references: { Failures: harness.Cell.Failures, Journal: harness.AgentEvent.Journal },
      inFlight: policy.inFlight ?? 16,
      perFrame: policy.perFrame ?? 64,
      now: options.now ?? (() => performance.now()),
      run: (flow, input, serial) =>
        raw!(harness.Cell.callOf(descriptors.get(flow)!, {
          input: input as never,
          identity: new harness.Cell.CallIdentity({
            // Never the run's own session: a handler that keys anything by
            // session must not take this for something the run asked.
            session: "runahead",
            frame: 0,
            cell: "runahead",
            ordinal: serial,
            declaration: harness.Cell.declarationDigest(descriptors.get(flow)!),
            layers: []
          })
        })),
      settled: () => {
        if (frame.waiting) schedule()
      }
    })

    /**
     * Where a call stands among the ones that may write. A reading of a
     * checkpoint stands aside: it neither sees the live tree nor changes it. A
     * command run against one is still a command.
     */
    const placeOf = (flow: string, at: boolean): Effects.Kind | "aside" => {
      const sort = flow === "" ? "aside" : kind(flow)
      return at && sort === "read" ? "aside" : sort
    }

    const answerOf = (result: Cell.CallResult): unknown =>
      result.outcome === "success" ? result.value ?? null : harness.Cell.callFailure(result)

    /**
     * Starts one reading, if it may start now. A reading past a command is a
     * guess that the command changes nothing; past a declared write, or a
     * command nobody measures, there is nothing to guess.
     */
    const begin = (flow: string, json: string, position: number, doubtful: boolean) => {
      const past = position > buffer.retired
      const input = JSON.parse(json)
      if (
        (past && (doubtful || !Effects.measured(flow, input))) ||
        catalog?.[flow] === undefined || !policy.permitted(flow, input)
      ) return
      buffer.start(flow, json, position, { past, streamed: !frame.executing })
    }

    /** Whether a call that may write leaves later readings without any proof. */
    const unproven = (sort: Effects.Kind, json: string | undefined, at: boolean) =>
      sort !== "unknown" || at || json === undefined || !Effects.measuresTree(policy, JSON.parse(json))

    /** Reads the program and starts every reading written out in it. */
    const scan = () => {
      scheduled = false
      const { program } = frame
      if (program === undefined || !frame.live || frame.spentMs > budgetMs) return
      const from = performance.now()
      const seen = new Map<string, number>()
      let position = 0
      let doubtful = false
      for (const { at, flow, json } of Scan.calls(program, (flow) => kind(flow) !== "read")) {
        const sort = placeOf(flow, at)
        const here = position
        if (sort === "write" || sort === "unknown") {
          position++
          if (here >= buffer.retired && unproven(sort, json, at)) doubtful = true
          continue
        }
        if (sort === "aside" || json === undefined || here < buffer.retired) continue
        const question = `${here} ${flow} ${json}`
        const occurrence = seen.get(question) ?? 0
        seen.set(question, occurrence + 1)
        if (occurrence < (frame.asked.get(question) ?? 0)) continue
        if (buffer.find(flow, json, here, occurrence) === undefined) begin(flow, json, here, doubtful)
      }
      report.passes++
      const ms = performance.now() - from
      report.passMs += ms
      frame.spentMs += ms
      report.longestMs = Math.max(report.longestMs, frame.spentMs)
      frame.waiting = false
    }

    /** Runs what is known of the cell and starts every reading it reaches. */
    const look = () => {
      scheduled = false
      const { program } = frame
      if (shadow === undefined || program === undefined || frame.stopped || !frame.live) return
      if (frame.spentMs > budgetMs) return
      let position = 0
      let doubtful = false
      const seen = new Map<string, number>()
      const pass = shadow.peek(program, frame.flows, (ask) => {
        const settled = frame.settled[ask.ordinal]
        const sort = placeOf(ask.flow, ask.at)
        const here = position
        if (sort === "write" || sort === "unknown") position++
        if (settled !== undefined) {
          if (settled.flow !== ask.flow || settled.json !== ask.json) {
            frame.stopped = true
            report.diverged++
            return "stop"
          }
          return { value: settled.value }
        }
        if (ask.ordinal >= 64) return "stop"
        if (sort === "write" || sort === "unknown") {
          if (unproven(sort, ask.tainted ? undefined : ask.json, ask.at)) doubtful = true
          return undefined
        }
        if (sort === "aside" || ask.tainted) return undefined
        const question = `${here} ${ask.flow} ${ask.json}`
        const occurrence = seen.get(question) ?? 0
        seen.set(question, occurrence + 1)
        const entry = buffer.find(ask.flow, ask.json, here, occurrence)
        if (entry !== undefined) return entry.result === undefined ? undefined : { value: answerOf(entry.result) }
        if (ask.ordinal > frame.current) begin(ask.flow, ask.json, here, doubtful)
        return undefined
      })
      report.passes++
      report.passMs += pass.ms
      frame.spentMs += pass.ms
      report.longestMs = Math.max(report.longestMs, frame.spentMs)
      frame.waiting = pass.unknown > 0
    }

    /** Brings the shadow realm up to a settled cell, once the controller has moved on. */
    const keep = (held: typeof shadow, program: string, flows: unknown, settled: ReadonlyArray<Settled>) => {
      if (held === undefined || held !== shadow) return
      const pass = held.commit(program, flows, (ask) => {
        const answer = settled[ask.ordinal]
        return answer === undefined ? undefined : { value: answer.value }
      })
      report.commits++
      report.commitMs += pass.ms
      // From here on its variables would be somebody else's, so stop looking.
      if (pass.status === "broken" || pass.unknown > 0 || pass.asks !== settled.length) {
        throw new Error("the shadow realm fell out of step")
      }
    }

    const schedule = () => {
      if (scheduled) return
      scheduled = true
      setImmediate(attempt, byText ? scan : look)
    }

    const model = (inner: Model.Model): Model.Model => ({
      ...inner,
      stream: (request) =>
        Stream.suspend(() => {
          // A second reply in one frame answers a cell the controller refused.
          // What was read for the first one is still a reading of this tree.
          frame = fresh()
          frame.live = true
          return inner.stream(request)
        }).pipe(Stream.tap((event) =>
          Effect.sync(() => {
            if (!streaming || event.type !== "text-delta") return
            const program = frame.arriving.push(event.text)
            if (program === undefined) return
            frame.program = program
            frame.flows = catalog
            schedule()
          })
        ))
    })

    const runner = <E>(inner: Buffer.Runner<E>): Buffer.Runner<E> => {
      raw = inner
      return (call) =>
        Effect.suspend(() => {
          frame.live = true
          if (kind(call.flowName) !== "read" || call.at !== undefined) return inner(call)
          return Effect.flatMap(
            buffer.claim(call.flowName, encoded(call.input)),
            (held) => held === undefined ? inner(call) : Effect.succeed(held)
          )
        })
    }

    const observe = <E>(
      inner: Effect.Effect<Option.Option<EngineLike.Observation>, E>
    ): Effect.Effect<Option.Option<EngineLike.Observation>, E> =>
      Effect.tap(inner, (seen) =>
        Effect.sync(() => {
          if (Option.isNone(seen) || !seen.value.complete) {
            digest = undefined
            return
          }
          if (digest !== seen.value.digest && options.unsafelyTrustEverything !== true) {
            // First measurement, or somebody else wrote while the model did.
            if (digest !== undefined || policy.exclusiveTree !== true) buffer.invalidate()
          }
          digest = seen.value.digest
        }))

    const watched = (inner: Sandbox.Realm): Sandbox.Realm => ({
      evaluate: (evaluation) =>
        Effect.suspend(() => {
          const compiled = evaluation.program ?? harness.Sandbox.compile(evaluation.cell)
          const program = typeof compiled === "string" ? compiled : undefined
          if (evaluation.flows !== undefined) catalog = evaluation.flows
          frame.program = program
          frame.flows = evaluation.flows
          frame.executing = true
          // Nobody measured the tree and nobody vouched for it.
          if (digest === undefined && policy.exclusiveTree !== true && options.unsafelyTrustEverything !== true) {
            buffer.invalidate((entry) => entry.streamed)
          }
          if (frame.live) schedule()
          const settle = (ordinal: number, flow: string, input: unknown, at: boolean, result: Cell.CallResult) => {
            frame.settled[ordinal] = { flow, json: encoded(input), value: answerOf(result) }
            frame.current = -1
            const sort = placeOf(flow, at)
            if (sort === "write" || sort === "unknown") {
              const still = sort === "unknown" && !at && result.outcome === "success" &&
                Effects.heldStill(policy, input, result.value)
              buffer.barrier(still || options.unsafelyTrustEverything === true)
              if (byText) schedule()
            }
            if (frame.waiting) schedule()
          }
          return inner.evaluate({
            ...evaluation,
            call: (invocation) =>
              Effect.suspend(() => {
                frame.current = invocation.ordinal
                const question = `${buffer.retired} ${invocation.flow} ${encoded(invocation.input)}`
                frame.asked.set(question, (frame.asked.get(question) ?? 0) + 1)
                return evaluation.call(invocation)
              }).pipe(Effect.tap((result) =>
                Effect.sync(() =>
                  settle(invocation.ordinal, invocation.flow, invocation.input, invocation.at !== undefined, result)
                )
              )),
            ...(evaluation.mint === undefined ? {} : {
              mint: (mint: Sandbox.Mint) =>
                Effect.tap(evaluation.mint!(mint), (result) =>
                  Effect.sync(() => settle(mint.ordinal, "", null, false, result)))
            })
          }).pipe(Effect.onExit((exit) =>
            Effect.sync(() => {
              // The run's realm rolls back a cell it cut short, so this one does too.
              const kept = Exit.isSuccess(exit) && exit.value.outcome._tag !== "rejected"
              if (program !== undefined && kept) {
                const { settled } = frame
                const held = shadow
                setImmediate(attempt, () => keep(held, program, evaluation.flows, settled))
              }
              buffer.clear()
              frame = fresh()
            })
          ))
        })
    })

    const sandbox = (inner: Sandbox.Sandbox): Sandbox.Sandbox => ({
      ...inner,
      ...(inner.openRealm === undefined ? {} : {
        openRealm: (realm: Sandbox.RealmOptions) =>
          Effect.gen(function*() {
            catalog = realm.flows
            yield* Effect.acquireRelease(
              Effect.sync(() =>
                attempt(() => {
                  if (runtime === undefined) return
                  shadow = Shadow.open(runtime, {
                    task: realm.task ?? "",
                    memoryBytes: options.memoryBytes ?? 64 * 1024 * 1024
                  })
                })
              ),
              () =>
                Effect.sync(() =>
                  attempt(() => {
                    buffer.clear()
                    shadow?.close()
                    shadow = undefined
                  })
                )
            )
            return watched(yield* inner.openRealm!(realm))
          })
      })
    })

    return {
      model,
      runner,
      observe,
      sandbox,
      report: (): Report => ({ ...buffer.counts, ...report })
    }
  })

/** The wrappers of one run. */
export type Runahead = Effect.Success<ReturnType<typeof make>>
