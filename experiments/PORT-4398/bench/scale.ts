/** What ordering costs as a list of steps grows. Usage: node bench/scale.ts */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { Graph } from "@smthrs/core"
import { Plan } from "@smthrs/plan"
import { Effect } from "effect"
import { loadavg } from "node:os"
import * as Regions from "../src/Regions.ts"
import * as Weave from "../src/Weave.ts"
import { flow, type Op } from "../test/programs.ts"
import { run, world } from "../test/support.ts"
import { together } from "./Arms.ts"

const append = (path: string): Op => ({ op: "append", path, from: 6, ms: 1 })
const shapes: Record<string, (index: number, of: number) => Op> = {
  "ten edits to each file": (index, of) => append(`src/f${index % (of / 10)}`),
  "every edit to one file": () => append("src/index"),
  "a search after every 50 edits": (index) =>
    index % 50 === 49 ? { op: "scan", directory: "src", ms: 1 } : append(`src/f${index}`)
}

const median = (samples: ReadonlyArray<number>) => [...samples].sort((a, b) => a - b)[samples.length >> 1]!
const time = async (work: () => unknown, repeats = 5) => {
  await work()
  const samples = []
  for (let repeat = 0; repeat < repeats; repeat++) {
    const began = performance.now()
    await work()
    samples.push(performance.now() - began)
  }
  return `${median(samples).toFixed(1)} ms (${Math.min(...samples).toFixed(1)}-${Math.max(...samples).toFixed(1)})`
}

console.log("Ordering alone. Plan.compile also hashes every node, so compare what it accepts, not its time.")
for (const [name, shape] of Object.entries(shapes)) {
  for (const count of [100, 1_000, 3_000]) {
    const { steps } = Weave.plan(flow(Array.from({ length: count }, (_, index) => shape(index, count))), {}, together)
    const accesses = steps.map(({ access }) => access)
    const { joins, waits } = Regions.order(accesses)
    const edges = waits.flat().length + joins.flat().length
    const took = await time(() => Regions.order(accesses))
    const draft = Graph.drafts(Graph.build(flow([append("a")], together), {})).find(({ id }) => id.endsWith("0-append"))!
    const nodes = steps.map(({ effects: { reads, writes }, name }) => ({
      ...draft,
      id: name,
      effects: {
        reads: reads.map((path) => path.endsWith("/**") ? { _tag: "Glob" as const, include: [path] as const } : path),
        writes,
        boundaryMode: "hard" as const
      }
    }))
    const compile = Plan.compile({ planId: "scale", flow: "scale", nodes }).pipe(
      Effect.map((plan) => `accepts it with ${plan.nodes.reduce((sum, { dependsOn }) => sum + dependsOn.length, 0)} edges`),
      Effect.catch((error) => Effect.succeed("code" in error ? `refuses it: ${error.code}` : String(error))),
      Effect.provide(NodeCrypto.layerDigest)
    )
    console.log(`${name}, ${count} steps: Weave ${edges} edges, ${took}; Plan.compile ${await Effect.runPromise(compile)}`)
  }
}

const long = Weave.plan(flow(Array.from({ length: 10_000 }, () => append("src/index"))), {}, together)
console.log(`every edit to one file, 10000 steps: Weave ${await time(() => Weave.inOrder(long))}`)

console.log("\nWhole runs with no work in the steps, on the in-memory engine: what the extra nodes cost.")
for (const count of [100, 1_000]) {
  const ops = Array.from({ length: count }, (_, index) => append(`src/f${index % (count / 10)}`))
  for (const [name, arrange] of [["no waits", together], ["Weave", Weave.inOrder]] as const) {
    const nodes = Graph.nodes(Graph.build(flow(ops, arrange), {})).length
    console.log(`${count} steps, ${name}: ${nodes} graph nodes, ${await time(() => run(flow(ops, arrange), world()))}`)
  }
}
console.log(`load ${loadavg().map((each) => each.toFixed(1)).join(" ")}`)
