/**
 * How long until an arm answers correctly after an edit. Usage: latency.ts <arm> <real|grove:N> <samples>
 *
 * The clock starts when the edited file is on disk and stops when the reply has been read. Every reply is checked. One
 * JSON line comes out: `{ step: { ms: [...], wrong: n } }`.
 */
import * as path from "node:path"
import { call, list } from "./client.ts"
import { flowSource, helperSource, replace } from "./trees.ts"
import { build } from "./workload.ts"

const [arm = "live", tree = "grove:250", count = "20"] = process.argv.slice(2)
const samples = Number(count)
const { shared, root } = build(tree)
const { open } = await import(new URL(`../arms/${arm}.ts`, import.meta.url).href) as typeof import("../arms/original.ts")
const started = performance.now()
const served = await open({ root, project: path.dirname(path.dirname(root)) })
const results: Record<string, { ms: Array<number>; wrong: number }> = {}

const measure = async (step: string, act: (round: number) => void, ask: () => Promise<string>, expect: (round: number) => string) => {
  const result = results[step] = { ms: [] as Array<number>, wrong: 0 }
  for (let round = 0; round < samples; round++) {
    act(round)
    const start = performance.now()
    const got = await ask()
    result.ms.push(performance.now() - start)
    if (got !== expect(round)) result.wrong++
  }
}
const said = async () => (await call(served, "zz-agent", { number: 1 })).text
const shown = async () => (await list(served)).get("zz-agent") ?? "absent"
const nothing = () => {}

let entry = "e0"
let helper = "h0"
const edit = (label: string) => (round: number) => {
  entry = `${label}${round}`
  replace(root, "zz-agent/flow.ts", flowSource({ says: entry, helper: "./helper.ts" }))
}

await list(served)
results["first list, in process"] = { ms: [performance.now() - started], wrong: 0 }
await said()
await measure("call, nothing changed", nothing, said, () => `${entry}:${helper}`)
await measure("list, nothing changed", nothing, shown, () => `Says ${entry}. (number)`)
await measure("call after editing the flow", edit("a"), said, () => `${entry}:${helper}`)
await measure("call after editing its helper", (round) => {
  helper = `h${round + 1}`
  replace(root, "zz-agent/helper.ts", helperSource(helper))
}, said, () => `${entry}:${helper}`)
await measure("list after editing the flow", edit("b"), shown, () => `Says ${entry}. (number)`)
if (shared !== undefined) {
  const few = Math.min(samples, 3)
  const result = results["list after editing a module every flow uses"] = { ms: [] as Array<number>, wrong: 0 }
  for (let round = 0; round < few; round++) {
    replace(root, shared.file, shared.text(`s${round}`))
    const start = performance.now()
    const got = await list(served)
    result.ms.push(performance.now() - start)
    if (got.size !== shared.flows || (await call(served, shared.user, { number: 1 })).text !== shared.answer(`s${round}`)) result.wrong++
  }
}
await served.close()
const memory = Math.round(process.memoryUsage().rss / 1e6)
process.stdout.write(`${JSON.stringify({ arm, tree, memory, results })}\n`, () => process.exit(0))
