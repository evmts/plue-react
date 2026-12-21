import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, FlowRuntime } from "@smthrs/flow"
import { Deferred, Effect, Layer, Schema, Scope } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { describe, expect, it } from "vitest"
import { toBindings, workflows } from "../src/Connectors.ts"
import { Connections, transport } from "../src/Connectors.ts"
import { examples, operations } from "../src/connectors/Catalog.ts"
import type { Fields, Reply } from "../src/connectors/Contract.ts"
import { Connectors, Failure, Host, layer, layerFrom, mockHost } from "../src/connectors/Service.ts"
import { IntegrationError } from "../src/core/IntegrationError.ts"
import { startFixture } from "./Fixture.ts"

// One stored connection per service, named after it, usable by the sample principal.
const run = (service: string, input: Fields) =>
  Effect.flatMap(Connectors, (client) => client.run(service, input, service))
const grant = {
  principal: "sample-principal",
  connection: (id: string) =>
    Effect.succeed({
      id,
      provider: id,
      label: "",
      credential: { id: "credential", name: "sample" },
      scopes: [],
      personal: false,
      containers: ["*"]
    }),
  authorize: () => Effect.succeed(true)
}
const attempt = (service: string, input: Fields, reply: Reply | Failure) => {
  const mock = mockHost({ script: { [service]: [reply] } })
  return Effect.runPromise(
    Effect.gen(function*() {
      const error = yield* Effect.flip(run(service, input))
      expect(yield* mock.calls).toHaveLength(1)
      return error
    }).pipe(Effect.provide(layer.pipe(Layer.provide(mock.layer))))
  )
}

it("has one fixture per distinct operation", () => {
  expect(operations).toHaveLength(50)
  expect(new Set(operations.map((op) => op.service)).size).toBe(operations.length)
  expect(examples).toHaveLength(operations.length)
})

it("rejects unsafe meeting segments before Zoom occurrence IDs can be double encoded", () => {
  const zoom = operations.find((op) => op.service === "zoom")!
  for (const char of ["\\", "\u007f", ...Array.from({ length: 32 }, (_, i) => String.fromCharCode(i))]) {
    expect(() => zoom.request({ meetingId: `a${char}b` })).toThrow("Invalid field")
    expect(() => zoom.request({ occurrenceUuid: `a/${char}b` })).toThrow("Invalid field")
  }
  for (const meetingId of [".", "..", "a/b"]) expect(() => zoom.request({ meetingId })).toThrow("Invalid field")
  expect(zoom.request({ occurrenceUuid: "a/b" }).path).toBe("/v2/meetings/a%252Fb/transcript")
  expect(zoom.request({ occurrenceUuid: "a +é" }).path).toBe("/v2/meetings/a%20%2B%C3%A9/transcript")
})

it("omits absent query keys and encodes optional versions and cursors as strings", () => {
  const page = operations.find((op) => op.service === "confluence")!
  const messages = operations.find((op) => op.service === "discord")!
  const channel = { channelId: "123456789012345678", limit: 3 }
  expect(page.request({ pageId: "3091" }).query).toStrictEqual({ "body-format": "storage" })
  expect(page.request({ pageId: "3091", version: 2 }).query).toStrictEqual({ "body-format": "storage", version: "2" })
  expect(messages.request(channel).query).toStrictEqual({ limit: "3" })
  expect(messages.request({ ...channel, before: "987654321098765432" }).query).toStrictEqual({
    limit: "3",
    before: "987654321098765432"
  })
})

for (const [i, op] of operations.entries()) {
  const sample = examples[i]!
  describe(op.service, () => {
    it("sends exactly the specified request and interprets the receipt", async () => {
      const mock = mockHost()
      expect(op.request(sample.input)).toStrictEqual(sample.request)
      const actual = await Effect.runPromise(
        run(op.service, sample.input).pipe(
          Effect.provide(layer.pipe(Layer.provide(mock.layer)))
        )
      )
      expect(actual).toStrictEqual(sample.expected)
      expect(await Effect.runPromise(mock.calls)).toStrictEqual([{ service: op.service, request: sample.request }])
    })
    it("distinguishes permission, throttling and ambiguous delivery without retrying", async () => {
      expect(await attempt(op.service, sample.input, { status: 403, body: "private" })).toMatchObject({
        reason: "denied",
        retryable: false,
        outcomeUnknown: false
      })
      expect(await attempt(op.service, sample.input, { status: 429, body: null, headers: { "Retry-After": "3" } }))
        .toMatchObject({ reason: "rate-limited", retryAfterMillis: 3000 })
      for (const failure of [new Failure("unavailable"), { status: 502, body: "private" }]) {
        const result = await attempt(op.service, sample.input, failure)
        expect(result).toMatchObject({ outcomeUnknown: op.kind !== "read", retryable: op.kind === "read" })
        expect(JSON.stringify(result)).not.toContain("private")
      }
    })
    it("rejects missing inputs before contacting the provider", async () => {
      const mock = mockHost()
      const failure = await Effect.runPromise(
        run(op.service, {}).pipe(Effect.flip, Effect.provide(layer.pipe(Layer.provide(mock.layer))))
      )
      expect(failure.reason).toBe("invalid-input")
      expect(await Effect.runPromise(mock.calls)).toHaveLength(0)
    })
  })
}

