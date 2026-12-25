import { Model, ModelEvent, ModelRequest } from "@smthrs/model"
import { Effect, Layer, Option, Stream } from "effect"
import * as AgentEvent from "../../src/AgentEvent.ts"
import * as Cell from "../../src/Cell.ts"
import * as CellTurn from "../../src/CellTurn.ts"
import * as Compaction from "../../src/Compaction.ts"
import * as EngineLike from "../../src/EngineLike.ts"
import { defaultKeepRecent, defaultReserve } from "../../src/internal/compactable.ts"
import * as QuickJSSandbox from "../../src/QuickJSSandbox.ts"
import * as Steering from "../../src/Steering.ts"
import * as Tokens from "../../src/Tokens.ts"
import { confidentEvaluator, descriptor, emits, pattern, prose, tasked } from "./cellTurn.ts"

/**
 * One long session through the production loop, for the compaction benchmark
 * and its companion test.
 *
 * `CellTurn.run`, the QuickJS realm, the context window and the compaction are
 * the real ones. The model is a function of its request and makes no network
 * call: asked for a frame it writes a cell that reads and prints the next
 * file, and asked for a summary it answers as `Options.summarize` says. So a
 * time taken here is the harness's own work and never a live model's.
 *
 * The session checks every request the model is sent, and reports what it
 * found wrong instead of throwing, so a caller can hold a sound loop to an
 * empty list and show that a broken one does not get one.
 */

/**
 * How long a session runs, and how fast its context fills.
 *
 * @category fixtures
 * @since 1.0.0-rc.29
 */
export interface Shape {
  /** The model's context window. A compaction is due within `defaultReserve` tokens of it. */
  readonly contextWindowTokens: number
  /** Frames the session runs, the completing one included. */
  readonly frames: number
  /** Bytes of tool output each frame before the completing one prints. */
  readonly outputBytes: number
  /** Every how many frames that output states a fact the run must know from then on. */
  readonly factEvery: number
}

/**
 * What a summary call is answered with.
 *
 * @category fixtures
 * @since 1.0.0-rc.29
 */
export type Summarize = (request: ModelRequest.ModelRequest) => string

/**
 * How one session is driven.
 *
 * @category fixtures
 * @since 1.0.0-rc.29
 */
export interface Options {
  /** Omitted is {@link extending}, the summarizer that does what it is asked. */
  readonly summarize?: Summarize | undefined
  /** False runs the loop with no context budget, which never compacts; the checks still hold it to the shape's. */
  readonly compacting?: boolean | undefined
  /**
   * Forces a collection. Given one, the session reads the retained heap once
   * per compaction, always at the same place: as the second frame after it
   * opens, when nothing but a leak still holds the window it replaced.
   */
  readonly collect?: (() => void) | undefined
}

/**
 * One compaction, as the session saw it.
 *
 * @category fixtures
 * @since 1.0.0-rc.29
 */
export interface Crossing {
  /** The frame it ran ahead of. */
  readonly frame: number
  /** From the close of the frame before to the settlement, without the offline summarizer's own time. */
  readonly harnessMs: number
  /** Estimated context tokens before and after, as the settlement states them. */
  readonly before: number
  readonly after: number
}

/**
 * What one session did.
 *
 * @category fixtures
 * @since 1.0.0-rc.29
 */
export interface Session {
  readonly crossings: ReadonlyArray<Crossing>
  /** Estimated tokens of the largest conversation a frame was sent. */
  readonly peakTokens: number
  /** Heap retained after a forced collection, one reading per compaction; empty without `Options.collect`. */
  readonly heapBytes: ReadonlyArray<number>
  /** The whole session, without the time its checks and collections took. */
  readonly sessionMs: number
  /** The text the run resolved with. */
  readonly answer: string
  /** Everything a request got wrong, each kind once; empty for a sound loop. */
  readonly faults: ReadonlyArray<string>
}

/** The characters every offline summary is padded to, so its size does not depend on what it carries. */
const summaryChars = 6_000

/** What the harness writes around a summary, which is how one is told from the transcript. */
const summaryMark = "Provenance: compaction summary of conversation and tool output"

const factPattern = /FACT \d+ = [0-9a-f]{8}/g

/** The fact frame `frame` reads. Hashed, so no fact can be written without having been carried. */
const fact = (frame: number): string =>
  `FACT ${frame} = ${(Math.imul(frame + 1, 0x9e37_79b1) >>> 0).toString(16).padStart(8, "0")}`

