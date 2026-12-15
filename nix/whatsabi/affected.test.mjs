// Run from a disposable WhatsABI checkout with its frozen dependencies.
import assert from "node:assert/strict"
import { execFile, execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { readFileSync, writeFileSync, unlinkSync } from "node:fs"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { promisify } from "node:util"

const cli = fileURLToPath(new URL("../../packages/smithers/bin/smithers.mjs", import.meta.url))
const run = () => JSON.parse(execFileSync(process.execPath, [cli, "affected"], { stdio: "pipe" }))
const spec = "src/__tests__/proxies.test.ts"
const source = "src/abi.ts"

test("affected reuses a clean check, repairs outputs and recovers from failures", () => {
  assert.equal(process.env.SMITHERS_REPLAY_ROOT, process.cwd())
  const original = readFileSync(source)
  const tests = readFileSync(spec)
  try {
    assert.equal(run().passed, 83)
    const hit = run()
    assert.equal(hit.cold, false)
    assert.deepEqual(hit.selected, [])
    assert.equal(hit.emitted, 0)
    writeFileSync(spec, tests + "\n// test edit\n")
    const edit = run()
    assert.deepEqual(edit.selected, [spec])
    assert.equal(edit.emitted, 0)
    unlinkSync("lib.types/abi.d.ts")
    assert.equal(run().cold, true)
    assert.ok(readFileSync("lib.types/abi.d.ts").length)
    writeFileSync(source, original + '\nexport const broken: number = "abc"\n')
    assert.throws(run, /TS2322/)
    writeFileSync(source, original)
    writeFileSync(spec, tests + '\nthrow Error("intentional failure")\n')
    assert.throws(run, /intentional failure/)
  } finally {
    writeFileSync(spec, tests)
    writeFileSync(source, original)
  }
  assert.equal(run().passed, 83)
})

test("concurrent requests serialize and configuration edits start a new worker", async () => {
  assert.equal(process.env.SMITHERS_REPLAY_ROOT, process.cwd())
  const config = ".smithers/affected.json"
  const original = readFileSync(config)
  try {
    writeFileSync(config, original + "\n")
    const invoke = async () => JSON.parse((await promisify(execFile)(process.execPath, [cli, "affected"])).stdout)
    const results = await Promise.all([invoke(), invoke()])
    assert.deepEqual(results.map((result) => result.cold).sort(), [false, true])
    assert.deepEqual(results.find((result) => !result.cold).selected, [])
  } finally {
    writeFileSync(config, original)
  }
})

test("only --watch reruns on disk changes with stdin closed", { timeout: 60000 }, async () => {
  assert.equal(process.env.SMITHERS_REPLAY_ROOT, process.cwd())
  const original = readFileSync(spec)
  const watcher = spawn(process.execPath, [cli, "affected", "--watch"], { stdio: ["ignore", "pipe", "inherit"] })
  try {
    const lines = createInterface({ input: watcher.stdout })[Symbol.asyncIterator]()
    assert.equal(JSON.parse((await lines.next()).value).passed, 83)
    writeFileSync(spec, original + "\n// saved\n")
    assert.deepEqual(JSON.parse((await lines.next()).value).selected, [spec])
  } finally {
    watcher.kill()
    if (watcher.signalCode === null && watcher.exitCode === null) await once(watcher, "exit")
    writeFileSync(spec, original)
  }
})