it("executes each bound action through the durable engine and reuses the same receipt on replay", async () => {
  const mock = mockHost()
  const registrations = workflows.map((w) => w.registration).reduce((a, b) => Layer.merge(a, b))
  const live = registrations.pipe(
    Layer.provideMerge(Action.layerImplementations),
    Layer.provideMerge(Layer.mergeAll(
      FlowEngine.layerMemory,
      layer.pipe(Layer.provide(mock.layer)),
      NodeCrypto.layer,
      Layer.succeed(Connections, { ...grant, resolve: () => Effect.fail(new Failure("denied")) })
    ))
  )
  const bindings = toBindings(operations.map((op) => ({ id: op.service, provider: op.service })))
  await Effect.runPromise(
    Effect.gen(function*() {
      for (const [index, binding] of bindings.entries()) {
        const sample = examples[index]!
        const args = Schema.decodeUnknownSync(binding.flow.input)({ input: sample.input })
        const call = { identity: { session: "offline", ordinal: index } }
        const first = yield* binding.handler(args, call)
        const expected = sample.expected.bytes instanceof Uint8Array
          ? { ...sample.expected, bytes: Array.from(sample.expected.bytes) } :
          sample.expected
        expect(first, binding.flow.name).toEqual(expected)
        expect(yield* binding.handler(args, call)).toEqual(first)
      }
      expect(yield* mock.calls).toHaveLength(operations.length)
    }).pipe(Effect.provide(live), Effect.scoped)
  )
})

it("runs real loopback exchanges through the Effect client, with isolated report and event ports", async () => {
  const approvals: string[] = []
  const ports: string[] = []
  let current = 0
  const server = await startFixture((_, response) => {
    const { status, headers, body } = examples[current]!.reply
    response.writeHead(status, headers)
    response.end(body instanceof Uint8Array ? body : body === null ? undefined : JSON.stringify(body))
  })
  try {
    const network = Layer.effect(
      Connections,
      Effect.gen(function*() {
        const client = yield* HttpClient.HttpClient
        return {
          ...grant,
          resolve: ({ provider }: { readonly provider: string }) =>
            Effect.succeed({
              client,
              baseUrl: server.origin,
              approve: () =>
                Effect.sync(() => {
                  approvals.push(provider)
                  return true
                })
            }),
          report: ({ provider }: { readonly provider: string }) =>
            Effect.sync(() => {
              ports.push(provider)
              return examples[current]!.reply
            }),
          verifiedEvent: ({ provider }: { readonly provider: string }) =>
            Effect.sync(() => {
              ports.push(provider)
              return examples[current]!.reply
            })
        }
      })
    )
    const runtime = layer.pipe(Layer.provide(transport), Layer.provide(network), Layer.provide(FetchHttpClient.layer))
    await Effect.runPromise(
      Effect.gen(function*() {
        for (const [index, op] of operations.entries()) {
          current = index
          const { request, input, expected } = examples[index]!
          const before = server.requests.length
          const outcome = yield* Effect.result(run(op.service, input))
          expect(outcome._tag, op.service).toBe("Success")
          if (outcome._tag !== "Success") continue
          expect(outcome.success, op.service).toStrictEqual(expected)
          if (request.method === "REPORT" || request.method === "EVENT") {
            expect(server.requests).toHaveLength(before)
            continue
          }
          expect(server.requests).toHaveLength(before + 1)
          const sent = server.requests[before]!
          expect(sent.method).toBe(request.method)
          const url = new URL(sent.url, server.origin)
          expect(decodeURIComponent(url.pathname), op.service).toBe(decodeURIComponent(request.path))
          expect(Object.fromEntries(url.searchParams)).toEqual(request.query ?? {})
          if (request.body !== undefined) {
            const data = request.encoding === "form"
              ? Object.fromEntries(new URLSearchParams(sent.body))
              : JSON.parse(sent.body)
            expect(data).toStrictEqual(request.body)
          }
          for (const [key, value] of Object.entries(request.headers ?? {})) {
            expect(sent.headers[key.toLowerCase()]).toBe(value)
          }
        }
      }).pipe(Effect.provide(runtime))
    )
    expect(ports).toEqual(["postgres", "mysql", "typeform-trigger", "calendly"])
    expect(approvals).toEqual(operations.filter((op) => op.kind === "write").map((op) => op.service))
  } finally {
    await server.close()
  }
})

