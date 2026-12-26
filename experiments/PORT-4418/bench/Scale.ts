/**
 * How long a person waits for the answer, for each approach, on one store.
 *
 * `node bench/Scale.ts <file> <runs> <stateBytes> <out.json> [unique]`
 *
 * Grows the store to `runs`, then measures on the same rows, taking turns:
 * the first answer of a process that has just started, the answer after one
 * more run has failed (what a live page asks for), and the two questions
 * asked of one cause. Every answer is checked against the other approach.
 */

import * as Effect from "effect/Effect"
import { existsSync, writeFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import type * as CauseIndex from "../src/CauseIndex.ts"
import * as IndexedSql from "../src/IndexedSql.ts"
import * as Today from "../src/Today.ts"
import * as Fixture from "./Fixture.ts"
import { groupsOf, score } from "./Score.ts"
import * as Store from "./Store.ts"

const [, , filename, runsText, bytesText, output, unique] = process.argv
const runs = Number(runsText)
const install = ["causes", "indexes"] as const
const shape = { ...Fixture.everyday, stateBytes: Number(bytesText), unique: unique === "unique" }

export const summary = (samples: ReadonlyArray<number>) => {
  const sorted = [...samples].sort((left, right) => left - right)
  const at = (fraction: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))]!
  return { median: at(0.5), p95: at(0.95), min: sorted[0]!, max: sorted.at(-1)!, samples: sorted.length }
}

const timed = <A, E, R>(into: Array<number>, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.gen(function*() {
    const started = performance.now()
    const value = yield* effect
    into.push(performance.now() - started)
    return value
  })

const messages = await Fixture.provoke(Math.min(1_480, Math.max(1, Math.ceil(runs / shape.failEvery))))
const isNew = !existsSync(filename!)
if (isNew) await Store.run(filename!, {}, Effect.void)

// Growing is not timed, so the experiment's indexes are built after it.
Fixture.fill(filename!, runs, messages, shape)
const pages = () => {
  const db = new DatabaseSync(filename!)
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
  const { page_count } = db.prepare("PRAGMA page_count").get() as { page_count: number }
  const { page_size } = db.prepare("PRAGMA page_size").get() as { page_size: number }
  db.close()
  return page_count * page_size
}
const storage = { store: pages(), indexes: 0, causes: 0 }
const build = { indexes: 0, causes: 0 }
let started = performance.now()
await Store.run(filename!, { install: ["indexes"] }, Effect.void)
build.indexes = performance.now() - started
storage.indexes = pages() - storage.store
await Store.run(filename!, { install }, Effect.void)
started = performance.now()
const built = await Store.run(filename!, { install }, Effect.flatMap(Store.causeIndex(), (index) => index.causes()))
build.causes = performance.now() - started
storage.causes = pages() - storage.store - storage.indexes

const first = { today: [] as Array<number>, sql: [] as Array<number>, index: [] as Array<number> }
const live = { today: [] as Array<number>, sql: [] as Array<number>, index: [] as Array<number> }
const explain = { sql: [] as Array<number>, index: [] as Array<number> }
const open = { sql: [] as Array<number>, index: [] as Array<number> }
let checks = 0
let found: ReadonlyArray<Today.Found> = []
const check = (left: unknown, right: unknown) => {
  if (!isDeepStrictEqual(left, right)) throw new Error("the approaches disagree")
  checks++
}

// A new process has no memory: each first answer comes from a service made for it, on a connection already open.
const rounds = runs >= 50_000 ? 10 : 20
await Store.run(filename!, { install }, Effect.gen(function*() {
  for (let round = 0; round < rounds; round++) {
    const sql = yield* timed(first.sql, Effect.flatMap(IndexedSql.make(Store.facetPaths), (one) => one.causes()))
    const index = yield* timed(first.index, Effect.flatMap(Store.causeIndex(), (one) => one.causes()))
    if (round < 3) yield* timed(first.today, Today.failures)
    check(index.causes, sql.causes)
  }

  const sql = yield* IndexedSql.make(Store.facetPaths)
  const index: CauseIndex.Service = yield* Store.causeIndex()
  yield* sql.causes()
  yield* index.causes()
  for (let round = 0; round < 60; round++) {
    yield* Effect.sync(() => Fixture.fill(filename!, runs + (round + 1) * shape.failEvery, messages, shape))
    // Whoever goes first finds colder pages, so they take turns.
    const answers = round % 2 === 0
      ? { sql: yield* timed(live.sql, sql.causes()), index: yield* timed(live.index, index.causes()) }
      : { index: yield* timed(live.index, index.causes()), sql: yield* timed(live.sql, sql.causes()) }
    check(answers.index.causes, answers.sql.causes)
    if (round < 3) found = (yield* timed(live.today, Today.failures)).runs
    const { id } = answers.sql.causes[round % answers.sql.causes.length]!
    check(yield* timed(explain.index, index.explain(id)), yield* timed(explain.sql, sql.explain(id)))
    check(yield* timed(open.index, index.openRuns(id, { limit: 1_000_000 })), yield* timed(open.sql, sql.openRuns(id)))
  }
}))

const round = (value: unknown): unknown =>
  typeof value === "number" ? Number(value.toFixed(value < 10 ? 3 : 1))
    : Array.isArray(value) ? value.map(round)
    : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).map(([key, member]) => [key, round(member)]))
    : value
const db = new DatabaseSync(filename!, { readOnly: true })
const { n: rows, failed } = db.prepare("SELECT COUNT(*) AS n, SUM(status = 'failed') AS failed FROM flows_runs").get() as { n: number; failed: number }
db.close()
const truth = Fixture.truth(runs + 3 * shape.failEvery, messages, shape)
const causes = found.map(({ runId }) => truth.get(runId)!)
const scores = {
  todayByTag: score(found.map(({ tag }) => tag), causes),
  todayByMessage: score(found.map(({ action, message, tag }) => JSON.stringify([action, tag, message])), causes),
  byCause: score(groupsOf(found), causes)
}
const report = round({
  runs: rows,
  failed,
  stateBytes: shape.stateBytes,
  uniqueMessages: shape.unique,
  causes: built.total,
  equalAnswers: checks,
  ...(shape.unique ? {} : { scores }),
  storageBytes: storage,
  buildMs: build,
  firstAnswerMs: Object.fromEntries(Object.entries(first).map(([name, samples]) => [name, summary(samples)])),
  afterOneFailureMs: Object.fromEntries(Object.entries(live).map(([name, samples]) => [name, summary(samples)])),
  explainMs: Object.fromEntries(Object.entries(explain).map(([name, samples]) => [name, summary(samples)])),
  openRunsMs: Object.fromEntries(Object.entries(open).map(([name, samples]) => [name, summary(samples)]))
})
writeFileSync(output!, `${JSON.stringify(report)}\n`)
process.stdout.write(`${JSON.stringify(report)}\n`)
