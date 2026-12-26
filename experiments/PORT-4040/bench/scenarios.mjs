/**
 * Edits the demo flow and runs it on the published engine, once per policy.
 *
 * node scenarios.mjs <empty work directory>
 *
 * Every row also runs the edited flow from an empty database. That is the
 * result a reused step has to match.
 */
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const here = import.meta.dirname
const work = resolve(process.argv[2])
mkdirSync(join(work, "demo"), { recursive: true })
cpSync(join(here, "../src"), join(work, "src"), { recursive: true })
symlinkSync(resolve(here, "../node_modules"), join(work, "node_modules"))

const policies = {
  original: { args: ["original.ts"], env: {} },
  "whole program": { args: ["--import", "../../src/register.ts", "traced.ts"], env: { POLICY: "program" } },
  traced: { args: ["--import", "../../src/register.ts", "traced.ts"], env: {} }
}
const replace = (file, from, to) => (directory) => {
  const text = readFileSync(join(directory, file), "utf8")
  if (!text.includes(from)) throw new Error(`${file} has no ${from}`)
  writeFileSync(join(directory, file), text.replace(from, to))
}
const scenarios = [
  ["nothing", () => {}],
  ["a comment in a used helper", replace("lib/text.ts", "export const plural", "// Counts things.\nexport const plural")],
  ["a helper no step runs", replace("lib/text.ts", "text.toUpperCase()", "text.toLowerCase()")],
  ["the prompt a step sends", replace("lib/prompt.ts", "Keep every test.", "Never edit a test.")],
  ["a limit two imports away", replace("lib/limits.ts", "MAX_FILES = 3", "MAX_FILES = 5")],
  ["the last step's wording", replace("lib/text.ts", "1 ${word}`", "one ${word}`")],
  ["the last step's handler", replace("steps.ts", "result.slice(0, 6), 1", "result.slice(0, 6), 2")],
  ["the file a step reads", replace("workspace/math.test.mjs", "1 + 1, 2", "1 + 1, 3")],
  ["a refactor, same behavior", (directory) => {
    replace("lib/report.ts", "return `${plural(checks, \"check\")} ${outcome}`", "return line(checks, outcome)")(directory)
    replace("lib/report.ts", "export const", "const line = (checks: number, outcome: string): string => `${plural(checks, \"check\")} ${outcome}`\n\nexport const")(directory)
  }]
]
const run = (policy, directory) => {
  const { args, env } = policies[policy]
  const done = spawnSync(process.execPath, args, { cwd: directory, encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1", ...env } })
  if (done.status !== 0) throw new Error(done.stderr)
  return { ran: [...done.stdout.matchAll(/^ran +fix\/(\w+)/gm)].map((match) => match[1]), result: /^result +(.*)$/m.exec(done.stdout)[1] }
}

const rows = []
let wrong = 0
for (const [index, [name, edit]] of scenarios.entries()) {
  const row = { edit: name }
  for (const policy of Object.keys(policies)) {
    const directory = join(work, "demo", `${index}-${policy.replace(" ", "-")}`)
    cpSync(join(here, "../demo/app"), directory, { recursive: true, filter: (path) => !path.includes("/.flows") })
    if (run(policy, directory).ran.length !== 3) throw new Error("the first run must run every step")
    edit(directory)
    const fresh = `${directory}-fresh`
    cpSync(directory, fresh, { recursive: true, filter: (path) => !path.includes("/.flows") })
    const truth = run(policy, fresh).result
    const after = run(policy, directory)
    const ok = after.result === truth
    if (!ok && policy !== "original") wrong++
    row[policy] = `${after.ran.length} of 3${after.ran.length === 0 ? "" : ` (${after.ran.join(", ")})`}${ok ? "" : `  STALE: "${after.result}", a fresh run gives "${truth}"`}`
  }
  rows.push(row)
}
for (const row of rows) console.log(`\n${row.edit}\n  original       ${row.original}\n  whole program  ${row["whole program"]}\n  traced         ${row.traced}`)
process.exit(wrong === 0 ? 0 : 1)