it("denies every unapproved write and missing non-HTTP port without sending", async () => {
  const server = await startFixture((_, response) => {
    response.end()
  })
  try {
    await Effect.runPromise(
      Effect.gen(function*() {
        const client = yield* HttpClient.HttpClient
        const network = Layer.succeed(Connections, {
          ...grant,
          resolve: () => Effect.succeed({ client, baseUrl: server.origin })
        })
        for (const [index, op] of operations.entries()) {
          const { request, input } = examples[index]!
          if (op.kind === "read" && request.method !== "REPORT") continue
          const error = yield* Effect.flip(run(op.service, input)).pipe(
            Effect.provide(layer.pipe(Layer.provide(transport), Layer.provide(network)))
          )
          expect(error.reason).toBe("denied")
        }
      }).pipe(Effect.provide(FetchHttpClient.layer))
    )
    expect(server.requests).toHaveLength(0)
  } finally {
    await server.close()
  }
})

it("fuzzes input and receipt shapes against strict mocks with reproducible mutations", async () => {
  let seed = 0x50face
  const next = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % n
  }
  const values = [
    null,
    true,
    false,
    0,
    -1,
    1.5,
    {},
    [],
    ".",
    "..",
    "a/b",
    "x?y",
    "\u0000",
    "🧪",
    "\ud800",
    "　",
    "a".repeat(4097)
  ]
  for (const [i, op] of operations.entries()) {
    const sample = examples[i]!
    const keys = Object.keys(sample.input)
    const bad = Array.from({ length: 40 }, () => ({ status: 200, body: values[next(values.length)] }))
    const mock = mockHost({ script: { [op.service]: bad } })
    const strict = mockHost()
    const cases = Effect.gen(function*() {
      for (let j = 0; j < 40; j++) {
        const key = keys[next(keys.length)]!
        const input = { ...sample.input, [key]: values[next(values.length)] }
        const before = (yield* strict.calls).length
        const response = yield* Effect.result(run(op.service, input))
        const after = yield* strict.calls
        expect(after.length - before).toBeLessThanOrEqual(1)
        if (response._tag === "Success") expect(after.at(-1)?.request).toEqual(sample.request)
        else if (response.failure.reason === "invalid-input") expect(after.length).toBe(before)
        else if (response.failure.reason === "invalid-reply") expect(after.at(-1)?.request).toEqual(sample.request)
        else expect(response.failure.reason, op.service + " " + key + " " + j).toBe("unscripted")
      }
    })
    await Effect.runPromise(cases.pipe(Effect.provide(layer.pipe(Layer.provide(strict.layer)))))
    await Effect.runPromise(
      Effect.gen(function*() {
        for (const _reply of bad) {
          const response = yield* Effect.result(run(op.service, sample.input))
          if (response._tag === "Failure") expect(response.failure.reason).toBe("invalid-reply")
          else expect(response.success).toBeDefined()
        }
        expect(yield* mock.calls).toHaveLength(bad.length)
      }).pipe(Effect.provide(layer.pipe(Layer.provide(mock.layer))))
    )
  }
})

