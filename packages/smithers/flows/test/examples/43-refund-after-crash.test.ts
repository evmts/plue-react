import { afterAll, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { main } from "../../examples/43-refund-after-crash.ts"

const directory = mkdtempSync(join(tmpdir(), "flows-examples-"))

afterAll(() => rmSync(directory, { recursive: true, force: true }))

const recoveries = { "after-write": ["GET 200"], "before-write": ["GET 200", "POST 201"] } as const

for (const crash of ["after-write", "before-write"] as const) {
  it.live(`refunds each ticket once when the worker dies ${crash}`, () =>
    Effect.gen(function*() {
      expect(yield* main(join(directory, `${crash}.sqlite`), crash)).toEqual({
        firstWorker: "SIGKILL",
        settled: ["refund-1", "refund-2"],
        refunds: 2,
        requests: ["GET 200", "POST unanswered", "GET 503", ...recoveries[crash], "GET 200", "POST 201"]
      })
    }), 130_000)
}
