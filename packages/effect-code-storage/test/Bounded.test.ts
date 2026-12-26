import { Effect, Exit, Stream } from "effect"
import { expect, test } from "vitest"
import { readAtMost, readPackets } from "../src/internal/bounded.ts"

test.each([NaN, Infinity, -Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
  "invalid cap %s never pulls either reader",
  async (cap) => {
    let pulls = 0
    const stream = Stream.fromEffect(Effect.sync(() => {
      pulls++
      return new Uint8Array([0])
    }))
    for (const read of [Effect.asVoid(readAtMost(stream, cap)), Effect.asVoid(readPackets(stream, cap, () => true))]) {
      expect(Exit.isFailure(await Effect.runPromiseExit(read))).toBe(true)
    }
    expect(pulls).toBe(0)
  }
)

test("zero and exact caps preserve bounded bytes", async () => {
  expect(await Effect.runPromise(readAtMost(Stream.make(new Uint8Array([1])), 0))).toEqual({
    bytes: new Uint8Array(),
    truncated: true
  })
  expect(await Effect.runPromise(readAtMost(Stream.make(new Uint8Array([1])), 1))).toEqual({
    bytes: new Uint8Array([1]),
    truncated: false
  })
})

test("a zero packet budget stops before the first pull", async () => {
  const stream = Stream.fromEffect(Effect.die(new Error("unexpected pull")))
  expect(await Effect.runPromise(readPackets(stream, 0, () => true))).toEqual({ truncated: true, invalid: false })
})

test("only an unanswered reader is truncated at the final permitted byte", async () => {
  const bytes = new TextEncoder().encode("0005a0000")
  for (const more of [true, false]) {
    const seen: Array<string | null> = []
    const result = await Effect.runPromise(readPackets(
      Stream.make(new Uint8Array(), bytes.slice(0, 2), bytes.slice(2)).pipe(Stream.concat(Stream.fail("extra pull"))),
      bytes.length,
      (payload) => {
        seen.push(payload === null ? null : new TextDecoder().decode(payload))
        return payload !== null || more
      }
    ))
    expect(seen).toEqual(["a", null])
    expect(result).toEqual({ truncated: more, invalid: false })
  }
})

test("a cap inside a later chunk keeps the prefix and stops pulling", async () => {
  const stream = Stream.make(new Uint8Array([1, 2]), new Uint8Array([3, 4])).pipe(
    Stream.concat(Stream.fail("extra pull"))
  )
  expect(await Effect.runPromise(readAtMost(stream, 3))).toEqual({
    bytes: new Uint8Array([1, 2, 3]),
    truncated: true
  })
})