const textOf = (message: ModelRequest.Message): string =>
  message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")

const factsIn = (messages: ReadonlyArray<ModelRequest.Message>): ReadonlySet<string> =>
  new Set(messages.flatMap((message) => textOf(message).match(factPattern) ?? []))

const summaryOf = (messages: ReadonlyArray<ModelRequest.Message>): string =>
  ["Earlier work in this session, facts first.", ...factsIn(messages)].join("\n")
    .padEnd(summaryChars, "\nRead one more module; nothing in it needs a change.")

/**
 * The summarizer that follows its instruction: every fact it is shown is in
 * its answer, those of an earlier summary included.
 *
 * @category fixtures
 * @since 1.0.0-rc.29
 */
export const extending: Summarize = (request) => summaryOf(request.messages)

/**
 * The summarizer that discards an earlier summary in place of extending it,
 * which one compaction cannot show and the next one does.
 *
 * @category fixtures
 * @since 1.0.0-rc.29
 */
export const forgetful: Summarize = (request) =>
  summaryOf(request.messages.filter((message) => !textOf(message).includes(summaryMark)))

const moduleName = (frame: number): string => `src/module-${frame}.ts`

/** Exactly `bytes` of source text no other frame prints, with the frame's fact in the middle of it. */
const output = (shape: Shape, frame: number): string => {
  const lines = [`// ${moduleName(frame)}`]
  let length = lines[0]!.length
  let stated = frame % shape.factEvery !== 0
  for (let line = 0; length < shape.outputBytes; line++) {
    const next = !stated && length >= shape.outputBytes / 2
      ? `// ${fact(frame)}`
      : `export const value${frame}_${line} = compute(${(frame * 31 + line * 17) % 997}, "${moduleName(frame)}");`
    stated ||= next.startsWith("//")
    lines.push(next)
    length += next.length + 1
  }
  return lines.join("\n").slice(0, shape.outputBytes)
}

const same = (a: ReadonlyArray<ModelRequest.Message>, b: ReadonlyArray<ModelRequest.Message>): boolean =>
  a.length === b.length && a.every((message, index) => JSON.stringify(message) === JSON.stringify(b[index]))

/**
 * Runs one session to its end.
 *
 * @category fixtures
 * @since 1.0.0-rc.29
 */