it("preserves ambiguous write outcomes on a dropped, malformed or oversized provider response", async () => {
  const example = examples[46]!
  const server = await startFixture((_, response) => {
    switch (server.requests.length) {
      case 1:
        response.destroy()
        break
      case 2:
        response.end("{")
        break
      case 3:
        response.end("x".repeat(1025))
        break
      case 4:
        response.writeHead(307, { location: server.origin + "/redirect" })
        response.end()
        break
      default:
        response.writeHead(408)
        response.end()
    }
  })
  try {
    await Effect.runPromise(
      Effect.gen(function*() {
        const client = yield* HttpClient.HttpClient
        const connection = Layer.succeed(Connections, {
          ...grant,
          resolve: () =>
            Effect.succeed({
              client,
              baseUrl: server.origin,
              maxBytes: 1024,
              approve: () => Effect.succeed(true)
            })
        })
        for (let i = 1; i <= 5; i++) {
          const failure = yield* Effect.flip(run("wordpress", example.input)).pipe(
            Effect.provide(layer.pipe(Layer.provide(transport), Layer.provide(connection)))
          )
          expect(failure).toMatchObject({ outcomeUnknown: true, retryable: false })
          expect(server.requests).toHaveLength(i)
        }
      }).pipe(Effect.provide(FetchHttpClient.layer))
    )
  } finally {
    await server.close()
  }
})

it("declares all connector reads, verified events, and writes as irreversible while preserving write effects", () => {
  const bindings = toBindings(operations.map((op) => ({ id: op.service, provider: op.service })))
  expect(bindings).toHaveLength(operations.length)
  for (const [index, op] of operations.entries()) {
    const binding = bindings[index]!
    const resource = `connector:${op.service}`
    expect(binding.flow.effects.tier, op.service).toBe("irreversible")
    expect(binding.flow.effects.reads, op.service).toEqual([resource])
    expect(binding.flow.effects.writes, op.service).toEqual(op.kind === "write" ? [resource] : [])
    expect(binding.flow.capabilities, op.service).toEqual([`${resource}:${op.kind}`])
    expect(typeof binding.publicError, op.service).toBe("function")
  }
})

