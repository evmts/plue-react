// Run from a disposable WhatsABI checkout with its frozen dependencies.
import assert from "node:assert/strict"
import { execFile, execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, unlinkSync } from "node:fs"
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
    writeFileSync(source, original + "\n// source edit\n")
    const rebuilt = run()
    assert.equal(rebuilt.cold, false)
    assert.ok(rebuilt.emitted > 0)
    assert.ok(rebuilt.selected.length > 0)
    writeFileSync(source, original + '\nthrow Error("warm source failure")\n')
    assert.throws(run, /warm source failure/)
    writeFileSync(source, original)
    assert.equal(run().passed, 83)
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

test("rejects stale dependencies and releases the queue after a deadline", () => {
  assert.equal(process.env.SMITHERS_REPLAY_ROOT, process.cwd())
  const config = ".smithers/affected.json"
  const lock = "pnpm-lock.yaml"
  const settings = readFileSync(config)
  const before = readFileSync(lock)
  try {
    writeFileSync(lock, before + "\n# stale\n")
    assert.throws(run, /Stale pnpm dependencies/)
    writeFileSync(lock, before)
    writeFileSync(config, JSON.stringify({ ...JSON.parse(settings), timeoutMs: 1 }))
    assert.throws(run, /timed out after 1 ms/)
  } finally {
    writeFileSync(lock, before)
    writeFileSync(config, settings)
  }
  assert.equal(run().cold, true)
  assert.equal(run().cold, false)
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

test("affected rejects untracked TypeScript inputs and repairs separate declarations", (t) => {
  assert.equal(process.env.SMITHERS_REPLAY_ROOT, process.cwd())
  const profile = ".smithers/affected.json"
  const original = readFileSync(profile)
  const dir = mkdtempSync("affected-")
  const config = dir + ".json"
  const file = "src/" + dir + ".ts"
  const declaration = dir + "/types/" + dir + ".d.ts"
  const compilerOptions = { rootDir: "src", outDir: dir + "/js", declaration: true, declarationDir: dir + "/types", types: [] }
  t.after(() => rmSync(dir, { recursive: true }))
  writeFileSync(file, "export const value = 1", { flag: "wx" })
  t.after(() => unlinkSync(file))
  writeFileSync(config, JSON.stringify({ compilerOptions, files: [file], include: [dir + "/examples/**/*"] }), { flag: "wx" })
  t.after(() => unlinkSync(config))
  t.after(() => writeFileSync(profile, original))
  writeFileSync(profile, JSON.stringify({ ...JSON.parse(original), projects: [{ config }] }))
  assert.throws(run, /Expected input under src/)
  writeFileSync(dir + "/base.json", "{}")
  writeFileSync(config, JSON.stringify({ compilerOptions, files: [file], extends: "./" + dir + "/base.json" }))
  assert.throws(run, /Expected a root tsconfig/)
  writeFileSync(config, JSON.stringify({ compilerOptions, files: [file] }))
  assert.equal(run().cold, true)
  assert.equal(run().cold, false)
  const expected = readFileSync(declaration)
  unlinkSync(declaration)
  assert.equal(run().cold, true)
  assert.deepEqual(readFileSync(declaration), expected)
})

test("the exported Vitest target loads the checkout config and honors SKIP_CACHED", (t) => {
  assert.equal(process.env.SMITHERS_REPLAY_ROOT, process.cwd())
  const file = "src/__tests__/smithers-profile.test.ts"
  const config = "vite.config.ts"
  const original = readFileSync(config)
  writeFileSync(file, `
    import { expect, test } from "vitest"
    import { describe_cached } from "./env"
    test("uses project config", () => expect(process.env.PROFILE_TEST).toBe("loaded"))
    describe_cached("renamed provider checks", () => {
      test("uses a provider", () => { throw Error("unexpected network test") })
    })
  `, { flag: "wx" })
  t.after(() => unlinkSync(file))
  t.after(() => writeFileSync(config, original))
  writeFileSync(config, 'export default { test: { env: { PROFILE_TEST: "loaded" }, testTimeout: 15000 } }')
  const result = run()
  assert.equal(result.passed, 84)
  assert.equal(result.skipped, 83)
})
