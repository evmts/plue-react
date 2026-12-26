import { describe, expect, it } from "@effect/vitest"
import { Action, DurableDeferred, Flow, FlowRuntime, Interpreter, RetryPolicy } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import type * as EffectDigest from "effect/crypto/Digest"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import { TestClock } from "effect/testing"
import { FlowEngine, FlowProxy } from "../src/index.ts"
import { withCrypto } from "./Crypto.ts"
import { layerDurable, makeLog } from "./DurableLogEngine.ts"
import { pollUntil } from "./Harness.ts"

const effect = (
  name: string,
  body: () => Effect.Effect<void, unknown, (EffectDigest.Digest | SecureRandom.SecureRandom)>
) => it.effect(name, () => withCrypto(body().pipe(Effect.provide(TestClock.layer()))))

describe("FlowProxy", () => {
  const flow = Flow.make("FlowProxy/round-trip", {
    payload: { value: Schema.Number },
    success: Schema.Number,
    error: Schema.Literal("invalid"),
    idempotencyKey: ({ value }) => String(value),
    body: () => Node.succeed(0)
  })

  effect("uses an envelope that forwards executionId for execute and discard", () =>
    Effect.gen(function*() {
      const group = FlowProxy.toRpcGroup([flow])
      const execute = group.requests.get("FlowProxy/round-trip")!
      const discard = group.requests.get("FlowProxy/round-tripDiscard")!
      const executePayload = execute.payloadSchema.make({
        payload: { value: 1 },
        executionId: "client-execution"
      })
      const discardPayload = discard.payloadSchema.make({
        payload: { value: 1 },
        executionId: "client-discard"
      })
      expect(executePayload).toMatchObject({ executionId: "client-execution", payload: { value: 1 } })
      expect(discardPayload).toMatchObject({ executionId: "client-discard", payload: { value: 1 } })
    }))

  it("carries capability ceilings through each RPC and HTTP request", () => {
    const rpcGroup = FlowProxy.toRpcGroup([flow])
    const httpGroup = FlowProxy.toHttpApiGroup("flows", [flow])
    const capabilityCeilings = [[{ action: "fs:write", resource: "/workspace/**" }], []]
    for (const operation of [flow._tag, `${flow._tag}Discard`, `${flow._tag}Resume`] as const) {
      const schemas = [
        rpcGroup.requests.get(operation)!.payloadSchema,
        httpGroup.endpoints[operation]!.payload.get("application/json")!.schemas[0]
      ]
      for (const schema of schemas) {
        const decode = Schema.decodeUnknownSync(schema as Schema.Codec<unknown>)
        const request = {
          executionId: "remote-1",
          ...(operation === `${flow._tag}Resume` ? {} : { payload: { value: 1 } }),
          capabilityCeilings
        }
        expect(decode(request)).toMatchObject({ capabilityCeilings })
      }
    }
  })

  it("rejects malformed execution ids in every RPC and HTTP payload schema", () => {
    const rpcGroup = FlowProxy.toRpcGroup([flow])
    const httpGroup = FlowProxy.toHttpApiGroup("flows", [flow])
    for (const operation of [flow._tag, `${flow._tag}Discard`, `${flow._tag}Resume`] as const) {
      const schemas = [
        rpcGroup.requests.get(operation)!.payloadSchema,
        httpGroup.endpoints[operation]!.payload.get("application/json")!.schemas[0]
      ]
      for (const schema of schemas) {
        const decode = Schema.decodeUnknownSync(schema as Schema.Codec<unknown>)
        for (const executionId of ["", "\ud800", "root-\udbff", "\udc00", "a".repeat(4097)]) {
          expect(() => decode({ payload: { value: 1 }, executionId })).toThrow()
        }
        for (const executionId of ["a".repeat(4096), "round-🚀", "e\u0301"]) {
          expect(decode({ payload: { value: 1 }, executionId })).toMatchObject({ executionId })
        }
      }
    }
  })

  it("rejects a trailing high surrogate in an HTTP flow tag", () => {
    for (const tag of ["\ud800", "FlowProxy/\udbff"]) {
      const invalid = Flow.make(tag, { payload: {}, body: () => Node.succeed(undefined) })
      expect(() => FlowProxy.toHttpApiGroup("flows", [invalid])).toThrow(FlowProxy.InvalidFlowTag)
    }
  })

  effect("keeps schema-encoded exits typed at the proxy boundary", () =>
    Effect.gen(function*() {
      const group = FlowProxy.toRpcGroup([flow])
      const execute = group.requests.get("FlowProxy/round-trip")!
      const error = Schema.decodeUnknownSync(execute.errorSchema)("invalid")
      expect(error).toBe("invalid")
    }))

  it("round-trips typed identity conflicts through execute and discard RPC and HTTP errors", () => {
    const rpc = FlowProxy.toRpcGroup([flow])
    const http = FlowProxy.toHttpApiGroup("flows", [flow])
    const conflict = new FlowEngine.ExecutionIdentityConflict({
      executionId: "existing",
      field: "capabilities",
      status: "running",
      expected: "wide",
      actual: "narrow",
      message: "cannot join"
    })
    for (const operation of [flow._tag, `${flow._tag}Discard`] as const) {
      const schemas = [
        rpc.requests.get(operation)!.errorSchema,
        Schema.Union([...http.endpoints[operation]!.error])
      ]
      for (const schema of schemas) {
        const codec = Schema.toCodecJson(schema as Schema.Codec<unknown>)
        const encoded = Schema.encodeSync(codec)(conflict)
        const decoded = Schema.decodeSync(codec)(encoded)
        expect(decoded).toBeInstanceOf(FlowEngine.ExecutionIdentityConflict)
        expect(decoded).toMatchObject({ executionId: "existing", field: "capabilities", status: "running" })
      }
    }
  })

  effect("polling fallback wakes a suspended flow under TestClock", () => {
    const signal = DurableDeferred.make("FlowProxy/poll-signal", { success: Schema.Number })
    const suspendedActionDeclaration = Action.make("FlowProxy/suspended/action", {
      payload: { id: Schema.String },
      success: Schema.Number
    })
    const suspended = Flow.make("FlowProxy/suspended", {
      payload: { id: Schema.String },
      success: Schema.Number,
      idempotencyKey: ({ id }) => id,
      suspendedRetryPolicy: RetryPolicy.make({ initialMs: 1000, factor: 1, maxMs: 1000 }),
      body: (payload) => suspendedActionDeclaration.call(payload)
    })
    const layer = Layer.mergeAll(
      suspendedActionDeclaration.toLayer(() => DurableDeferred.await(signal)),
      Interpreter.layer(suspended)
    ).pipe(
      Layer.provideMerge(Action.layerImplementations)
    ).pipe(
      // This driver has no resume signal, so the caller must use the polling fallback.
      Layer.provideMerge(layerDurable(makeLog()))
    )
    return Effect.gen(function*() {
      const running = yield* suspended.execute({ id: "one" }, { executionId: "suspended" }).pipe(Effect.forkChild)
      const parked = yield* pollUntil(
        suspended.poll("suspended").pipe(
          Effect.catchTag("@smthrs/flow/FlowExecutionNotFound", () => Effect.succeedNone)
        ),
        (result) => result._tag === "Suspended",
        { turns: 100 }
      )
      expect(Option.isSome(parked) && parked.value._tag).toBe("Suspended")
      yield* TestClock.adjust("0 millis")
      expect(running.pollUnsafe()).toBeUndefined()

      const token = DurableDeferred.tokenFromExecutionId(signal, { flow: suspended, executionId: "suspended" })
      yield* DurableDeferred.succeed(signal, { token, value: 42 })
      yield* TestClock.adjust("999 millis")
      expect(running.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 milli")
      expect(yield* Fiber.join(running)).toBe(42)
      const result = yield* suspended.poll("suspended")
      expect(Option.isSome(result) && result.value._tag === "Complete" && result.value.exit).toEqual(Exit.succeed(42))
    }).pipe(Effect.provide(layer))
  })
})

it("round-trips storage outages for flows with no business errors on both transports", () => {
  const declaration = Flow.make("storage", { payload: {}, body: () => Node.succeed(undefined) })
  const rpc = FlowProxy.toRpcGroup([declaration])
  const http = FlowProxy.toHttpApiGroup("flows", [declaration])
  const unavailable = new FlowRuntime.StoreUnavailable({ executionId: "retry-id" })
  for (const operation of ["storage", "storageDiscard"] as const) {
    for (
      const schema of [
        rpc.requests.get(operation)!.errorSchema,
        Schema.Union([...http.endpoints[operation]!.error])
      ]
    ) {
      const codec = Schema.toCodecJson(schema as Schema.Codec<unknown>)
      const decoded = Schema.decodeSync(codec)(Schema.encodeSync(codec)(unavailable))
      expect(decoded).toBeInstanceOf(FlowRuntime.StoreUnavailable)
      expect(decoded).toMatchObject({ executionId: "retry-id", code: "store_unavailable" })
    }
  }
})