it("never caches external reads or verified events across runs, accounts, or denied callers under a complete cache environment", async () => {
  const readIndex = operations.findIndex((op) => op.service === "quickbooks-online")
  const eventIndex = operations.findIndex((op) => op.service === "calendly")
  expect(readIndex).toBeGreaterThanOrEqual(0)
  expect(eventIndex).toBeGreaterThanOrEqual(0)

  const readSample = examples[readIndex]!
  const eventSample = examples[eventIndex]!
  const readReplyWithBalance = (balance: number): Reply => ({
    status: 200,
    headers: { "content-type": "application/json;charset=UTF-8" },
    body: {
      Invoice: {
        Id: "17",
        SyncToken: String(balance),
        DocNumber: "1008",
        CurrencyRef: { value: "USD", name: "United States Dollar" },
        TotalAmt: 120,
        Balance: balance
      }
    }
  })
  const eventReplyFor = (type: "invitee.created" | "invitee.canceled", id: string, rescheduled: boolean): Reply => ({
    status: 200,
    headers: { "content-type": "application/json" },
    body: {
      event: type,
      payload: {
        uri: `https://api.calendly.com/scheduled_events/${id}/invitees/${id}`,
        event: `https://api.calendly.com/scheduled_events/${id}`,
        rescheduled
      }
    }
  })

  for (
    const scenario of [
      {
        index: readIndex,
        service: "quickbooks-online",
        input: readSample.input,
        replies: [readSample.reply, readReplyWithBalance(0), readReplyWithBalance(5)],
        expected: [
          readSample.expected,
          { ...readSample.expected, balance: 0 },
          { ...readSample.expected, balance: 5 }
        ]
      },
      {
        index: eventIndex,
        service: "calendly",
        input: eventSample.input,
        replies: [
          eventSample.reply,
          eventReplyFor("invitee.created", "SECOND", false),
          eventReplyFor("invitee.canceled", "THIRD", false)
        ],
        expected: [
          eventSample.expected,
          {
            type: "invitee.created",
            inviteeUri: "https://api.calendly.com/scheduled_events/SECOND/invitees/SECOND",
            eventUri: "https://api.calendly.com/scheduled_events/SECOND",
            rescheduled: false
          },
          {
            type: "invitee.canceled",
            inviteeUri: "https://api.calendly.com/scheduled_events/THIRD/invitees/THIRD",
            eventUri: "https://api.calendly.com/scheduled_events/THIRD",
            rescheduled: false
          }
        ]
      }
    ]
  ) {
    const mock = mockHost({ script: { [scenario.service]: scenario.replies } })
    const entry = workflows[scenario.index]!
    const admissions: Array<{ readonly principal: string; readonly connection: string }> = []
    let activePrincipal = "alice"
    let allowPrincipal = true

    const connections = Layer.succeed(Connections, {
      get principal() {
        return activePrincipal
      },
      connection: (id: string) =>
        Effect.succeed({
          id,
          provider: scenario.service,
          label: id,
          credential: { id, name: id },
          scopes: [],
          personal: false,
          containers: ["*"]
        }),
      authorize: (principal, connection) =>
        Effect.sync(() => {
          admissions.push({ principal, connection: connection.id })
          return allowPrincipal
        }),
      resolve: () => Effect.fail(new Failure("denied"))
    })

    const cacheEnv = Action.layerCacheEnvironment({ layers: ["test-host"], capabilities: {} })
    const live = entry.registration.pipe(
      Layer.provideMerge(Action.layerImplementations),
      Layer.provideMerge(Layer.mergeAll(
        FlowEngine.layerMemory,
        cacheEnv,
        layer.pipe(Layer.provide(mock.layer)),
        NodeCrypto.layer,
        connections
      ))
    )

    const [bindingA] = toBindings([{ id: `acct-a-${scenario.service}`, provider: scenario.service }])
    const [bindingB] = toBindings([{ id: `acct-b-${scenario.service}`, provider: scenario.service }])
    const args = Schema.decodeUnknownSync(bindingA!.flow.input)({ input: scenario.input })
    const sharedCall = { identity: { session: "shared-session", frame: 0, cell: "cell-0", ordinal: 0 } }

    type RunResult =
      | { readonly ok: true; readonly value: unknown }
      | { readonly ok: false; readonly error: unknown; readonly publicError: string | undefined }

    const outcomes = await Effect.runPromise(
      Effect.gen(function*() {
        const engine = yield* FlowRuntime.FlowRuntime
        const host = yield* Connections
        const scope = yield* Effect.scope
        const outer = Flow.make(`test/outer/${scenario.service}`, {
          payload: {},
          success: Schema.Unknown,
          error: Schema.Unknown,
          body: () => entry.action.call({ connection: scenario.service, input: {} })
        })
        const plans: Array<{
          readonly principal: string
          readonly allow: boolean
          readonly binding: typeof bindingA
        }> = [
          { principal: "alice", allow: true, binding: bindingA },
          { principal: "mallory", allow: false, binding: bindingA },
          { principal: "bob", allow: true, binding: bindingB },
          { principal: "alice", allow: true, binding: bindingA }
        ]
        const settled = plans.map(() => Deferred.makeUnsafe<RunResult>())
        let slot = 0
        yield* engine.register(outer, () => {
          const current = slot++
          const plan = plans[current]!
          activePrincipal = plan.principal
          allowPrincipal = plan.allow
          return Action.make({
            name: `harness/cell-call/${plan.binding!.flow.name}`,
            idempotencyKey: `equal-identity-${scenario.service}`,
            tier: plan.binding!.flow.effects.tier,
            success: Schema.Unknown,
            error: Schema.Unknown,
            execute: Effect.result(
              plan.binding!.handler(args, sharedCall).pipe(
                Effect.provideService(Connections, host),
                Effect.provideService(FlowRuntime.FlowRuntime, engine)
              )
            ).pipe(
              Effect.map((outcome): RunResult =>
                outcome._tag === "Success"
                  ? { ok: true, value: outcome.success }
                  : { ok: false, error: outcome.failure, publicError: plan.binding!.publicError(outcome.failure) }
              )
            )
          }).pipe(
            Effect.tap((result) => Deferred.succeed(settled[current]!, result as RunResult)),
            Effect.provide(cacheEnv)
          )
        }).pipe(Scope.provide(scope))

        const results: Array<RunResult> = []
        for (let i = 0; i < plans.length; i++) {
          yield* engine.execute(outer, { executionId: `run-${i}`, payload: {}, discard: true })
          results.push(yield* Deferred.await(settled[i]!))
        }
        return { results, calls: yield* mock.calls }
      }).pipe(Effect.provide(live), Effect.scoped)
    )

    expect(outcomes.results[0], scenario.service).toEqual({ ok: true, value: scenario.expected[0] })
    expect(outcomes.results[1], scenario.service).toMatchObject({
      ok: false,
      error: { reason: "denied", outcomeUnknown: false, retryable: false },
      publicError: "denied (outcomeUnknown=false; retryable=false)."
    })
    expect(outcomes.results[2], scenario.service).toEqual({ ok: true, value: scenario.expected[1] })
    expect(outcomes.results[3], scenario.service).toEqual({ ok: true, value: scenario.expected[2] })
    expect(admissions.map((a) => `${a.principal}:${a.connection}`)).toEqual([
      `alice:acct-a-${scenario.service}`,
      `mallory:acct-a-${scenario.service}`,
      `bob:acct-b-${scenario.service}`,
      `alice:acct-a-${scenario.service}`
    ])
    expect(outcomes.calls).toHaveLength(3)
  }
})

