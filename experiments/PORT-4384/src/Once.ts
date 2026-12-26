/**
 * One outside write, made at most once and then accounted for.
 *
 * This is the package's `Action.once` (look, write, look again) given a way to
 * look for each service, and one rule `once` leaves to its caller: "not there"
 * is only an answer when the service could have shown it by now.
 */
import { Action, RetryPolicy } from "@smthrs/flow"
import * as Connectors from "@smthrs/integrations/Connectors"
import { Effect, Option, Schema } from "effect"
import { type Json, type Outside, type Proof, type Request, services, type Values } from "./Services.ts"

const why = {
  message: Schema.String,
  retryAfterMillis: Schema.optionalKey(Schema.Number)
}

/** Nothing was made. Trying again is safe. */
export class TryAgain extends Schema.TaggedError<TryAgain>()("changes/TryAgain", why) {}

/** Trying again would not help, or could repeat the write. */
export class Stopped extends Schema.TaggedError<Stopped>()("changes/Stopped", {
  ...why,
  because: Schema.Literals(["refused", "unproven", "changed"])
}) {}

export const Trouble = Schema.Union([TryAgain, Stopped])

export const attempts = 4
export const retry = RetryPolicy.make({ initialMs: 50, factor: 2, maxMs: 60_000, maxAttempts: attempts, jitterRatio: 0, nonRetryable: ["changes/Stopped"] })

export interface Waits {
  /** After this long a service's search is taken to show everything it has. If a service is slower, a write can repeat. */
  readonly searchMs: number
  /** How long to wait for a delivery report before calling the send unproven. */
  readonly reportMs: number
  readonly pollMs: number
}

export interface Write {
  readonly service: string
  readonly connection: string
  readonly request: Request
  readonly before: Json
}

const patience = (proof: Proof, waits: Waits) => proof === "search" ? waits.searchMs : proof === "report" ? waits.reportMs : 0

export const write = (
  { before, connection, request, service: name }: Write,
  outside: Outside,
  waits: Waits,
  options?: { readonly key: string }
): Effect.Effect<Values, TryAgain | Stopped, Connectors.Host> =>
  Effect.gen(function*() {
    const service = services.get(name)!
    const host = yield* Connectors.Host
    // A step the engine runs again may already have written. A step it runs for the first time has not.
    let mayBeOut = yield* Action.CurrentRedispatch
    const find = (key: string) =>
      Effect.gen(function*() {
        const until = Date.now() + (mayBeOut ? patience(service.proof, waits) : 0)
        while (mayBeOut) {
          const looked = yield* Effect.promise(() =>
            service.find(outside, { key, request, before }).then((found) => ({ found }), (cause) => ({ cause: String(cause) }))
          )
          if ("found" in looked && looked.found.length > 0) return Option.some(looked.found[0]!)
          if (Date.now() >= until) {
            if ("found" in looked) break
            return yield* Effect.fail(new Stopped({
              because: "unproven",
              message: `${name} may have done this, and it could not be checked: ${looked.cause}`
            }))
          }
          yield* Effect.sleep(waits.pollMs)
        }
        if (mayBeOut && (service.proof === "report" || service.proof === "none")) {
          return yield* Effect.fail(new Stopped({
            because: "unproven",
            message: service.proof === "none"
              ? `${name} may have sent this. It offers no way to check.`
              : `${name} may have sent this. No delivery report has arrived.`
          }))
        }
        if (service.proof === "state") {
          const now = yield* Effect.tryPromise({
            try: () => service.before(outside, request),
            catch: (cause) => new TryAgain({ message: `${name} could not be read: ${String(cause)}` })
          })
          if (JSON.stringify(service.replaces(request, now)) !== JSON.stringify(service.replaces(request, before))) {
            return yield* Effect.fail(new Stopped({ because: "changed", message: `Someone changed this in ${name} after it was read.` }))
          }
        }
        mayBeOut = false
        return Option.none<Values>()
      })
    let stopped: Stopped | undefined
    const perform = (key: string) =>
      Effect.gen(function*() {
        const outcome = yield* Effect.result(host.exchange(name, service.tag(request, key, outside.door), connection))
        if (outcome._tag === "Failure" && outcome.failure.reason === "denied") {
          return yield* Effect.fail(new Stopped({ because: "refused", message: `${name} was not approved or not allowed.` }))
        }
        const status = outcome._tag === "Success" ? outcome.success.status : 0
        if (status === 429) {
          const seconds = Number((outcome as { success: { headers?: Record<string, string> } }).success.headers?.["retry-after"])
          return yield* Effect.fail(new TryAgain({
            message: `${name} is busy.`,
            ...(Number.isFinite(seconds) ? { retryAfterMillis: seconds * 1000 } : {})
          }))
        }
        if (status >= 400 && status < 500 && status !== 408) {
          return yield* Effect.fail(new Stopped({ because: "refused", message: `${name} refused this (${status}).` }))
        }
        if (outcome._tag === "Success" && status >= 200 && status < 300) {
          const values = yield* Effect.sync(() => {
            try {
              return service.read(outcome.success as never)
            } catch {
              return undefined
            }
          })
          if (values !== undefined) return values
        }
        mayBeOut = true
        return yield* Effect.fail(new TryAgain({ message: `The answer from ${name} was lost.` }))
      })
    return yield* Action.once(
      name,
      Action.keyed({
        // When the look after a lost answer fails, `once` reports the write's failure. What the look found out matters more.
        find: (key) =>
          Effect.tapError(find(key), (error) =>
            Effect.sync(() => {
              if (error._tag === "changes/Stopped") stopped = error
            })),
        perform
      }),
      options
    ).pipe(Effect.mapError((error) => stopped ?? error))
  })
