/**
 * Shared Effect services for `@smthrs/integrations` connectors.
 *
 * `Host` performs one exchange on the connection a call names (its record, URLs, credentials and
 * write approval live behind that trusted boundary). `Connectors` runs pure catalog operations on top.
 *
 * @since 1.0.0
 */

import { Context, Effect, Layer } from "effect"
import { examples, operations } from "./Catalog.ts"
import { obj } from "./Contract.ts"
import type { Example, Fields, Operation, Reply, Request } from "./Contract.ts"

/**
 * Why a run failed. `unscripted` is only produced by {@link mockHost}.
 *
 * @since 1.0.0
 * @category models
 */
export type Reason =
  | "unknown-service"
  | "invalid-input"
  | "denied"
  | "rate-limited"
  | "rejected"
  | "unavailable"
  | "invalid-reply"
  | "unscripted"

/**
 * Delivery facts attached to a {@link Failure}.
 *
 * @since 1.0.0
 * @category models
 */
export interface FailureFlags {
  readonly outcomeUnknown?: boolean
  readonly retryable?: boolean
  readonly retryAfterMillis?: number | undefined
}

/**
 * Reports the failure reason and retry flags without exposing provider data or the original error.
 *
 * @since 1.0.0
 * @category errors
 */
export class Failure extends Error {
  readonly _tag = "Failure"
  readonly reason: Reason
  /** True when a write or event may have taken effect although no usable reply was obtained. */
  readonly outcomeUnknown: boolean
  /** True when repeating the same call is safe. Nothing in this module retries. */
  readonly retryable: boolean
  /** Delay requested by the provider (`Retry-After` seconds), when present. */
  readonly retryAfterMillis?: number

  constructor(reason: Reason, flags: FailureFlags = {}) {
    super(reason)
    this.name = "Failure"
    this.reason = reason
    this.outcomeUnknown = flags.outcomeUnknown ?? false
    this.retryable = flags.retryable ?? false
    if (flags.retryAfterMillis !== undefined) this.retryAfterMillis = flags.retryAfterMillis
  }
}

/**
 * Executes a request on the named connection and enforces write approval.
 *
 * @since 1.0.0
 * @category services
 */
export class Host extends Context.Service<Host, {
  /**
   * `connection` is a `Core.Connection` id. Fails with `unavailable` when no reply was obtained and
   * `denied` when the connection or the approval is refused.
   */
  readonly exchange: (service: string, request: Request, connection: string) => Effect.Effect<Reply, Failure>
}>()("@smthrs/integrations/Connectors/Host") {}

/**
 * Runs catalog operations by service name.
 *
 * @since 1.0.0
 * @category services
 */
export class Connectors extends Context.Service<Connectors, {
  /** Validates `input`, performs exactly one exchange on `connection` and decodes a 2xx reply. */
  readonly run: (service: string, input: Fields, connection: string) => Effect.Effect<Fields, Failure>
}>()("@smthrs/integrations/Connectors") {}

/** No usable reply: reads may retry a lost response; writes and events have an unknown outcome. */
const fault = (op: Operation, reason: Reason): Failure =>
  op.kind === "read"
    ? new Failure(reason, { retryable: reason === "unavailable" })
    : new Failure(reason, { outcomeUnknown: true })

const retryAfter = (reply: Reply): number | undefined => {
  const entry = Object.entries(reply.headers ?? {}).find(([key]) => key.toLowerCase() === "retry-after")
  const text = entry === undefined ? "" : String(entry[1]).trim()
  return /^\d{1,9}$/.test(text) ? Math.min(60_000, Number(text) * 1000) : undefined
}

/** Maps a reply status to a failure, or `undefined` for 2xx. Non-2xx/4xx counts as a server fault. */
const classify = (op: Operation, reply: Reply): Failure | undefined => {
  const status = reply.status
  if (status >= 200 && status < 300) return undefined
  if (status === 408) return fault(op, "unavailable")
  if (status === 401 || status === 403) return new Failure("denied")
  if (status === 429) return new Failure("rate-limited", { retryable: true, retryAfterMillis: retryAfter(reply) })
  if (status >= 400 && status < 500) return new Failure("rejected")
  return fault(op, "unavailable")
}

/**
 * Builds `Connectors` over `ops`. A service declared more than once is ambiguous and fails closed.
 *
 * @since 1.0.0
 * @category layers
 */
