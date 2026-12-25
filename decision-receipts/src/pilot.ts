/** `node src/pilot.ts <new directory>`: runs the plan and prints its results as JSON. */
import { existsSync, mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { overheadArms, scenarios, storeSize, thresholds } from "./protocol.ts"
import { runOverhead, runScenarios } from "./run.ts"
import { overhead, score } from "./score.ts"

const target = process.argv[2]
if (target === undefined || existsSync(target)) throw new Error("usage: node src/pilot.ts <directory that does not exist>")
const root = resolve(target)
mkdirSync(root, { recursive: true })

const rows = await runScenarios(root, scenarios)
const arms: Record<string, ReturnType<typeof overhead>> = {}
for (const { name, workMs, pairs } of overheadArms) {
  const directory = join(root, name)
  mkdirSync(directory)
  arms[name] = overhead(await runOverhead(directory, workMs, pairs))
}
console.log(JSON.stringify({ synthetic: true, storeSize, thresholds, detection: score(rows), overhead: arms, rows }, null, 2))
