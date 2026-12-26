/**
 * Proves the tests can fail. Each fault is planted in a copy of this
 * directory, and the suite must reject it.
 *
 *   node test/faults.ts
 */
import { spawnSync } from "node:child_process"
import { cpSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { repository } from "../src/base.ts"
import { scratch } from "./support.ts"

const faults = [
  {
    name: "the index trusts size and mtime, and ignores the change time",
    file: "src/TreeIndex.ts",
    from: "left.ctime === right.ctimeMs && ",
    to: "",
    suite: "test/search.test.ts"
  },
  {
    name: "a signature forgets the last gram of a file",
    file: "src/TreeIndex.ts",
    from: "index < count; index++) {\n      const at",
    to: "index < count - 1; index++) {\n      const at",
    suite: "test/search.test.ts"
  },
  {
    name: "the DFA drops matches that end at the end of a line",
    file: "src/pattern.ts",
    from: "return endAccepts[current]!",
    to: "return false",
    suite: "test/pattern.test.ts"
  },
  {
    name: "every file is taken to refer to the edited one",
    file: "src/Stranded.ts",
    from: "(unique || (!modular && refersHere(entry.text)))",
    to: "true",
    suite: "test/stranded.test.ts"
  }
]
const here = fileURLToPath(new URL("..", import.meta.url))
let escaped = 0
for (const [at, fault] of [undefined, ...faults].entries()) {
  const copy = join(scratch(`fault-${at}`), "copy")
  cpSync(here, copy, { recursive: true })
  if (fault !== undefined) {
    const source = readFileSync(join(copy, fault.file), "utf8")
    if (source.split(fault.from).length !== 2) throw new Error(`Cannot plant: ${fault.name}`)
    writeFileSync(join(copy, fault.file), source.replace(fault.from, fault.to))
  }
  const suites = fault === undefined ? [...new Set(faults.map((each) => each.suite))] : [fault.suite]
  const run = spawnSync(process.execPath, ["--test", ...suites], {
    cwd: copy,
    env: { ...process.env, SMITHERS_BASE: repository, NODE_TEST_CONTEXT: undefined },
    encoding: "utf8"
  })
  const failed = run.stdout.split("\n").filter((line) => line.startsWith("✖") && !line.includes("failing tests"))
  const caught = run.status !== 0
  if (caught === (fault === undefined)) escaped++
  console.log(fault === undefined ? "no fault" : `fault: ${fault.name}`)
  console.log(`  ${[`exit ${run.status}`, ...new Set(failed)].join("\n    ")}`)
}
if (escaped > 0) {
  console.log(`${escaped} runs ended the wrong way`)
  process.exitCode = 1
}