it("sanitizes failed write and event errors through publicError to preserve outcomeUnknown without leaking private data", async () => {
  const writeIndex = operations.findIndex((op) => op.service === "wordpress")
  const writeSample = examples[writeIndex]!
  const writeWorkflow = workflows[writeIndex]!
  const [writeBinding] = toBindings([{ id: "wordpress", provider: "wordpress" }])
  const [readBinding] = toBindings([{ id: "quickbooks-online", provider: "quickbooks-online" }])
  const [eventBinding] = toBindings([{ id: "calendly", provider: "calendly" }])
  const args = Schema.decodeUnknownSync(writeBinding!.flow.input)({ input: writeSample.input })

  const server = await startFixture((_, response) => {
    switch (server.requests.length) {
      case 1:
        response.writeHead(502, { "x-secret": "top-secret-header" })
        response.end("Authorization: Bearer sk_live_private_body")
        break
      case 2:
        response.destroy()
        break
      case 3:
        response.writeHead(200, { "content-type": "application/json" })
        response.end("{")
        break
      case 4:
        response.writeHead(403, { "content-type": "text/plain" })
        response.end("private-admin-refusal")
        break
      default:
        response.writeHead(429, { "retry-after": "3", "content-type": "text/plain" })
        response.end("private-rate-limit-detail")
        break
    }
  })

  try {
    await Effect.runPromise(
      Effect.gen(function*() {
        const client = yield* HttpClient.HttpClient
        const connections = Layer.succeed(Connections, {
          ...grant,
          resolve: () =>
            Effect.succeed({
              client,
              baseUrl: server.origin,
              approve: () => Effect.succeed(true)
            })
        })
        const live = writeWorkflow.registration.pipe(
          Layer.provideMerge(Action.layerImplementations),
          Layer.provideMerge(Layer.mergeAll(
            FlowEngine.layerMemory,
            layer.pipe(Layer.provide(transport), Layer.provide(connections)),
            NodeCrypto.layer,
            connections
          ))
        )

        yield* Effect.gen(function*() {
          // Cases 1-3: ambiguous write outcomes (502, dropped socket, malformed 200 body)
          for (
            const [ordinal, expectedReason] of ([[1, "unavailable"], [2, "unavailable"], [3, "invalid-reply"]] as const)
          ) {
            const failure = yield* Effect.flip(
              writeBinding!.handler(args, { identity: { session: "write-errors", ordinal } })
            )
            expect(failure).toMatchObject({ reason: expectedReason, outcomeUnknown: true, retryable: false })
            const rendered = writeBinding!.publicError(failure)
            expect(rendered).toBeDefined()
            expect(rendered).toContain(expectedReason)
            expect(rendered).toContain("outcomeUnknown=true")
            expect(rendered).toContain("retryable=false")
            expect(rendered).toContain("do not retry blindly")
            expect(rendered).not.toContain("sk_live_private_body")
            expect(rendered).not.toContain("top-secret-header")
            expect(rendered).not.toContain("Bearer")
          }

          // Case 4: definite 403 refusal
          const denied = yield* Effect.flip(
            writeBinding!.handler(args, { identity: { session: "write-errors", ordinal: 4 } })
          )
          expect(denied).toMatchObject({ reason: "denied", outcomeUnknown: false, retryable: false })
          const deniedPublic = writeBinding!.publicError(denied)
          expect(deniedPublic).toBe("denied (outcomeUnknown=false; retryable=false).")
          expect(deniedPublic).not.toContain("private-admin-refusal")

          // Case 5: definite 429 rate-limit with Retry-After
          const throttled = yield* Effect.flip(
            writeBinding!.handler(args, { identity: { session: "write-errors", ordinal: 5 } })
          )
          expect(throttled).toMatchObject({
            reason: "rate-limited",
            outcomeUnknown: false,
            retryable: true,
            retryAfterMillis: 3000
          })
          const throttledPublic = writeBinding!.publicError(throttled)
          expect(throttledPublic).toBe("rate-limited (outcomeUnknown=false; retryable=true; retryAfterMillis=3000).")
          expect(throttledPublic).not.toContain("private-rate-limit-detail")

          // Case 6: invalid input rejected before contacting provider
          const invalid = yield* Effect.flip(
            writeBinding!.handler({ input: {} }, { identity: { session: "write-errors", ordinal: 6 } })
          )
          expect(invalid).toMatchObject({ reason: "invalid-input", outcomeUnknown: false, retryable: false })
          expect(writeBinding!.publicError(invalid)).toBe("invalid-input (outcomeUnknown=false; retryable=false).")
          expect(server.requests).toHaveLength(5)
        }).pipe(Effect.provide(live), Effect.scoped)
      }).pipe(Effect.provide(FetchHttpClient.layer))
    )
  } finally {
    await server.close()
  }

  // Hostile / untrusted / conflicting shapes never leak private data and never mark unknown outcomes retryable.
  const rawSecret = new Error("Bearer sk_live_secret https://private.internal/admin")
  expect(readBinding!.publicError(rawSecret)).toBeUndefined()
  const writeFallback = writeBinding!.publicError(rawSecret)
  expect(writeFallback).toContain("outcomeUnknown=true")
  expect(writeFallback).toContain("retryable=false")
  expect(writeFallback).toContain("do not retry blindly")
  expect(writeFallback).not.toContain("sk_live_secret")
  expect(writeFallback).not.toContain("private.internal")

  const unallowlisted = { reason: "sk_live_secret", outcomeUnknown: true, retryable: false }
  expect(readBinding!.publicError(unallowlisted)).toBeUndefined()
  expect(writeBinding!.publicError(unallowlisted)).not.toContain("sk_live_secret")

  const contradictory = {
    reason: "unavailable",
    outcomeUnknown: true,
    retryable: true,
    message: "sk_live_secret",
    body: "private-payload"
  }
  const eventRendered = eventBinding!.publicError(contradictory)
  expect(eventRendered).toContain("unavailable")
  expect(eventRendered).toContain("outcomeUnknown=true")
  expect(eventRendered).toContain("retryable=false")
  expect(eventRendered).toContain("do not retry blindly")
  expect(eventRendered).not.toContain("sk_live_secret")
  expect(eventRendered).not.toContain("private-payload")

  expect(readBinding!.publicError({ reason: "unavailable", outcomeUnknown: false, retryable: true })).toBe(
    "unavailable (outcomeUnknown=false; retryable=true)."
  )
})

