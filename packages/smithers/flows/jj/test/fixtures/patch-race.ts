// Advance the real working copy immediately before jj renders its template.
import { spawnSync } from "node:child_process"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const args = process.argv.slice(2)
const binary = process.env.JJ_RACE_REAL_BINARY!
const marker = process.env.JJ_RACE_MARKER!
const run = (argv: Array<string>, quiet = false) => {
  const result = spawnSync(binary, argv, { stdio: ["inherit", quiet ? "ignore" : "inherit", "inherit"] })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

if (args[0] === "diff" && args.includes("--template") && !existsSync(marker)) {
  writeFileSync(join(process.env.JJ_RACE_REPOSITORY!, "late.txt"), "late contents\n")
  run(["status"], true)
  writeFileSync(marker, "")
}
run(args)
