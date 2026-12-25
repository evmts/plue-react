import { ModelEvent } from "@smthrs/model"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import { call, type Design, isOneAnswer } from "./designs.ts"

export interface Reading {
  /** The caller ended up with one whole answer. */
  readonly whole: boolean
  readonly error: string | undefined
  readonly ms: number
  readonly firstMs: number
  /** The longest the caller went without a new token. */
  readonly stallMs: number
  /** Times the caller was told to throw away what it had shown. */
  readonly restarts: number
  readonly events: number
  /** Provider to caller, per token. */
  readonly delays: ReadonlyArray<number>
}

const now = () => performance.timeOrigin + performance.now()

export const measure = async (config: {
  readonly design: Design
  readonly port: number
  readonly modelId: string
  readonly id: string
  readonly giveUpMs?: number
  readonly waitMs?: number
}): Promise<Reading> => {
  const tokens = Number(/-n(\d+)/.exec(config.modelId)![1])
  const events: Array<ModelEvent.ModelEvent> = []
  const delays: Array<number> = []
  const startedAt = now()
  let [firstMs, lastAt, stallMs] = [0, startedAt, 0]
  const run = Stream.runForEach(
    call({ ...config, url: `http://127.0.0.1:${config.port}/model` }),
    (event) =>
      Effect.sync(() => {
        events.push(event)
        if (event.type !== "text-delta") return
        const at = now()
        firstMs ||= at - startedAt
        stallMs = Math.max(stallMs, at - lastAt)
        lastAt = at
        delays.push(at - Number(event.text.split("@")[1]))
      })
  )
  const result = await Effect.runPromise(Effect.result(Effect.timeoutOption(run, config.giveUpMs ?? 120_000)))
  const text = ModelEvent.settledMessage(events).message.content.map((part) => part.type === "text" ? part.text : "")
  return {
    whole: isOneAnswer(text.join(""), tokens),
    error: result._tag === "Failure" ? String(Reflect.get(result.failure, "code")) : undefined,
    ms: now() - startedAt,
    firstMs,
    stallMs: Math.max(stallMs, now() - lastAt),
    restarts: events.filter((event) => event.type === "retry").length,
    events: events.length,
    delays
  }
}
