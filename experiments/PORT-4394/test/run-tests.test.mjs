// The ground truth of the campaign must not lose a failure: not one that never
// ends, and not one outside any test. It must also leave no process behind.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { generate } from "../bench/adverse.mjs"
import { runTests, stopAll, strays } from "../bench/run-tests.mjs"
import { from } from "./support.mjs"

const vitest = dirname(createRequire(join(from, "package.json")).resolve("vitest/package.json"))
const place = mkdtempSync(join(process.env.WITNESS_TEST_DIR ?? tmpdir(), "witness-truth-"))
const src = name => "apps/web/src/" + name + ".test.ts"
const loop = "  for (let i = 0; i >= 0; i = i ? 0 : 1);\n"
function project(name, edit) {
  const dir = join(place, name)
  mkdirSync(dir)
  generate(dir, { edit }, vitest)
  return dir
}
const run = (root, names, more) => runTests({ root, from: "node_modules/vitest", tests: names.map(src), output: join(place, "out"), limit: 9000, alone: 5000, ...more })

test("files that never end are blamed, the others keep their outcome", async () => {
  // Enough hanging files to occupy every worker, so that the others wait.
  const stuck = ["w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8"]
  const root = project("loop", all => ({ ...all, ...Object.fromEntries(stuck.map(n => [src(n), 'import { test } from "vitest"\ntest("spins", () => {\n' + loop + "})\n"])),
    [src("wrong")]: 'import { expect, test } from "vitest"\ntest("fails", () => { expect(1).toBe(2) })\n' }))
  const { done, complete } = await run(root, [...stuck, "wrong", "price", "greet"])
  assert.equal(complete, true)
  for (const n of stuck) assert.equal(done[src(n)], "hung")
  assert.deepEqual([done[src("wrong")], done[src("price")], done[src("greet")]], ["failed", "passed", "passed"])
  assert.deepEqual(strays(root), [])
})
test("an error outside every test fails the file that caused it", async () => {
  const root = project("late", all => ({ ...all, [src("late")]: 'import { test } from "vitest"\ntest("passes", async () => { Promise.reject(new Error("nobody waits")); await new Promise(r => setTimeout(r, 50)) })\n',
    [src("gone")]: 'import { test } from "vitest"\ntest("leaves", () => { process.kill(process.pid, "SIGKILL") })\n' }))
  const { done } = await run(root, ["late", "gone", "price"])
  assert.deepEqual(done, { [src("late")]: "failed", [src("gone")]: "failed", [src("price")]: "passed" })
})
test("an interrupted call is continued, not started again", async () => {
  const root = project("resume", all => all)
  const first = await run(root, ["price", "greet"], { done: { [src("price")]: "failed" }, more: () => false })
  assert.equal(first.complete, false)
  const second = await run(root, ["price", "greet"], { done: first.done })
  assert.deepEqual(second.done, { [src("price")]: "failed", [src("greet")]: "passed" })
})
test("a process that is left in the project is found", async () => {
  const { spawn } = await import("node:child_process")
  const root = project("stray", all => all)
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: root, stdio: "ignore" })
  await new Promise(r => child.once("spawn", r))
  assert.deepEqual(strays(root), [child.pid])
  child.kill("SIGKILL")
  await new Promise(r => child.once("exit", r))
  assert.deepEqual(strays(root), [])
  stopAll()
})
