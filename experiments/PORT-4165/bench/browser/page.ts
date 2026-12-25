/** One program in a real tab: opens the device's database, does what `?mode=` says, and posts what it measured. */
import { createBrowserWASQLitePersistence } from "@tanstack/browser-db-sqlite-persistence"
import * as Effect from "effect/Effect"
import { visibleRows } from "../../../../apps/mvp/src/features/issues/list.ts"
import { Persistence } from "../../../../packages/effect-tanstack-db/src/index.ts"
import * as Recall from "../../src/Recall.ts"
import * as Scans from "../../src/Scans.ts"
import type { Corpus, Item, Question } from "../corpus.ts"
import { commit, COMMENTS, comments, items, ITEMS, READABLE, SOURCES, summaries, sync } from "../device.ts"

const params = new URLSearchParams(location.search)
const mode = params.get("mode")!
const box = document.querySelector("input")!
const list = document.querySelector("ol")!
const LIMIT = 20

const open = async () => {
  const worker = new Worker("/worker.js", { type: "module" })
  const waiting = new Map<number, { resolve: (rows: never) => void; reject: (error: Error) => void }>()
  let id = 0
  await new Promise<void>((resolve, reject) => {
    worker.onerror = (event) => reject(new Error(event.message))
    worker.onmessage = ({ data }) => {
      if (data.ready) return resolve()
      const asked = waiting.get(data.id)!
      waiting.delete(data.id)
      if (data.error === undefined) asked.resolve(data.rows as never)
      else asked.reject(new Error(data.error))
    }
  })
  return {
    execute: <T>(sql: string, params: ReadonlyArray<unknown> = []) =>
      new Promise<ReadonlyArray<T>>((resolve, reject) => {
        waiting.set(++id, { resolve, reject })
        worker.postMessage({ id, sql, params })
      }),
    close: () => worker.terminate()
  }
}
type Handle = Awaited<ReturnType<typeof open>>

interface Shown {
  readonly number: number
  readonly title: string
  readonly snippet: string
}
type Search = (text: string) => Promise<ReadonlyArray<Shown>> | ReadonlyArray<Shown>

const show = (hits: ReadonlyArray<Shown>) =>
  list.replaceChildren(...hits.map((hit) => {
    const row = document.createElement("li")
    row.textContent = `#${hit.number} ${hit.title} ${hit.snippet}`
    return row
  }))

/** The arm's search, after whatever the arm must load first. */
const searchOf = (database: Handle) =>
  Effect.gen(function*() {
    if (mode === "today") {
      const { collection } = yield* summaries
      yield* collection.restored
      const rows = yield* collection.toArray
      return ((q) =>
        visibleRows(rows.filter((row) => row.deletedAt === null), { q }).slice(0, LIMIT)
          .map((row) => ({ ...row, snippet: "" }))) satisfies Search as Search
    }
    if (mode === "heap") {
      const [i, c] = [yield* items, yield* comments]
      yield* Effect.all([i.collection.restored, c.collection.restored], { concurrency: "unbounded" })
      const search = Scans.heap(yield* i.collection.toArray, yield* c.collection.toArray)
      return ((q) => search(q, LIMIT)) as Search
    }
    if (mode === "sql") {
      const search = yield* Effect.promise(() => Scans.sql(database, ITEMS, COMMENTS))
      return ((q) => search(q, LIMIT)) as Search
    }
    const recall = yield* Recall.make(database, SOURCES)
    return ((q) =>
      Effect.runPromise(recall.search(q, { readable: READABLE, limit: LIMIT })).then(({ hits }) =>
        hits.map(({ row, snippet }) => ({ number: row.number as number, title: row.title as string, snippet }))
      )) as Search
  })

const json = <A>(path: string): Promise<A> => fetch(path).then((response) => response.json())
const quantile = (values: ReadonlyArray<number>, q: number) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!
}
const spread = (values: ReadonlyArray<number>) => ({
  n: values.length, p50: quantile(values, 0.5), p95: quantile(values, 0.95), max: Math.max(...values)
})
const timed = async <A>(body: () => Promise<A> | A) => {
  const from = performance.now()
  const value = await body()
  return { value, ms: performance.now() - from }
}

