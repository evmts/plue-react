/**
 * Provider actions, each exposed as a one-action workflow.
 *
 * @since 1.0.0
 */

import { Action, Flow, FlowRuntime, Interpreter } from "@smthrs/flow"
import { Effect, Layer, Option, Schema } from "effect"
import { examples, operations } from "./connectors/Catalog.ts"
import type { Fields, Operation } from "./connectors/Contract.ts"
import { admit, Connections } from "./connectors/Http.ts"
import { Connectors, Failure, type Reason } from "./connectors/Service.ts"
import { type Connection, ConnectionId } from "./core/Connection.ts"

export { examples, operations }
export type { Example, Fields, Operation, Reply, Request } from "./connectors/Contract.ts"
export { type Account, admit, Connections, transport } from "./connectors/Http.ts"
export { Connectors, Failure, Host, layer, mockHost } from "./connectors/Service.ts"

const Data = Schema.Record(Schema.String, Schema.Json)
/** What code mode may supply. */
const Input = Schema.Struct({ input: Data })
/** What is journaled: the receipt names its `Core.Connection` by id, never the credential. */
const Call = Schema.Struct({ connection: ConnectionId, input: Data })
const Problem = Schema.Struct({
  reason: Schema.String,
  outcomeUnknown: Schema.Boolean,
  retryable: Schema.Boolean,
  retryAfterMillis: Schema.optionalKey(Schema.Number)
})
const problem = (error: Failure): typeof Problem.Type => ({
  reason: error.reason,
  outcomeUnknown: error.outcomeUnknown,
  retryable: error.retryable,
  ...(error.retryAfterMillis === undefined ? {} : { retryAfterMillis: error.retryAfterMillis })
})

const PUBLIC_REASONS: ReadonlySet<Reason> = new Set<Reason>([
  "unknown-service",
  "invalid-input",
  "denied",
  "rate-limited",
  "rejected",
  "unavailable",
  "invalid-reply",
  "unscripted"
])

const isPublicReason = (value: unknown): value is Reason =>
  typeof value === "string" && PUBLIC_REASONS.has(value as Reason)

const sanitizeProblem = (error: unknown): typeof Problem.Type | undefined => {
  if (typeof error !== "object" || error === null || Array.isArray(error)) return undefined
  const record = error as Record<string, unknown>
  const { reason, outcomeUnknown, retryable, retryAfterMillis } = record
  if (!isPublicReason(reason) || typeof outcomeUnknown !== "boolean" || typeof retryable !== "boolean") {
    return undefined
  }
  const retryAfter = typeof retryAfterMillis === "number" &&
      Number.isSafeInteger(retryAfterMillis) &&
      retryAfterMillis >= 0
    ? retryAfterMillis
    : undefined
  return {
    reason,
    outcomeUnknown,
    retryable,
    ...(retryAfter === undefined ? {} : { retryAfterMillis: retryAfter })
  }
}

const UNKNOWN_OUTCOME_ADVICE =
  "outcomeUnknown=true; retryable=false; do not retry blindly without checking external state"

const publicErrorFor = (op: Operation) => (error: unknown): string | undefined => {
  const details = sanitizeProblem(error)
  if (details === undefined) {
    return op.kind === "read" ? undefined : `${UNKNOWN_OUTCOME_ADVICE}.`
  }
  if (details.outcomeUnknown) {
    return `${details.reason} (${UNKNOWN_OUTCOME_ADVICE}).`
  }
  const retry = details.retryable
    ? details.retryAfterMillis === undefined
      ? "retryable=true"
      : `retryable=true; retryAfterMillis=${details.retryAfterMillis}`
    : "retryable=false"
  return `${details.reason} (outcomeUnknown=false; ${retry}).`
}

// Journal and code mode share a JSON boundary. Binary actions carry an array of octets.
const result = (output: Fields) =>
  Schema.decodeUnknownSync(Data)(
    output.bytes instanceof Uint8Array ? { ...output, bytes: Array.from(output.bytes) } : output
  )

