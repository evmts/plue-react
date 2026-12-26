/**
 * Where plain SQL stops being quick enough: its two slowest questions on a
 * store `Scale.ts` has already built. Reads only.
 *
 * `node bench/Limit.ts <out.json> <store>...`
 */

import * as Effect from "effect/Effect"
import { writeFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import * as IndexedSql from "../src/IndexedSql.ts"
import * as Store from "./Store.ts"

const [, , output, ...stores] = process.argv
const rounds = 25

const summary = (samples: ReadonlyArray<number>) => {
  const sorted = samples.map((sample) => Number(sample.toFixed(1))).sort((left, right) => left - right)
  return { median: sorted[Math.floor(rounds / 2)], p95: sorted[Math.floor(rounds * 0.95)], min: sorted[0], max: sorted.at(-1) }
}

const measured = stores.map((filename) => ({ filename, first: [] as Array<number>, explain: [] as Array<number> }))
for (let round = 0; round < rounds; round++) {
  for (const { explain, filename, first } of measured) {
    await Store.run(filename, { install: ["causes", "indexes"] }, Effect.gen(function*() {
      const sql = yield* IndexedSql.make(Store.facetPaths)
      let started = performance.now()
      const { causes } = yield* sql.causes()
      first.push(performance.now() - started)
      started = performance.now()
      yield* sql.explain(causes[round % causes.length]!.id)
      explain.push(performance.now() - started)
    }))
  }
}
const report = measured.map(({ explain, filename, first }) => {
  const db = new DatabaseSync(filename, { readOnly: true })
  const counts = db.prepare("SELECT COUNT(*) AS runs, SUM(status = 'failed') AS failed FROM flows_runs").get()!
  db.close()
  return { runs: counts["runs"], failed: counts["failed"], rounds, firstAnswerMs: summary(first), explainMs: summary(explain) }
})
writeFileSync(output!, `${JSON.stringify(report)}\n`)
process.stdout.write(`${JSON.stringify(report)}\n`)
