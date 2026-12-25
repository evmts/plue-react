/**
 * Proves the tests can fail: breaks one rule at a time in a copy of `src/` and
 * requires the suite to notice each.
 */
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { base } from "../src/base.ts"

const here = fileURLToPath(new URL("..", import.meta.url))
const faults = [
  ["only direct dependencies count", "closure.ts", "pending.push(...found.edges)", "void found.edges"],
  ["a package's bytes are ignored", "closure.ts", "const content = hash(node.identity)", 'const content = hash("")'],
  ["an undeclared import is waved through", "closure.ts", "if (graph.names.has(name)) throw", "if (false) throw"],
  [
    "an unknown lockfile section is skipped",
    "lockGraph.ts",
    "if (!sections.has(key)) refuse(",
    "if (!sections.has(key)) void ("
  ],
  ["optional packages are left out", "lockGraph.ts", '? "optional"', '? "skip"'],
  ["the install record is ignored", "dependencies.ts", "if (installed !== undefined) {", "if (installed === null) {"],
  ["computed imports are trusted", "dependencies.ts", "module.contentDigest === undefined)", "false)"],
  ["commands are trusted", "dependencies.ts", 'commands === "whole" && mayRunCommands(descriptor)', "false"],
  ["the host is left out", "closure.ts", "for (const name of query.host) add(name, [query.project])", ""]
]

let missed = 0
for (const [name, file, from, to] of [["no fault", "closure.ts", "", ""], ...faults]) {
  const copy = mkdtempSync(join(tmpdir(), "port-4389-fault-"))
  cpSync(join(here, "src"), copy, { recursive: true })
  const source = readFileSync(join(copy, file), "utf8")
  if (from !== "" && source.split(from).length !== 2) throw new Error(`"${from}" does not occur once in ${file}`)
  writeFileSync(join(copy, file), source.replace(from, to))
  const { status, stdout } = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=tap", "test/closure.test.ts", "test/approvals.test.ts"],
    {
      cwd: here,
      encoding: "utf8",
      env: { ...process.env, CANDIDATE: pathToFileURL(copy).href, SMITHERS_BASE: base }
    }
  )
  const failed = [...stdout.matchAll(/^not ok \d+ - (.*)$/gm)].map(([, test]) => test)
  const right = (status === 0) === (from === "")
  if (!right) missed++
  console.log(
    `${right ? "ok" : "MISSED"}: ${name}: ${failed.length} failing${failed.length === 0 ? "" : `, first "${failed[0]}"`}`
  )
}
process.exitCode = missed === 0 ? 0 : 1
