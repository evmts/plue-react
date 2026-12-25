/**
 * Runs the comparison and prints the tables in the README. Usage: compare.ts <sessions|real|grove|scale|limits> ...
 *
 * Every sample comes from a new process, and arms take turns, so a load change on the machine falls on all of them.
 */
import { spawn } from "node:child_process"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { temporary } from "./trees.ts"
import { build } from "./workload.ts"

const at = (file: string) => fileURLToPath(new URL(file, import.meta.url))
const run = async (script: string, args: ReadonlyArray<string>, flags: ReadonlyArray<string> = []): Promise<any> => {
  const child = spawn(process.execPath, [...flags, "--import", at("../hooks.mjs"), at(script), ...args], {
    stdio: ["ignore", "pipe", "inherit"]
  })
  let output = ""
  for await (const chunk of child.stdout) output += chunk
  return JSON.parse(output.trim().split("\n").at(-1)!)
}
const sorted = (values: ReadonlyArray<number>) => [...values].sort((a, b) => a - b)
const at50 = (values: ReadonlyArray<number>) => sorted(values)[Math.floor(values.length / 2)]!
const shown = (ms: number) => ms >= 100 ? Math.round(ms).toLocaleString("en-US") : ms.toFixed(1)
/** Median, then the smallest and largest sample. */
const spread = (values: ReadonlyArray<number>) => {
  const order = sorted(values)
  return `${shown(at50(order))} (${shown(order[0]!)} to ${shown(order.at(-1)!)}, n=${order.length})`
}
const table = (head: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>) => {
  console.log(`| ${head.join(" | ")} |\n| ${head.map(() => "---").join(" | ")} |`)
  for (const row of rows) console.log(`| ${row.join(" | ")} |`)
  console.log()
}

const sessions = async () => {
  const rows: Array<ReadonlyArray<string>> = []
  for (const arm of ["original", "restart", "improved", "live"]) {
    const results: ReadonlyArray<{ kind: string; scenario: string; step: string; expect: string; got: string }> = await run(
      "session.ts",
      [arm]
    )
    const share = (kind: string) => {
      const chosen = results.filter((result) => result.kind === kind)
      return `${chosen.filter((result) => result.got === result.expect).length} of ${chosen.length}`
    }
    rows.push([arm, share("session"), share("adverse")])
    for (const { expect, got, scenario, step } of results) {
      if (got !== expect && arm !== "original") console.log(`${arm}: ${scenario}: ${step}: expected ${expect}, got ${got}`)
    }
  }
  table(["Arm", "Right answers while editing", "Right answers when something is wrong"], rows)
}

const timings = async (tree: string, rounds = 3) => {
  const { root } = build(tree)
  const indexFile = path.join(temporary(), "index.json")
  // Files must be quiet for two seconds before an index trusts them, as they are in a checkout.
  await new Promise((resolve) => setTimeout(resolve, 2_500))
  await run("cold.ts", ["live", root, indexFile])
  const cold = new Map<string, { ms: Array<number>; ran: number; flows: number }>()
  const kinds: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
    ["original", ["original", root]],
    ["improved", ["improved", root]],
    ["live", ["live", root]],
    ["live, saved index", ["live", root, indexFile]]
  ]
  for (let round = 0; round < rounds; round++) {
    for (const [kind, args] of kinds) {
      const { flows, ms, ran } = await run("cold.ts", args)
      const known = cold.get(kind) ?? { ms: [] as Array<number>, ran, flows }
      known.ms.push(ms)
      cold.set(kind, known)
    }
  }
  console.log(`${tree}: process start to the complete tool list`)
  table(
    ["Arm", "Milliseconds: median (range)", "Flows", "Modules of the tree that ran"],
    [...cold].map(([kind, { flows, ms, ran }]) => [kind, spread(ms), String(flows), String(ran)])
  )
  const steps = new Map<string, Map<string, Array<number>>>()
  let wrong = 0
  for (let round = 0; round < rounds; round++) {
    for (const arm of ["improved", "live"]) {
      const { results } = await run("latency.ts", [arm, tree, "10"])
      for (const [step, result] of Object.entries(results as Record<string, { ms: Array<number>; wrong: number }>)) {
        const arms = steps.get(step) ?? new Map<string, Array<number>>()
        arms.set(arm, [...arms.get(arm) ?? [], ...result.ms])
        steps.set(step, arms)
        wrong += result.wrong
      }
    }
  }
  console.log(`${tree}: one running process (${wrong} wrong answers)`)
  table(
    ["Request", "improved, ms", "live, ms"],
    [...steps].map(([step, arms]) => [step, spread(arms.get("improved")!), spread(arms.get("live")!)])
  )
}

const scale = async () => {
  for (const tree of ["grove:1000", "grove:5000"]) {
    const { results } = await run("latency.ts", ["live", tree, "10"])
    console.log(`${tree}: live only, because the shipped router accepts at most 256 flows`)
    table(
      ["Request", "live, ms"],
      Object.entries(results as Record<string, { ms: Array<number> }>).map(([step, { ms }]) => [step, spread(ms)])
    )
  }
}

const limits = async () => {
  for (const pace of ["1", "10"]) {
    for (const arm of ["original", "improved", "live"]) console.log(JSON.stringify(await run("race.ts", [arm, "5000", pace])))
  }
  for (const arm of ["improved", "live"]) console.log(JSON.stringify(await run("memory.ts", [arm, "300"], ["--expose-gc"])))
}

for (const part of process.argv.slice(2)) {
  if (part === "sessions") await sessions()
  else if (part === "real") await timings("real")
  else if (part === "grove") await timings("grove:250")
  else if (part === "scale") await scale()
  else if (part === "limits") await limits()
  else throw new Error(`Unknown part "${part}"`)
}
