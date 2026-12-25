/** Saves a flow and its helper over and over, and reports when each pair of versions was on disk. For `race.ts`. */
import * as fs from "node:fs"
import * as path from "node:path"
import { flowSource, helperSource } from "./trees.ts"

const [root = ".", duration = "5000", pace = "1"] = process.argv.slice(2)
/** The monotonic clock, which both processes share. */
const now = () => Number(process.hrtime.bigint()) / 1e6
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const states: Array<{ said: string; from: number; to: number }> = []
let entry = "e0"
let helper = "h0"
// The first pair was there before this process started.
let since = 0
const settle = (before: number, after: number) => {
  states.push({ said: `${entry}:${helper}`, from: since, to: after })
  since = before
}
const save = (file: string, text: string, version: () => void) => {
  const target = path.join(root, "zz-agent", file)
  fs.writeFileSync(`${target}.saving`, text)
  const before = now()
  fs.renameSync(`${target}.saving`, target)
  settle(before, now())
  version()
}
/** An in-place save in two writes: between them the file is on disk but is not a flow. */
const overwrite = async (file: string, text: string, version: () => void) => {
  const handle = fs.openSync(path.join(root, "zz-agent", file), "r+")
  fs.ftruncateSync(handle, 0)
  settle(now(), now())
  fs.writeSync(handle, text.slice(0, text.length / 2))
  await pause(3)
  const before = now()
  fs.writeSync(handle, text.slice(text.length / 2))
  fs.closeSync(handle)
  since = before
  version()
}
const end = now() + Number(duration)
for (let round = 1; now() < end; round++) {
  save("helper.ts", helperSource(`h${round}`), () => helper = `h${round}`)
  await pause(round % 7 * Number(pace))
  const text = flowSource({ says: `e${round}`, helper: "./helper.ts" })
  if (round % 5 === 0) await overwrite("flow.ts", text, () => entry = `e${round}`)
  else save("flow.ts", text, () => entry = `e${round}`)
  await pause(round % 11 * Number(pace))
}
settle(now(), Number.MAX_SAFE_INTEGER)
process.stdout.write(JSON.stringify(states))