const declare = (op: Operation, index: number) => {
  const write = op.kind === "write"
  // External reads observe mutable remote state and inbound events consume verified deliveries,
  // so neither is content-addressable (`sealed`). Keeping every connector action `irreversible`
  // ensures fresh calls remain run-scoped and pass through admission instead of replaying cached
  // results across calls, sessions or accounts, while writes stay irreversible.
  const tier = "irreversible" as const
  const name = `connectors.${op.service}.${op.name}`
  const resource = "connector:" + op.service
  const capabilities = [resource + ":" + op.kind]
  const effects = {
    reads: [resource],
    writes: write ? [resource] : [],
    mode: "expected" as const,
    onConflict: "serialize" as const,
    tier
  } as const
  const description = `${op.service} · ${op.name} (${op.kind}). Example input fields: ${
    Object.keys(examples[index]!.input).join(", ")
  }.`
  const action = Action.make(`integrations/${op.service}/${op.name}`, {
    payload: Call,
    success: Data,
    error: Problem,
    tier,
    implementationVersion: "1"
  })
  const implementation = action.toLayer(({ connection, input }) =>
    Effect.gen(function*() {
      const client = yield* Connectors
      const output = yield* client.run(op.service, input, connection)
      return yield* Effect.try({
        try: () => result(output),
        catch: () => new Failure("invalid-reply", { outcomeUnknown: op.kind !== "read" })
      })
    }).pipe(Effect.mapError(problem)), { implementationVersion: "1" })
  const workflow = Flow.make(name, {
    description,
    payload: Call,
    success: Data,
    error: Problem,
    effects,
    body: (payload) => action.call(payload)
  })
  const registration = Layer.merge(implementation, Interpreter.layer(workflow))
  const execute = (args: typeof Call.Type, executionId: string) => workflow.execute(args, { executionId })
  // The connection is fixed here and the principal comes from the host context: code mode supplies
  // `input` only. Admission runs before the engine can replay a receipt.
  const binding = (connection: string) => ({
    flow: { name, description, input: Input, output: Data, effects, capabilities },
    handler: (args: typeof Input.Type, call?: { readonly identity?: unknown }) =>
      Effect.gen(function*() {
        const { principal } = yield* Connections
        const plan = yield* Effect.try({
          try: () => op.request(args.input),
          catch: () => new Failure("invalid-input")
        })
        yield* admit(connection, op.service, plan)
        const identity = yield* Effect.try({
          try: () => JSON.stringify(call?.identity),
          catch: () => new Failure("denied")
        })
        // Without the host's call identity every call would share one execution and its first receipt.
        if (identity === undefined || identity === "null") return yield* Effect.fail(new Failure("denied"))
        const instance = yield* Effect.serviceOption(FlowRuntime.FlowInstance)
        const run = Option.isSome(instance) ? `${instance.value.flow._tag}/${instance.value.executionId}` : undefined
        return JSON.stringify(
          run === undefined ? [principal, connection, name, identity] : [run, principal, connection, name, identity]
        )
      }).pipe(
        Effect.mapError(problem),
        Effect.flatMap((executionId) => execute({ connection, input: args.input }, executionId))
      ),
    publicError: publicErrorFor(op)
  })
  return { name, service: op.service, action, workflow, registration, execute, binding }
}

/**
 * One entry per provider. Register only the entries authorized for this account.
 * @category actions
 * @since 1.0.0
 */
export const workflows = operations.map(declare)

/**
 * Descriptors for FlowBinding.make: one per connection whose provider is a catalog service. A set
 * holds one connection per provider, so code mode cannot choose between accounts.
 * @category conversions
 * @since 1.0.0
 */
export const toBindings = (connections: ReadonlyArray<Pick<Connection, "id" | "provider">>) => {
  if (new Set(connections.map((connection) => connection.provider)).size !== connections.length) {
    throw new Error("A connector binding set holds one connection per provider")
  }
  return connections.flatMap((connection) =>
    workflows.filter((entry) => entry.service === connection.provider).map((entry) => entry.binding(connection.id))
  )
}
