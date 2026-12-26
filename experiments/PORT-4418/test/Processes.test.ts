import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import * as Corpus from "../bench/Corpus.ts"
import { contents, forget, indexed, rebuilt, store } from "./Stores.ts"

const catchUpFile = fileURLToPath(new URL("./catch-up.ts", import.meta.url))

interface Run {
  readonly page: number
  readonly mode?: "safe" | "unsafe"
  /** Killed this many milliseconds after it starts to catch up. */
  readonly after?: number
  /** Killed just before this statement. */
  readonly statement?: number
}

const catchUp = (filename: string, { after, mode = "safe", page, statement }: Run) =>
  new Promise<"done" | "killed">((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--no-warnings", catchUpFile, filename, String(page), mode, ...(statement === undefined ? [] : [String(statement)])],
      { stdio: ["ignore", "pipe", "inherit"] }
    )
    let output = ""
    child.stdout.on("data", (chunk) => {
      const waiting = !output.includes("ready")
      output += chunk
      if (waiting && output.includes("ready") && after !== undefined) setTimeout(() => child.kill("SIGKILL"), after)
    })
    child.on("error", reject)
    child.on("exit", (code, signal) => {
      if (output.includes("done")) resolve("done")
      else if (signal === "SIGKILL" && output.includes("ready")) resolve("killed")
      else reject(new Error(`catch-up ended with ${code ?? signal}`))
    })
  })

test("two processes catching one store up at once count every run once", async () => {
  const filename = await store(3_000)
  assert.deepEqual(await Promise.all([catchUp(filename, { page: 40 }), catchUp(filename, { page: 40 })]), ["done", "done"])
  const raced = contents(filename)
  assert.deepEqual(raced, await rebuilt(filename))
})

test("SIGKILL before every statement of a page loses and repeats nothing, and the check notices when it would", async (t) => {
  const filename = await store(300)
  await indexed(filename)
  const expected = JSON.stringify(contents(filename))
  /** Kills before each statement in turn until the catch-up outruns the kill. Returns which kills left wrong counts. */
  const everyStatement = async (mode: "safe" | "unsafe") => {
    const wrong: Array<number> = []
    for (let statement = 1;; statement++) {
      forget(filename)
      if (await catchUp(filename, { page: 1_000, mode, statement }) === "done") return { kills: statement - 1, wrong }
      await indexed(filename)
      if (JSON.stringify(contents(filename)) !== expected) wrong.push(statement)
    }
  }
  const safe = await everyStatement("safe")
  const unsafe = await everyStatement("unsafe")
  t.diagnostic(`one transaction: ${safe.kills} kills, ${safe.wrong.length} wrong; separate commits: ${unsafe.kills} kills, ${unsafe.wrong.length} wrong`)
  assert.ok(safe.kills >= 8)
  assert.deepEqual(safe.wrong, [])
  assert.ok(unsafe.wrong.length >= 2, "the control must break")
})

test("SIGKILL from outside at random moments loses and repeats nothing", async (t) => {
  const filename = await store(3_000)
  await indexed(filename)
  const expected = contents(filename)
  const random = Corpus.random(9)
  let kills = 0
  while (kills < 12) {
    forget(filename)
    if (await catchUp(filename, { page: 100, after: random.int(300) }) === "done") continue
    kills++
    await indexed(filename)
    assert.deepEqual(contents(filename), expected)
  }
  t.diagnostic(`${kills} kills`)
})
