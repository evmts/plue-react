/** Commands: `traces OUT`, `page OUT`, `score RESULT...`, `receipts JOURNAL`, `log JOURNAL`. */
import { readFileSync, writeFileSync } from "node:fs"
import { specs } from "../fixtures/specs.ts"
import { log } from "./log.ts"
import { page } from "./page.ts"
import { type Entry, receipts, render } from "./receipts.ts"
import { expand } from "./traces.ts"
import { type Result, score } from "./trial.ts"

const read = (path: string | URL) => JSON.parse(readFileSync(path, "utf8"))
export const recorded: ReadonlyArray<Entry> = read(new URL("../fixtures/recorded-session.json", import.meta.url))
export const traces: Readonly<Record<string, ReadonlyArray<Entry>>> = Object.fromEntries(
  specs.map((spec) => [spec.id, expand(spec, recorded)])
)

if (import.meta.main ?? process.argv[1] === new URL(import.meta.url).pathname) {
  const [command, ...paths] = process.argv.slice(2)
  if (command === "traces" && paths.length === 1) {
    writeFileSync(paths[0]!, JSON.stringify({
      traces: { recorded, ...traces },
      receipts: Object.fromEntries(Object.entries({ recorded, ...traces }).map(([id, rows]) => [id, receipts(rows)]))
    }))
  } else if (command === "page" && paths.length === 1) {
    writeFileSync(paths[0]!, page(specs, traces))
  } else if (command === "receipts" && paths.length === 1) {
    console.log(render(receipts(read(paths[0]!))))
  } else if (command === "log" && paths.length === 1) {
    console.log(log(read(paths[0]!)))
  } else if (command === "score" && paths.length > 0) {
    const result = score(specs, paths.flatMap((path) => read(path) as Array<Result>))
    console.log(JSON.stringify(result, null, 2))
    process.exitCode = { GO: 0, KILL: 1, INCOMPLETE: 2 }[result.verdict]
  } else {
    console.error("usage: node src/main.ts traces OUT | page OUT | score RESULT... | receipts JOURNAL | log JOURNAL")
    process.exitCode = 2
  }
}
