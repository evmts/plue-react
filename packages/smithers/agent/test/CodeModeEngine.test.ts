import * as Cell from "@smthrs/harness/Cell"
import * as Sandbox from "@smthrs/harness/Sandbox"
import { Effect } from "effect"
import { expect, it } from "vitest"
import * as Agent from "../src/Agent.ts"

it.each(
  [
    ["zembed", Agent.layerDefaults, "settled"],
    ["quickjs", Agent.layerDefaultsQuickJS, "rejected"]
  ] as const
)("selects the %s engine for agent defaults", async (_, layer, expected) => {
  // Explicit resource management is supported only by zembed in these pinned builds.
  const frame = await Effect.gen(function*() {
    const sandbox = yield* Sandbox.Sandbox
    const realm = yield* sandbox.openRealm!({ flows: {} })
    return yield* realm.evaluate({
      frame: 0,
      cell: Cell.source("function f() { using resource = null; } f(); ctx.done(42)"),
      call: () => Effect.die("unexpected flow")
    })
  }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise)
  expect(frame.outcome._tag).toBe(expected)
})