export const layerFrom = (ops: ReadonlyArray<Operation>): Layer.Layer<Connectors, never, Host> =>
  Layer.effect(
    Connectors,
    Effect.gen(function*() {
      const host = yield* Host
      const index = new Map<string, Operation>()
      const seen = new Set<string>()
      for (const op of ops) {
        if (seen.has(op.service)) index.delete(op.service)
        else index.set(op.service, op)
        seen.add(op.service)
      }
      const run = (service: string, input: Fields, connection: string): Effect.Effect<Fields, Failure> =>
        Effect.gen(function*() {
          const op = index.get(service)
          if (op === undefined) return yield* Effect.fail(new Failure("unknown-service"))
          const request = yield* Effect.try({
            try: () => op.request(obj(input)),
            catch: () => new Failure("invalid-input")
          })
          const reply = yield* host.exchange(service, request, connection).pipe(
            Effect.mapError((e) => (e.reason === "unavailable" ? fault(op, "unavailable") : new Failure(e.reason, e)))
          )
          const failure = yield* Effect.try({
            try: () => classify(op, reply),
            catch: () => fault(op, "invalid-reply")
          })
          if (failure !== undefined) return yield* Effect.fail(failure)
          return yield* Effect.try({
            try: () => obj(op.decode(reply, input)),
            catch: () => fault(op, "invalid-reply")
          })
        })
      return { run }
    })
  )

/**
 * `Connectors` over the repository catalog.
 *
 * @since 1.0.0
 * @category layers
 */
export const layer: Layer.Layer<Connectors, never, Host> = layerFrom(operations)

/** Structural equality: object key order is ignored, byte arrays compare by content. */
const same = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    return a instanceof Uint8Array && b instanceof Uint8Array && a.length === b.length && a.every((x, i) => x === b[i])
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]))
  }
  const right = new Map<string, unknown>(Object.entries(b))
  const left: ReadonlyArray<[string, unknown]> = Object.entries(a)
  return left.length === right.size && left.every(([key, value]) => right.has(key) && same(value, right.get(key)))
}

/**
 * One exchange observed by a mock host.
 *
 * @since 1.0.0
 * @category models
 */
export interface MockCall {
  readonly service: string
  readonly request: Request
}

/**
 * Mock configuration. A scripted service never falls back to fixtures.
 *
 * @since 1.0.0
 * @category models
 */
export interface MockOptions {
  /** Per-service steps consumed in order, one per call; running out fails with `unscripted`. */
  readonly script?: Readonly<Record<string, ReadonlyArray<Reply | Failure>>>
  /** Catalog override; `examples[i]` must belong to `operations[i]`. Defaults to `./Catalog.ts`. */
  readonly operations?: ReadonlyArray<Operation>
  readonly examples?: ReadonlyArray<Example>
}

/**
 * A mock `Host` layer plus the calls recorded by this instance only.
 *
 * @since 1.0.0
 * @category models
 */
export interface MockHost {
  readonly layer: Layer.Layer<Host>
  readonly calls: Effect.Effect<ReadonlyArray<MockCall>>
}

/**
 * Deterministic in-memory `Host`. Unscripted services answer with their catalog example reply only
 * when the request matches the example exactly. Other requests fail with `unscripted`.
 *
 * @since 1.0.0
 * @category testing
 */
export const mockHost = (options: MockOptions = {}): MockHost => {
  const ops = options.operations ?? operations
  const fixtures = options.examples ?? examples
  const script = new Map(Object.entries(options.script ?? {}))
  const cursors = new Map<string, number>()
  const calls: Array<MockCall> = []
  const next = (service: string, request: Request): Reply | Failure => {
    calls.push({ service, request })
    const steps = script.get(service)
    if (steps !== undefined) {
      const at = cursors.get(service) ?? 0
      cursors.set(service, at + 1)
      return steps[at] ?? new Failure("unscripted")
    }
    const hit = fixtures.find((example, i) => ops[i]?.service === service && same(example.request, request))
    return hit?.reply ?? new Failure("unscripted")
  }
  const exchange = (service: string, request: Request): Effect.Effect<Reply, Failure> =>
    Effect.gen(function*() {
      const step = yield* Effect.sync(() => next(service, request))
      return step instanceof Failure ? yield* Effect.fail(step) : step
    })
  return { layer: Layer.succeed(Host, { exchange }), calls: Effect.sync(() => [...calls]) }
}
