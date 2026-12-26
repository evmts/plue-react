/**
 * The best improvement that needs nothing new on the wire: today's `ModelProxy`, with the call shared in the host's
 * memory. The host keeps a call running when its caller drops off, and hands the next caller of the same id the events
 * from the start. The client asks again and skips the events it has, checking each so two answers are never spliced.
 */
import { Model, ModelError, ModelEvent, ModelProxy, type ModelRequest } from "@smthrs/model"
import * as Effect from "effect/Effect"
import type { HttpClient } from "effect/http/HttpClient"
import * as Fiber from "effect/Fiber"
import * as Stream from "effect/Stream"
import { pauseMs } from "./Body.ts"

type Event = ModelEvent.ModelEvent

export const callIdHeader = "x-smithers-call-id"

interface Call {
  readonly events: Array<Event>
  end: { readonly error?: Model.ModelFailure } | undefined
  waiting: Array<() => void>
  readers: number
  fiber: Fiber.Fiber<void> | undefined
}

/** Shares one run of `model.stream` among every caller that names the same call. */
export const makeShare = (abandonMs = 120_000) => {
  const calls = new Map<string, Call>()
  return (id: string, model: Model.Model): Model.Model =>
    Model.make({
      stream: (request) =>
        Stream.unwrap(Effect.gen(function*() {
          let call = calls.get(id)
          if (call === undefined) {
            const fresh: Call = { events: [], end: undefined, waiting: [], readers: 0, fiber: undefined }
            const wake = () => {
              const { waiting } = fresh
              fresh.waiting = []
              for (const each of waiting) each()
            }
            calls.set(id, fresh)
            fresh.fiber = yield* Effect.forkDetach(
              Stream.runForEach(model.stream(request), (event) =>
                Effect.sync(() => {
                  fresh.events.push(event)
                  wake()
                })).pipe(
                  Effect.matchEffect({
                    onFailure: (error) => Effect.sync(() => void (fresh.end = { error })),
                    onSuccess: () => Effect.sync(() => void (fresh.end = {}))
                  }),
                  Effect.ensuring(Effect.sync(() => {
                    fresh.end ??= {}
                    wake()
                  }))
                )
            )
            call = fresh
          }
          const shared = call
          shared.readers += 1
          let at = 0
          const next: Effect.Effect<ReadonlyArray<Event> | undefined, Model.ModelFailure> = Effect.suspend(() => {
            if (at < shared.events.length) {
              const events = shared.events.slice(at)
              at = shared.events.length
              return Effect.succeed(events)
            }
            if (shared.end !== undefined) {
              return shared.end.error === undefined ? Effect.succeed(undefined) : Effect.fail(shared.end.error)
            }
            return Effect.andThen(Effect.promise(() => new Promise<void>((wake) => shared.waiting.push(wake))), next)
          })
          return Stream.unfold(undefined, () =>
            Effect.map(next, (events) => events === undefined ? undefined : [events, undefined] as const)).pipe(
              Stream.flattenIterable,
              Stream.ensuring(Effect.sync(() => {
                shared.readers -= 1
                setTimeout(() => {
                  if (shared.readers === 0 && shared.end === undefined) shared.fiber?.interruptUnsafe()
                }, abandonMs).unref()
              }))
            )
        }))
    })
}

const same = (a: Event, b: Event): boolean => {
  const plain = (event: Event) => JSON.stringify(event.type === "settle" ? { ...event, timing: undefined } : event)
  return plain(a) === plain(b)
}

/** Today's client, asking again under one id after each cut. */
export const sharedClient = (
  options: { readonly url: string; readonly id: string; readonly windowMs?: number }
): Effect.Effect<Model.Model, never, HttpClient> =>
  Effect.map(ModelProxy.makeClient({ url: options.url, headers: { [callIdHeader]: options.id } }), (client) =>
    Model.make({
      stream: (request: ModelRequest.ModelRequest) =>
        Stream.suspend(() => {
          let seen: Array<Event> = []
          let asks = 0
          let tries = 0
          let heardAt = Date.now()
          const ask = (): Stream.Stream<Event, Model.ModelFailure> => {
            let at = 0
            asks += 1
            return client.stream(request).pipe(
              Stream.map((event): ReadonlyArray<Event> => {
                heardAt = Date.now()
                tries = 0
                const known = seen[at]
                if (known !== undefined && same(known, event)) {
                  at += 1
                  return []
                }
                const retried = known === undefined
                  ? []
                  : [
                    ModelEvent.ModelEvent.Retry({ type: "retry", attempt: asks, code: "interrupted" }),
                    ...seen.slice(0, at)
                  ]
                seen = [...(known === undefined ? seen : seen.slice(0, at)), event]
                at += 1
                return [...retried, event]
              }),
              Stream.flattenIterable,
              Stream.catchIf(
                (error): error is ModelError.ModelError =>
                  error._tag === "flows/model/ModelError" && error.code === "transport" &&
                  Date.now() - heardAt < (options.windowMs ?? 60_000),
                () => {
                  tries += 1
                  return Stream.unwrap(Effect.as(Effect.sleep(pauseMs(tries)), Stream.suspend(ask)))
                }
              )
            )
          }
          return ask()
        })
    }))
