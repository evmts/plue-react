/**
 * How long one recall takes as the bank grows, on a checkout that has moved on.
 *
 *     node bench/latency.ts <before> <after> [--sizes 1000,10000,100000] [--tasks 40]
 *
 * The bank holds facts read from <before>; recalls run against <after>. The
 * systems take turns on each task, so other load on the machine hits them all.
 * The last table is the worst case: a bank where every fact is about something
 * that no longer exists.
 */
import { mkdtempSync } from "node:fs"
import { cpus, loadavg, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { capture } from "../src/evidence.ts"
import { checkout } from "../src/files.ts"
import * as Grounded from "../src/grounded.ts"
import { original, storeLayer } from "../src/original.ts"
import { extract, read, seeded } from "./claims.ts"

const { effect, MemoryStore, RecallFts, RecallKeyword, SqlClient } = await original.load()
const { Effect } = effect
const option = (name: string, otherwise: string) => {
  const at = process.argv.indexOf(name)
  return at < 0 ? otherwise : process.argv[at + 1]!
}
const sizes = option("--sizes", "1000,10000,100000").split(",").map(Number)
const tasks = Number(option("--tasks", "40"))
const [before, after] = [resolve(process.argv[2]!), resolve(process.argv[3]!)]
const bank = "flow-latency"
const at = (sorted: ReadonlyArray<number>, share: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))]!
const show = (times: ReadonlyArray<number>) => {
  const sorted = [...times].sort((a, b) => a - b)
  return { "median ms": +at(sorted, 0.5).toFixed(1), "p95 ms": +at(sorted, 0.95).toFixed(1), n: sorted.length }
}

const load = () => loadavg()[0]!.toFixed(1)
console.log(`${cpus()[0]!.model}, ${cpus().length} cores, Node ${process.version}, load ${load()}`)
const claims = extract(read(before), { perKind: 1_000, seed: 1 })
const old = checkout(before)
const captured: Array<number> = []
const facts = claims.map((claim) => {
  const started = performance.now()
  const evidence = capture(claim.text, claim.evidence, old)
  captured.push(performance.now() - started)
  return { ...claim, evidence }
})
console.log("binding one claim to its lines:", show(captured))

const index = join(mkdtempSync(join(tmpdir(), "grounded-index-")), "names.sqlite")
const timed = <A>(run: () => A): [number, A] => {
  const started = performance.now()
  const value = run()
  return [performance.now() - started, value]
}
const files = checkout(after, { index })
const [cold, indexed] = timed(() => files.refresh())
files.close()
const again = checkout(after, { index })
const [warm, reread] = timed(() => again.refresh())
const dead = facts.filter(({ evidence, key, text }) =>
  Grounded.say({ bank, key, text, score: 0, updatedAtMs: 0, value: { evidence } }, again) === undefined
)
again.close()
console.log(`name index of ${after}: first build ${cold.toFixed(0)} ms for ${indexed} files; ` +
  `next process ${warm.toFixed(0)} ms, ${reread} files read again`)

const banks = [...sizes.map((size) => ({ size, facts, note: "" })), { size: 10_000, facts: dead, note: ", all dead" }]
for (const { facts, note, size } of banks) {
  const layer = await storeLayer(join(mkdtempSync(join(tmpdir(), "grounded-latency-")), "memory.db"))
  const random = seeded(size)
  await Effect.runPromise(
    Effect.gen(function*() {
      const store: any = yield* MemoryStore.MemoryStore
      const sql: any = yield* SqlClient.SqlClient
      const now = Date.now()
      // Rows go in with the store's own columns in one transaction; `enableFts` then indexes them all.
      yield* sql.withTransaction(Effect.forEach(
        Array.from({ length: size }, (_, row) => row),
        (row: number) => {
          const fact = facts[row % facts.length]!
          const copy = Math.floor(row / facts.length)
          const text = copy === 0 ? fact.text : `Run ${copy} noted: ${fact.text}`
          return sql.unsafe(
            `INSERT INTO memory_facts (namespace_kind, namespace_id, fact_key, value_json, tags_json, provenance_json,
              created_at_ms, updated_at_ms) VALUES ('flow', 'latency', ?, ?, '[]', '{}', ?, ?)`,
            [`${fact.key}#${copy}`, JSON.stringify({ content: text, evidence: fact.evidence }), now - row, now - row]
          )
        },
        { discard: true }
      ))
      yield* store.enableFts("flow")
      const warm = checkout(after, { index })
      warm.refresh()
      const systems: Record<string, (input: any) => any> = {
        "today: keyword": (input) => RecallKeyword.recall(input),
        "today: full text": (input) => RecallFts.recall(input),
        "ranked, no evidence": (input) => Grounded.rank(input),
        "grounded": (input) => Grounded.recallRows(warm)(input),
        "grounded, new process each time": (input) =>
          Effect.suspend(() => {
            const fresh = checkout(after, { index })
            return Effect.ensuring(Grounded.recallRows(fresh)(input), Effect.sync(() => fresh.close()))
          })
      }
      const times = new Map<string, Array<number>>(Object.keys(systems).map((name) => [name, []]))
      const rounds = size > 20_000 ? Math.min(tasks, 15) : tasks
      for (let round = -2; round < rounds; round++) {
        const fact = facts[Math.floor(random() * Math.min(size, facts.length))]!
        const names = Object.keys(systems).map((name) => ({ name, at: random() })).sort((a, b) => a.at - b.at)
        for (const { name } of names) {
          const started = performance.now()
          yield* systems[name]!({ banks: [bank], query: fact.task })
          if (round >= 0) times.get(name)!.push(performance.now() - started)
        }
      }
      console.log(`\n${size.toLocaleString("en")} rows${note}, load ${load()}`)
      console.table(Object.fromEntries([...times].map(([name, all]) => [name, show(all)])))
      warm.close()
    }).pipe(Effect.provide(layer))
  )
}
