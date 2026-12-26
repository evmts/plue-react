/**
 * What an operator's cancel leaves behind, wherever the run was when it came.
 *
 * `CancellationSettlement.bench.ts` times the same trials; this keeps their
 * checks in the ordinary suite, with no wall-clock threshold. The points share
 * one host, so each also cancels a run on a host that cancelled one before.
 * A terminal event journaled twice is counted there and allowed here
 * (`Trial.repeated`).
 */
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import * as CancellationHost from "./fixtures/cancellation-host.ts"

const root = mkdtempSync(join(tmpdir(), "agent-cancellation-"))
const scope = Effect.runSync(Scope.make())
let host: CancellationHost.Host

beforeAll(async () => {
  host = await Effect.runPromise(Scope.provide(CancellationHost.make(root), scope))
})

afterAll(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void))
  rmSync(root, { recursive: true, force: true })
})

describe("a run cancelled through Control.cancel", () => {
  it.each(CancellationHost.points)(
    "settles, finalizes its work, orphans nothing and leaves the host usable: %s",
    async (point) => {
      const trial = await Effect.runPromise(CancellationHost.trial(host, point))
      expect(trial.faults).toEqual([])
    }
  )
})
