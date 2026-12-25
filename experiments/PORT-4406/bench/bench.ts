/**
 * `node bench/bench.ts [directory] [sizes|times]` compares four ways to keep the same journal: as today, after
 * today's `compact`, the row store, and packed. Sizes are SQLite files after VACUUM and do not depend on the machine.
 * Times are medians of interleaved repeats with the spread beside them.
 *
 * Corpora are made once per directory and reused.
 */

import * as DurableWriter from "@smthrs/database/DurableWriter"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { Journal, type JournalEvent } from "../../../packages/smithers/flows/journal/src/index.ts"
import * as PackedHistory from "../src/PackedHistory.ts"
import { runEngine } from "./engine.ts"
import * as RowStore from "./RowStore.ts"
import * as setup from "./setup.ts"
import { agent, noise, random } from "./workload.ts"

const directory = process.argv[2] ?? setup.freshDirectory()
const only = process.argv[3]
const made = join(directory, `made-${process.pid}`)
mkdirSync(made)
const agentRuns = Number(process.env["RUNS"] ?? 60)
const repeats = Number(process.env["REPEATS"] ?? 9)
const load = () => readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" ")

const corpora: Record<string, (filename: string) => Effect.Effect<unknown, unknown>> = {
  engine: (filename) => runEngine(filename, 200),
  agent: (filename) => setup.load(filename, agent({ seed: 7, runs: agentRuns, turns: 40 })),
  noise: (filename) => setup.load(filename, noise({ seed: 7, events: 3_000, bytes: 900 }))
}

/** The whole file, and the part of it that holds journal history in any form, indexes included. */
const vacuumedBytes = (filename: string): { readonly file: number; readonly history: number } => {
  const history = setup.inspect(filename, (database) => {
    database.exec("VACUUM")
    const { n } = database.prepare(`SELECT SUM(pgsize) AS n FROM dbstat
      WHERE name LIKE '%flows_journal%' OR name LIKE '%flows_history%'`).get()!
    return Number(n)
  })
  // Closing the last connection folds the write-ahead log into the file.
  return { file: statSync(filename).size, history }
}
const countLive = (filename: string): number =>
  setup.inspect(
    filename,
    (database) => Number(database.prepare("SELECT COUNT(*) AS n FROM flows_journal_events").get()!["n"])
  )
const freePages = (filename: string): string =>
  setup.inspect(filename, (database) => {
    const [free, all] = ["freelist_count", "page_count"].map((name) =>
      Number(database.prepare(`PRAGMA ${name}`).get()![name])
    )
    return `${Math.round(free! / all! * 100)}%`
  })

/** Times every write transaction, which is how long other writers wait. */
const timedWriter = (held: Array<number>) =>
  Layer.effect(
    DurableWriter.DurableWriter,
    Effect.map(DurableWriter.DurableWriter, (writer) =>
      DurableWriter.DurableWriter.of({
        write: (effect, options) =>
          Effect.suspend(() => {
            const started = performance.now()
            return Effect.ensuring(
              writer.write(effect, options),
              Effect.sync(() => held.push(performance.now() - started))
            )
          })
      }))
  )

const timed = async <A>(work: () => Promise<A>): Promise<readonly [milliseconds: number, value: A]> => {
  const started = performance.now()
  const value = await work()
  return [performance.now() - started, value]
}
const summary = (samples: ReadonlyArray<number>): string => {
  const sorted = [...samples].sort((left, right) => left - right)
  const at = (part: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))]!
  return `${at(0.5).toFixed(2)} [${at(0).toFixed(2)}..${at(0.95).toFixed(2)}]`
}

const runsOf = (filename: string) =>
  setup.inspect(
    filename,
    (database) =>
      database.prepare("SELECT run_id AS id, COUNT(*) AS n FROM flows_journal_events GROUP BY run_id").all()
        .map((row) => ({ id: String(row["id"]) as JournalEvent.RunId, events: Number(row["n"]) }))
  )

type Entry = Omit<JournalEvent.Entry, "eventId">
type Read = (runId: JournalEvent.RunId) => Effect.Effect<ReadonlyArray<Entry>, unknown, any>
/** From the start, or from the checkpoint of a run whose start is gone. */
const throughJournal: Read = (runId) =>
  Effect.catch(setup.history(runId), ({ checkpointSeq }) => setup.history(runId, checkpointSeq))

