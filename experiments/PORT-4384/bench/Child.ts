/** Runs one arm in a process of its own, so a test can kill it for real. */
import { Effect } from "effect"
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { start } from "./Arms.ts"

const input = JSON.parse(readFileSync(process.argv[2]!, "utf8"))
const running = start(input.arm, {
  ...input,
  person: () =>
    Effect.promise(async () => {
      const landed = await (await fetch(`${input.host.place.origin}/landed`)).json()
      appendFileSync(input.asksFile, `${JSON.stringify({ landed })}\n`)
      return true
    })
})
const report = await running.run()
await running.stop()
writeFileSync(`${input.output}.part`, JSON.stringify(report))
renameSync(`${input.output}.part`, input.output)
