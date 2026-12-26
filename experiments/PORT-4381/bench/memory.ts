/** What an edited version costs, since Node never releases a module. Usage (needs --expose-gc): memory.ts <arm> [edits] */
import { call } from "./client.ts"
import { flowSource, helperSource, replace } from "./trees.ts"
import { build } from "./workload.ts"

const [arm = "live", edits = "500"] = process.argv.slice(2)
const { root } = build("grove:20")
const { open } = await import(new URL(`../arms/${arm}.ts`, import.meta.url).href) as typeof import("../arms/original.ts")
const served = await open({ root })
const heap = () => {
  ;(globalThis as unknown as { gc: () => void }).gc()
  return process.memoryUsage().heapUsed
}
let wrong = 0
const edit = async (round: number) => {
  replace(root, "zz-agent/helper.ts", helperSource(`h${round}`))
  replace(root, "zz-agent/flow.ts", flowSource({ says: `e${round}`, helper: "./helper.ts" }))
  if ((await call(served, "zz-agent", { number: 1 })).text !== `e${round}:h${round}`) wrong++
}
// The first edits also pay for code that is compiled once.
for (let round = 1; round <= 50; round++) await edit(round)
const before = heap()
for (let round = 51; round <= 50 + Number(edits); round++) await edit(round)
console.log(JSON.stringify({ arm, edits: Number(edits), kbPerEdit: Math.round((heap() - before) / Number(edits) / 100) / 10, wrong }))
process.exit(0)
