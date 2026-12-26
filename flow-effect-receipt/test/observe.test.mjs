import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { test } from "node:test"
import { localChanges, settle, snapshot, watchTree } from "../src/observe.mjs"

const observe = async (act) => {
  const root = mkdtempSync(join(tmpdir(), "flow-receipt-"))
  mkdirSync(join(root, "a"))
  writeFileSync(join(root, "a/kept.txt"), "one")
  const before = snapshot(root)
  const watcher = watchTree(root, before)
  await sleep(20)
  act((path) => join(root, path))
  const { touched, problems } = await watcher.stop()
  assert.deepEqual(problems, [])
  return localChanges(before, snapshot(root), touched).map(({ op, path }) => `${op} ${path}`).sort()
}

test("an untouched tree has no changes", async () => {
  assert.deepEqual(await observe(() => {}), [])
})

test("a file that appeared and vanished is reported", async () => {
  assert.deepEqual(await observe((at) => {
    writeFileSync(at("a/brief.txt"), "x")
    unlinkSync(at("a/brief.txt"))
  }), ["write and undo a/brief.txt"])
})

test("a file rewritten and restored is reported", async () => {
  assert.deepEqual(await observe((at) => {
    writeFileSync(at("a/kept.txt"), "two")
    writeFileSync(at("a/kept.txt"), "one")
  }), ["rewrite unchanged a/kept.txt"])
})

test("ctime still shows a restored file and an emptied directory when no events arrive", async () => {
  const root = mkdtempSync(join(tmpdir(), "flow-receipt-"))
  mkdirSync(join(root, "a"))
  writeFileSync(join(root, "kept.txt"), "one")
  const before = snapshot(root)
  await sleep(20)
  writeFileSync(join(root, "kept.txt"), "one")
  writeFileSync(join(root, "a/brief.txt"), "x")
  unlinkSync(join(root, "a/brief.txt"))
  const changes = localChanges(before, snapshot(root), new Set()).map(({ op, path }) => `${op} ${path}`)
  assert.deepEqual(changes.sort(), ["rewrite unchanged kept.txt", "write and undo a"])
})

// Documented blind spot. If this starts failing, the observer got better: update the README.
test("known blind spot: a brief file inside a directory the run created is not seen", async () => {
  assert.deepEqual(await observe((at) => {
    mkdirSync(at("new"))
    writeFileSync(at("new/result.txt"), "kept")
    writeFileSync(at("new/brief.txt"), "x")
    unlinkSync(at("new/brief.txt"))
  }), ["create new/result.txt", "create directory new"].sort())
})

test("a process that outlives the wait is reported as a gap", async () => {
  const { spawn } = await import("node:child_process")
  const marker = `marker-${process.pid}-${Date.now()}`
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { env: { RUN: marker }, stdio: "ignore" })
  await new Promise((resolve) => child.on("spawn", resolve))
  await sleep(100)
  assert.deepEqual(await settle(marker, 50), ["a process started by the flow is still running"])
  child.kill("SIGKILL")
  await new Promise((resolve) => child.on("close", resolve))
  assert.deepEqual(await settle(marker, 1000), [])
})
