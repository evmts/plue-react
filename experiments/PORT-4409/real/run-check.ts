/**
 * Executes one check on one tree, for every queue alike.
 *
 *   node real/run-check.ts <store> <tree> <check id> box|tree|cached
 *
 * `box` gives the check only the files it declares: an undeclared file is not there, so a check cannot pass on bytes
 * its key does not name. `tree` gives it the whole tree, as an ordinary checkout does. `cached` is a small stand-in for
 * a caching runner such as `smithers-ci`: a box, a pass remembered for the same key, and one more try after a failure.
 *
 * MQ_FLAKE=<seed>:<rate> makes some executions fail for no reason, as a real suite does. Which ones depends only on
 * the check, the bytes it reads and how often it has been executed on them, so every queue has the same luck.
 */

import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { chance } from "../sim/world.ts"
import { openStore } from "./store.ts"

const [root, tree, id, how] = process.argv.slice(2) as [string, string, string, "box" | "tree" | "cached"]
const store = openStore(root)
const check = store.checks(tree).find((each) => each.id === Number(id))
if (check === undefined) {
  process.stderr.write(`no check ${id}\n`)
  process.exit(1)
}

const [seed = "0", rate = "0"] = (process.env["MQ_FLAKE"] ?? "").split(":")
const key = store.keyOf(tree, check)
const pass = join(root, "passes", key)
if (how === "cached") {
  if (existsSync(pass)) process.exit(0)
  process.on("exit", (code) => {
    if (code === 0) writeFileSync(pass, "")
    else process.exitCode = spawnSync(process.execPath, [import.meta.filename, root, tree, id, "box"]).status ?? 1
    if (process.exitCode === 0) writeFileSync(pass, "")
  })
}
const luck = join(root, "luck", key)
mkdirSync(luck, { recursive: true })
let attempt = 0
// The judge leaves no trace: what is here afterwards are the executions of the queue.
for (; process.env["HURRY"] === undefined; attempt++) {
  try {
    writeFileSync(join(luck, String(attempt)), "", { flag: "wx" })
    break
  } catch {
    // Taken by an earlier execution.
  }
}

// Checks here are `node <file>`. The file is loaded into this process, inside the box: one process per execution.
process.chdir(store.box(tree, how === "tree" ? undefined : check))
await import(pathToFileURL(resolve(check.command[1]!)).href)
if (chance(Number(seed), `${key}#${attempt}`) < Number(rate)) {
  process.stderr.write("timed out waiting for the test server\n")
  process.exit(1)
}