it("rejects duplicate registrations before calling the host, even when repeated three times", async () => {
  const op = operations[0]!
  const mock = mockHost()
  const failure = await Effect.runPromise(
    run(op.service, examples[0]!.input).pipe(
      Effect.flip,
      Effect.provide(layerFrom([op, op, op]).pipe(Layer.provide(mock.layer)))
    )
  )
  expect(failure.reason).toBe("unknown-service")
  expect(await Effect.runPromise(mock.calls)).toHaveLength(0)
})

it("compares binary request bodies by contents", async () => {
  const service = operations[0]!.service
  const sample = examples[0]!
  const request = { ...sample.request, body: new Uint8Array([1, 2]) }
  const mock = mockHost({ examples: [{ ...sample, request }] })
  await Effect.runPromise(
    Effect.gen(function*() {
      const host = yield* Host
      const send = (body: unknown) => host.exchange(service, { ...request, body }, service)
      expect(yield* send(new Uint8Array([1, 2]))).toStrictEqual(sample.reply)
      for (const body of [new Uint8Array([1, 3]), new Uint8Array([1]), [1, 2]]) {
        expect((yield* Effect.flip(send(body))).reason).toBe("unscripted")
      }
    }).pipe(Effect.provide(mock.layer))
  )
})

it("distinguishes rejected writes from rate limits and malformed provider status", async () => {
  const service = "wordpress"
  const input = { title: "Draft", content: "Text" }
  const rejected = await attempt(service, input, { status: 422, body: null })
  expect(rejected).toMatchObject({ reason: "rejected", retryable: false, outcomeUnknown: false })
  for (const headers of [undefined, { "retry-after": "later" }]) {
    const failure = await attempt(service, input, { status: 429, body: null, ...(headers ? { headers } : {}) })
    expect(failure).toMatchObject({ reason: "rate-limited", retryable: true })
    expect(failure.retryAfterMillis).toBeUndefined()
  }
  const bad: Reply = {
    get status(): number {
      throw new Error("unreadable status")
    },
    body: null
  }
  expect(await attempt(service, input, bad)).toMatchObject({
    reason: "invalid-reply",
    retryable: false,
    outcomeUnknown: true
  })
})

