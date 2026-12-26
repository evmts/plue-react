/**
 * The strongest change that keeps today's design: a `Fuzz.Execution` that samples a few exact preemption points instead
 * of a length for every slice. It plugs into the unchanged `Fuzz.run`, but still can't say when it has tried them all.
 */
import * as Effect from "effect/Effect"
import type { Fuzz } from "../../../packages/fuzz/src/index.ts"
import * as World from "./World.ts"

export const execution = (options: {
  /** Preemptions to sample per execution. */
  readonly preemptions: number
  /** Points to sample from, normally the count an execution without preemptions reaches. */
  readonly horizon: number
}): Fuzz.Execution => ({
  name: "point-sampling",
  run: (self, tape) =>
    Effect.withFiber((fiber) => {
      const points = new Set<number>()
      for (let index = 0; index < options.preemptions; index++) {
        const word = tape.next()
        // Word 0 means no preemption, so the shrinker's zeroing removes one.
        if (word !== 0) points.add(Math.floor(word / 0x100000000 * options.horizon))
      }
      const result = World.execute(self as World.Program, fiber.context, {
        schedule: [...points].sort((a, b) => a - b),
        limits: World.defaultLimits
      })
      if (!result.released) return Effect.die(new Error("a fiber or finalizer did not finish"))
      return Effect.succeed(
        result.ending === "Completed"
          ? { _tag: "Completed", exit: result.exit! }
          : { _tag: result.ending }
      ) as Effect.Effect<Fuzz.ExecutionResult>
    })
})
