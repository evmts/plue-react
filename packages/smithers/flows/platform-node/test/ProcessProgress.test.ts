import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import * as Ref from "effect/Ref"
import * as Stream from "effect/Stream"
import { expect, it } from "vitest"
import { ProcessProgress } from "../src/index.ts"
import { killProcess } from "../src/internal/ProgressHost.ts"

it("tolerates a disappeared process and refuses nonpositive process IDs", () => {
  expect(() => killProcess(0)).not.toThrow()
  expect(() => killProcess(2_147_483_647)).not.toThrow()
})

it.skipIf(process.platform === "win32")(
  "records output and reports a stall without terminating the child",
  async () => {
    const { minutes, table } = ProcessProgress.defaultStall()
    expect(minutes).toBe(10)
    await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const spawner = yield* ChildProcessSpawner
        const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [
          "-e",
          "process.stdout.write('ready'); setTimeout(() => {}, 60000)"
        ]))
        const watch = yield* ProcessProgress.watchFor(0.005, table)
        yield* Ref.set(watch.touched, 0)
        yield* Stream.runHead(ProcessProgress.touching(handle.stdout, watch))
        expect(yield* Ref.get(watch.touched)).toBeGreaterThan(0)
        expect(yield* ProcessProgress.exitOrStall(handle, watch)).toBe("stalled")
        expect(yield* Ref.get(watch.stalled)).toBe(true)
        expect(yield* handle.isRunning).toBe(true)
      })).pipe(Effect.provide(NodeServices.layer))
    )
  }
)

it("waits for exit even past the silence limit when process readings are unavailable", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const spawner = yield* ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [
        "-e",
        "setTimeout(() => process.exit(17), 650)"
      ]))
      const watch = yield* ProcessProgress.watchFor(0.002, {
        read: Effect.succeed(undefined),
        stop: ProcessProgress.tableFor().stop
      })
      expect(yield* ProcessProgress.exitOrStall(handle, watch)).toBe(17)
      expect(yield* Ref.get(watch.stalled)).toBe(false)
    })).pipe(Effect.provide(NodeServices.layer))
  )
})