export const run = (shape: Shape, options: Options = {}): Promise<Session> => {
  const summarize = options.summarize ?? extending
  const threshold = shape.contextWindowTokens - defaultReserve
  const crossings: Array<Crossing> = []
  const heapBytes: Array<number> = []
  const faults = new Map<string, string>()
  let answer = ""
  let peakTokens = 0
  let frame = 0
  let closedAt = performance.now()
  /** Time inside the interval being measured that is this fixture's own. */
  let summarizerMs = 0
  let overheadMs = 0
  /** The conversation the frame before was sent, and how many messages the last uncompacted one added to it. */
  let previous: ReadonlyArray<ModelRequest.Message> = []
  let system: string | undefined
  let added = 0

  /** Runs `body` off the clock. */
  const apart = <A>(body: () => A): A => {
    const from = performance.now()
    try {
      return body()
    } finally {
      overheadMs += performance.now() - from
    }
  }

  const fault = (kind: string, detail: string): void => {
    if (!faults.has(kind)) faults.set(kind, `${kind}: ${detail}, first at frame ${frame}`)
  }

  /** Holds one frame's request to what a session may never lose, however often it was compacted. */
  const check = (request: ModelRequest.ModelRequest): void => {
    const { messages } = request
    const tokens = Tokens.estimate(JSON.stringify(messages))
    peakTokens = Math.max(peakTokens, tokens)
    if (tokens > threshold) fault("unbounded context", `${tokens} tokens sent past a budget of ${threshold}`)

    // The task lives in the system prompt, which no compaction may touch.
    system ??= JSON.stringify(request.system)
    if (JSON.stringify(request.system) !== system) fault("task changed", "the system prompt is not the opening one")

    // Every fact read so far, verbatim: in the tail, or carried by the summary.
    const known = factsIn(messages)
    const lost = Array.from({ length: frame }, (_, index) => index)
      .filter((read) => read % shape.factEvery === 0 && !known.has(fact(read)))
    if (lost.length > 0) fault("lost facts", `the model can no longer read FACT ${lost.join(", FACT ")}`)

    // What the frame before printed, among the messages that frame added.
    const newest = messages.slice(messages.length - added)
    if (frame > 0 && !newest.some((message) => textOf(message).includes(output(shape, frame - 1)))) {
      fault("lost observation", `what frame ${frame - 1} printed is not among the newest messages`)
    }

    const summaries = messages.filter((message) => textOf(message).includes(summaryMark)).length
    const crossed = crossings.at(-1)?.frame === frame
    if (summaries !== Math.min(1, crossings.length)) {
      fault("stacked summaries", `${summaries} summaries in one window`)
    }
    if (!crossed) {
      // Between compactions the request before is this one's prefix.
      if (!same(messages.slice(0, previous.length), previous)) {
        fault("rewritten transcript", "a request did not extend the one before it")
      }
      added = messages.length - previous.length
    } else {
      // The summary, then the newest messages exactly as they were sent before.
      const tail = messages.slice(1)
      const carried = tail.slice(0, tail.length - added)
      if (!same(carried, previous.slice(previous.length - carried.length))) {
        fault("rewritten tail", "a compaction changed the recent messages it kept")
      }
      // A window is counted a segment at a time, so this whole-tail count can fall a token short per message.
      const kept = Tokens.estimate(JSON.stringify(tail)) + tail.length
      if (kept < defaultKeepRecent) fault("lost tail", `a compaction kept ${kept} recent tokens`)
    }
    previous = messages
  }

  const model = Model.make({
    stream: (request) =>
      Stream.suspend(() => {
        if (request.system.some((part) => part.text === Compaction.summaryInstruction)) {
          const from = performance.now()
          const summary = summarize(request)
          summarizerMs += performance.now() - from
          return Stream.fromIterable(prose(summary).events)
        }
        apart(() => check(request))
        return Stream.fromIterable<ModelEvent.ModelEvent>(
          emits(
            frame + 1 < shape.frames
              ? `var out = await ctx.call("fs/read", { path: "${moduleName(frame)}" }); console.log(out)`
              : `ctx.done("read ${shape.frames - 1} modules")`
          ).events
        )
      })
  })

  const engine = EngineLike.makeNoop({
    sealStep: (step) => model.stream(step.request),
    call: () => Effect.sync(() => Cell.CallResult.new({ outcome: "success", value: output(shape, frame) })),
    record: (boundary) => boundary.execute
  })

  const observe = (event: AgentEvent.AgentEvent): Effect.Effect<void> =>
    Effect.sync(() => {
      switch (event._tag) {
        case "compaction-settled":
          crossings.push({
            frame,
            harnessMs: performance.now() - closedAt - summarizerMs,
            before: event.context!.before,
            after: event.context!.after
          })
          return
        case "turn-opened": {
          const { collect } = options
          if (collect === undefined || crossings.at(-1)?.frame !== frame - 1) return
          return apart(() => {
            collect()
            heapBytes.push(process.memoryUsage().heapUsed)
          })
        }
        case "turn-closed":
          frame++
          summarizerMs = 0
          closedAt = performance.now()
          return
        case "resolved":
          answer = textOf(event.message)
      }
    })

  const startedAt = performance.now()
  return CellTurn.run({
    state: CellTurn.make({
      session: "long-session",
      seat: "anthropic:test-model",
      modelParams: ModelRequest.GenerationParams.make(),
      layers: ["layer-a"],
      capabilityEnvelope: [pattern("fs:read:**")],
      placement: Option.none(),
      contextWindow: tasked,
      contextWindowTokens: options.compacting === false ? 0 : shape.contextWindowTokens,
      maxFrames: shape.frames
    }),
    flows: [descriptor("fs/read", { capabilities: ["fs:read:**"] })]
  }).pipe(
    Stream.runDrain,
    Effect.provideService(AgentEvent.Observer, observe),
    Effect.provide(
      Layer.mergeAll(EngineLike.layer(engine), QuickJSSandbox.layer, Steering.layerNoop(), confidentEvaluator)
    ),
    Effect.runPromise
  ).then(() => ({
    crossings,
    peakTokens,
    heapBytes,
    sessionMs: performance.now() - startedAt - overheadMs,
    answer,
    faults: [...faults.values()]
  }))
}