/** How many of today's events a design gives back, identical in every field but the derivable event id. */
const replayable = async (today: string, read: Read, open: Layer.Layer<any, any>): Promise<number> => {
  const runs = runsOf(today)
  const all = (from: Read, layer: Layer.Layer<any, any>) =>
    setup.run(
      Effect.forEach(runs, ({ id }) => from(id)).pipe(Effect.provide(layer), Effect.scoped) as Effect.Effect<Array<any>>
    )
  const text = ({ emittedAtMs, eventType, meta, payload, runId, seq, sourceId, sourceSeq }: Entry): string =>
    JSON.stringify([runId, seq, sourceId, sourceSeq, emittedAtMs, eventType, payload, meta])
  const wanted = new Set((await all(throughJournal, setup.current(today))).flat().map(text))
  return (await all(read, open)).flat().filter((entry) => wanted.delete(text(entry))).length
}

const sizes: Array<Record<string, unknown>> = []
const moves: Array<Record<string, unknown>> = []
for (const [name, make] of Object.entries(corpora)) {
  if (only === "times" && name !== "agent") continue
  const raw = join(directory, `${name}.db`)
  if (!existsSync(raw)) await setup.run(make(raw) as Effect.Effect<unknown>)
  const events = countLive(raw)
  const file = (kind: string) => join(made, `${name}-${kind}.db`)

  const packed = setup.copy(raw, file("packed"))
  const packWrites: Array<number> = []
  const history = PackedHistory.layer.pipe(Layer.provide(timedWriter(packWrites)))
  const [packTime, report] = await timed(() =>
    setup.run(
      Effect.flatMap(PackedHistory.PackedHistory, (packing) => packing.pack({ idleBefore: setup.always })).pipe(
        Effect.provide(setup.packed(packed, history)),
        Effect.scoped
      ) as Effect.Effect<PackedHistory.PackReport>
    )
  )
  if (report.rows !== events) throw new Error(`packed ${report.rows} of ${events} events`)

  const rowStore = file("rowstore")
  RowStore.build(raw, rowStore)
  if (only === "times") continue

  const compacted = setup.copy(raw, file("compacted"))
  const [compactTime] = await timed(() =>
    setup.run(setup.compactAll.pipe(Effect.provide(setup.current(compacted)), Effect.scoped) as Effect.Effect<number>)
  )
  moves.push({
    corpus: name,
    events,
    "pack ms": Math.round(packTime),
    "longest pack transaction ms": Math.round(Math.max(...packWrites)),
    "compact ms": Math.round(compactTime),
    "file free for reuse after pack": freePages(packed)
  })

  const rows = RowStore.reader(rowStore)
  const fromRows: Read = (runId) =>
    Effect.sync(() =>
      rows(runId, -1, 1_000_000).map(({ metaJson, payloadJson, ...row }) =>
        ({ ...row, payload: JSON.parse(payloadJson), meta: JSON.parse(metaJson) }) as unknown as Entry
      )
    )
  const whole = vacuumedBytes(raw).file
  for (
    const [design, filename, read, open] of [
      ["today", raw, throughJournal, setup.current(raw)],
      ["today, compacted", compacted, throughJournal, setup.current(compacted)],
      ["row store, history only", rowStore, fromRows, Layer.empty],
      ["packed", packed, throughJournal, setup.packed(packed)]
    ] as const
  ) {
    const back = await replayable(raw, read, open as Layer.Layer<any, any>)
    const { file: size, history: held } = vacuumedBytes(filename)
    sizes.push({
      corpus: name,
      design,
      "file KiB": Math.round(size / 1024),
      "of today": filename === rowStore ? "" : `${(size / whole * 100).toFixed(1)}%`,
      "history B/event": Math.round((filename === rowStore ? size : held) / events),
      "events you can still replay": `${back} of ${events}`
    })
  }
}
if (only !== "times") {
  console.log(`\nSizes after VACUUM (load ${load()})`)
  console.table(sizes)
  console.log(`Moving a whole corpus at once (load ${load()})`)
  console.table(moves)
}
if (only === "sizes") process.exit(0)

// Latency, on the agent corpus. Each repeat opens both journals afresh, so nothing is cached in the process.
const raw = join(directory, "agent.db")
const packed = join(made, "agent-packed.db")
const rowStore = RowStore.reader(join(made, "agent-rowstore.db"))
const runs = runsOf(raw)
const source = random(99)
const samples: Record<string, Record<string, Array<number>>> = {}
const sample = (job: string, design: string, milliseconds: number) =>
  ((samples[job] ??= {})[design] ??= []).push(milliseconds)

