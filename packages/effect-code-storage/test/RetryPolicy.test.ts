import { RetryPolicy } from "@smthrs/flow"
import { Effect, Layer, Redacted } from "effect"
import { beforeAll, expect, test } from "vitest"
import { CodeStorage } from "../src/index.ts"
import { codeStorage, httpClient, keyPair, ORG } from "./fixtures.ts"

let pem: string
let publicKey: CryptoKey

beforeAll(async () => {
  ;({ pem, publicKey } = await keyPair())
})

test("Retry-After raises backoff within the policy maximum and remaining expiration", async () => {
  const service = codeStorage(publicKey)
  const layer = CodeStorage.CodeStorage.layer({ org: ORG, key: Redacted.make(pem) }).pipe(
    Layer.provide(httpClient(service.fetch))
  )
  const policy = RetryPolicy.make({ initialMs: 2_000, factor: 2, maxMs: 30_000, expirationMs: 120_000 })
  for (
    const [seconds, elapsedMs, delayMs] of [
      [undefined, 0, 2_000],
      ["0", 0, 2_000],
      ["1", 0, 2_000],
      ["7", 0, 7_000],
      ["90", 0, 30_000],
      ["7", 117_000, 3_000]
    ] as const
  ) {
    service.faults.push(Response.json({ code: "rate_limited" }, {
      status: 429,
      headers: seconds === undefined ? {} : { "retry-after": seconds }
    }))
    const error = await Effect.runPromise(
      CodeStorage.CodeStorage.use((client) => client.listFiles("r")).pipe(Effect.flip, Effect.provide(layer))
    )
    expect(error.retryAfterMillis).toBe(seconds === undefined ? undefined : Number(seconds) * 1000)
    expect(RetryPolicy.decide(policy, { attempt: 1, error, elapsedMs })).toEqual({ _tag: "RetryAfter", delayMs })
  }
})
