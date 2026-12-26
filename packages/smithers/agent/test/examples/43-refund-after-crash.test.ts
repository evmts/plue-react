import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll } from "vitest"
import { main } from "../../examples/43-refund-after-crash.ts"

const directory = mkdtempSync(join(tmpdir(), "flows-examples-"))

afterAll(() => rmSync(directory, { recursive: true, force: true }))

// `it.live`: the workers are real processes, and the retry waits on the wall clock.
it.live(
  "adopts the refund a killed worker already made and never asks the agent twice",
  () =>
    Effect.gen(function*() {
      const summary = yield* main(
        join(directory, "refunds.sqlite"),
        ["--import", import.meta.resolve("vibelang/register")]
      )
      const first = { id: "refund-1", orderId: "order-1001", amountCents: 4_200, reason: "damaged" }
      const second = { id: "refund-2", orderId: "order-1002", amountCents: 4_200, reason: "late" }

      // The first worker died with the refund made and no outcome of its own.
      expect(summary.killed).toMatchObject({ exitCode: null, agentCalls: 1, refund: undefined })
      // Its replacement settled the same run without a second model call.
      expect(summary.resumed).toMatchObject({ exitCode: 0, agentCalls: 0, refund: first })
      // An equal amount on another ticket is another refund, not a duplicate.
      expect(summary.secondTicket).toMatchObject({ exitCode: 0, agentCalls: 1, refund: second })
      expect(summary.refunds).toEqual([first, second])
      // One write per ticket. The 503 was retried as a lookup, never read as "not made".
      expect(summary.requests).toEqual([
        "GET 404",
        "POST recorded, no answer",
        "GET 503",
        "GET 200",
        "GET 404",
        "POST 201"
      ])
    }),
  120_000
)