const jobs: ReadonlyArray<
  readonly [
    string,
    (run: { id: JournalEvent.RunId; events: number }, after: number) => Effect.Effect<unknown, unknown, Journal.Journal>
  ]
> = [
  [
    "100 events from the middle of a run",
    (run, after) =>
      Effect.flatMap(
        Journal.Journal,
        (journal) => journal.entries({ runId: run.id, after: after as JournalEvent.Seq, limit: 100 })
      )
  ],
  [
    "every model reply of a run",
    (run) =>
      Effect.flatMap(
        Journal.Journal,
        (journal) => journal.entries({ runId: run.id, eventTypes: ["control.agent.model-settled"], limit: 1_000 })
      )
  ],
  ["a whole run", (run) => setup.history(run.id)]
]
for (let repeat = -1; repeat < repeats; repeat++) {
  const run = source.pick(runs)
  const after = source.below(run.events - 100)
  const designs = [["today", setup.current(raw)], ["packed", setup.packed(packed)]] as const
  for (const [design, layer] of repeat % 2 === 0 ? designs : [...designs].reverse()) {
    await setup.run(
      Effect.gen(function*() {
        const journal = yield* Journal.Journal
        yield* journal.heads!([run.id])
        for (const [job, work] of jobs) {
          // The same run answers three jobs in turn, so give each its own run and its own segments.
          const other = runs[(runs.indexOf(run) + jobs.findIndex(([known]) => known === job) * 29) % runs.length]!
          for (const temperature of ["first read", "again"]) {
            const started = performance.now()
            yield* work(other, Math.min(after, other.events - 101))
            if (repeat >= 0) sample(`${job}, ${temperature}`, design, performance.now() - started)
          }
        }
      }).pipe(Effect.provide(layer as Layer.Layer<Journal.Journal, unknown>), Effect.scoped) as Effect.Effect<void>
    )
  }
  const started = performance.now()
  for (const row of rowStore(run.id, after, 100)) JSON.parse(row.payloadJson)
  if (repeat >= 0) sample("100 events from the middle of a run, first read", "row store", performance.now() - started)
}

// Writes: the ordinary case first, then the one the packed journal makes slower.
const event = (runId: string, payload: unknown): JournalEvent.Input =>
  ({ runId, sourceId: "bench", eventType: "bench", payload, meta: {} }) as unknown as JournalEvent.Input
const targets = [
  ["today", setup.current(setup.copy(raw, join(made, "writes-today.db")))],
  ["packed", setup.packed(setup.copy(packed, join(made, "writes-packed.db")))]
] as const
const perRun = Math.round(countLive(raw) / runs.length)
for (let repeat = -1; repeat < repeats; repeat++) {
  const old = runs[repeat + 1]!.id
  for (const [design, layer] of repeat % 2 === 0 ? targets : [...targets].reverse()) {
    await setup.run(
      Effect.gen(function*() {
        const journal = yield* Journal.Journal
        const live = `live-${repeat}`
        for (let at = 0; at < 20; at++) yield* journal.emitDurableUnfenced(event(live, at))
        let started = performance.now()
        for (let at = 0; at < 200; at++) yield* journal.emitDurableUnfenced(event(live, at))
        if (repeat >= 0) sample("durable write to a live run", design, (performance.now() - started) / 200)
        started = performance.now()
        for (let at = 0; at < 200; at++) yield* journal.emitLossy(event(live, at))
        if (repeat >= 0) sample("lossy write to a live run", design, (performance.now() - started) / 200)
        yield* journal.flush
        started = performance.now()
        yield* journal.emitDurableUnfenced(event(old, "resumed"))
        if (repeat >= 0) sample(`first write to an old run of ~${perRun} events`, design, performance.now() - started)
      }).pipe(Effect.provide(layer as Layer.Layer<Journal.Journal, unknown>), Effect.scoped) as Effect.Effect<void>
    )
  }
}
console.log(`Milliseconds, median [fastest..95th], ${repeats} repeats (load ${load()})`)
console.table(Object.fromEntries(
  Object.entries(samples).map(([job, designs]) => [
    job,
    Object.fromEntries(Object.entries(designs).map(([design, all]) => [design, summary(all)]))
  ])
))
