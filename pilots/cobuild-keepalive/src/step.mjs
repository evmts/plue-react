/** Stand-in build: logs each execution, works for a fixed time, prints an output only this key has. */
import { appendFileSync } from "node:fs"
import { join } from "node:path"
import { expectedOutput } from "./common.mjs"

const { root, key, durationMs, fails } = JSON.parse(process.argv[2])
appendFileSync(join(root, "executions.jsonl"), `${JSON.stringify({ key, pid: process.pid })}\n`)
process.stdin.on("end", () => process.exit(3)).on("error", () => process.exit(3)).resume()
setTimeout(() => {
  if (fails) process.exit(1)
  process.stdout.write(expectedOutput(key), () => process.exit(0))
}, durationMs)
