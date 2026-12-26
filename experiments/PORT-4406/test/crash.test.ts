import * as Effect from "effect/Effect"
import { spawn } from "node:child_process"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { beforeAll, describe, expect, it } from "vitest"
import type { JournalEvent } from "../../../packages/smithers/flows/journal/src/index.ts"
import * as setup from "../bench/setup.ts"
import { agent, random } from "../bench/workload.ts"
import * as PackedHistory from "../src/PackedHistory.ts"

const directory = setup.freshDirectory()
const recorded = join(directory, "recorded.db")
const kills = Number(process.env["KILLS"] ?? 8)
let runs: ReadonlyArray<string> = []
let original: ReadonlyArray<ReadonlyArray<JournalEvent.Entry>> = []
let copies = 0

const fresh = () => setup.copy(recorded, join(directory, `copy-${copies++}.db`))

/** Starts a process of ours, and optionally kills it after a delay. */
const child = (
  what: string,
  filename: string,
  options: { readonly argument?: string; readonly killAfter?: number } = {}
) =>
  new Promise<{ readonly signal: string | null; readonly code: number | null; readonly said: string }>(
    (resolve, reject) => {
      const started = spawn(process.execPath, [
        fileURLToPath(new URL("./child.ts", import.meta.url)),
        what,
        filename,
        ...(options.argument === undefined ? [] : [options.argument])
      ], { stdio: ["ignore", "pipe", "ignore"] })
      let said = ""
      started.stdout.on("data", (chunk: Buffer) => {
        // The clock starts at the first transaction, not at process start.
        if (said === "" && options.killAfter !== undefined) setTimeout(() => started.kill("SIGKILL"), options.killAfter)
        said += chunk.toString()
      })
      started.on("error", reject)
      started.on("exit", (code, signal) => resolve({ code, signal, said }))
    }
  )

const readAll = (filename: string) =>
  setup.run(
    Effect.forEach(runs, (runId) => setup.history(runId)).pipe(
      Effect.provide(setup.packed(filename)),
      Effect.scoped
    ) as Effect.Effect<ReadonlyArray<ReadonlyArray<JournalEvent.Entry>>, unknown>
  )

const places = (filename: string) =>
  setup.inspect(filename, (database) => ({
    integrity: database.prepare("PRAGMA integrity_check").get()!["integrity_check"],
    live: database.prepare("SELECT DISTINCT run_id FROM flows_journal_events").all().map((row) => row["run_id"]),
    packed: database.prepare("SELECT DISTINCT run_id FROM flows_history_extents").all().map((row) => row["run_id"])
  }))

beforeAll(async () => {
  await setup.run(setup.load(recorded, agent({ seed: 5, runs: 6, turns: 12 })))
  runs = setup.inspect(
    recorded,
    (database) =>
      database.prepare("SELECT DISTINCT run_id FROM flows_journal_events").all().map((row) => String(row["run_id"]))
  )
  original = await readAll(recorded)
})

describe("a process killed while history moves", () => {
  it.each(["pack", "thaw"])("changes nothing when it dies before its %s commits", async (argument) => {
    const filename = fresh()
    if (argument === "thaw") {
      await setup.run(
        Effect.flatMap(PackedHistory.PackedHistory, (history) => history.pack({ idleBefore: setup.always })).pipe(
          Effect.provide(setup.packed(filename)),
          Effect.scoped
        ) as Effect.Effect<unknown>
      )
    }
    const before = places(filename)
    expect((await child("die-before-commit", filename, { argument })).signal).toBe("SIGKILL")
    expect(places(filename)).toEqual(before)
    expect(await readAll(filename)).toEqual(original)
  })

  it("leaves every run whole, in one place, wherever a random kill lands", async () => {
    const source = random(11)
    let insideTransaction = 0
    const filename = fresh()
    // A kill between transactions proves nothing about a write in progress, so some must land inside one.
    for (let kill = 0; kill < kills || (insideTransaction < 3 && kill < kills * 5); kill++) {
      const { said, signal } = await child("churn", filename, { killAfter: source.below(400) })
      expect(signal).toBe("SIGKILL")
      if (said.endsWith("(")) insideTransaction++
      const { integrity, live, packed } = places(filename)
      expect(integrity).toBe("ok")
      expect([...live, ...packed].sort()).toEqual([...runs].sort())
      expect(await readAll(filename)).toEqual(original)
    }
    expect(insideTransaction).toBeGreaterThanOrEqual(3)
  })
})

describe("two processes on one file", () => {
  it("keeps every event one appends while the other packs the same runs under it", async () => {
    const filename = fresh()
    const count = 90
    const appending = child("append", filename, { argument: String(count) })
    let done = false
    const passes = setup.run(
      Effect.gen(function*() {
        const history = yield* PackedHistory.PackedHistory
        let packed = 0
        while (!done) {
          packed += (yield* history.pack({ idleBefore: setup.always, rowsPerSegment: 256 })).runs
          yield* Effect.sleep("5 millis")
        }
        return packed
      }).pipe(Effect.provide(setup.packed(filename)), Effect.scoped) as Effect.Effect<number>
    )
    const { code, said } = await appending
    done = true
    expect([code, said]).toEqual([0, String(count)])
    expect(await passes).toBeGreaterThan(runs.length + 10)
    const after = await readAll(filename)
    after.forEach((entries, run) => {
      expect(entries.slice(0, original[run]!.length)).toEqual(original[run])
      const added = entries.slice(original[run]!.length)
      expect(added.map(({ payload }) => payload)).toEqual(
        Array.from({ length: count / runs.length }, (_, at) => run + at * runs.length)
      )
      // A refused first attempt leaves a gap, which the journal's contract allows. It never leaves a repeat.
      for (const [at, { seq, sourceSeq }] of added.entries()) {
        if (at > 0) {
          expect([seq, sourceSeq].map((next, axis) => next > [added[at - 1]!.seq, added[at - 1]!.sourceSeq][axis]!))
            .toEqual([true, true])
        }
      }
    })
  })
})
