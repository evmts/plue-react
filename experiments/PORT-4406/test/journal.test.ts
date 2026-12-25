import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { Journal, type JournalEvent } from "../../../packages/smithers/flows/journal/src/index.ts"
import * as setup from "../bench/setup.ts"
import * as PackedHistory from "../src/PackedHistory.ts"
import { type Open, script, type Upkeep } from "./differential.ts"

const first = Number(process.env["FIRST_SEED"] ?? 1)
const seeds = Array.from({ length: Number(process.env["SEEDS"] ?? 6) }, (_, seed) => first + seed)
const calls = 400

const today = (seed: number) =>
  script({ seed, calls, open: setup.current as Open, upkeep: Effect.succeed<Upkeep>(() => Effect.void) })

const packing = Effect.gen(function*() {
  const history = yield* PackedHistory.PackedHistory
  const journal = yield* Journal.Journal
  const upkeep: Upkeep = (kind, runId) =>
    kind === "pack"
      ? history.pack({ idleBefore: setup.always, rowsPerSegment: 32 })
      // As a resumed run does before it replays.
      : Effect.andThen(history.thaw(runId), journal.recall!(runId as JournalEvent.RunId))
  return upkeep
})

describe("the packed journal", () => {
  it.each(seeds)(
    "answers as the current package does while runs are packed, thawed and reopened, seed %i",
    async (seed) => {
      const wanted = await today(seed)
      expect(await script({ seed, calls, open: setup.packed as Open, upkeep: packing })).toEqual(wanted)
      expect(wanted.filter((line) => line.startsWith("entries")).length).toBeGreaterThan(calls / 10)
    }
  )

  // Found by the comparison above. After a resend that matches by identity alone, the current package remembers the
  // resent content instead of the stored one, and refuses the stored event until it restarts.
  it("differs in one known way: an exact resend is a duplicate, not a conflict", async () => {
    const event = { runId: "run", sourceId: "engine", sourceSeq: 5, eventType: "note", payload: { n: 1 }, meta: {} }
    const resend = Effect.gen(function*() {
      const journal = yield* Journal.Journal
      const receipt = yield* journal.emitLossy(event as unknown as JournalEvent.Input)
      return receipt._tag
    }).pipe(Effect.catch(({ code }) => Effect.succeed(code)))
    const byIdentity = Effect.gen(function*() {
      const journal = yield* Journal.Journal
      yield* journal.emitDurableUnfenced(event as unknown as JournalEvent.Input)
      const changed = { ...event, payload: { n: 2 }, dedupe: "identity" }
      yield* journal.emitDurableUnfenced(changed as unknown as JournalEvent.Input)
    })
    const filename = join(setup.freshDirectory(), "journal.db")
    const on = <A>(open: typeof setup.current, body: Effect.Effect<A, unknown, any>) =>
      setup.run(body.pipe(Effect.provide(open(filename)), Effect.scoped) as Effect.Effect<A>)
    expect(await on(setup.current, Effect.andThen(byIdentity, resend))).toBe("idempotency_conflict")
    expect(await on(setup.current, resend)).toBe("Duplicate")
    const packed = Effect.flatMap(PackedHistory.PackedHistory, (history) => history.pack({ idleBefore: setup.always }))
    expect(await on(setup.packed as typeof setup.current, Effect.andThen(packed, resend))).toBe("Duplicate")
  })

  // The same comparison has to fail when history is lost, or passing it would mean nothing.
  it("tells today's compaction apart", async () => {
    const compacting = Effect.context<any>().pipe(
      Effect.map((services): Upkeep => (kind) =>
        kind === "pack" ? Effect.exit(Effect.provideContext(setup.compactAll, services)) : Effect.void
      )
    )
    expect(await script({ seed: 1, calls, open: setup.current as Open, upkeep: compacting })).not.toEqual(
      await today(1)
    )
  })

  it("tells a write that skips the thaw apart", async () => {
    const forgetful = Layer.effect(
      PackedHistory.PackedHistory,
      Effect.map(PackedHistory.make(), (history) => ({ ...history, thaw: () => Effect.succeed(0) }))
    )
    const open = (filename: string) => setup.packed(filename, forgetful)
    expect(await script({ seed: 1, calls, open: open as Open, upkeep: packing })).not.toEqual(await today(1))
  })
})