const ask = (database: Handle) =>
  Effect.gen(function*() {
    const search = yield* searchOf(database)
    return yield* Effect.promise(async () => {
      box.value = params.get("q")!
      show(await search(box.value))
      const coldMs = performance.now()
      const first = list.childElementCount
      ;(globalThis as { gc?: () => void }).gc?.()
      const heapMb = (performance as unknown as { memory: { usedJSHeapSize: number } }).memory.usedJSHeapSize / 1e6
      const questions = await json<ReadonlyArray<Question>>("/questions.json")
      const kinds: Record<string, { asked: number; found: number; wrong: number; missed: number }> = {}
      const times: Array<number> = []
      for (const question of questions) {
        const { ms, value } = await timed(() => search(question.text))
        times.push(ms)
        const kind = kinds[question.kind] ??= { asked: 0, found: 0, wrong: 0, missed: 0 }
        const shown = value.map((hit) => hit.number)
        kind.asked++
        if (question.target !== null && shown.slice(0, 10).includes(question.target)) kind.found++
        kind.wrong += shown.filter((number) => !question.truth.includes(number)).length
        kind.missed += question.truth.filter((number) => !shown.includes(number)).length
      }
      const typing: Array<number> = []
      for (const { text } of questions.filter((_, i) => i % 10 === 0)) {
        for (let size = 3; size <= text.length; size++) {
          typing.push((await timed(async () => show(await search(text.slice(0, size))))).ms)
        }
      }
      const common: Record<string, number> = {}
      for (const text of ["the", "error", "the run and"]) common[text] = spread([
        (await timed(() => search(text))).ms, (await timed(() => search(text))).ms, (await timed(() => search(text))).ms
      ]).p50
      return { coldMs, first, heapMb, kinds, question: spread(times), typing: spread(typing), common }
    })
  })

const bytes = async (database: Handle) => {
  const [{ page_count }] = await database.execute<{ page_count: number }>("PRAGMA page_count") as [{ page_count: number }]
  const [{ page_size }] = await database.execute<{ page_size: number }>("PRAGMA page_size") as [{ page_size: number }]
  return page_count * page_size / 1e6
}

const seed = (database: Handle) =>
  Effect.gen(function*() {
    const corpus = yield* Effect.promise(() => json<Corpus>("/corpus.json"))
    if (params.get("recall") === "1") {
      // The tables must exist before rows arrive for the triggers to index them as they do.
      yield* sync({ items: [], comments: [] }).pipe(Effect.andThen(Effect.sleep("300 millis")), Effect.scoped)
      yield* Effect.promise(() => Promise.resolve())
      const recall = yield* Recall.make(database, SOURCES)
      const missing = yield* recall.prepare()
      if (missing.length > 0) return yield* Effect.die(new Error(`no table for ${missing.join()}`))
    }
    const from = performance.now()
    yield* sync(corpus)
    const syncMs = performance.now() - from
    return { syncMs, databaseMb: yield* Effect.promise(() => bytes(database)) }
  })

/** Indexes a device that already had its rows, while another statement asks for its turn all the time. */
const fill = (database: Handle) =>
  Effect.gen(function*() {
    const recall = yield* Recall.make(database, SOURCES)
    let filling = true
    const waits: Array<number> = []
    const other = Effect.promise(async () => {
      while (filling) {
        waits.push((await timed(() => database.execute("SELECT 1"))).ms)
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    })
    const from = performance.now()
    const building = Effect.ensuring(recall.prepare({ batch: 128 }), Effect.sync(() => {
      filling = false
    }))
    yield* Effect.all([building, other], { concurrency: "unbounded" })
    return { fillMs: performance.now() - from, otherStatement: spread(waits), databaseMb: yield* Effect.promise(() => bytes(database)) }
  })

/** One synced row at a time, as webhooks deliver them: a date alone, then the text. */
const churn = Effect.gen(function*() {
  const { collection, controls } = yield* items
  yield* collection.restored
  yield* Effect.forkScoped(Effect.ignore(collection.preload))
  const rows = yield* collection.toArray
  return yield* Effect.promise(async () => {
    const source = await controls
    const dates: Array<number> = []
    const texts: Array<number> = []
    for (let i = 0; i < 200; i++) {
      const row: Item = rows[(i * 37) % rows.length]!
      const value = i % 2 === 0
        ? { ...row, updatedAt: new Date(2026, 5, 1, 0, 0, i).toISOString() }
        : { ...row, body: `${row.body} edited${i}` }
      ;(i % 2 === 0 ? dates : texts).push((await timed(() => commit(source, [{ type: "update", value }]))).ms)
    }
    return { date: spread(dates), text: spread(texts) }
  })
})

const main = async () => {
  const database = await open()
  const measured = await Effect.runPromise(
    Effect.scoped(
      (mode === "seed" ? seed(database) : mode === "fill" ? fill(database) : mode === "churn" ? churn : ask(database)) as Effect.Effect<
        unknown,
        unknown,
        Persistence.Persistence
      >
    ).pipe(Effect.provide(Persistence.layer({
      open: () => ({ execute: database.execute, close: () => undefined }),
      make: (database) => createBrowserWASQLitePersistence({ database })
    })))
  )
  await database.execute("PRAGMA wal_checkpoint(TRUNCATE)")
  return measured
}
main().then(
  (value) => ({ value }),
  (error) => ({ error: String((error as Error).stack ?? error) + JSON.stringify(error) })
).then((result) => fetch("/result", { method: "POST", body: JSON.stringify(result) }))
