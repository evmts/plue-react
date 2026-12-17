import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import * as Stream from "effect/Stream"
import { expect, it } from "vitest"
import { ProcessProgress } from "../src/index.ts"
import { killProcess } from "../src/internal/ProgressHost.ts"

it("tolerates a disappeared process and refuses nonpositive process IDs", () => {
  expect(() => killProcess(0)).not.toThrow()
  expect(() => killProcess(2_147_483_647)).not.toThrow()
})

it("records output and reports a stall without terminating processes", async () => {
  let stopped = false
  await Effect.runPromise(
    Effect.gen(function*() {
      const watch = yield* ProcessProgress.watchFor(0.002, {
        read: Effect.succeed([{ pid: 7, parent: 1, cpuMs: 0 }]),
        stop: () =>
          Effect.sync(() => {
            stopped = true
          })
      })
      yield* Ref.set(watch.touched, 0)
      yield* Stream.runDrain(ProcessProgress.touching(Stream.make(new Uint8Array([65])), watch))
      expect(yield* Ref.get(watch.touched)).toBeGreaterThan(0)
      yield* ProcessProgress.untilStalled(7, watch.limitMs, watch)
      expect(stopped).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer))
  )
})
