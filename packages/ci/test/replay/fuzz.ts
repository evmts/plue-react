import * as Arbitrary from "effect/Arbitrary"
import * as Effect from "effect/Effect"
import { expect } from "vitest"

/** Require a real run and preserve Effect's seed, shrunk input and replay coordinates on failure. */
export const check = async <A>(input: Arbitrary.Arbitrary<A>, seed: number, property: (value: A) => void) => {
  const runs = Number(process.env.EFFECT_FUZZ_EXECUTIONS ?? (process.env.EFFECT_FUZZ ? 1000 : 250))
  if (!Number.isSafeInteger(runs) || runs < 1) {
    throw new Error("EFFECT_FUZZ_EXECUTIONS must be a positive integer")
  }
  const result = await Effect.runPromise(
    Arbitrary.checkEffect(input, (value) =>
      Effect.try(() => {
        property(value)
        return true
      }), { runs, seed: Number(process.env.EFFECT_FUZZ_SEED ?? seed) })
  )
  if (result._tag !== "Passed") expect.fail(Arbitrary.formatCheckFailure(result))
  expect(result.runs).toBe(runs)
}
