import { ModelEvent } from "@smthrs/model"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Stream from "effect/Stream"
import { mkdtempSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { call, type CallConfig, type HostConfig, makeDesignHost } from "../bench/designs.ts"
import type { Handler } from "../bench/http.ts"
import { makeProvider } from "../bench/provider.ts"

export type Event = ModelEvent.ModelEvent
export const url = "http://host.test/model"
export const origin = "http://127.0.0.1:1"
export const freshDir = (): string => mkdtempSync(`${tmpdir()}/port-4386-`)

/** `fetch` straight into a handler: real `Request`s, `Response`s and streamed bodies, no socket. */
export const direct = (handler: Handler): typeof fetch => (input, init) => handler(new Request(input, init))

/** Ends the nth response body after `limits[n]` bytes: with an error, or by going silent for good. */
export const cutting = (inner: typeof fetch, limits: Array<number>, how: "break" | "end" | "stall" = "break") => {
  const requests: Array<Request> = []
  const cut: typeof fetch = async (input, init) => {
    const request = new Request(input, init)
    requests.push(request.clone())
    const response = await inner(request)
    const limit = limits.shift()
    if (limit === undefined || response.body === null) return response
    const reader = response.body.getReader()
    let left = limit
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const next = left > 0 ? await reader.read() : undefined
        if (next?.done) return controller.close()
        if (next !== undefined && next.value.length <= left) {
          left -= next.value.length
          return controller.enqueue(next.value)
        }
        if (next !== undefined) controller.enqueue(next.value.subarray(0, left))
        left = 0
        if (how === "stall") return new Promise<void>(() => {})
        reader.cancel().catch(() => {})
        if (how === "end") controller.close()
        else controller.error(new TypeError("terminated"))
      },
      cancel: () => reader.cancel().catch(() => {})
    }, { highWaterMark: 0 })
    return new Response(body, { status: response.status, headers: response.headers })
  }
  return { fetch: cut, requests }
}

/** A provider that always answers with one recorded stream, in pieces of `size` bytes. */
export const playing = (sse: Uint8Array, size = 37) => {
  const counts = { calls: 0 }
  const handler: Handler = async () => {
    counts.calls += 1
    let at = 0
    return new Response(
      new ReadableStream<Uint8Array>({
        pull: (controller) => {
          if (at >= sse.length) return controller.close()
          controller.enqueue(new Uint8Array(sse.subarray(at, at += size)))
        }
      }),
      { headers: { "content-type": "text/event-stream" } }
    )
  }
  return { handler, counts }
}

export const recordings = (["anthropic", "openai"] as const).flatMap((kind) => {
  const dir = `${process.env.SMITHERS_BASE}/packages/smithers/agent/model/test/fixtures/${kind}`
  return readdirSync(dir).filter((name) => name.endsWith(".sse")).map((name) => ({
    kind,
    name: `${kind}/${name}`,
    sse: readFileSync(`${dir}/${name}`)
  }))
})

/** Times are the one thing two readings of one answer may disagree on. */
export const untimed = (events: ReadonlyArray<Event>): ReadonlyArray<unknown> =>
  JSON.parse(JSON.stringify(events.map((event) => event.type === "settle" ? { ...event, timing: undefined } : event)))

export const textOf = (events: Iterable<Event>): string =>
  ModelEvent.settledMessage(events).message.content.map((part) => part.type === "text" ? part.text : "").join("")

export const retries = (events: ReadonlyArray<Event>): number => events.filter((event) => event.type === "retry").length

export interface Heard {
  readonly events: Array<Event>
  readonly error: string | undefined
}

export const hear = async (config: CallConfig): Promise<Heard> => {
  const events: Array<Event> = []
  const exit = await Effect.runPromise(
    Effect.result(Stream.runForEach(call(config), (event) => Effect.sync(() => void events.push(event))))
  )
  const error = exit._tag === "Failure"
    ? (exit.failure as { readonly code?: string }).code ?? exit.failure._tag
    : undefined
  return { events, error }
}

/** Starts a call, and interrupts it once `after` events arrived. */
export const hearAndStop = (config: CallConfig, after: number): Promise<void> =>
  Effect.runPromise(Effect.gen(function*() {
    let seen = 0
    const { promise, resolve } = Promise.withResolvers<void>()
    const fiber = yield* Effect.forkChild(
      Stream.runForEach(call(config), () => Effect.sync(() => ++seen === after ? resolve() : undefined))
    )
    yield* Effect.promise(() => promise)
    yield* Fiber.interrupt(fiber)
  }))

/** A host over the synthetic provider, in this process. */
export const hosted = async (options: Partial<HostConfig> & Pick<HostConfig, "design" | "kind">) => {
  const provider = makeProvider()
  const dir = options.dir ?? freshDir()
  const fetch = direct(provider.handler)
  const host = await makeDesignHost({ provider: origin, dir, background: true, fetch, ...options })
  return { ...provider, dir, host, fetch: direct(host) }
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const until = async (what: () => boolean, ms = 3_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) if (what()) return true
  return what()
}
