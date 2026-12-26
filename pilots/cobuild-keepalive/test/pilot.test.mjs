import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { cobuildKeyFor } from "../generated/cobuild.mjs"
import { expectedOutput, onMessages, publish, readResult, say, sha256 } from "../src/common.mjs"
import { durationMs, nearIdentical, plan } from "../src/plan.mjs"
import { runTrial } from "../src/run.mjs"
import { percentile, score } from "../src/score.mjs"
import { idleKeeper, subscribe } from "../src/shared.mjs"

const scratch = mkdtempSync(join(tmpdir(), "kt-"))
const key = `${sha256("test")}:caf\u00e9a0`
const trial = (branches, faults = [], fails = false) => ({
  id: 0, kind: "test", variant: "", key, fails, faults, branches: branches.map(([atMs, own = key]) => ({ atMs, key: own }))
})
const cancel = (branch, atMs) => ({ type: "cancel", branch, atMs })
const clean = (row) => {
  for (const field of ["wrongKey", "stranded", "wrongOutcome", "leaked", "failOpens"]) assert.equal(row[field], 0, field)
}

test("the plan is 200 seeded trials, 50 of each kind, each with three branches", () => {
  const trials = plan(44)
  assert.deepEqual(trials, plan(44))
  assert.notDeepEqual(trials, plan(45))
  assert.equal(trials.length, 200)
  for (const kind of ["cancel", "crash", "failure", "near-key"]) {
    assert.equal(trials.filter((entry) => entry.kind === kind).length, 50)
  }
  assert.ok(trials.every(({ branches }) => branches.length === 3))
})

test("every near-identical mutation has its own cobuild id and result", () => {
  const keys = [key, ...nearIdentical.map((mutate) => mutate(key))]
  assert.equal(new Set(keys).size, keys.length)
  assert.equal(new Set(keys.map((each) => cobuildKeyFor("attempt", "pilot", each))).size, keys.length)
  assert.notEqual(cobuildKeyFor("attempt", "a", `b${key}`), cobuildKeyFor("attempt", "ab", key))
  const root = mkdtempSync(join(scratch, "keys-"))
  publish(root, key, expectedOutput(key))
  for (const other of keys.slice(1)) assert.equal(readResult(root, other), undefined)
})

test("a result filed under another key, or altered, is not a hit", () => {
  const root = mkdtempSync(join(scratch, "tamper-"))
  publish(root, key, expectedOutput(key))
  const path = join(root, "results", readdirSync(join(root, "results"))[0])
  const entry = JSON.parse(readFileSync(path, "utf8"))
  writeFileSync(path, JSON.stringify({ ...entry, key: `${key} ` }))
  assert.equal(readResult(root, key), undefined)
  writeFileSync(path, JSON.stringify({ ...entry, output: "other" }))
  assert.equal(readResult(root, key), undefined)
})

test("today a cancelled starter takes the shared build with it", async () => {
  const row = await runTrial("current", trial([[0], [100], [200]], [cancel(0, 700)]), scratch)
  clean(row)
  assert.equal(row.executions, 2)
})

test("the shared build survives a cancelled and a killed starter", async () => {
  for (const fault of [cancel(0, 700), { type: "kill-starter", branch: 0, atMs: 700 }]) {
    const row = await runTrial("shared", trial([[0], [100], [200]], [fault]), scratch)
    clean(row)
    assert.equal(row.executions, 1)
    assert.deepEqual(row.statuses.slice(1), ["green", "green"])
  }
})

test("the build stops when its last subscriber leaves", async () => {
  const began = performance.now()
  const row = await runTrial("shared", trial([[0], [50], [100]], [0, 1, 2].map((branch) => cancel(branch, 500))), scratch)
  clean(row)
  assert.equal(row.executions, 1)
  assert.ok(row.statuses.every((status) => status === "cancelled"))
  assert.ok(performance.now() - began < 60_000)
})

test("a killed builder is replaced once and strands nobody", async () => {
  const row = await runTrial("shared", trial([[0], [100], [200]], [{ type: "kill-builder", branch: 0, atMs: 700 }]), scratch)
  clean(row)
  assert.equal(row.executions, 2)
  assert.deepEqual(row.statuses, ["green", "green", "green"])
})

test("a failure reaches the peers of a cancelled starter from one execution", async () => {
  const row = await runTrial("shared", trial([[0], [100], [200]], [cancel(0, 700)], true), scratch)
  clean(row)
  assert.equal(row.executions, 1)
  assert.deepEqual(row.statuses, ["cancelled", "failed", "failed"])
})

test("a keeper refuses a subscriber whose full key differs", async () => {
  const root = mkdtempSync(join(scratch, "refuse-"))
  const socket = join(tmpdir(), `kr-${process.pid}.s`)
  const request = { root, key, cobuildId: cobuildKeyFor("attempt", "pilot", key), owner: "0".repeat(32),
    acquiredAtWall: Date.now(), durationMs: 5_000, fails: false, socket }
  const keeper = spawn(process.execPath, [new URL("../src/keeper.mjs", import.meta.url).pathname,],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] })
  await new Promise((resolve) => {
    keeper.on("message", (message) => message.type === "listening" && resolve())
    keeper.send(request)
  })
  const leave = new AbortController()
  const wanted = subscribe(socket, key, leave.signal)
  for (const mutate of nearIdentical) {
    assert.equal((await subscribe(socket, mutate(key), new AbortController().signal)).type, "mismatch")
  }
  const exited = new Promise((resolve) => keeper.once("exit", resolve))
  leave.abort()
  assert.equal((await wanted).type, "cancelled")
  await exited
  assert.equal(existsSync(socket), false)
})

test("an idle keeper leaves with the branch that never used it", async () => {
  const keeper = idleKeeper()
  await new Promise((resolve) => keeper.once("message", resolve))
  const exited = new Promise((resolve) => keeper.once("exit", resolve))
  keeper.disconnect()
  assert.equal(await exited, 0)
})

test("a subscriber tells an answer from a closed connection", async () => {
  const path = join(tmpdir(), `ks-${process.pid}.s`)
  const server = createServer((socket) => onMessages(socket, () => (say(socket, { type: "joined", owner: "x" }), socket.end())))
  await new Promise((resolve) => server.listen(path, resolve))
  assert.equal((await subscribe(path, key, new AbortController().signal)).type, "lost")
  assert.equal((await subscribe(path, key, AbortSignal.abort())).type, "cancelled")
  await new Promise((resolve) => server.close(resolve))
})

test("the score fails on one wrong key, one stranded branch, or a missed threshold", () => {
  const row = (arm, over = {}) => ({ arm, variant: "", executions: 1, duplicates: arm === "current" ? 10 : 0, wrongKey: 0,
    stranded: 0, wrongOutcome: 0, failOpens: 0, leaked: 0, faultsMissed: 0, completionsMs: [100], ...over })
  const rows = (over) => [row("shared", over), row("current"), row("solo")]
  assert.equal(score(rows({})).go, true)
  for (const over of [{ wrongKey: 1 }, { stranded: 1 }, { wrongOutcome: 1 }, { duplicates: 3 }, { completionsMs: [111] }]) {
    assert.equal(score(rows(over)).go, false, JSON.stringify(over))
  }
  assert.equal(percentile([4, 1, 3, 2], 0.5), 2)
  assert.ok(durationMs > 0)
})
