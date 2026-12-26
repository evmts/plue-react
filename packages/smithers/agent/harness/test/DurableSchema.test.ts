import { Schema } from "effect"
import { expect, expectTypeOf, it } from "vitest"
import type { DurableSchema } from "../src/EngineLike.ts"

it("accepts only schemas that record and replay without services", () => {
  type NeedsEncoder = Schema.Codec<string, string, never, "writer">
  type NeedsDecoder = Schema.Codec<string, string, "reader", never>
  expectTypeOf<NeedsEncoder>().not.toExtend<DurableSchema<string>>()
  expectTypeOf<NeedsDecoder>().not.toExtend<DurableSchema<string>>()
  const durable = Schema.String satisfies DurableSchema<string>
  const stored = Schema.encodeSync(durable)("recorded")
  expect(Schema.decodeUnknownSync(durable)(stored)).toBe("recorded")
})