it("denies authorization errors before resolving credentials", async () => {
  const accounts = Layer.succeed(Connections, {
    ...grant,
    authorize: () => Effect.fail(new IntegrationError("invalid-config", "policy unavailable")),
    resolve: () => Effect.die("must not resolve credentials")
  })
  const failure = await Effect.runPromise(
    run("stripe", { chargeId: "ch_1" }).pipe(
      Effect.flip,
      Effect.provide(layer.pipe(Layer.provide(transport), Layer.provide(accounts)))
    )
  )
  expect(failure.reason).toBe("denied")
})

it("refuses unknown services and invalid response budgets before HTTP dispatch", async () => {
  const server = await startFixture((_, response) => {
    response.end("{}")
  })
  try {
    await Effect.runPromise(
      Effect.gen(function*() {
        const client = yield* HttpClient.HttpClient
        const exchange = (
          service: string,
          path: string,
          budget: { maxBytes?: number; timeoutMillis?: number } = {}
        ) => {
          const accounts = Layer.succeed(Connections, {
            ...grant,
            resolve: () => Effect.succeed({ client, baseUrl: server.origin, ...budget })
          })
          return Effect.flatMap(Host, (host) => host.exchange(service, { method: "GET", path }, service)).pipe(
            Effect.flip,
            Effect.provide(transport.pipe(Layer.provide(accounts)))
          )
        }
        expect((yield* exchange("missing", "/charges")).reason).toBe("unknown-service")
        expect((yield* exchange("stripe", "relative")).reason).toBe("invalid-input")
        expect((yield* exchange("stripe", "/charges", { maxBytes: 0 })).reason).toBe("denied")
        expect((yield* exchange("stripe", "/charges", { timeoutMillis: -1 })).reason).toBe("denied")
      }).pipe(Effect.provide(FetchHttpClient.layer))
    )
    expect(server.requests).toHaveLength(0)
  } finally {
    await server.close()
  }
})

it("never falls back to a matching example after the scripted response has been consumed", async () => {
  const service = operations[0]!.service
  const sample = examples[0]!
  const mock = mockHost({ script: { [service]: [sample.reply] } })
  await Effect.runPromise(
    Effect.gen(function*() {
      const host = yield* Host
      const send = host.exchange(service, sample.request, service)
      expect(yield* send).toStrictEqual(sample.reply)
      expect((yield* Effect.flip(send)).reason).toBe("unscripted")
    }).pipe(Effect.provide(mock.layer))
  )
})

it("keeps a write outcome unknown when its successful response cannot be journaled as JSON", async () => {
  const index = workflows.findIndex((op) => op.service === "airtable")
  const entry = workflows[index]!
  const binding = entry.binding("airtable")
  const input = examples[index]!.input
  const args = Schema.decodeUnknownSync(binding.flow.input)({ input })
  const body = { id: input.recordId, fields: { count: 1n } }
  const mock = mockHost({ script: { airtable: [{ status: 200, body }] } })
  const live = entry.registration.pipe(
    Layer.provideMerge(Action.layerImplementations),
    Layer.provideMerge(Layer.mergeAll(
      FlowEngine.layerMemory,
      layer.pipe(Layer.provide(mock.layer)),
      NodeCrypto.layer,
      Layer.succeed(Connections, { ...grant, resolve: () => Effect.fail(new Failure("denied")) })
    ))
  )
  await Effect.runPromise(
    Effect.gen(function*() {
      const call = { identity: { session: "bad-json", ordinal: 1 } }
      const failure = yield* Effect.flip(binding.handler(args, call))
      expect(failure).toMatchObject({ reason: "invalid-reply", outcomeUnknown: true, retryable: false })
      expect(yield* Effect.flip(binding.handler(args, call))).toEqual(failure)
      expect(yield* mock.calls).toHaveLength(1)
    }).pipe(Effect.provide(live), Effect.scoped)
  )
})

it("does not expose unstructured errors on reads", () => {
  const read = workflows.find((op) => op.service === "stripe")!.binding("stripe")
  expect(read.publicError("private provider message")).toBeUndefined()
})
