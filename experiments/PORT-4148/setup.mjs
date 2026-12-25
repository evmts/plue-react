import { readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { afterAll, beforeEach, expect } from "vitest"
import { createRecorder, save, watchHost } from "./recorder.mjs"

const root = process.cwd()
const dir = join(root, ".behavior")
const { run, closures } = JSON.parse(readFileSync(join(dir, "closures.json"), "utf8"))
globalThis.__behavior = createRecorder(closures)
const host = watchHost(root)
let failed = false
beforeEach(({ onTestFailed }) => { onTestFailed(() => { failed = true }) })
afterAll(() => {
  // Only a file that passed can be said to still hold. One without a recording always runs.
  if (failed) return
  save(join(dir, "files"), relative(root, expect.getState().testPath),
    { run, ...globalThis.__behavior.snapshot(), reads: [...host.reads], spawned: host.spawned })
})
