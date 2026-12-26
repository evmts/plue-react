/** What the engine alone costs in Node, by list size: `node bench/engine.ts [rows...]`. */
import { cpus, loadavg } from "node:os"
import plugin from "../demo/fleet.plugin.json" with { type: "json" }
import { Engine } from "../src/engine.ts"
import type { Program, RowSchema } from "../src/program.ts"
import { random, runs, step } from "./rows.ts"

const program = plugin.contributes.views[0]!.render.blocks[0] as unknown as Program
const schema: RowSchema = {
  properties: { agent: { type: "string" }, state: { type: "string" }, title: { type: "string" } }
}
const sizes = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [1000, 10_000, 100_000, 1_000_000]

const middle = (values: ReadonlyArray<number>, at: number): string =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * at))]!.toFixed(2)

console.log(`node ${process.version}, ${cpus().length} × ${cpus()[0]!.model}, load ${loadavg()[0]!.toFixed(1)}`)
console.log("| rows | task | p50 ms | p95 ms | n |")
console.log("| ---: | --- | ---: | ---: | ---: |")
for (const size of sizes) {
  const times = new Map<string, Array<number>>()
  const time = (task: string, work: () => void): void => {
    const from = performance.now()
    work()
    const ms = performance.now() - from
    times.set(task, [...(times.get(task) ?? []), ms])
  }
  const next = random(size)
  let rows = runs(size)
  for (let round = 0; round < (size > 100_000 ? 3 : 9); round++) {
    const engine = new Engine(program, schema)
    time("load", () => engine.set(rows))
    for (let index = 0; index < 20; index++) {
      const after = step(rows, 1, next)
      time("1 change, 40 rows read", () => {
        engine.set(after)
        engine.read(0, 40)
      })
      rows = after
    }
    const search = (text: string): void => {
      engine.control({ search: text })
      engine.read(0, 40)
    }
    time("first search letter", () => search("s"))
    time("next search letter", () => search("sy"))
    time("letter deleted", () => search("s"))
    engine.control({ search: "" })
    time("filter", () => engine.control({ filters: { agent: "tester" } }))
    engine.control({ filters: {} })
    time("sort by text", () => engine.control({ sort: { by: "title", dir: "asc" } }))
    engine.control({ sort: undefined })
    time("group", () => engine.control({ group: "agent" }))
  }
  for (const [task, all] of times)
    console.log(`| ${size} | ${task} | ${middle(all, 0.5)} | ${middle(all, 0.95)} | ${all.length} |`)
}
